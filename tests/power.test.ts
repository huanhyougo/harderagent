import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PowerGraphSchema, LoadProfileSchema } from '@harderagent/contracts';
import type { Settings, PowerWorkspace, PowerDesign, AnalysisRun, OptimizationRun, MeasurementRecord } from '@harderagent/contracts';
import { createApp } from '../apps/server/src/app.ts';
import { parseJlcNetlist } from '../packages/eda-adapter/src/power.ts';
import { scenarioRailSteps } from '../apps/server/src/power/scenario.ts';
import { capacitorEligibility } from '../apps/server/src/power/optimize.ts';
import { setRequirement } from './requirement-fixtures.ts';
import { powerSnapshot, profilesFor, attachProfile, sequenceFor, integrationClosedLoopTemplate, integrationLimits } from './power-fixtures.ts';

const defaults: Settings = { modelProtocol: 'openai', modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: 'C:/test/client.exe' };
const edaProbe = async (cliPath: string) => ({ cliPath, installed: true, version: '4.0.0', minimumVersion: '4.1.60', status: 'blocked' as const, checkedAt: new Date().toISOString(), reason: '测试替身：未运行宿主' });

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'harderagent-power-'));
  const result = await createApp({ dataDir, settings: defaults, edaProbe, modelTimeoutMs: 1000 });
  t.after(async () => { await result.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { ...result, dataDir };
}
function json<T>(response: { json: () => unknown }) { return response.json() as T; }
async function project(app: Awaited<ReturnType<typeof fixture>>['app']) {
  return json<{ id: string; revision: number }>(await app.inject({ method: 'POST', url: '/api/projects', payload: { name: '电源验收' } }));
}
async function workspace(app: Awaited<ReturnType<typeof fixture>>['app'], projectId: string) {
  return json<PowerWorkspace>(await app.inject(`/api/projects/${projectId}/power`));
}
async function startAnalysis(app: Awaited<ReturnType<typeof fixture>>['app'], projectId: string, design: PowerDesign, scenarioId: string, engines: Array<'ngspice' | 'matlab'> = []) {
  const response = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/analyses`, payload: { baseDesignRevision: design.revision, scenarioId, engines, thresholdProfile: 'strict', requestId: randomUUID() } });
  assert.equal(response.statusCode, 202, response.body);
  const run = json<AnalysisRun>(response);
  await eventually(async () => (await app.inject(`/api/projects/${projectId}/power/analyses/${run.id}`)).json().status === 'completed');
  return json<AnalysisRun>(await app.inject(`/api/projects/${projectId}/power/analyses/${run.id}`));
}
async function eventually(fn: () => Promise<boolean>, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await fn())) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(resolve => setTimeout(resolve, 20)); }
}

async function setupAnalyzed(t: TestContext) {
  const { app, store, dataDir, power } = await fixture(t);
  const p = await project(app);
  const imported = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/import`, payload: { baseRevision: 0, template: 'analog-power-ic', snapshot: powerSnapshot(p.id) } });
  assert.equal(imported.statusCode, 201, imported.body);
  const initial = json<PowerDesign>(imported);
  const { profiles, scenario } = profilesFor(initial.graph);
  let graph = attachProfile(initial.graph, profiles);
  graph.supplyPaths = [
    { id: 'path-u1', fromRailId: graph.rails.find(rail => rail.net === 'VIN_12')!.id, toRailId: graph.rails.find(rail => rail.net === 'VOUT_5')!.id, resistanceOhm: 0.01, inductanceH: 10e-9, measurementPoint: null, locked: false },
    { id: 'path-u2', fromRailId: graph.rails.find(rail => rail.net === 'VOUT_5')!.id, toRailId: graph.rails.find(rail => rail.net === 'VOUT_3V3')!.id, resistanceOhm: 0.02, inductanceH: 5e-9, measurementPoint: null, locked: false },
    { id: 'path-u3', fromRailId: graph.rails.find(rail => rail.net === 'VOUT_3V3')!.id, toRailId: graph.rails.find(rail => rail.net === 'VOUT_3V3_SW')!.id, resistanceOhm: 0.02, inductanceH: 3e-9, measurementPoint: null, locked: false },
  ];
  const updated = await app.inject({ method: 'PUT', url: `/api/projects/${p.id}/power/graph`, payload: { baseDesignRevision: initial.revision, baseGraphHash: initial.graphHash, graph, requestId: randomUUID() } });
  assert.equal(updated.statusCode, 200, updated.body);
  let design = json<PowerDesign>(updated);
  const scenarios = await app.inject({ method: 'PUT', url: `/api/projects/${p.id}/power/scenarios`, payload: { baseDesignRevision: design.revision, profiles, scenarios: [scenario], requestId: randomUUID() } });
  assert.equal(scenarios.statusCode, 200, scenarios.body);
  design = json<PowerDesign>(scenarios);
  const analysisResponse = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/analyses`, payload: { baseDesignRevision: design.revision, scenarioId: scenario.id, engines: [], thresholdProfile: 'strict', requestId: randomUUID() } });
  assert.equal(analysisResponse.statusCode, 202, analysisResponse.body);
  const runId = json<AnalysisRun>(analysisResponse).id;
  await eventually(async () => (await app.inject(`/api/projects/${p.id}/power/analyses/${runId}`)).json().status === 'completed');
  const run = json<AnalysisRun>(await app.inject(`/api/projects/${p.id}/power/analyses/${runId}`));
  return { app, store, dataDir, power, projectId: p.id, design, profiles, scenario, analysisRun: run, baseRevision: design.revision };
}

test('JLCEDA 4.1.109+ 实际 components 对象 + pinInfoMap 可解析，旧数组形状仍兼容', () => {
  const actual = JSON.stringify({ version: '2.0.0', components: { gge41: { props: { Designator: 'U1' }, pinInfoMap: { '2': { name: 'VIN', number: '2', net: 'VIN_12' }, '8': { name: 'SW', number: '8', net: 'SW_5' }, '9': { name: 'NC', number: '9', net: '' } } } } });
  const parsed = parseJlcNetlist(actual);
  assert.equal(parsed.components.length, 1);
  assert.equal(parsed.pins.get('U1:2')?.net, 'VIN_12');
  assert.equal(parsed.pins.get('U1:8')?.name, 'SW');
  assert.equal(parsed.pins.get('U1:9')?.net, null);
  const legacy = JSON.stringify({ components: [{ designator: 'U2', pins: [{ number: '1', name: 'OUT', net: 'VOUT_3V3' }] }] });
  assert.equal(parseJlcNetlist(legacy).pins.get('U2:1')?.net, 'VOUT_3V3');
});

test('真实 EDA 形状导入保留负载、源器件和去耦语义，且不把 vinMin 当实际电压', async t => {
  const { app } = await fixture(t);
  const p = await project(app);
  const imported = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/import`, payload: { baseRevision: 0, template: 'analog-power-ic', snapshot: powerSnapshot(p.id) } });
  assert.equal(imported.statusCode, 201, imported.body);
  const design = json<PowerDesign>(imported);
  assert.equal(design.graph.loads.length, 3);
  const sourceRail = design.graph.rails.find(rail => rail.net === 'VIN_12')!;
  assert.equal(sourceRail.voltageTypicalV, 12);
  assert.equal(sourceRail.kind, 'source');
  assert.ok(design.graph.decoupling.some(cap => cap.refdes === 'C1' && cap.returnRailId));
  assert.ok(design.graph.decoupling.some(cap => cap.refdes === 'C2' && cap.returnRailId));
  assert.ok(!design.graph.decoupling.some(cap => cap.refdes === 'L1'));
  const u1 = design.graph.stages.find(stage => stage.refdes === 'U1')!;
  assert.equal(u1.inputRailId, sourceRail.id);
  assert.ok(design.graph.stages.find(stage => stage.refdes === 'U2')!.inputRailId);
  const pending = await workspace(app, p.id);
  assert.equal(pending.design?.id, design.id);
  assert.equal(pending.eda.status, 'unverified');
});

test('未识别但有连接的源器件 U99 不得从预算消失；删除未知行不能解除阻塞', async t => {
  const { app, store } = await fixture(t);
  const p = await project(app);
  const snapshot = powerSnapshot(p.id);
  const r4 = snapshot.components.find(component => component.refdes === 'R4')!;
  snapshot.components = snapshot.components.filter(component => component.refdes !== 'R4');
  snapshot.components.push({
    ...r4, hostId: 'page-main:UNKNOWN', rawPrimitiveId: 'UNKNOWN', refdes: 'U99', name: 'unknown device', mpn: null,
    kind: 'unknown', kindSource: 'unresolved', properties: {},
  });
  const imported = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/import`, payload: { baseRevision: 0, template: 'analog-power-ic', snapshot } });
  assert.equal(imported.statusCode, 201, imported.body);
  const design = json<PowerDesign>(imported);
  assert.ok(design.graph.unknowns.some(item => item.nodeId === 'page-main:UNKNOWN' && item.field === 'partKind'));
  const started = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/analyses`, payload: { baseDesignRevision: design.revision, scenarioId: null, engines: [], thresholdProfile: 'strict', requestId: randomUUID() } });
  const runId = json<AnalysisRun>(started).id;
  await eventually(async () => store.powerAnalysisById(runId).status === 'completed');
  const run = store.powerAnalysisById(runId);
  assert.notEqual(run.result!.status, 'pass');
  assert.equal(run.result!.domains.power.status, 'unknown');
  assert.ok(JSON.stringify(run.result).includes('U99'));
  const fiveBudget = run.result!.railBudgets.find(rail => rail.name === 'VOUT_5')!;
  assert.equal(fiveBudget.status, 'unknown');
  assert.ok(fiveBudget.lowerBoundOnly);
  assert.ok(fiveBudget.unknownLoads > 0);
  const sourceBudget = run.result!.railBudgets.find(rail => rail.name === 'VIN_12')!;
  assert.equal(sourceBudget.status, 'unknown');
  assert.ok(sourceBudget.lowerBoundOnly);
  assert.ok(sourceBudget.unknownLoads > 0);
  assert.ok(run.result!.nodes.some(node => node.id === `budget:${fiveBudget.railId}` && node.status === 'unknown'));
  assert.ok(run.result!.nodes.some(node => node.id === `budget:${sourceBudget.railId}` && node.status === 'unknown'));
  assert.ok(run.result!.nodes.some(node => node.id === 'regulator:stage:U1' && node.status === 'unknown'));
  assert.ok(run.result!.nodes.some(node => node.id.startsWith('inductor-peak') && node.status === 'unknown'));
  assert.ok(run.result!.blockingUnknowns.some(item => item.includes('U99')));
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const opt = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/optimizations`, payload: {
    baseDesignRevision: design.revision, baselineAnalysisId: runId,
    constraints: { unlockedCapacitorIds: [cap.id], candidateCapacitors: [{
      id: 'u99-candidate', capacitorId: cap.id, mpn: 'SYNTH-CAP', capacitanceF: 150e-6, esrOhm: 0.002, eslH: 8e-10,
      ratedVoltageV: 10, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: '合成条件', evidence: '回归',
    }], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, requireStableBeforeApply: false }, requestId: randomUUID(),
  } });
  assert.equal(opt.statusCode, 200, opt.body);
  const proposals = json<OptimizationRun>(opt).proposals;
  assert.ok(proposals.length > 0);
  assert.notEqual(proposals[0].status, 'applicable');
  const apply = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/apply`, payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: proposals[0].id, requestId: randomUUID(), allowEdaWrite: false } });
  assert.equal(apply.statusCode, 409);

  const tampered = structuredClone(design.graph);
  tampered.unknowns = tampered.unknowns.filter(item => item.nodeId !== 'page-main:UNKNOWN');
  const tamperResponse = await app.inject({ method: 'PUT', url: `/api/projects/${p.id}/power/graph`, payload: { baseDesignRevision: design.revision, baseGraphHash: design.graphHash, graph: tampered, requestId: randomUUID() } });
  assert.equal(tamperResponse.statusCode, 409);
  assert.match(tamperResponse.json().error.message, /不能通过删除未知行|未知项/);

  // 只改 kind 而不重建 load/stage 关系仍必须保持 U99 未知影响，不得变成完成。
  const reclassified = structuredClone(design.graph);
  const part = reclassified.parts.find(item => item.refdes === 'U99')!;
  part.kind = 'load';
  part.kindSource = 'user_edit';
  for (const pin of part.pins) { pin.role = pin.net === 'GND' ? 'gnd' : 'input'; pin.roleSource = 'user_edit'; }
  reclassified.unknowns = [];
  const saved = await app.inject({ method: 'PUT', url: `/api/projects/${p.id}/power/graph`, payload: { baseDesignRevision: design.revision, baseGraphHash: design.graphHash, graph: reclassified, requestId: randomUUID() } });
  assert.equal(saved.statusCode, 200, saved.body);
  const savedDesign = json<PowerDesign>(saved);
  const next = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/analyses`, payload: { baseDesignRevision: savedDesign.revision, scenarioId: null, engines: [], thresholdProfile: 'strict', requestId: randomUUID() } });
  const nextId = json<AnalysisRun>(next).id;
  await eventually(async () => store.powerAnalysisById(nextId).status === 'completed');
  const nextResult = store.powerAnalysisById(nextId).result!;
  assert.equal(nextResult.domains.power.status, 'unknown');
  assert.ok(JSON.stringify(nextResult).includes('U99'));
});

test('多级 Buck/LDO/负载开关预算按功率上游传播，跌落超限可被实测物料候选改善', async t => {
  const { app, projectId, design, analysisRun } = await setupAnalyzed(t);
  const result = analysisRun.result!;
  assert.equal(result.verified, false);
  assert.equal(result.verificationLevel, 'analytical_estimate');
  const source = result.railBudgets.find(rail => rail.name === 'VIN_12')!;
  assert.ok(Math.abs((source.knownCurrentA ?? 0) - 0.47154) < 2e-4, JSON.stringify(source));
  const five = result.railBudgets.find(rail => rail.name === 'VOUT_5')!;
  assert.ok(Math.abs((five.knownCurrentA ?? 0) - 1.00052) < 2e-5, JSON.stringify(five));
  const ldo = result.railBudgets.find(rail => rail.name === 'VOUT_3V3')!;
  assert.ok(Math.abs((ldo.knownCurrentA ?? 0) - 0.80002) < 2e-5, JSON.stringify(ldo));
  const droop = result.waveformMetrics.find(metric => metric.metric === 'droop' && metric.railId === design.graph.rails.find(rail => rail.net === 'VOUT_3V3')!.id);
  assert.ok(droop && droop.value! > 0.1, JSON.stringify(droop));
  assert.equal(droop!.status, 'fail');
  assert.ok(result.domains.inductors.status === 'pass');
  assert.ok(result.domains.loop.status === 'unknown');
  assert.ok(result.domains.thermal.status === 'unknown');
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const candidate = (capacitanceF: number, id: string) => ({
    id, capacitorId: cap.id, mpn: id === 'c100' ? 'GRM31CR61A107KA12L' : 'GRM32ER61A108KA12L',
    capacitanceF, esrOhm: 0.002, eslH: 8e-10, ratedVoltageV: 10, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20,
    conditions: '10V X5R，25°C 偏压降额 20%', evidence: '验收夹具的明确候选物料；不是自动选型结果',
  });
  const opt = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/optimizations`, payload: {
    baseDesignRevision: design.revision, baselineAnalysisId: analysisRun.id,
    constraints: { unlockedCapacitorIds: [cap.id, cap.partId], candidateCapacitors: [candidate(150e-6, 'c100'), candidate(1000e-6, 'c1000')], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, requireStableBeforeApply: false },
    requestId: randomUUID(),
  } });
  assert.equal(opt.statusCode, 200, opt.body);
  const optimization = json<OptimizationRun>(opt);
  assert.ok(optimization.proposals.length <= 3);
  const good = optimization.proposals.find(item => item.edits[0]?.candidateData?.capacitanceF === 150e-6);
  const bad = optimization.proposals.find(item => item.edits[0]?.candidateData?.capacitanceF === 1000e-6);
  assert.ok(good, JSON.stringify(optimization.proposals.map(item => [item.status, item.edits[0]?.candidateData?.capacitanceF, item.rejectionReasons])));
  assert.equal(good!.status, 'applicable', JSON.stringify(good));
  assert.equal(good!.verifiedOptimization, false);
  assert.ok(bad);
  assert.equal(bad!.status, 'rejected');
  assert.ok(bad!.hardLimitViolations.some(reason => reason.includes('startup')), JSON.stringify(bad));
  assert.ok((good!.improvement.worstDroopAfterV ?? 99) < (good!.improvement.worstDroopBeforeV ?? 0));

  const apply = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/apply`, payload: {
    baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash,
    proposalId: good!.id, requestId: randomUUID(), allowEdaWrite: false,
  } });
  assert.equal(apply.statusCode, 201, apply.body);
  const applied = json<{ design: PowerDesign; change: { edaWrite: string; status: string }; analysis: AnalysisRun['result'] }>(apply);
  assert.equal(applied.design.graph.decoupling.find(item => item.refdes === 'C2')!.nominalF, 150e-6);
  assert.equal(applied.design.graph.parts.find(item => item.refdes === 'C2')!.mpn, 'GRM31CR61A107KA12L');
  assert.equal(applied.change.status, 'applied');
  assert.equal(applied.change.edaWrite, 'not_requested');
  assert.equal(applied.analysis!.verified, false);
  assert.equal(applied.analysis!.baseline.designId, applied.design.id);
  assert.equal(applied.analysis!.baseline.graphHash, applied.design.graphHash);
  assert.equal(applied.analysis!.evaluatedGraphHash, applied.design.graphHash);

  const staleApply = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/apply`, payload: {
    baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash,
    proposalId: good!.id, requestId: randomUUID(), allowEdaWrite: false,
  } });
  assert.equal(staleApply.statusCode, 409);
  const after = json<PowerWorkspace>(await app.inject(`/api/projects/${projectId}/power`));
  assert.equal(after.design!.graph.decoupling.find(item => item.refdes === 'C2')!.nominalF, 150e-6);
});

test('有限斜率测量斜坡按真实幅度计算，同时分支在上游按功率相加而不是取最大', async t => {
  const { design } = await setupAnalyzed(t);
  const rail3 = design.graph.rails.find(rail => rail.net === 'VOUT_3V3')!;
  const load3 = design.graph.loads.find(load => load.railId === rail3.id)!;
  const rail5 = design.graph.rails.find(rail => rail.net === 'VOUT_5')!;
  const load5 = design.graph.loads.find(load => load.railId === rail5.id)!;
  const now = new Date().toISOString();
  const measured = {
    id: randomUUID(), name: '10us 0→1A 斜坡', railId: rail3.id, loadId: load3.id, kind: 'measured_samples' as const,
    states: [], pulses: [], samples: Array.from({ length: 11 }, (_, index) => ({
      timeS: index * 1e-6, currentA: index / 10, powerW: null, value: null, unit: null,
      source: { kind: 'measurement' as const, name: '验收合成斜坡', testPoint: 'C1', bandwidthHz: 20e6, probe: '合成' },
    })), origin: 'measurement_import' as const, holdPolicy: 'last' as const, sourceNote: '合成测试，不是实测', createdAt: now, updatedAt: now,
  };
  const pulse5 = {
    id: randomUUID(), name: '5V 独立 1A 脉冲', railId: rail5.id, loadId: load5.id, kind: 'pulses' as const,
    states: [], samples: [], pulses: [{ id: 'p5', startS: 0.0001, endS: 0.0002, startCurrentA: 0, endCurrentA: 1, slewAps: 1e6, triggerProfileId: null, note: '合成' }],
    origin: 'user' as const, holdPolicy: 'last' as const, sourceNote: '', createdAt: now, updatedAt: now,
  };
  const scenario = {
    id: randomUUID(), name: '同时分支', mode: 'simultaneous' as const,
    bindings: [
      { profileId: measured.id, railId: rail3.id, startOffsetS: 0, durationS: 0.001, enabled: true },
      { profileId: pulse5.id, railId: rail5.id, startOffsetS: 0, durationS: 0.001, enabled: true },
    ], triggers: [], durationS: 0.001,
    environment: { ambientC: 25, inputVoltageV: 12, airflow: 'still' as const, testPointNote: '' },
    thresholds: { measurementBandwidthHz: 20e6, measurementWindowStartS: 0, measurementWindowEndS: 1e-5, measurementPoint: 'C1' },
    source: 'test' as const, createdAt: now, updatedAt: now,
  };
  const steps = scenarioRailSteps(scenario, [measured, pulse5], design.graph);
  const step3 = steps.get(rail3.id)!;
  assert.ok(step3.maxStepA > 0.99 && step3.maxStepA <= 1.0001, JSON.stringify(step3));
  const sourceRail = design.graph.rails.find(rail => rail.net === 'VIN_12')!;
  const sourceStep = steps.get(sourceRail.id)!;
  // 5V 支路 1A 与经 LDO 的 3V3 支路 1A 在 5V 汇总为 2A；12V 输入下约 5*2/0.9/12 = 0.926A。
  assert.ok(sourceStep.maxStepA > 0.85 && sourceStep.maxStepA < 1.0, JSON.stringify(sourceStep));
  const lowVoltage = { ...scenario, id: randomUUID(), environment: { ...scenario.environment, inputVoltageV: 10 } };
  const lowStep = scenarioRailSteps(lowVoltage, [measured, pulse5], design.graph).get(sourceRail.id)!;
  assert.ok(lowStep.maxStepA > sourceStep.maxStepA * 1.15, JSON.stringify(lowStep));
  const disabled = { ...scenario, id: randomUUID(), bindings: scenario.bindings.map((binding, index) => ({ ...binding, enabled: index === 0 })) };
  const disabledSteps = scenarioRailSteps(disabled, [measured, pulse5], design.graph);
  assert.ok(disabledSteps.get(sourceRail.id)!.maxStepA < sourceStep.maxStepA * 0.7, JSON.stringify(disabledSteps.get(sourceRail.id)));
});

test('上电序列环路和错误 PGOOD→EN 方向给出精确节点诊断', async t => {
  const { app, projectId, design, scenario } = await setupAnalyzed(t);
  const cyclic = { ...sequenceFor(design.graph, 'cycle') };
  const saved = await app.inject({ method: 'PUT', url: `/api/projects/${projectId}/power/sequence`, payload: { baseDesignRevision: design.revision, baseSequenceHash: design.sequenceHash, sequence: cyclic, requestId: randomUUID() } });
  assert.equal(saved.statusCode, 200, saved.body);
  const next = json<PowerDesign>(saved);
  const run = await startAnalysis(app, projectId, next, scenario.id);
  assert.equal(run.result!.domains.sequence.status, 'fail');
  assert.ok(run.result!.blockingUnknowns.some(item => item.includes('上电序列存在不可能环路') && item.includes('U1') && item.includes('U2')), JSON.stringify(run.result!.blockingUnknowns));

  const reversed = { ...sequenceFor(next.graph, 'ordering') };
  const savedReversed = await app.inject({ method: 'PUT', url: `/api/projects/${projectId}/power/sequence`, payload: { baseDesignRevision: next.revision, baseSequenceHash: next.sequenceHash, sequence: reversed, requestId: randomUUID() } });
  assert.equal(savedReversed.statusCode, 200, savedReversed.body);
  const rev = json<PowerDesign>(savedReversed);
  const reversedRun = await startAnalysis(app, projectId, rev, scenario.id);
  assert.equal(reversedRun.result!.domains.sequence.status, 'fail');
  assert.ok(reversedRun.result!.blockingUnknowns.some(item => item.includes('U1') && item.includes('U2')), JSON.stringify(reversedRun.result!.blockingUnknowns));
});

test('环路裕度、电感饱和/RMS 热与条件结温分别给出独立失败证据', async t => {
  const { app, projectId, design, scenario } = await setupAnalyzed(t);
  const graph = structuredClone(design.graph);
  const u1 = graph.stages.find(stage => stage.refdes === 'U1')!;
  u1.loopResponse = { points: [
    { frequencyHz: 100, gainDb: 20, phaseDeg: -90 },
    { frequencyHz: 1000, gainDb: 0, phaseDeg: -150 },
    { frequencyHz: 2000, gainDb: -4, phaseDeg: -184 },
  ], source: 'imported', reference: '验收导入的环路频响（非负载阶跃推导）', conditions: '25°C，标称输入', applicableToStage: true };
  const inductor = graph.parts.find(part => part.refdes === 'L1')!;
  inductor.model.saturationCurrentA = 1.0;
  inductor.model.rmsCurrentA = 1.0;
  const u2 = graph.stages.find(stage => stage.refdes === 'U2')!;
  u2.model.powerLossW = 3;
  u2.model.thetaJaCPerW = 50;
  u2.constraints.maxJunctionC = 100;
  const saved = await app.inject({ method: 'PUT', url: `/api/projects/${projectId}/power/graph`, payload: { baseDesignRevision: design.revision, baseGraphHash: design.graphHash, graph, requestId: randomUUID() } });
  assert.equal(saved.statusCode, 200, saved.body);
  const next = json<PowerDesign>(saved);
  const run = await startAnalysis(app, projectId, next, scenario.id);
  const result = run.result!;
  assert.equal(result.domains.loop.status, 'fail');
  assert.equal(result.domains.inductors.status, 'fail');
  assert.equal(result.domains.thermal.status, 'fail');
  assert.ok(result.engineRuns.length === 0);
  assert.ok(result.nodes.some(node => node.kind === 'loop' && node.status === 'fail' && node.metric.includes('相位')));
  assert.ok(result.nodes.some(node => node.id.includes('inductor-peak') && node.status === 'fail'));
  assert.ok(result.nodes.some(node => node.id.includes('inductor-rms') && node.status === 'fail'));
  assert.ok(result.nodes.some(node => node.kind === 'thermal' && node.status === 'fail' && node.measuredOrEstimated === 175));
  assert.equal(result.verified, false);
});

test('CSV 缺失单元格/单位错误拒绝，毫秒和毫伏规范化且保留原始轨迹；不同修订同条件可比', async t => {
  const { app, projectId, design, scenario, analysisRun } = await setupAnalyzed(t);
  const conditions = {
    testPoint: 'C1 焊盘', probe: '20MHz 差分探头', bandwidthHz: 20e6, voltageRangeV: 1, currentRangeA: 2,
    ambientC: 25, loadDescription: '传感器 0.2→0.7A 阶跃', environment: '屏蔽盒，静止空气', timeAlignmentS: 0,
    designRevision: design.revision, scenarioHash: analysisRun.scenarioHash, inputVoltageV: 12, notes: '验收合成 CSV，不是实测',
  };
  const csv = 'time_ms,vout_mV,iout_A\n0,5000,0.2\n0.05,4980,0.5\n0.1,4950,0.7\n';
  const imported = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/measurements`, payload: { fileName: 'step.csv', csvText: csv, conditions } });
  assert.equal(imported.statusCode, 201, imported.body);
  const record = json<MeasurementRecord>(imported);
  assert.equal(record.axis, 'time');
  assert.equal(record.columns.find(column => column.name === 'time')!.unit, 's');
  assert.equal(record.columns.find(column => column.name === 'vout')!.rawUnit, 'mV');
  const vout = record.series.find(series => series.column === 'vout')!;
  assert.equal(vout.unit, 'V');
  assert.equal(vout.min, 4.95);
  assert.equal(vout.values[1], 4.98);
  assert.equal(record.rawCsvText, csv);
  assert.equal(record.comparison.match, 'no_baseline');

  const empty = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/measurements`, payload: { fileName: 'bad.csv', csvText: 'time_s,vout_V\n0,\n0.1,5\n', conditions: { ...conditions, designRevision: design.revision } } });
  assert.equal(empty.statusCode, 400);
  assert.match(empty.json().error.message, /为空|有限数值/);
  const badUnit = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/measurements`, payload: { fileName: 'bad-unit.csv', csvText: 'time_s,vout_furlong\n0,5\n0.1,5\n', conditions } });
  assert.equal(badUnit.statusCode, 400);

  // 第二个测量同测试点但条件不同，只能并排显示，不能算改善。
  const mismatch = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/measurements`, payload: { fileName: 'step2.csv', csvText: csv, conditions: { ...conditions, ambientC: 40 } } });
  assert.equal(mismatch.statusCode, 201);
  assert.equal(json<MeasurementRecord>(mismatch).comparison.match, 'mismatch');
  assert.equal(json<MeasurementRecord>(mismatch).comparison.sideBySideOnly, true);
});

test('契约拒绝重复 ID 与矛盾限值，接受 0A 待机和阶段未知项', async t => {
  const { app, projectId, design } = await setupAnalyzed(t);
  const base = design.graph;
  const duplicateParts = structuredClone(base);
  duplicateParts.parts.push(structuredClone(duplicateParts.parts[0]));
  assert.equal(PowerGraphSchema.safeParse(duplicateParts).success, false);
  const duplicateRails = structuredClone(base);
  duplicateRails.rails.push(structuredClone(duplicateRails.rails[0]));
  assert.equal(PowerGraphSchema.safeParse(duplicateRails).success, false);
  const zero = structuredClone(base);
  const load = zero.loads.find(item => item.id === 'load:R2')!;
  load.currentA = 0;
  load.powerW = null;
  load.unknownReason = null;
  assert.equal(PowerGraphSchema.safeParse(zero).success, true);
  const contradictory = structuredClone(base);
  contradictory.stages[0].constraints.voutMinV = 5;
  contradictory.stages[0].constraints.voutMaxV = 3;
  assert.equal(PowerGraphSchema.safeParse(contradictory).success, false);
  const badModel = structuredClone(base);
  badModel.stages[0].model.vinMinV = 20;
  badModel.stages[0].model.vinMaxV = 10;
  assert.equal(PowerGraphSchema.safeParse(badModel).success, false);
  const stageUnknown = structuredClone(base);
  stageUnknown.unknowns.push({ id: 'unknown:stage-test', nodeId: stageUnknown.stages[0].id, field: 'test', reason: '阶段节点未知项测试', blocking: false, source: 'user_edit' });
  assert.equal(PowerGraphSchema.safeParse(stageUnknown).success, true);
  assert.ok(projectId);
  assert.ok(app);
});

test('拒绝候选应用不改变当前设计；成功应用后可撤回，手工修改后拒绝覆盖', async t => {
  const { app, projectId, design, analysisRun } = await setupAnalyzed(t);
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const candidate = (capacitanceF: number, mpn: string) => ({
    id: mpn, capacitorId: cap.id, mpn, capacitanceF, esrOhm: 0.002, eslH: 8e-10, ratedVoltageV: 10,
    tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: '10V X5R，明确物料条件', evidence: '验收夹具',
  });
  const opt = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/optimizations`, payload: {
    baseDesignRevision: design.revision, baselineAnalysisId: analysisRun.id,
    constraints: { unlockedCapacitorIds: [cap.id], candidateCapacitors: [candidate(150e-6, 'OK-CAP'), candidate(1000e-6, 'TOO-BIG')], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, requireStableBeforeApply: false }, requestId: randomUUID(),
  } });
  assert.equal(opt.statusCode, 200, opt.body);
  const optimization = json<OptimizationRun>(opt);
  const good = optimization.proposals.find(item => item.status === 'applicable')!;
  const bad = optimization.proposals.find(item => item.status === 'rejected')!;
  assert.ok(good && bad);
  const rejectedApply = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/apply`, payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: bad.id, requestId: randomUUID(), allowEdaWrite: false } });
  assert.equal(rejectedApply.statusCode, 409);
  assert.equal(json<PowerWorkspace>(await app.inject(`/api/projects/${projectId}/power`)).design!.id, design.id);

  const apply = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/apply`, payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: good.id, requestId: randomUUID(), allowEdaWrite: false } });
  assert.equal(apply.statusCode, 201, apply.body);
  const applied = json<{ design: PowerDesign; change: { id: string } }>(apply);
  const conditions = {
    testPoint: 'C1 焊盘', probe: '20MHz 差分探头', bandwidthHz: 20e6, voltageRangeV: 1, currentRangeA: 2,
    ambientC: 25, loadDescription: '传感器 0.2→0.7A 阶跃', environment: '屏蔽盒，静止空气', timeAlignmentS: 0,
    designRevision: design.revision, scenarioHash: analysisRun.scenarioHash, inputVoltageV: 12, notes: '验收合成 CSV',
  };
  const csv = 'time_ms,vout_mV\n0,5000\n0.05,4980\n0.1,4950\n';
  const beforeMeasurement = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/measurements`, payload: { fileName: 'base.csv', csvText: csv, conditions } });
  assert.equal(beforeMeasurement.statusCode, 201, beforeMeasurement.body);
  const afterMeasurement = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/measurements`, payload: { fileName: 'candidate.csv', csvText: 'time_ms,vout_mV\n0,5010\n0.05,4990\n0.1,4960\n', conditions: { ...conditions, designRevision: applied.design.revision } } });
  assert.equal(afterMeasurement.statusCode, 201, afterMeasurement.body);
  const matched = json<MeasurementRecord>(afterMeasurement);
  assert.equal(matched.comparison.match, 'matched');
  assert.ok((matched.comparison.absolute['vout.min'] ?? 0) > 0);
  assert.equal(matched.conditions.designRevision, applied.design.revision);
  const zeroBaseCsv = 'time_s,vout_V\n0,0\n0.01,0\n';
  const zeroFirst = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/measurements`, payload: { fileName: 'zero.csv', csvText: zeroBaseCsv, conditions: { ...conditions, designRevision: applied.design.revision, testPoint: 'C2 焊盘' } } });
  assert.equal(zeroFirst.statusCode, 201, zeroFirst.body);
  const zeroSecond = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/measurements`, payload: { fileName: 'zero2.csv', csvText: 'time_s,vout_V\n0,1\n0.01,1\n', conditions: { ...conditions, designRevision: applied.design.revision, testPoint: 'C2 焊盘' } } });
  assert.equal(zeroSecond.statusCode, 201, zeroSecond.body);
  assert.equal(json<MeasurementRecord>(zeroSecond).comparison.zeroBaseline, true);
  const undo = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/undo`, payload: { baseDesignRevision: applied.design.revision, expectedAfterGraphHash: applied.design.graphHash, requestId: randomUUID() } });
  assert.equal(undo.statusCode, 200, undo.body);
  const undone = json<{ design: PowerDesign }>(undo);
  assert.equal(undone.design.graph.decoupling.find(item => item.refdes === 'C2')!.nominalF, cap.nominalF);

  // 旧设计副本的 proposal 不能重放到撤回后的新副本；必须重新分析/优化。
  const reapply = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/apply`, payload: { baseDesignRevision: undone.design.revision, baseDesignId: undone.design.id, baseGraphHash: undone.design.graphHash, proposalId: good.id, requestId: randomUUID(), allowEdaWrite: false } });
  assert.equal(reapply.statusCode, 409);

  const newAnalysis = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/analyses`, payload: { baseDesignRevision: undone.design.revision, scenarioId: analysisRun.scenarioId, engines: [], thresholdProfile: 'strict', requestId: randomUUID() } });
  assert.equal(newAnalysis.statusCode, 202, newAnalysis.body);
  const newAnalysisId = json<AnalysisRun>(newAnalysis).id;
  await eventually(async () => (await app.inject(`/api/projects/${projectId}/power/analyses/${newAnalysisId}`)).json().status === 'completed');
  const newOpt = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/optimizations`, payload: {
    baseDesignRevision: undone.design.revision, baselineAnalysisId: newAnalysisId,
    constraints: { unlockedCapacitorIds: [cap.id], candidateCapacitors: [candidate(150e-6, 'c100')], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, maxDurationMs: 120000, requireStableBeforeApply: false }, requestId: randomUUID(),
  } });
  const newRun = json<OptimizationRun>(newOpt);
  const newProposal = newRun.proposals.find(item => item.status === 'applicable');
  assert.ok(newProposal, JSON.stringify(newRun));
  const reapply2 = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/apply`, payload: { baseDesignRevision: undone.design.revision, baseDesignId: undone.design.id, baseGraphHash: undone.design.graphHash, proposalId: newProposal!.id, requestId: randomUUID(), allowEdaWrite: false } });
  assert.equal(reapply2.statusCode, 201, reapply2.body);
  const reapplied = json<{ design: PowerDesign }>(reapply2);
  const manual = structuredClone(reapplied.design.graph);
  manual.notes.push('用户手工编辑，不得被撤回覆盖');
  const manualSave = await app.inject({ method: 'PUT', url: `/api/projects/${projectId}/power/graph`, payload: { baseDesignRevision: reapplied.design.revision, baseGraphHash: reapplied.design.graphHash, graph: manual, requestId: randomUUID() } });
  assert.equal(manualSave.statusCode, 200, manualSave.body);
  const manualDesign = json<PowerDesign>(manualSave);
  const conflict = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/undo`, payload: { baseDesignRevision: manualDesign.revision, expectedAfterGraphHash: reapplied.design.graphHash, requestId: randomUUID() } });
  assert.equal(conflict.statusCode, 409);
  const still = json<PowerWorkspace>(await app.inject(`/api/projects/${projectId}/power`));
  assert.equal(still.design!.id, manualDesign.id);
  assert.ok(still.design!.graph.notes.includes('用户手工编辑，不得被撤回覆盖'));
});

test('仅修改上电序列后旧候选不能应用（完整冻结身份校验）', async t => {
  const { app, projectId, design, analysisRun } = await setupAnalyzed(t);
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const opt = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/optimizations`, payload: {
    baseDesignRevision: design.revision, baselineAnalysisId: analysisRun.id,
    constraints: { unlockedCapacitorIds: [cap.id], candidateCapacitors: [{ id: 'seq-cap', capacitorId: cap.id, mpn: 'SYNTH-SEQ', capacitanceF: 150e-6, esrOhm: 0.002, eslH: 8e-10, ratedVoltageV: 10, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: 'seq test', evidence: 'seq test' }], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, maxDurationMs: 120000, requireStableBeforeApply: false }, requestId: randomUUID(),
  } });
  const proposal = json<OptimizationRun>(opt).proposals[0];
  assert.ok(proposal);
  const sequence = structuredClone(design.sequence);
  const nodes = sequence.nodes;
  if (nodes.length >= 2) sequence.requirements.push({ id: 'seq-only-change', upstreamNodeId: nodes[0].id, downstreamNodeId: nodes[1].id, relation: 'delay', minDelayMs: 1, maxDelayMs: 2, locked: false, evidence: 'sequence-only test edit' });
  const saved = await app.inject({ method: 'PUT', url: `/api/projects/${projectId}/power/sequence`, payload: { baseDesignRevision: design.revision, baseSequenceHash: design.sequenceHash, sequence, requestId: randomUUID() } });
  assert.equal(saved.statusCode, 200, saved.body);
  const changed = json<PowerDesign>(saved);
  assert.equal(changed.graphHash, design.graphHash);
  const apply = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/apply`, payload: { baseDesignRevision: changed.revision, baseDesignId: changed.id, baseGraphHash: changed.graphHash, proposalId: proposal.id, requestId: randomUUID(), allowEdaWrite: false } });
  assert.equal(apply.statusCode, 409, apply.body);
});

test('未配置 MATLAB_PATH 时返回 explicit unsupported，不启动替代 solver 或标 verified', async t => {
  const prevMatlab = process.env.MATLAB_PATH;
  delete process.env.MATLAB_PATH;
  t.after(() => { if (prevMatlab !== undefined) process.env.MATLAB_PATH = prevMatlab; else delete process.env.MATLAB_PATH; });
  const { app, projectId, design, scenario } = await setupAnalyzed(t);
  const started = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/analyses`, payload: {
    baseDesignRevision: design.revision, scenarioId: scenario.id, engines: [], thresholdProfile: 'strict',
    closedLoop: { engine: 'matlab', mode: 'analog', template: integrationClosedLoopTemplate(design.graph), limits: integrationLimits(design.graph), templateName: 'matlab unsupported' },
    requestId: randomUUID(),
  } });
  assert.equal(started.statusCode, 202, started.body);
  const id = json<AnalysisRun>(started).id;
  await eventually(async () => (await app.inject(`/api/projects/${projectId}/power/analyses/${id}`)).json().status === 'completed');
  const run = json<AnalysisRun>(await app.inject(`/api/projects/${projectId}/power/analyses/${id}`));
  assert.equal(run.closedLoop?.status, 'unsupported');
  assert.equal(run.closedLoop?.engine, 'matlab');
  assert.equal(run.result?.verified, false);
  assert.ok((run.closedLoop?.artifacts.length ?? 0) === 0);
});

test('要求稳定性证据时，环路未知的候选只能未验证且应用路由拒绝', async t => {
  const { app, projectId, design, analysisRun } = await setupAnalyzed(t);
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const opt = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/optimizations`, payload: {
    baseDesignRevision: design.revision, baselineAnalysisId: analysisRun.id,
    constraints: { unlockedCapacitorIds: [cap.id], candidateCapacitors: [{
      id: 'stable-policy', capacitorId: cap.id, mpn: 'SYNTH-CAP-STABLE', capacitanceF: 150e-6, esrOhm: 0.002, eslH: 8e-10,
      ratedVoltageV: 10, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: '合成条件', evidence: '回归测试',
    }], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, requireStableBeforeApply: true }, requestId: randomUUID(),
  } });
  assert.equal(opt.statusCode, 200, opt.body);
  const run = json<OptimizationRun>(opt);
  assert.equal(run.proposals[0].status, 'unverified');
  assert.equal(run.proposals[0].verifiedOptimization, false);
  const apply = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/apply`, payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: run.proposals[0].id, requestId: randomUUID(), allowEdaWrite: false } });
  assert.equal(apply.statusCode, 409);
  assert.match(apply.json().error.message, /稳定性/);
});

test('关闭时有活动引擎任务：abort、等待完成态写入并保留 cancelled 状态', async t => {
  const { app, store, projectId, design, scenario, power } = await setupAnalyzed(t);
  const startedAt = new Date().toISOString();
  power.engines.run = async (kind, context) => new Promise(resolve => {
    const finish = () => resolve({
      id: randomUUID(), engine: kind, template: context.template, status: 'cancelled', available: true,
      fidelity: '测试用可控活动任务', version: 'test', artifactNames: [], metrics: {}, error: 'aborted',
      startedAt, finishedAt: new Date().toISOString(),
    });
    if (context.signal.aborted) finish(); else context.signal.addEventListener('abort', finish, { once: true });
  });
  const response = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/analyses`, payload: { baseDesignRevision: design.revision, scenarioId: scenario.id, engines: ['matlab'], thresholdProfile: 'strict', requestId: randomUUID() } });
  assert.equal(response.statusCode, 202, response.body);
  const runId = json<AnalysisRun>(response).id;
  await eventually(async () => store.powerAnalysisById(runId).status === 'running');
  await power.close();
  const run = store.powerAnalysisById(runId);
  assert.equal(run.status, 'cancelled');
  assert.equal(run.recoveryRequired, false);
});

test('分析请求并发幂等、同 requestId 不同载荷冲突，需求修订变化拒绝启动', async t => {
  const { app, store, projectId, design, scenario } = await setupAnalyzed(t);
  const requestId = randomUUID();
  const payload = { baseDesignRevision: design.revision, scenarioId: scenario.id, engines: [], thresholdProfile: 'strict', requestId };
  const first = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/analyses`, payload });
  const second = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/analyses`, payload });
  assert.equal(first.statusCode, 202, first.body);
  assert.equal(second.statusCode, 202, second.body);
  assert.equal(json<AnalysisRun>(first).id, json<AnalysisRun>(second).id);
  const conflict = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/analyses`, payload: { ...payload, scenarioId: null } });
  assert.equal(conflict.statusCode, 409);
  assert.match(conflict.json().error.message, /requestId/);
  setRequirement(store, projectId, '需求已变化，必须重新建立电源设计');
  const stale = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/analyses`, payload: { ...payload, requestId: randomUUID() } });
  assert.equal(stale.statusCode, 409);
  assert.match(stale.json().error.message, /需求修订/);
});

test('重启将中断的闭环优化标为 interrupted，并保留已持久化候选与 raw 基线', async t => {
  const { app, store, dataDir, projectId, design, analysisRun } = await setupAnalyzed(t);
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const opt = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/power/optimizations`, payload: { baseDesignRevision: design.revision, baselineAnalysisId: analysisRun.id, constraints: { unlockedCapacitorIds: [cap.id], candidateCapacitors: [{ id: 'restart-cap', capacitorId: cap.id, mpn: 'SYNTH-RESTART', capacitanceF: 150e-6, esrOhm: 0.002, eslH: 8e-10, ratedVoltageV: 10, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: 'restart', evidence: 'restart' }], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, maxDurationMs: 120000, requireStableBeforeApply: false }, requestId: randomUUID() } });
  const run = json<OptimizationRun>(opt);
  const persisted = { ...run, status: 'running' as const, proposals: run.proposals };
  store.saveOptimization(persisted);
  await app.close();
  const second = await createApp({ dataDir, settings: defaults, edaProbe, modelTimeoutMs: 1000 });
  try {
    const recovered = second.store.optimization(projectId, run.id);
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.recoveryRequired, true);
    assert.equal(recovered.proposals.length, persisted.proposals.length);
  } finally { await second.app.close(); }
  t.after(() => rm(dataDir, { recursive: true, force: true }));
});

test('重启不把中断的电源分析标成完成，工作区可重新读取 request', async t => {
  const { app, store, dataDir, projectId, design, scenario } = await setupAnalyzed(t);
  const interrupted = {
    id: randomUUID(), projectId, designId: design.id, scenarioId: scenario.id, scenarioHash: 'a'.repeat(64), status: 'running' as const,
    request: { baseDesignRevision: design.revision, scenarioId: scenario.id, engines: [], thresholdProfile: 'strict', requestId: randomUUID() },
    result: null, closedLoop: null, closedLoopConfig: null, error: null, recoveryRequired: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  store.createPowerAnalysis(interrupted);
  await app.close();
  const second = await createApp({ dataDir, settings: defaults, edaProbe, modelTimeoutMs: 1000 });
  try {
    const ws = json<PowerWorkspace>(await second.app.inject(`/api/projects/${projectId}/power`));
    const run = ws.analyses.find(item => item.id === interrupted.id)!;
    assert.equal(run.status, 'interrupted');
    assert.equal(run.recoveryRequired, true);
    assert.equal(run.result, null);
  } finally { await second.app.close(); }
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  // setup fixture's own t.after also removes it idempotently.
});

test('锁定值不能与解锁同请求修改，重复/跨工程和未知节点契约拒绝', async t => {
  const { app, projectId, design } = await setupAnalyzed(t);
  const graph = structuredClone(design.graph);
  const cap = graph.decoupling.find(item => item.refdes === 'C1')!;
  cap.unlocked = true;
  cap.locked = false;
  cap.nominalF = 47e-6;
  const rejected = await app.inject({ method: 'PUT', url: `/api/projects/${projectId}/power/graph`, payload: { baseDesignRevision: design.revision, baseGraphHash: design.graphHash, graph, requestId: randomUUID() } });
  assert.equal(rejected.statusCode, 409, rejected.body);
  assert.match(rejected.json().error.message, /锁定/);
  const eslOnly = structuredClone(design.graph);
  eslOnly.decoupling.find(item => item.refdes === 'C1')!.eslH = 2e-5;
  const eslRejected = await app.inject({ method: 'PUT', url: `/api/projects/${projectId}/power/graph`, payload: { baseDesignRevision: design.revision, baseGraphHash: design.graphHash, graph: eslOnly, requestId: randomUUID() } });
  assert.equal(eslRejected.statusCode, 409, eslRejected.body);
  assert.match(eslRejected.json().error.message, /ESL|锁定/);
  const parentLocked = structuredClone(design.graph);
  parentLocked.stages.find(stage => stage.refdes === 'U2')!.locked = true;
  parentLocked.rails.find(rail => rail.net === 'VOUT_3V3')!.locked = true;
  assert.equal(capacitorEligibility(parentLocked, design.graph.decoupling.find(item => item.refdes === 'C2')!.id).ok, false);
  const overlap = LoadProfileSchema.safeParse({
    id: randomUUID(), name: '重叠脉冲', railId: design.graph.rails[0].id, loadId: null, kind: 'pulses', states: [], samples: [], holdPolicy: 'last',
    pulses: [
      { id: 'a', startS: 0, endS: 0.001, startCurrentA: 0.2, endCurrentA: 0.7, slewAps: 1e6, triggerProfileId: null, note: '' },
      { id: 'b', startS: 0.0005, endS: 0.0015, startCurrentA: 0.2, endCurrentA: 0.7, slewAps: 1e6, triggerProfileId: null, note: '' },
    ], origin: 'user', sourceNote: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  assert.equal(overlap.success, false);
  const other = await project(app);
  const cross = await app.inject({ method: 'POST', url: `/api/projects/${other.id}/power/import`, payload: { baseRevision: 0, template: 'analog-power-ic', snapshot: { ...powerSnapshot(other.id), source: 'eda_live' } } });
  assert.equal(cross.statusCode, 400);
  assert.match(cross.json().error.message, /实时嘉立创/);
});
