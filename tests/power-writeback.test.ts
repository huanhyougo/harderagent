import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  createPowerEdaWritebackProvider,
  powerEdaSnapshotHash,
  planPowerEdaActions,
  type PowerEdaSnapshot,
  type PowerEdaWriteAction,
  type PowerEdaWritebackTarget,
} from '../packages/eda-adapter/src/power-writeback.ts';

const target: PowerEdaWritebackTarget = {
  sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  hostProjectUuid: 'HOST-P1',
  hostProjectPath: 'C:/isolated/eda-writeback/test.eprj3',
  pageUuids: ['pageA', 'pageB'],
  template: 'analog-power-ic',
};

function cap(overrides: Partial<PowerEdaSnapshot['components'][number]> = {}): PowerEdaSnapshot['components'][number] {
  return {
    hostId: 'pageA:C1', rawPrimitiveId: 'C1', refdes: 'C1', name: 'cap', mpn: 'GRM31CR60J476M',
    properties: { Value: '10uF', capacitanceF: '0.00001', esrOhm: '0.005' },
    bomProperties: { Designator: 'C1', 'Add into BOM': 'yes', 'Manufacturer Part': 'GRM31CR60J476M', 'Supplier Part': 'C1', 'Supplier Footprint': '0603', DeviceName: '10uF' },
    library: { libraryUuid: 'lib', deviceUuid: 'dev', symbolUuid: 'sym', footprintUuid: 'fp' },
    pins: [{ number: '1', name: '1', net: 'VCC', noConnect: false }, { number: '2', name: '2', net: 'GND', noConnect: false }],
    pageUuid: 'pageA', schematicUuid: 'schA', sourceHash: 'a'.repeat(64), ...overrides,
  };
}

function makeSnapshot(): PowerEdaSnapshot {
  const components = [
    cap(),
    cap({ hostId: 'pageA:C2', rawPrimitiveId: 'C2', refdes: 'C2', properties: { Value: '22uF', capacitanceF: '0.000022', esrOhm: '0.003' }, bomProperties: { Designator: 'C2', 'Add into BOM': 'yes', 'Manufacturer Part': 'GRM31CR60J476M', 'Supplier Part': 'C2', 'Supplier Footprint': '0603', DeviceName: '22uF' } }),
    cap({ hostId: 'pageB:R1', rawPrimitiveId: 'R1', refdes: 'R1', name: 'res', mpn: 'RC0603', properties: { Value: '10k' }, bomProperties: { Designator: 'R1', 'Add into BOM': 'yes', 'Manufacturer Part': 'RC0603', 'Supplier Part': 'C3', 'Supplier Footprint': '0603', DeviceName: '10k' }, pins: [{ number: '1', name: '1', net: 'FB', noConnect: false }, { number: '2', name: '2', net: 'GND', noConnect: false }], pageUuid: 'pageB', schematicUuid: 'schB' }),
  ];
  const snapshot: PowerEdaSnapshot = {
    format: 'harderagent-eda-writeback-snapshot-v1', source: 'eda_live', sourceHash: '',
    capturedAt: new Date().toISOString(), host: { sessionId: target.sessionId, hostProjectUuid: target.hostProjectUuid, hostProjectName: 'isolated', projectPath: target.hostProjectPath, pages: [{ uuid: 'pageA', name: 'A', schematicUuid: 'schA' }, { uuid: 'pageB', name: 'B', schematicUuid: 'schB' }] },
    components, warnings: [], netlists: { pageA: '', pageB: '' },
  };
  snapshot.sourceHash = powerEdaSnapshotHash(snapshot);
  return snapshot;
}

function hostFromSnapshot(snapshot: PowerEdaSnapshot) {
  return {
    context: {
      hostProjectUuid: snapshot.host.hostProjectUuid, hostProjectName: snapshot.host.hostProjectName,
      currentDocument: null, pages: snapshot.host.pages.map(page => ({ uuid: page.uuid, name: page.name, schematicUuid: page.schematicUuid })),
    },
    pages: snapshot.host.pages.map(page => ({
      uuid: page.uuid, name: page.name, schematicUuid: page.schematicUuid, netlist: '', warnings: [],
      components: snapshot.components.filter(component => component.pageUuid === page.uuid).map(component => ({
        rawPrimitiveId: component.rawPrimitiveId, refdes: component.refdes, name: component.name, mpn: component.mpn,
        properties: component.properties, netlistProperties: { ...component.bomProperties, Designator: component.refdes },
        library: component.library,
        pins: component.pins.map(pin => ({ ...pin, x: 0, y: 0, rotation: 0 })),
        pageUuid: component.pageUuid,
      })),
    })),
    warnings: [], clientVersion: '4.1.126',
  };
}

type FakeOptions = {
  failActionId?: string | null;
  saved?: boolean;
  reopened?: boolean;
  closed?: boolean;
  corruptAfter?: (snapshot: PowerEdaSnapshot) => void;
  throwAfterApply?: boolean;
  throwAfterUndo?: boolean;
};

function makeTransport(initial: PowerEdaSnapshot, options: FakeOptions = {}) {
  let state = structuredClone(initial);
  let counter = 0;
  const applyActions = (actions: any[]) => {
    const before = structuredClone(state);
    const appliedActionIds: string[] = [];
    const added: Array<{ actionId: string; primitiveId?: string; wireIds: string[] }> = [];
    for (const action of actions) {
      if (options.failActionId && action.actionId === options.failActionId) {
        return { before, appliedActionIds, added, failedActionId: action.actionId, partial: true };
      }
      if (action.kind === 'set_property') {
        const component = state.components.find(item => item.pageUuid === action.component.pageUuid && item.rawPrimitiveId === action.component.rawPrimitiveId);
        if (!component) throw new Error('component missing');
        if (action.after === null || action.after === '') delete component.properties[action.property];
        else component.properties[action.property] = typeof action.after === 'number' || typeof action.after === 'boolean' ? String(action.after) : action.after;
      } else if (action.kind === 'add_parallel_capacitor') {
        const primitiveId = `new-${++counter}`;
        const properties: Record<string, string | number | boolean> = {};
        for (const [key, value] of Object.entries(action.device.properties || {})) properties[key] = typeof value === 'number' ? String(value) : value as string;
        state.components.push({
          hostId: `${action.anchor.pageUuid}:${primitiveId}`, rawPrimitiveId: primitiveId, refdes: action.refdes, name: action.device.name, mpn: action.device.mpn,
          properties, bomProperties: { 'Add into BOM': 'yes', 'Manufacturer Part': action.device.mpn, ...(action.device.supplierPart ? { 'Supplier Part': action.device.supplierPart } : {}), ...(action.device.properties['Supplier Footprint'] ? { 'Supplier Footprint': String(action.device.properties['Supplier Footprint']) } : {}), DeviceName: action.device.name },
          library: { libraryUuid: action.device.libraryUuid, deviceUuid: action.device.deviceUuid, symbolUuid: action.device.symbolUuid, footprintUuid: action.device.footprintUuid },
          pins: [{ number: '1', name: '1', net: action.nets.pin1, noConnect: false }, { number: '2', name: '2', net: action.nets.pin2, noConnect: false }],
          pageUuid: action.anchor.pageUuid, schematicUuid: 'schA', sourceHash: 'b'.repeat(64),
        });
        added.push({ actionId: action.actionId, primitiveId, wireIds: [] });
      } else if (action.kind === 'delete_component') {
        state.components = state.components.filter(item => !(item.pageUuid === action.component.pageUuid && item.rawPrimitiveId === action.component.rawPrimitiveId));
      }
      appliedActionIds.push(action.actionId);
    }
    options.corruptAfter?.(state);
    state.sourceHash = powerEdaSnapshotHash(state);
    return { before, appliedActionIds, added, failedActionId: null, partial: false };
  };
  return {
    async listSessions() {
      return [{ sessionId: target.sessionId, status: 'alive', origin: 'cli', path: target.hostProjectPath, headless: true }];
    },
    async invoke(_sessionId: string, args: Record<string, unknown>) {
      if (args.action === 'inspect') return { context: hostFromSnapshot(state).context, clientVersion: '4.1.126' };
      if (args.action === 'snapshot') return hostFromSnapshot(state);
      if (args.action === 'apply' || args.action === 'undo') {
        const result = applyActions(args.actions as any[]);
        if ((args.action === 'apply' && options.throwAfterApply) || (args.action === 'undo' && options.throwAfterUndo)) throw new Error('simulated CLI timeout after host mutation');
        return {
          status: result.partial ? 'partial' : 'applied', phase: 'done', error: null, code: null,
          before: hostFromSnapshot(result.before), after: hostFromSnapshot(state),
          saved: options.saved !== false, reopened: options.reopened !== false, closed: options.closed !== false, consistent: true,
          verification: { propertiesMatch: true, netsMatch: true, bomMatch: true, details: [] },
          appliedActionIds: result.appliedActionIds, added: result.added, failedActionId: result.failedActionId,
        };
      }
      if (args.action === 'verify-persisted') {
        return {
          status: 'applied', phase: 'verify-persisted', error: null, code: null,
          before: hostFromSnapshot(state), after: hostFromSnapshot(state),
          saved: options.saved !== false, reopened: options.reopened !== false, closed: options.closed !== false, consistent: true,
          verification: { propertiesMatch: true, netsMatch: true, bomMatch: true, details: [] },
          appliedActionIds: (args.actions as any[]).map(action => action.actionId), added: [], failedActionId: null,
        };
      }
      throw new Error(`unexpected action ${String(args.action)}`);
    },
    state: () => state,
    setState: (next: PowerEdaSnapshot) => { state = next; },
  };
}

async function providerFor(transport: ReturnType<typeof makeTransport>, dir: string) {
  return createPowerEdaWritebackProvider(() => 'C:/fake/lceda.exe', {
    journalDir: dir, collectDiskEvidence: false,
    transport: { listSessions: transport.listSessions, invoke: transport.invoke as any },
  });
}

function setAction(overrides: Partial<PowerEdaWriteAction> = {}): PowerEdaWriteAction {
  const action: PowerEdaWriteAction = {
    kind: 'set_property', actionId: 'a1',
    component: { hostId: 'pageA:C1', rawPrimitiveId: 'C1', pageUuid: 'pageA', refdes: 'C1' },
    property: 'Value', before: '10uF', after: '22uF',
  } as PowerEdaWriteAction;
  return { ...action, ...overrides } as PowerEdaWriteAction;
}

test('preview detects source conflict without capturedAt volatility', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const volatileCopy = structuredClone(snapshot);
    volatileCopy.capturedAt = new Date(Date.now() + 120_000).toISOString();
    assert.equal(powerEdaSnapshotHash(volatileCopy), snapshot.sourceHash, 'capturedAt must not affect the stable source hash');
    const transport = makeTransport(snapshot);
    const provider = await providerFor(transport, dir);
    const first = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [setAction()] });
    assert.equal(first.status, 'ready');
    const mutated = structuredClone(snapshot);
    mutated.components[0].properties.Value = '15uF';
    mutated.sourceHash = powerEdaSnapshotHash(mutated);
    mutated.capturedAt = new Date(Date.now() + 60_000).toISOString();
    transport.setState(mutated);
    const second = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [setAction()] });
    assert.equal(second.status, 'conflict');
    assert.match(second.blockedReasons.join('；'), /source hash/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('duplicate actionId and unsupported substitution are rejected', async () => {
  const snapshot = makeSnapshot();
  const duplicate = planPowerEdaActions(snapshot, target, [setAction(), setAction()]);
  assert.equal(duplicate.status, 'invalid');
  assert.match(duplicate.blockedReasons.join('；'), /重复 actionId/);
  const substitution = planPowerEdaActions(snapshot, target, [{
    kind: 'part_substitution', actionId: 'sub', component: { hostId: 'pageA:C1', rawPrimitiveId: 'C1', pageUuid: 'pageA', refdes: 'C1' },
    mpnBefore: 'A', mpnAfter: 'B', library: { libraryUuid: 'lib', deviceUuid: 'dev2', symbolUuid: 'sym2', footprintUuid: 'fp2' },
  }]);
  assert.equal(substitution.status, 'unsupported');
  assert.match(substitution.actions[0].unsupportedReason || '', /不执行库器件替换/);
});

test('wrong session path and wrong page are rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot);
    const provider = await providerFor(transport, dir);
    await assert.rejects(() => provider.bind({ ...target, hostProjectPath: 'C:/elsewhere/test.eprj3' }), (error: any) => error.code === 'SESSION_PATH_MISMATCH');
    await assert.rejects(() => provider.bind({ ...target, pageUuids: ['pageZ'] }), (error: any) => error.code === 'PAGE_NOT_IN_PROJECT');
    const plan = planPowerEdaActions(snapshot, { ...target, pageUuids: ['pageA'] }, [setAction({ component: { hostId: 'pageB:R1', rawPrimitiveId: 'R1', pageUuid: 'pageB', refdes: 'R1' }, property: 'Value', before: '10k', after: '12k' })]);
    assert.equal(plan.status, 'invalid');
    assert.match(plan.blockedReasons.join('；'), /不在绑定集合/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('apply + undo writes and restores; same request id idempotent and different payload conflicts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot);
    const provider = await providerFor(transport, dir);
    const preview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [setAction()], proposalId: 'p1' });
    assert.equal(preview.status, 'ready');
    const otherPreview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [setAction({ after: '33uF' })] });
    const applied = await provider.apply({ target, preview, requestId: 'req-1' });
    assert.equal(applied.status, 'applied', applied.error || '');
    assert.ok(applied.changeToken);
    assert.equal(applied.verification.saved, true);
    assert.equal(applied.verification.topologyMatch, true);
    const idempotent = await provider.apply({ target, preview, requestId: 'req-1' });
    assert.equal(idempotent.status, 'idempotent');
    const conflict = await provider.apply({ target, preview: otherPreview, requestId: 'req-1' });
    assert.equal(conflict.status, 'conflict');
    assert.match(conflict.error || '', /不同 payload/);
    const undone = await provider.undo({ target, changeToken: applied.changeToken!, expectedAfterSourceHash: applied.sourceHashAfter!, requestId: 'undo-1' });
    assert.equal(undone.status, 'undone', undone.error || '');
    assert.equal(undone.verification.topologyMatch, true);
    const undoAgain = await provider.undo({ target, changeToken: applied.changeToken!, expectedAfterSourceHash: applied.sourceHashAfter!, requestId: 'undo-1' });
    assert.equal(undoAgain.status, 'idempotent');
    const undoDifferentPayload = await provider.undo({ target, changeToken: applied.changeToken!, expectedAfterSourceHash: '0'.repeat(64), requestId: 'undo-1' });
    assert.equal(undoDifferentPayload.status, 'conflict');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('undo refuses after manual edit and does not call host undo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot);
    const provider = await providerFor(transport, dir);
    const preview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [setAction()] });
    const applied = await provider.apply({ target, preview, requestId: 'req-manual' });
    assert.equal(applied.status, 'applied');
    const mutated = structuredClone(transport.state());
    mutated.components[1].properties.Value = '47uF';
    mutated.sourceHash = powerEdaSnapshotHash(mutated);
    transport.setState(mutated);
    const undone = await provider.undo({ target, changeToken: applied.changeToken!, expectedAfterSourceHash: applied.sourceHashAfter!, requestId: 'undo-manual' });
    assert.equal(undone.status, 'conflict');
    assert.match(undone.error || '', /拒绝覆盖手改/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('partial host failure returns token and applied-action progress; recover reports partial', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot, { failActionId: 'a2' });
    const provider = await providerFor(transport, dir);
    const actions = [setAction(), setAction({ actionId: 'a2', property: 'esrOhm', before: '0.005', after: '0.002' })];
    const preview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions });
    const applied = await provider.apply({ target, preview, requestId: 'req-partial' });
    assert.equal(applied.status, 'partial');
    assert.ok(applied.changeToken);
    assert.deepEqual(applied.appliedActionIds, ['a1']);
    assert.equal(applied.verification.topologyMatch, false);
    const recovered = await provider.recover(applied.changeToken!);
    assert.equal(recovered.recordedStatus, 'partial');
    assert.ok(['after', 'neither'].includes(recovered.matches));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('topology corruption or missing persistence proof is never reported applied', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot, { corruptAfter: state => { state.components[1].pins[0].net = 'SHORT'; } });
    const provider = await providerFor(transport, dir);
    const preview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [setAction()] });
    const applied = await provider.apply({ target, preview, requestId: 'req-corrupt' });
    assert.notEqual(applied.status, 'applied');
    assert.equal(applied.verification.topologyMatch, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
  const dir2 = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot, { saved: false });
    const provider = await providerFor(transport, dir2);
    const preview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [setAction()] });
    const applied = await provider.apply({ target, preview, requestId: 'req-nosave' });
    assert.notEqual(applied.status, 'applied');
    assert.equal(applied.verification.saved, false);
  } finally { await rm(dir2, { recursive: true, force: true }); }
});

test('two edits on the same property are planned sequentially and undone in reverse order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot);
    const provider = await providerFor(transport, dir);
    const actions = [
      setAction({ actionId: 'a1', before: '10uF', after: '15uF' }),
      setAction({ actionId: 'a2', before: '15uF', after: '22uF' }),
    ];
    const preview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions });
    assert.equal(preview.status, 'ready', preview.blockedReasons.join('；'));
    const applied = await provider.apply({ target, preview, requestId: 'req-same-prop' });
    assert.equal(applied.status, 'applied', applied.error || '');
    const undone = await provider.undo({ target, changeToken: applied.changeToken!, expectedAfterSourceHash: applied.sourceHashAfter!, requestId: 'undo-same-prop' });
    assert.equal(undone.status, 'undone', undone.error || '');
    assert.equal(transport.state().components.find(component => component.refdes === 'C1')!.properties.Value, '10uF');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('timeout after host mutation only becomes applied after real persistence verification', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot, { throwAfterApply: true });
    const provider = await providerFor(transport, dir);
    const preview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [setAction()] });
    const applied = await provider.apply({ target, preview, requestId: 'req-timeout' });
    assert.equal(applied.status, 'applied', applied.error || '');
    assert.equal(applied.verification.saved, true);
    assert.equal(applied.verification.reopened, true);
    assert.equal(applied.verification.closed, true);
    assert.equal(applied.verification.topologyMatch, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
  const dir2 = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot, { throwAfterApply: true, saved: false });
    const provider = await providerFor(transport, dir2);
    const preview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [setAction()] });
    const applied = await provider.apply({ target, preview, requestId: 'req-timeout-nosave' });
    assert.notEqual(applied.status, 'applied');
    assert.ok(applied.changeToken);
  } finally { await rm(dir2, { recursive: true, force: true }); }
});

test('new parallel capacitor is topology-checked and undo removes it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eda-wb-unit-'));
  try {
    const snapshot = makeSnapshot();
    const transport = makeTransport(snapshot);
    const provider = await providerFor(transport, dir);
    const add: PowerEdaWriteAction = {
      kind: 'add_parallel_capacitor', actionId: 'add1',
      anchor: { hostId: 'pageA:C2', rawPrimitiveId: 'C2', pageUuid: 'pageA', refdes: 'C2' },
      device: { libraryUuid: 'lib2', deviceUuid: 'dev2', symbolUuid: 'sym2', footprintUuid: 'fp2', name: '22uF-0603', mpn: 'GRM31CR61A226K', manufacturer: 'Murata', supplierPart: 'C2', properties: { Value: '22uF', capacitanceF: 22e-6, 'Supplier Footprint': '0603' } },
      refdes: 'C9', nets: { pin1: 'VCC', pin2: 'GND' }, nonPolarized: true,
    };
    const preview = await provider.preview({ target, expectedSourceHash: snapshot.sourceHash, actions: [add] });
    assert.equal(preview.status, 'ready', preview.blockedReasons.join('；'));
    const applied = await provider.apply({ target, preview, requestId: 'req-add' });
    assert.equal(applied.status, 'applied', applied.error || '');
    assert.equal(applied.verification.topologyMatch, true);
    const undone = await provider.undo({ target, changeToken: applied.changeToken!, expectedAfterSourceHash: applied.sourceHashAfter!, requestId: 'undo-add' });
    assert.equal(undone.status, 'undone', undone.error || '');
  } finally { await rm(dir, { recursive: true, force: true }); }
});




