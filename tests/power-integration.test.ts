import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../apps/server/src/app.ts';
import { powerSnapshot, integrationProfileScenario, integrationClosedLoopTemplate, integrationLimits } from './power-fixtures.ts';
import type { PowerDesign, AnalysisRun, OptimizationRun, ClosedLoopTemplateRecord } from '@harderagent/contracts';

const NGSPICE = process.env.NGSPICE_PATH ?? resolve('.harder-validation/engine-environment/ngspice/ngspice-47_64/Spice64/bin/ngspice_con.exe');
const defaults = { modelProtocol: 'openai' as const, modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: 'C:/test/client.exe' };
const edaProbe = async (cliPath: string) => ({ cliPath, installed: false, version: null, minimumVersion: '4.1.70', status: 'missing' as const, checkedAt: new Date().toISOString(), reason: 'integration test no host' });

async function fixture(t: TestContext) {
  const root = resolve('.tmp-build');
  await mkdir(root, { recursive: true });
  const dataDir = await mkdtemp(join(root, 'main-integration-'));
  process.env.TEMP = dataDir; process.env.TMP = dataDir;
  process.env.NGSPICE_PATH = NGSPICE;
  const result = await createApp({ dataDir, settings: defaults, edaProbe, modelTimeoutMs: 1000 });
  t.after(async () => { await result.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { ...result, dataDir };
}
async function eventually(fn: () => Promise<boolean>, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await fn())) { if (Date.now() > deadline) throw new Error('Timed out waiting for closed-loop optimization'); await new Promise(resolve => setTimeout(resolve, 200)); }
}

test('main API optimization runs real ngspice closed-loop baseline/candidate under same frozen assumptions', async t => {
  try { await access(NGSPICE); } catch { t.skip('ngspice test binary not available'); return; }
  const { app } = await fixture(t);
  const project = (await app.inject({ method: 'POST', url: '/api/projects', payload: { name: '闭环主流程' } })).json();
  const imported = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/import`, payload: { baseRevision: 0, template: 'analog-power-ic', snapshot: powerSnapshot(project.id) } });
  assert.equal(imported.statusCode, 201, imported.body);
  let design = imported.json() as PowerDesign;
  const { profiles, scenario } = integrationProfileScenario(design.graph);
  const savedScenarios = await app.inject({ method: 'PUT', url: `/api/projects/${project.id}/power/scenarios`, payload: { baseDesignRevision: design.revision, profiles, scenarios: [scenario], requestId: randomUUID() } });
  assert.equal(savedScenarios.statusCode, 200, savedScenarios.body);
  design = savedScenarios.json();
  const analysis = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/analyses`, payload: { baseDesignRevision: design.revision, scenarioId: scenario.id, engines: [], thresholdProfile: 'strict', requestId: randomUUID() } });
  assert.equal(analysis.statusCode, 202, analysis.body);
  const analysisId = (analysis.json() as AnalysisRun).id;
  await eventually(async () => (await app.inject(`/api/projects/${project.id}/power/analyses/${analysisId}`)).json().status === 'completed', 15000);

  const template = await app.inject({ method: 'PUT', url: `/api/projects/${project.id}/power/closed-loop-templates`, payload: { id: null, name: 'ngspice analog bounded', engine: 'ngspice', mode: 'analog', template: integrationClosedLoopTemplate(design.graph), limits: integrationLimits(design.graph) } });
  assert.equal(template.statusCode, 200, template.body);
  const record = template.json() as ClosedLoopTemplateRecord;
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const closedLoop = { engine: 'ngspice', mode: 'analog', template: record.template, limits: record.limits, templateName: record.name };
  const started = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/optimizations`, payload: {
    baseDesignRevision: design.revision, baselineAnalysisId: analysisId,
    constraints: {
      unlockedCapacitorIds: [cap.id], candidateCapacitors: [{
        id: 'integration-cap', capacitorId: cap.id, mpn: 'SYNTH-CAP-INTEGRATION', capacitanceF: 150e-6, esrOhm: 0.002, eslH: 8e-10,
        ratedVoltageV: 10, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: '合成 integration fixture', evidence: 'integration test only',
      }], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, maxDurationMs: 90000, requireStableBeforeApply: false,
    }, closedLoop, requestId: randomUUID(),
  } });
  assert.equal(started.statusCode, 202, started.body);
  const id = (started.json() as OptimizationRun).id;
  await eventually(async () => ['completed', 'failed', 'unknown', 'cancelled', 'interrupted'].includes((await app.inject(`/api/projects/${project.id}/power/optimizations/${id}`)).json().status));
  const run = (await app.inject(`/api/projects/${project.id}/power/optimizations/${id}`)).json() as OptimizationRun;
  assert.ok(run.closedLoopBaseline, JSON.stringify(run));
  assert.equal(run.closedLoopBaseline!.engine, 'ngspice');
  assert.equal(run.closedLoopBaseline!.mode, 'analog');
  assert.equal(run.closedLoopBaseline!.status, 'completed', JSON.stringify(run.closedLoopBaseline));
  assert.ok(run.closedLoopBaseline!.artifacts.length > 0);
  for (const artifact of run.closedLoopBaseline!.artifacts) await access(artifact.path);
  assert.ok(run.proposals.length > 0, JSON.stringify(run));
  const proposal = run.proposals[0];
  assert.ok(proposal.closedLoopCandidate, JSON.stringify(proposal));
  assert.equal(proposal.closedLoopCandidate!.status, 'completed');
  assert.equal(proposal.verificationScope, 'averaged_transient');
  assert.equal(proposal.verifiedOptimization, false);
  assert.ok(proposal.closedLoopComparison);
  assert.equal(run.closedLoopConfig?.template.template, 'average-multirail-v1');
  assert.ok(Object.keys(run.frozenHashes).includes('template'));
  const events = await app.inject(`/api/projects/${project.id}/power/optimizations/${id}/events`);
  assert.ok(events.json().length > 0);
});
