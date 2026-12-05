import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  powerEdaCanonicalString,
  powerEdaSnapshotHash,
  type PowerEdaSnapshot,
} from '../packages/eda-adapter/src/power-writeback.ts';

const hostSource = await readFile(new URL('../packages/eda-adapter/src/power-write.js', import.meta.url), 'utf8');

type FakeState = {
  current: string;
  pages: Record<string, { name: string; components: Array<{ id: string; refdes: string; value: string; pins: Array<{ number: string; net: string }> }> }>;
  failModifyId?: string;
  closeFailsPage?: string;
  modifyCalls: Array<{ page: string; id: string; value: unknown }>;
};

function makeState(): FakeState {
  return {
    current: 'pageB',
    pages: {
      pageA: { name: 'A', components: [{ id: 'dup', refdes: 'C1', value: '10uF', pins: [{ number: '1', net: 'VCC' }, { number: '2', net: 'GND' }] }, { id: 'other', refdes: 'C2', value: '1uF', pins: [{ number: '1', net: 'VCC' }, { number: '2', net: 'GND' }] }] },
      pageB: { name: 'B', components: [{ id: 'dup', refdes: 'C2', value: '20uF', pins: [{ number: '1', net: 'VCC' }, { number: '2', net: 'GND' }] }] },
    },
    modifyCalls: [],
  };
}

function componentState(state: FakeState, pageUuid: string, id: string) {
  const component = state.pages[pageUuid].components.find(item => item.id === id);
  if (!component) return undefined;
  return {
    refdes: component.refdes,
    properties: { Value: component.value, capacitanceF: component.value === '10uF' ? '0.00001' : component.value === '20uF' ? '0.00002' : '0.000001' },
    bomProperties: { Designator: component.refdes, 'Add into BOM': 'yes', 'Manufacturer Part': `MPN-${component.refdes}`, 'Supplier Part': `C-${component.refdes}`, 'Supplier Footprint': '0603', DeviceName: component.value },
    pins: component.pins.map(pin => ({ number: pin.number, name: pin.number, net: pin.net, noConnect: false })),
    library: { libraryUuid: 'lib', deviceUuid: 'dev', symbolUuid: 'sym', footprintUuid: 'fp' },
  };
}

function snapshotOf(state: FakeState): PowerEdaSnapshot {
  const components: PowerEdaSnapshot['components'] = [];
  for (const pageUuid of Object.keys(state.pages)) {
    for (const component of state.pages[pageUuid].components) {
      const stateComponent = componentState(state, pageUuid, component.id)!;
      components.push({
        hostId: `${pageUuid}:${component.id}`, rawPrimitiveId: component.id, refdes: component.refdes, name: 'cap', mpn: `MPN-${component.refdes}`,
        properties: { ...stateComponent.properties }, bomProperties: { ...stateComponent.bomProperties },
        library: { ...stateComponent.library }, pins: stateComponent.pins.map(pin => ({ ...pin })), pageUuid, schematicUuid: `sch-${pageUuid}`,
        sourceHash: 'x'.repeat(64),
      });
    }
  }
  const snapshot: PowerEdaSnapshot = {
    format: 'harderagent-eda-writeback-snapshot-v1', source: 'eda_live', sourceHash: '',
    capturedAt: new Date().toISOString(), host: { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostProjectUuid: 'P1', hostProjectName: 'isolated', projectPath: 'C:/isolated/test.eprj3', pages: Object.keys(state.pages).map(uuid => ({ uuid, name: state.pages[uuid].name, schematicUuid: `sch-${uuid}` })) },
    components, warnings: [], netlists: {},
  };
  snapshot.sourceHash = powerEdaSnapshotHash(snapshot);
  return snapshot;
}

function makeEda(state: FakeState) {
  const pageUuids = () => Object.keys(state.pages);
  const currentComponent = (id: string) => {
    const page = state.pages[state.current];
    const raw = page.components.find(item => item.id === id);
    if (!raw) return undefined;
    const info = componentState(state, state.current, id)!;
    return {
      getState_PrimitiveId: () => raw.id,
      getState_Designator: () => raw.refdes,
      getState_Name: () => 'cap',
      getState_Component: () => ({ libraryUuid: info.library.libraryUuid, uuid: info.library.deviceUuid, symbolUuid: info.library.symbolUuid, footprintUuid: info.library.footprintUuid }),
      getState_OtherProperty: () => ({ ...info.properties }),
      getAllPins: async () => raw.pins.map(pin => ({
        getState_PinNumber: () => pin.number,
        getState_PinName: () => pin.number,
        getState_NoConnected: () => false,
        getState_X: () => 0,
        getState_Y: () => 0,
        getState_Rotation: () => 0,
      })),
    };
  };
  const netlist = () => {
    const page = state.pages[state.current];
    const components: Record<string, unknown> = {};
    for (const component of page.components) {
      const info = componentState(state, state.current, component.id)!;
      components[`gge-${component.id}`] = {
        props: { Designator: component.refdes, 'Add into BOM': 'yes', 'Manufacturer Part': info.bomProperties['Manufacturer Part'], 'Supplier Part': info.bomProperties['Supplier Part'], 'Supplier Footprint': info.bomProperties['Supplier Footprint'], DeviceName: info.bomProperties.DeviceName },
        pinInfoMap: Object.fromEntries(component.pins.map(pin => [pin.number, { name: pin.number, number: pin.number, net: pin.net }])),
      };
    }
    return JSON.stringify({ components });
  };
  return {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'P1', friendlyName: 'isolated' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: state.current, documentType: 1, parentProjectUuid: 'P1', tabId: `${state.current}@P1` }) },
    dmt_Schematic: {
      getAllSchematicsInfo: async () => pageUuids().map(uuid => ({ uuid: `sch-${uuid}`, name: `S-${uuid}` })),
      getAllSchematicPagesInfo: async () => pageUuids().map(uuid => ({ uuid, name: state.pages[uuid].name, parentSchematicUuid: `sch-${uuid}` })),
      getSchematicPageInfo: async (uuid: string) => ({ uuid, name: state.pages[uuid].name, parentSchematicUuid: `sch-${uuid}` }),
    },
    dmt_EditorControl: {
      openDocument: async (uuid: string) => `${uuid}@P1`,
      waitForDocumentReady: async () => true,
      activateDocument: async (tab: string) => { state.current = String(tab).split('@')[0]; return true; },
      closeDocument: async (tab: string) => String(tab).split('@')[0] !== state.closeFailsPage,
    },
    sch_Netlist: { getNetlist: async () => netlist() },
    sch_PrimitiveComponent: {
      getAll: async () => state.pages[state.current].components.map(component => currentComponent(component.id)),
      get: async (id: string) => currentComponent(id),
      modify: async (id: string, property: { designator?: string; otherProperty?: Record<string, unknown> }) => {
        state.modifyCalls.push({ page: state.current, id, value: property.otherProperty?.Value });
        if (state.failModifyId === id) throw new Error(`injected modify failure: ${id}`);
        const component = state.pages[state.current].components.find(item => item.id === id);
        if (!component) throw new Error(`missing component ${id}`);
        if (property.designator) component.refdes = property.designator;
        if (property.otherProperty?.Value !== undefined) component.value = String(property.otherProperty.Value);
        return currentComponent(id);
      },
      delete: async (id: string) => {
        const page = state.pages[state.current];
        page.components = page.components.filter(item => item.id !== id);
        return true;
      },
    },
    sch_PrimitiveWire: { getAll: async () => [], delete: async () => true, create: async () => ({ getState_PrimitiveId: () => 'wire' }) },
    sch_Document: { save: async () => true, waitForAllDocsConsistent: async () => ({ ok: true }) },
    sys_Environment: { getEditorCurrentVersion: () => '4.1.126' },
  };
}

function action(pageUuid: string, id: string, before: string, after: string, actionId: string, state: FakeState) {
  const component = componentState(state, pageUuid, id)!;
  return {
    kind: 'set_property', actionId,
    component: { hostId: `${pageUuid}:${id}`, rawPrimitiveId: id, pageUuid, refdes: component.refdes },
    property: 'Value', before, after,
    expectedBefore: {
      hostId: `${pageUuid}:${id}`, rawPrimitiveId: id, refdes: component.refdes, name: 'cap', mpn: `MPN-${component.refdes}`,
      properties: { ...component.properties }, bomProperties: { ...component.bomProperties }, library: { ...component.library },
      pins: component.pins.map(pin => ({ ...pin })), pageUuid, schematicUuid: `sch-${pageUuid}`, sourceHash: 'x'.repeat(64),
    },
  };
}

async function runHost(state: FakeState, args: Record<string, unknown>) {
  const eda = makeEda(state);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...parameters: string[]) => (cli: unknown, edaValue: unknown) => Promise<any>;
  const fn = new AsyncFunction('__CLI__', 'eda', hostSource);
  return fn({ args }, eda);
}

test('host focuses the action page before write; same raw primitiveId on another page is untouched', async () => {
  const state = makeState();
  const expectedCanonical = powerEdaCanonicalString(snapshotOf(state));
  const result = await runHost(state, {
    action: 'apply', hostProjectUuid: 'P1', pageUuids: ['pageA', 'pageB'], expectedCanonical,
    actions: [action('pageA', 'dup', '10uF', '22uF', 'a1', state)],
  });
  assert.equal(result.status, 'applied', result.error);
  assert.equal(state.pages.pageA.components.find(item => item.id === 'dup')!.value, '22uF');
  assert.equal(state.pages.pageB.components.find(item => item.id === 'dup')!.value, '20uF');
  assert.deepEqual(state.modifyCalls.map(call => call.page), ['pageA']);
  assert.equal(result.saved, true);
  assert.equal(result.reopened, true);
  assert.equal(result.closed, true);
});

test('host returns partial with appliedActionIds and failedActionId when a later action throws', async () => {
  const state = makeState();
  state.failModifyId = 'other';
  const expectedCanonical = powerEdaCanonicalString(snapshotOf(state));
  const result = await runHost(state, {
    action: 'apply', hostProjectUuid: 'P1', pageUuids: ['pageA', 'pageB'], expectedCanonical,
    actions: [action('pageA', 'dup', '10uF', '22uF', 'a1', state), action('pageA', 'other', '1uF', '2uF', 'a2', state)],
  });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.appliedActionIds, ['a1']);
  assert.equal(result.failedActionId, 'a2');
  assert.equal(result.saved, true);
});

test('host reports closed=false and does not claim a successful reopen when closeDocument fails', async () => {
  const state = makeState();
  state.closeFailsPage = 'pageB';
  const expectedCanonical = powerEdaCanonicalString(snapshotOf(state));
  const result = await runHost(state, {
    action: 'apply', hostProjectUuid: 'P1', pageUuids: ['pageA', 'pageB'], expectedCanonical,
    actions: [action('pageA', 'dup', '10uF', '22uF', 'a1', state)],
  });
  assert.equal(result.closed, false);
  assert.equal(result.reopened, false);
  assert.equal(result.status, 'partial');
});

test('host rejects a stale full protected snapshot before any write', async () => {
  const state = makeState();
  const expectedCanonical = powerEdaCanonicalString(snapshotOf(state));
  state.pages.pageB.components[0].value = '99uF';
  const result = await runHost(state, {
    action: 'apply', hostProjectUuid: 'P1', pageUuids: ['pageA', 'pageB'], expectedCanonical,
    actions: [action('pageA', 'dup', '10uF', '22uF', 'a1', state)],
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'SOURCE_CONFLICT');
  assert.deepEqual(state.modifyCalls, []);
});


