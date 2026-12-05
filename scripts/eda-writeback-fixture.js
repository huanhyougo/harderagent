// EDA-only validation fixture for the isolated .harder-validation/eda-writeback project.
// This is NOT part of the product writeback path. It only runs on an explicit project/page
// passed by the live check script and refuses any other project UUID.
const input = __CLI__.args;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

async function context() {
  const project = await eda.dmt_Project.getCurrentProjectInfo();
  if (!project) fail('NO_PROJECT', 'No current project');
  const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
  return { projectUuid: project.uuid, projectName: project.friendlyName, pages: (pages || []).map(page => ({ uuid: page.uuid, name: page.name, schematicUuid: page.parentSchematicUuid || null })) };
}

function assertBound(context, expectedProjectUuid, pageUuid) {
  if (context.projectUuid !== expectedProjectUuid) fail('PROJECT_MISMATCH', `Expected ${expectedProjectUuid}, current ${context.projectUuid}`);
  if (!context.pages.some(page => page.uuid === pageUuid)) fail('PAGE_NOT_IN_PROJECT', `Page ${pageUuid} not in project`);
}

async function focus(pageUuid, projectUuid) {
  const tab = await eda.dmt_EditorControl.openDocument(pageUuid);
  if (!tab) fail('PAGE_OPEN_FAILED', `Cannot open ${pageUuid}`);
  if (!(await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000))) fail('PAGE_NOT_READY', `Page not ready ${pageUuid}`);
  if (!(await eda.dmt_EditorControl.activateDocument(tab))) fail('PAGE_ACTIVATE_FAILED', `Cannot activate ${pageUuid}`);
  let focused;
  for (let attempt = 0; attempt < 30; attempt++) {
    focused = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (focused?.uuid === pageUuid && focused.documentType === 1) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (focused?.uuid !== pageUuid || focused.parentProjectUuid !== projectUuid) fail('PAGE_FOCUS_MISMATCH', 'Page focus mismatch');
}

async function findDevice(name) {
  const rows = await eda.lib_Device.search(name, undefined, undefined, undefined, 100, 1);
  const device = rows.find(row => row.name === name);
  if (!device) fail('DEVICE_NOT_FOUND', `Library device not found: ${name}`);
  return device;
}

async function place(device, designator, x, y) {
  const before = new Set((await eda.sch_PrimitiveComponent.getAll('part', false) || []).map(item => item.getState_PrimitiveId()));
  const returned = await eda.sch_PrimitiveComponent.create(device, x, y, undefined, 0, false, true, true);
  const after = await eda.sch_PrimitiveComponent.getAll('part', false) || [];
  const id = (returned && returned.getState_PrimitiveId()) || after.find(item => !before.has(item.getState_PrimitiveId()))?.getState_PrimitiveId();
  if (!id) fail('CREATE_NOT_OBSERVED', `No new part after create ${designator}`);
  await eda.sch_PrimitiveComponent.modify(id, { designator });
  const component = await eda.sch_PrimitiveComponent.get(id);
  const pins = (await component.getAllPins()).map(pin => ({ number: String(pin.getState_PinNumber()), x: pin.getState_X(), y: pin.getState_Y() }));
  return { id, designator, pins };
}

async function saveReopen(pageUuid, projectUuid) {
  const saved = Boolean(await eda.sch_Document.save());
  const consistent = Boolean((await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 30000 }))?.ok);
  const tab = await eda.dmt_EditorControl.openDocument(pageUuid);
  const closed = tab ? Boolean(await eda.dmt_EditorControl.closeDocument(tab)) : false;
  await new Promise(resolve => setTimeout(resolve, 300));
  const reopenedTab = await eda.dmt_EditorControl.openDocument(pageUuid);
  const ready = reopenedTab ? Boolean(await eda.dmt_EditorControl.waitForDocumentReady(reopenedTab, 30000)) : false;
  if (ready) await eda.dmt_EditorControl.activateDocument(reopenedTab);
  const focused = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  return { saved, consistent, closed, reopened: Boolean(ready && focused?.uuid === pageUuid && focused?.parentProjectUuid === projectUuid) };
}

async function readPage(pageUuid, projectUuid) {
  await focus(pageUuid, projectUuid);
  const netlist = await eda.sch_Netlist.getNetlist('JLCEDA');
  const list = await eda.sch_PrimitiveComponent.getAll('part', false) || [];
  const components = [];
  for (const component of list) {
    components.push({
      primitiveId: component.getState_PrimitiveId(),
      designator: component.getState_Designator(),
      properties: component.getState_OtherProperty ? component.getState_OtherProperty() : {},
      library: (() => { try { const ref = component.getState_Component(); return ref ? { libraryUuid: ref.libraryUuid || null, deviceUuid: ref.uuid || null, symbolUuid: ref.symbolUuid || null, footprintUuid: ref.footprintUuid || null } : null; } catch { return null; } })(),
      pins: (await component.getAllPins()).map(pin => ({ number: String(pin.getState_PinNumber()), name: String(pin.getState_PinName()), x: pin.getState_X(), y: pin.getState_Y() })),
    });
  }
  return { pageUuid, netlist, components };
}

const contextBefore = await context();
if (input.action === 'lookup') {
  assertBound(contextBefore, input.hostProjectUuid, input.pageUuid);
  const device = await findDevice(input.name);
  return { device: { uuid: device.uuid, libraryUuid: device.libraryUuid, symbolUuid: device.symbolUuid || null, footprintUuid: device.footprintUuid || null, name: device.name, manufacturer: device.manufacturer || null, supplierPart: device.supplierId || null, otherProperty: device.otherProperty || {} } };
}

assertBound(contextBefore, input.hostProjectUuid, input.pageUuid);
if (input.action === 'reset') {
  await focus(input.pageUuid, input.hostProjectUuid);
  const wires = await eda.sch_PrimitiveWire.getAll() || [];
  if (wires.length) await eda.sch_PrimitiveWire.delete(wires.map(wire => wire.getState_PrimitiveId()));
  for (const type of ['part', 'netport', 'netflag']) {
    const list = await eda.sch_PrimitiveComponent.getAll(type, false) || [];
    if (list.length) await eda.sch_PrimitiveComponent.delete(list.map(item => item.getState_PrimitiveId()));
  }
  const device = await findDevice('10uF_C15415');
  const c1 = await place(device, 'C1', 700, 500);
  const c2 = await place(device, 'C2', 1000, 500);
  const p1 = c1.pins.find(pin => pin.number === '1');
  const p2 = c1.pins.find(pin => pin.number === '2');
  const q1 = c2.pins.find(pin => pin.number === '1');
  const q2 = c2.pins.find(pin => pin.number === '2');
  const w1 = await eda.sch_PrimitiveWire.create([p1.x, p1.y, q1.x, q1.y], 'VCC');
  const w2 = await eda.sch_PrimitiveWire.create([p2.x, p2.y, q2.x, q2.y], 'GND');
  if (!w1 || !w2) fail('WIRE_CREATE_FAILED', 'Cannot create fixture wires');
  const persist = await saveReopen(input.pageUuid, input.hostProjectUuid);
  return { fixture: { c1, c2, wires: [w1.getState_PrimitiveId(), w2.getState_PrimitiveId()] }, persist, page: await readPage(input.pageUuid, input.hostProjectUuid) };
}

if (input.action === 'manual-set') {
  await focus(input.pageUuid, input.hostProjectUuid);
  const list = await eda.sch_PrimitiveComponent.getAll('part', false) || [];
  const component = list.find(item => item.getState_Designator() === input.refdes);
  if (!component) fail('COMPONENT_NOT_FOUND', `No ${input.refdes}`);
  const primitiveId = component.getState_PrimitiveId();
  await eda.sch_PrimitiveComponent.modify(primitiveId, { otherProperty: { Value: input.value } });
  const after = await eda.sch_PrimitiveComponent.get(primitiveId);
  const persist = await saveReopen(input.pageUuid, input.hostProjectUuid);
  return { primitiveId, value: after.getState_OtherProperty().Value, persist };
}

if (input.action === 'read') {
  return await readPage(input.pageUuid, input.hostProjectUuid);
}

if (input.action === 'audit') {
  await focus(input.pageUuid, input.hostProjectUuid);
  const counts = {};
  for (const type of ['part', 'netport', 'netflag']) counts[type] = (await eda.sch_PrimitiveComponent.getAll(type, false) || []).length;
  counts.wires = (await eda.sch_PrimitiveWire.getAll() || []).length;
  return counts;
}

fail('UNSUPPORTED_ACTION', `Unsupported fixture action: ${input.action}`);
