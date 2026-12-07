import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../apps/server/src/app.ts';
import { powerSnapshot, profilesFor, attachProfile } from './power-fixtures.ts';
import type { AnalysisRun, PowerDesign, PowerWorkspace } from '@harderagent/contracts';
import type { PowerEdaWritebackProvider } from '../packages/eda-adapter/src/power-writeback.ts';

function genericReadSnapshot(projectId: string) {
  const snapshot = powerSnapshot(projectId);
  const c2 = snapshot.components.find(item => item.refdes === 'C2')!;
  c2.mpn = null;
  c2.library = { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null };
  c2.properties = { ...c2.properties, Value: '47uF' };
  snapshot.source = 'eda_live';
  snapshot.host = { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'HOST-1', hostProjectName: 'isolated', pages: [{ uuid: 'page-main', name: 'main' }] };
  return snapshot;
}
function writebackSnapshot(projectId: string) {
  const source = genericReadSnapshot(projectId);
  return {
    format: 'harderagent-eda-writeback-snapshot-v1', source: 'eda_live', sourceHash: 'b'.repeat(64), capturedAt: new Date().toISOString(),
    host: { ...source.host, projectPath: 'C:/isolated/test.eprj3', pages: [{ uuid: 'page-main', name: 'main', schematicUuid: 'sch-main' }] },
    components: source.components.map(component => ({
      hostId: component.hostId, rawPrimitiveId: component.rawPrimitiveId!, refdes: component.refdes, name: component.name,
      mpn: component.mpn, properties: component.properties, bomProperties: {},
      library: component.library, pins: component.pins, pageUuid: component.pageUuid!, schematicUuid: component.schematicUuid,
      sourceHash: 'x'.repeat(64),
    })),
    warnings: [], netlists: {},
  };
}

const defaults = { modelProtocol: 'openai' as const, modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: 'C:/test/client.exe' };
const edaProbe = async (cliPath: string) => ({ cliPath, installed: false, version: null, minimumVersion: '4.1.70', status: 'missing' as const, checkedAt: new Date().toISOString(), reason: 'test' });
async function eventually(fn: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await fn())) { if (Date.now() > deadline) throw new Error('timeout'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
function makeProvider() {
  const calls: string[] = [];
  const previewActions: any[] = [];
  let undoCount = 0;
  let hostMpn: string | null = null;
  const provider: PowerEdaWritebackProvider = {
    async bind() { return { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionOrigin: 'cli', sessionPath: 'C:/isolated/test.eprj3', hostProjectUuid: 'HOST-1', hostProjectName: 'isolated', pages: [{ uuid: 'page-main', name: 'main', schematicUuid: 'sch-main' }], clientVersion: '4.1.126', boundAt: new Date().toISOString() } as any; },
    async readback(input: any) {
      assert.equal('expectedSourceHash' in input.target, false, 'target must strictly match PowerEdaWritebackTargetSchema');
      calls.push('readback');
      const snapshot = writebackSnapshot('read-only');
      if (hostMpn) snapshot.components.find((component: any) => component.refdes === 'C2')!.mpn = hostMpn;
      return {
        status: 'ok', binding: await provider.bind({} as any), sourceHash: 'b'.repeat(64),
        snapshot: snapshot as any, selected: [], error: null,
      } as any;
    },
    async preview(input: any) {
      assert.equal('expectedSourceHash' in input.target, false, 'target must strictly match PowerEdaWritebackTargetSchema');
      calls.push('preview');
      previewActions.push(...input.actions);
      return {
        format: 'harderagent-eda-writeback-preview-v1', status: 'ready', previewId: randomUUID(), requestHash: 'b'.repeat(64),
        target: input.target, host: await provider.bind({} as any), expectedSourceHash: input.expectedSourceHash, sourceHash: input.expectedSourceHash,
        actions: input.actions.map((action: any) => ({
          actionId: action.actionId, kind: action.kind, supported: true, unsupportedReason: null, conflictReason: null,
          component: action.kind === 'add_parallel_capacitor' ? action.anchor : action.component,
          old: { properties: {}, mpn: null, library: {}, pins: [] }, new: { properties: {}, mpn: null, library: {}, pins: [] },
          changes: action.kind === 'add_parallel_capacitor'
            ? [{ field: 'add_parallel_component', before: null, after: action.refdes }]
            : [{ field: action.property, before: action.before, after: action.after }],
          constraints: [], requiresReview: action.kind === 'add_parallel_capacitor', request: action,
        })),
        blockedReasons: [], warnings: [], createdAt: new Date().toISOString(),
      } as any;
    },
    async apply(input: any) {
      assert.equal('expectedSourceHash' in input.target, false, 'target must strictly match PowerEdaWritebackTargetSchema');
      calls.push('apply');
      return {
        format: 'harderagent-eda-writeback-apply-v1', status: 'applied', requestId: input.requestId, previewId: input.preview.previewId,
        changeToken: 't'.repeat(450), appliedActionIds: input.preview.actions.map((a: any) => a.actionId), failedActionId: null,
        sourceHashBefore: input.preview.sourceHash, sourceHashAfter: 'c'.repeat(64), expectedAfterHash: 'c'.repeat(64),
        host: await provider.bind({} as any), readback: {
          format: 'harderagent-eda-writeback-snapshot-v1', source: 'eda_live', sourceHash: 'c'.repeat(64), capturedAt: new Date().toISOString(),
          host: { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'HOST-1', hostProjectName: 'isolated', projectPath: 'C:/isolated/test.eprj3', pages: [{ uuid: 'page-main', name: 'main', schematicUuid: 'sch-main' }] },
          components: [], warnings: [], netlists: {},
        }, disk: null,
        verification: { saved: true, reopened: true, closed: true, propertiesMatch: true, netsMatch: true, topologyMatch: true, bomMatch: true, details: [] },
        error: null, recovery: { required: false, state: 'none', instructions: 'none' }, idempotent: false, createdAt: new Date().toISOString(),
      } as any;
    },
    async undo(input: any) {
      assert.equal('expectedSourceHash' in input.target, false, 'target must strictly match PowerEdaWritebackTargetSchema');
      calls.push('undo'); undoCount += 1;
      return {
        status: 'undone', requestId: input.requestId, changeToken: input.changeToken, sourceHashBefore: input.expectedAfterSourceHash,
        sourceHashAfter: 'b'.repeat(64), expectedRestoredHash: 'b'.repeat(64), host: await provider.bind({} as any), readback: null,
        verification: { saved: true, reopened: true, closed: true, propertiesMatch: true, netsMatch: true, topologyMatch: true, bomMatch: true, details: [] },
        error: null, recovery: { required: false, state: 'none', instructions: 'none' }, idempotent: false, createdAt: new Date().toISOString(),
      } as any;
    },
    async recover() { return { status: 'none' } as any; },
  };
  return { provider, calls, previewActions, undoCount: () => undoCount, setHostMpn: (value: string | null) => { hostMpn = value; } };
}

async function setup(t: TestContext, provider: PowerEdaWritebackProvider) {
  const dataDir = await mkdtemp(join(tmpdir(), 'harder-writeback-'));
  const readProvider = {
    async context() { return { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'HOST-1', hostProjectName: 'isolated', currentDocument: null, pages: [{ uuid: 'page-main', name: 'main', schematicUuid: 'sch-main', schematicName: 'main' }] } as any; },
    async read() {
      return { snapshot: genericReadSnapshot('read-only'), context: await readProvider.context(), focusRestored: true, warnings: [] };
    },
  };
  const result = await createApp({ dataDir, settings: defaults, edaProbe, modelTimeoutMs: 1000, powerWritebackProvider: provider, powerProvider: readProvider as any });
  t.after(async () => { await result.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const p = (await result.app.inject({ method: 'POST', url: '/api/projects', payload: { name: '回写集成' } })).json();
  const imported = await result.app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/import-eda`, payload: { baseRevision: 0, template: 'analog-power-ic', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'HOST-1', hostProjectPath: 'C:/isolated/test.eprj3', pageUuids: ['page-main'] } });
  assert.equal(imported.statusCode, 201, imported.body);
  let design = imported.json() as PowerDesign;
  assert.equal(design.graph.parts.find(item => item.refdes === 'C2')!.mpn, null);
  const { profiles, scenario } = profilesFor(design.graph);
  let graph = attachProfile(design.graph, profiles);
  graph.supplyPaths = [
    { id: 'path-u1', fromRailId: graph.rails.find(r => r.net === 'VIN_12')!.id, toRailId: graph.rails.find(r => r.net === 'VOUT_5')!.id, resistanceOhm: 0.01, inductanceH: 1e-8, measurementPoint: null, locked: false },
    { id: 'path-u2', fromRailId: graph.rails.find(r => r.net === 'VOUT_5')!.id, toRailId: graph.rails.find(r => r.net === 'VOUT_3V3')!.id, resistanceOhm: 0.02, inductanceH: 5e-9, measurementPoint: null, locked: false },
    { id: 'path-u3', fromRailId: graph.rails.find(r => r.net === 'VOUT_3V3')!.id, toRailId: graph.rails.find(r => r.net === 'VOUT_3V3_SW')!.id, resistanceOhm: 0.02, inductanceH: 3e-9, measurementPoint: null, locked: false },
  ];
  design = (await result.app.inject({ method: 'PUT', url: `/api/projects/${p.id}/power/graph`, payload: { baseDesignRevision: design.revision, baseGraphHash: design.graphHash, graph, requestId: randomUUID() } })).json();
  design = (await result.app.inject({ method: 'PUT', url: `/api/projects/${p.id}/power/scenarios`, payload: { baseDesignRevision: design.revision, profiles, scenarios: [scenario], requestId: randomUUID() } })).json();
  const analysis = await result.app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/analyses`, payload: { baseDesignRevision: design.revision, scenarioId: scenario.id, engines: [], thresholdProfile: 'strict', requestId: randomUUID() } });
  const runId = (analysis.json() as AnalysisRun).id;
  await eventually(async () => result.store.powerAnalysisById(runId).status === 'completed');
  assert.equal(design.graph.source.kind, 'eda');
  const baseline = result.store.powerWritebackBaseline(p.id, design.id);
  assert.equal(baseline?.baseline.writebackHash, 'b'.repeat(64));
  assert.notEqual(baseline?.baseline.readSourceHash, baseline?.baseline.writebackHash);
  return { ...result, project: p, design, scenario, runId };
}

test('import rejects when the two EDA reads disagree on Value/MPN/net and saves no half import', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'harder-writeback-mismatch-'));
  const readProvider = {
    async context() { return { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'HOST-1', hostProjectName: 'isolated', currentDocument: null, pages: [{ uuid: 'page-main', name: 'main', schematicUuid: 'sch-main', schematicName: 'main' }] } as any; },
    async read() { return { snapshot: genericReadSnapshot('read-only'), context: await readProvider.context(), focusRestored: true, warnings: [] }; },
  };
  const changed = writebackSnapshot('read-only');
  changed.components.find((component: any) => component.refdes === 'C2')!.properties.Value = '150uF';
  changed.components.find((component: any) => component.refdes === 'C2')!.pins[0].net = 'VOUT_3V3';
  const mismatchProvider = {
    async bind() { return { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sessionOrigin: 'cli', sessionPath: 'C:/isolated/test.eprj3', hostProjectUuid: 'HOST-1', hostProjectName: 'isolated', pages: [{ uuid: 'page-main', name: 'main', schematicUuid: 'sch-main' }], clientVersion: '4.1.126', boundAt: new Date().toISOString() } as any; },
    async readback() { return { status: 'ok', binding: await mismatchProvider.bind(), sourceHash: 'b'.repeat(64), snapshot: changed as any, selected: [], error: null } as any; },
    async preview() { throw new Error('unreachable'); }, async apply() { throw new Error('unreachable'); }, async undo() { throw new Error('unreachable'); }, async recover() { return { status: 'none' } as any; },
  };
  const result = await createApp({ dataDir, settings: defaults, edaProbe, modelTimeoutMs: 1000, powerProvider: readProvider as any, powerWritebackProvider: mismatchProvider as any });
  t.after(async () => { await result.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const p = (await result.app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'mismatch' } })).json();
  const imported = await result.app.inject({ method: 'POST', url: `/api/projects/${p.id}/power/import-eda`, payload: { baseRevision: 0, template: 'analog-power-ic', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'HOST-1', hostProjectPath: 'C:/isolated/test.eprj3', pageUuids: ['page-main'] } });
  assert.equal(imported.statusCode, 409, imported.body);
  assert.equal(imported.json().error.code, 'power_eda_source_mismatch');
  assert.equal(result.store.powerDesign(p.id), null);
});

test('workspace MPN deletion cannot bypass host component identity for generic write', async t => {
  const mock = makeProvider();
  const { app, project, design, runId } = await setup(t, mock.provider);
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const opt = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/optimizations`, payload: { baseDesignRevision: design.revision, baselineAnalysisId: runId, constraints: { unlockedCapacitorIds: [cap.id], candidateCapacitors: [{ id: 'host-mpn', capacitorId: cap.id, mpn: 'LABEL-ONLY', capacitanceF: 150e-6, esrOhm: 0.002, eslH: 8e-10, ratedVoltageV: 10, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: 'host identity test', evidence: 'mock' }], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, maxDurationMs: 120000, requireStableBeforeApply: false }, requestId: randomUUID() } });
  const proposal = opt.json().proposals[0];
  mock.setHostMpn('GRM31CR60J476M');
  const preview = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/apply/preview`, payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: proposal.id, edaTarget: { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'HOST-1', hostProjectPath: 'C:/isolated/test.eprj3', pageUuids: ['page-main'], expectedSourceHash: 'b'.repeat(64) } } });
  assert.equal(preview.statusCode, 409, preview.body);
  assert.equal(preview.json().error.code, 'power_eda_unsupported');
});

test('EDA mock safe bridge applies host + design copy, then undo host + design and DB failure compensates host', async t => {
  const mock = makeProvider();
  const { app, store, project, design, scenario, runId } = await setup(t, mock.provider);
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const optimize = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/optimizations`, payload: {
    baseDesignRevision: design.revision, baselineAnalysisId: runId,
    constraints: { unlockedCapacitorIds: [cap.id], candidateCapacitors: [{
      id: 'same-part', capacitorId: cap.id, mpn: 'GENERIC-CAP-150U', capacitanceF: 150e-6, esrOhm: 0.002, eslH: 8e-10,
      ratedVoltageV: 10, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: 'same-part test', evidence: 'mock host test',
    }], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, maxDurationMs: 120000, requireStableBeforeApply: false }, requestId: randomUUID(),
  } });
  assert.equal(optimize.statusCode, 200, optimize.body);
  const proposalRun = optimize.json();
  const proposal = proposalRun.proposals.find((item: any) => item.status === 'applicable') ?? proposalRun.proposals[0];
  assert.ok(proposal);
  const target = { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'HOST-1', hostProjectPath: 'C:/isolated/test.eprj3', pageUuids: ['page-main'], expectedSourceHash: 'b'.repeat(64) };
  const noPreview = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/apply`, payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: proposal.id, requestId: randomUUID(), allowEdaWrite: true, edaTarget: target } });
  assert.equal(noPreview.statusCode, 409, noPreview.body);
  const preview = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/apply/preview`, payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: proposal.id, edaTarget: target } });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.ok(preview.json().actions.some((action: any) => action.changes.some((change: any) => change.field === 'Value')), preview.body);
  const wrongTarget = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/apply`, payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: proposal.id, requestId: randomUUID(), allowEdaWrite: true, edaTarget: { ...target, sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, edaPreviewId: preview.json().previewId } });
  assert.equal(wrongTarget.statusCode, 409, wrongTarget.body);
  assert.equal(wrongTarget.json().error.code, 'power_eda_preview_target_mismatch');
  const apply = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/apply`, payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: proposal.id, requestId: randomUUID(), allowEdaWrite: true, edaTarget: target, edaPreviewId: preview.json().previewId } });
  assert.equal(apply.statusCode, 201, apply.body);
  const applied = apply.json();
  assert.equal(applied.change.edaWrite, 'verified');
  assert.equal(applied.change.hostVerified, true);
  assert.equal(applied.change.hostChangeToken, 't'.repeat(450));
  assert.ok(mock.calls.includes('readback') && mock.calls.includes('preview') && mock.calls.includes('apply'));
  const wsResponse = await app.inject(`/api/projects/${project.id}/power`);
  assert.equal(wsResponse.statusCode, 200, wsResponse.body);
  const ws = wsResponse.json() as PowerWorkspace;
  const localC2 = ws.design!.graph.parts.find(item => item.refdes === 'C2')!;
  assert.equal(ws.design!.graph.decoupling.find(item => item.refdes === 'C2')!.nominalF, 150e-6);
  assert.equal(localC2.mpn, null);
  assert.equal(localC2.library.libraryUuid, null);
  assert.equal(localC2.properties.Value, '150uF');
  assert.equal(applied.change.edits[0].mpnAfter, null);
  assert.equal(ws.writebackBaseline?.writebackHash, 'c'.repeat(64));
  const undo = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/undo`, payload: { baseDesignRevision: ws.design!.revision, expectedAfterGraphHash: ws.design!.graphHash, requestId: randomUUID() } });
  assert.equal(undo.statusCode, 200, undo.body);
  assert.equal(undo.json().change.status, 'undone');
  assert.equal(mock.undoCount(), 1);

  // DB failure after host applied must call bridge undo and not report success.
  const mock2 = makeProvider();
  const second = await setup(t, mock2.provider);
  const cap2 = second.design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const opt2 = await second.app.inject({ method: 'POST', url: `/api/projects/${second.project.id}/power/optimizations`, payload: { baseDesignRevision: second.design.revision, baselineAnalysisId: second.runId, constraints: { unlockedCapacitorIds: [cap2.id], candidateCapacitors: [{ id: 'same2', capacitorId: cap2.id, mpn: 'GRM31CR60J476M', capacitanceF: 150e-6, esrOhm: 0.002, eslH: 8e-10, ratedVoltageV: 10, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: 'same', evidence: 'mock' }], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, maxDurationMs: 120000, requireStableBeforeApply: false }, requestId: randomUUID() } });
  const proposal2 = opt2.json().proposals[0];
  assert.ok(proposal2);
  const target2 = { ...target, expectedSourceHash: 'b'.repeat(64) };
  const preview2 = await second.app.inject({ method: 'POST', url: `/api/projects/${second.project.id}/power/apply/preview`, payload: { baseDesignRevision: second.design.revision, baseDesignId: second.design.id, baseGraphHash: second.design.graphHash, proposalId: proposal2.id, edaTarget: target2 } });
  assert.equal(preview2.statusCode, 200, preview2.body);
  const originalTransaction = second.store.transaction.bind(second.store);
  second.store.transaction = (() => { throw new Error('injected DB failure'); }) as any;
  {
    const failure = await second.app.inject({ method: 'POST', url: `/api/projects/${second.project.id}/power/apply`, payload: { baseDesignRevision: second.design.revision, baseDesignId: second.design.id, baseGraphHash: second.design.graphHash, proposalId: proposal2.id, requestId: randomUUID(), allowEdaWrite: true, edaTarget: target2, edaPreviewId: preview2.json().previewId } });
    assert.equal(failure.statusCode, 500, failure.body);
  }
  assert.equal(mock2.undoCount(), 1);
  second.store.transaction = originalTransaction;
});

test('add_parallel_capacitor wires through main optimize -> preview -> apply -> workbench graph -> undo cleanly', async t => {
  const mock = makeProvider();
  const { app, project, design, runId } = await setup(t, mock.provider);
  const cap = design.graph.decoupling.find(item => item.refdes === 'C2')!;
  const optimize = await app.inject({
    method: 'POST',
    url: `/api/projects/${project.id}/power/optimizations`,
    payload: {
      baseDesignRevision: design.revision,
      baselineAnalysisId: runId,
      constraints: {
        unlockedCapacitorIds: [cap.id],
        candidateCapacitors: [{
          id: 'par-100u',
          capacitorId: cap.id,
          actionKind: 'add_parallel_capacitor',
          mpn: 'CL31A107M6HNNNE',
          capacitanceF: 100e-6,
          esrOhm: 0.002,
          eslH: 8e-10,
          ratedVoltageV: 10,
          tolerancePct: 20,
          tempDeratingPct: 10,
          biasDeratingPct: 20,
          conditions: 'parallel test',
          evidence: 'unit bridge test',
          parallelDevice: {
            libraryUuid: 'lib-cap',
            deviceUuid: 'dev-cap-100u',
            symbolUuid: 'sym-cap',
            footprintUuid: 'fp-cap',
            name: '100uF_C0805',
            mpn: 'CL31A107M6HNNNE',
            manufacturer: 'Samsung',
            supplierPart: 'C15415',
            supplierFootprint: 'C0603',
            refdes: 'C9',
          },
        }],
        candidateCapacitanceF: [],
        candidateVoltageRatingV: [],
        allowPinChangeSubstitution: false,
        maxRounds: 3,
        maxDurationMs: 120000,
        requireStableBeforeApply: false,
      },
      requestId: randomUUID(),
    },
  });
  assert.equal(optimize.statusCode, 200, optimize.body);
  const proposal = optimize.json().proposals[0];
  assert.equal(proposal.status, 'applicable', JSON.stringify(proposal));
  assert.equal(proposal.edits[0].kind, 'add_parallel_capacitor');
  assert.equal(proposal.edits[0].refdes, 'C9');

  const target = { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'HOST-1', hostProjectPath: 'C:/isolated/test.eprj3', pageUuids: ['page-main'], expectedSourceHash: 'b'.repeat(64) };
  const preview = await app.inject({
    method: 'POST',
    url: `/api/projects/${project.id}/power/apply/preview`,
    payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: proposal.id, edaTarget: target },
  });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(mock.previewActions[0].kind, 'add_parallel_capacitor');
  assert.equal(mock.previewActions[0].refdes, 'C9');
  assert.equal(mock.previewActions[0].device.mpn, 'CL31A107M6HNNNE');
  assert.deepEqual(mock.previewActions[0].nets, { pin1: 'VOUT_3V3', pin2: 'GND' });

  const apply = await app.inject({
    method: 'POST',
    url: `/api/projects/${project.id}/power/apply`,
    payload: { baseDesignRevision: design.revision, baseDesignId: design.id, baseGraphHash: design.graphHash, proposalId: proposal.id, requestId: randomUUID(), allowEdaWrite: true, edaTarget: target, edaPreviewId: preview.json().previewId },
  });
  assert.equal(apply.statusCode, 201, apply.body);
  assert.equal(apply.json().change.edaWrite, 'verified');

  const ws = (await app.inject(`/api/projects/${project.id}/power`)).json() as PowerWorkspace;
  assert.ok(ws.design!.graph.decoupling.some(item => item.refdes === 'C2' && item.nominalF === cap.nominalF), 'anchor C2 must stay untouched');
  const addedC9 = ws.design!.graph.decoupling.find(item => item.refdes === 'C9');
  assert.ok(addedC9 && addedC9.nominalF === 100e-6);

  const undo = await app.inject({
    method: 'POST',
    url: `/api/projects/${project.id}/power/undo`,
    payload: { baseDesignRevision: ws.design!.revision, expectedAfterGraphHash: ws.design!.graphHash, requestId: randomUUID() },
  });
  assert.equal(undo.statusCode, 200, undo.body);
  assert.equal(undo.json().change.status, 'undone');
  assert.equal(mock.undoCount(), 1);
  const wsAfterUndo = (await app.inject(`/api/projects/${project.id}/power`)).json() as PowerWorkspace;
  assert.equal(wsAfterUndo.design!.graph.decoupling.some(item => item.refdes === 'C9'), false);
});
