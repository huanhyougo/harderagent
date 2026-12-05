// Maintained EDA write bridge for the power optimization workflow.
// It only runs inside an explicitly bound CLI session. Every write action is
// re-validated against the live project/page/component before it is executed.
// preview/snapshot actions are read-only. apply/undo save every affected page,
// close and reopen them, then read real properties/netlist back.
const input = __CLI__.args;

const SAFE_PROPERTIES = new Set([
  'Value', 'Tolerance', 'Voltage Rated', 'Temperature Coefficient',
  'capacitanceF', 'nominalUF', 'capacitanceUF', 'uf', 'esrOhm', 'eslH', 'eslNH',
  'ratedVoltageV', 'voltageRatingV', 'resistanceOhm', 'tolerancePct',
  'tempDeratingPct', 'biasDeratingPct', 'conditions', 'modelSource', 'modelReference',
  'HarderPartKind', 'PartKind',
  'vinMinV', 'vinMaxV', 'voutMinV', 'voutMaxV', 'voutV', 'ioutMaxA', 'iinMaxA',
  'switchingFrequencyHz', 'inductanceH', 'saturationCurrentA', 'dcrOhm',
  'droopMaxV', 'rippleMaxV', 'overshootMaxV', 'recoveryMaxMs',
  'minPhaseMarginDeg', 'maxJunctionC',
]);

const BOM_PROPERTY_KEYS = [
  'Designator', 'Manufacturer Part', 'Supplier Part', 'Supplier Footprint', 'LCSC Part Name',
  'Add into BOM', 'Convert to PCB', 'DeviceName', 'FootprintName', 'Value', 'Tolerance', 'Voltage Rated',
  'Temperature Coefficient', 'JLCPCB Part Class',
];

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value : value == null ? fallback : String(value);
}

function normalizeValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return value;
}

function sameValue(a, b) {
  const left = normalizeValue(a), right = normalizeValue(b);
  if (left === right) return true;
  if (left === null || right === null) return false;
  const ln = typeof left === 'number' ? left : Number(left);
  const rn = typeof right === 'number' ? right : Number(right);
  if (Number.isFinite(ln) && Number.isFinite(rn) && String(left).trim() !== '' && String(right).trim() !== '') {
    return Math.abs(ln - rn) <= Math.max(1e-12, Math.abs(ln) * 1e-9);
  }
  return String(left) === String(right);
}

function cleanProperties(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, item] of Object.entries(value)) {
    if (['string', 'number', 'boolean'].includes(typeof item)) out[key] = item;
  }
  return out;
}

function projectBomProperties(value) {
  const out = {};
  for (const key of BOM_PROPERTY_KEYS) if (value && value[key] !== undefined) out[key] = value[key];
  return out;
}

function canonical(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
}

function componentProjection(component) {
  return {
    rawPrimitiveId: component.rawPrimitiveId,
    refdes: component.refdes,
    name: component.name,
    mpn: component.mpn,
    properties: component.properties,
    bomProperties: component.bomProperties,
    library: component.library,
    pins: [...(component.pins || [])].sort((a, b) => text(a.number).localeCompare(text(b.number))).map(pin => ({
      number: pin.number, name: pin.name, net: pin.net ?? null, noConnect: Boolean(pin.noConnect),
    })),
    pageUuid: component.pageUuid,
    schematicUuid: component.schematicUuid,
  };
}

function canonicalSnapshot(context, pages) {
  return {
    hostProjectUuid: context.hostProjectUuid,
    hostProjectName: context.hostProjectName,
    pages: [...pages].map(page => ({ uuid: page.uuid, name: page.name, schematicUuid: page.schematicUuid ?? null })).sort((a, b) => a.uuid.localeCompare(b.uuid)),
    components: pages.flatMap(page => (page.components || []).map(component => ({ ...componentProjection(component), schematicUuid: component.schematicUuid ?? page.schematicUuid ?? null }))).sort((a, b) => `${a.pageUuid}:${a.rawPrimitiveId}`.localeCompare(`${b.pageUuid}:${b.rawPrimitiveId}`)),
  };
}

function parseJlcNetlist(value) {
  const pinNets = new Map();
  const byDesignator = new Map();
  if (typeof value !== 'string' || !value.trim()) return { pinNets, byDesignator };
  let root;
  try { root = JSON.parse(value); }
  catch { return { pinNets, byDesignator }; }
  const addComponent = component => {
    if (!component || typeof component !== 'object') return;
    const props = component.props && typeof component.props === 'object' ? component.props : {};
    const designator = text(component.designator ?? component.refdes ?? component.reference ?? props.Designator ?? component.name);
    if (!designator) return;
    const entry = byDesignator.get(designator) || { props: {}, pins: [] };
    entry.props = { ...entry.props, ...props };
    const rawPins = [];
    if (Array.isArray(component.pins)) rawPins.push(...component.pins);
    if (component.pinInfoMap && typeof component.pinInfoMap === 'object') rawPins.push(...Object.values(component.pinInfoMap));
    for (const pin of rawPins) {
      if (!pin || typeof pin !== 'object') continue;
      const number = text(pin.number ?? pin.pinNumber ?? pin.pin);
      if (!number) continue;
      const rawNet = pin.net ?? pin.netName ?? pin.net_name;
      const net = typeof rawNet === 'string' ? (rawNet.trim() || null) : rawNet && typeof rawNet === 'object' ? (text(rawNet.name ?? rawNet.net).trim() || null) : null;
      entry.pins.push({ number, name: text(pin.name ?? pin.pinName), net });
      pinNets.set(`${designator}:${number}`, net);
    }
    byDesignator.set(designator, entry);
  };
  const candidates = [];
  const visit = (node, depth) => {
    if (depth > 4 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) visit(item, depth + 1); return; }
    for (const [key, child] of Object.entries(node)) {
      if (['components', 'parts', 'devices'].includes(key)) candidates.push(child);
      else visit(child, depth + 1);
    }
  };
  visit(root, 0);
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) candidate.forEach(addComponent);
    else if (candidate && typeof candidate === 'object') Object.values(candidate).forEach(addComponent);
  }
  return { pinNets, byDesignator };
}

async function projectContext() {
  const project = await eda.dmt_Project.getCurrentProjectInfo();
  if (!project) fail('NO_PROJECT', 'No current project');
  const document = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
  const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
  return {
    hostProjectUuid: project.uuid,
    hostProjectName: project.friendlyName,
    currentDocument: document ? { uuid: document.uuid, documentType: document.documentType, parentProjectUuid: document.parentProjectUuid } : null,
    pages: (pages || []).map(page => ({
      uuid: page.uuid,
      name: page.name,
      schematicUuid: page.parentSchematicUuid || null,
      schematicName: (schematics || []).find(item => item.uuid === page.parentSchematicUuid)?.name || '',
    })),
  };
}

function assertProject(context, expectedProjectUuid) {
  if (expectedProjectUuid && context.hostProjectUuid !== expectedProjectUuid) {
    fail('PROJECT_MISMATCH', `Project mismatch: expected ${expectedProjectUuid}, current ${context.hostProjectUuid}`);
  }
  return context;
}

async function focusPage(pageUuid, expectedProjectUuid) {
  const tab = await eda.dmt_EditorControl.openDocument(pageUuid);
  if (!tab) fail('PAGE_OPEN_FAILED', `Cannot open page ${pageUuid}`);
  if (!(await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000))) fail('PAGE_NOT_READY', `Page not ready: ${pageUuid}`);
  if (!(await eda.dmt_EditorControl.activateDocument(tab))) fail('PAGE_ACTIVATE_FAILED', `Cannot activate page ${pageUuid}`);
  let focused;
  for (let attempt = 0; attempt < 30; attempt++) {
    focused = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (focused?.uuid === pageUuid && focused.documentType === 1) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (focused?.uuid !== pageUuid || focused.documentType !== 1) fail('PAGE_FOCUS_MISMATCH', `Page focus mismatch: ${pageUuid}`);
  if (expectedProjectUuid && focused.parentProjectUuid !== expectedProjectUuid) fail('PROJECT_MISMATCH', 'Project changed while focusing page');
  return tab;
}

async function readPage(pageUuid, expectedProjectUuid) {
  await focusPage(pageUuid, expectedProjectUuid);
  let netlist = '';
  const warnings = [];
  try { netlist = await eda.sch_Netlist.getNetlist('JLCEDA'); }
  catch (error) { warnings.push(`${pageUuid}: netlist read failed: ${error?.message || error}`); }
  if (typeof netlist !== 'string') netlist = text(netlist);
  const parsed = parseJlcNetlist(netlist);
  const components = [];
  let list = [];
  try { list = await eda.sch_PrimitiveComponent.getAll('part', false); }
  catch (error) { warnings.push(`${pageUuid}: component list failed: ${error?.message || error}`); }
  for (const component of list || []) {
    let primitiveId = '', designator = '', name = '';
    let library = { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null };
    let properties = {};
    try { primitiveId = component.getState_PrimitiveId(); } catch {}
    try { designator = component.getState_Designator() || ''; } catch {}
    try { name = component.getState_Name() || ''; } catch {}
    try {
      const ref = component.getState_Component();
      if (ref && typeof ref === 'object') {
        library = {
          libraryUuid: ref.libraryUuid || null,
          deviceUuid: ref.uuid || null,
          symbolUuid: ref.symbolUuid || null,
          footprintUuid: ref.footprintUuid || null,
        };
        if (!name && typeof ref.name === 'string') name = ref.name;
      }
    } catch {}
    try { properties = cleanProperties(component.getState_OtherProperty?.()); } catch {}
    let pins = [];
    try {
      const rawPins = await component.getAllPins();
      pins = (rawPins || []).map(pin => {
        const number = text(pin.getState_PinNumber?.());
        const pinName = text(pin.getState_PinName?.());
        return {
          number,
          name: pinName || number,
          net: parsed.pinNets.get(`${designator}:${number}`) ?? null,
          noConnect: Boolean(pin.getState_NoConnected?.()),
          x: typeof pin.getState_X === 'function' ? pin.getState_X() : null,
          y: typeof pin.getState_Y === 'function' ? pin.getState_Y() : null,
          rotation: typeof pin.getState_Rotation === 'function' ? pin.getState_Rotation() : null,
        };
      }).filter(pin => pin.number);
    } catch (error) { warnings.push(`${pageUuid}/${designator}: pin read failed`); }
    if (!primitiveId) continue;
    const netProps = parsed.byDesignator.get(designator)?.props || {};
    const bomProperties = projectBomProperties(cleanProperties(netProps));
    const mpn = (typeof properties['Manufacturer Part'] === 'string' && properties['Manufacturer Part']) || (typeof properties.MPN === 'string' && properties.MPN) || (typeof bomProperties['Manufacturer Part'] === 'string' && bomProperties['Manufacturer Part']) || null;
    components.push({
      rawPrimitiveId: primitiveId,
      refdes: designator,
      name,
      mpn,
      properties,
      bomProperties,
      netlistProperties: cleanProperties(netProps),
      library,
      pins,
      pageUuid,
    });
  }
  let pageName = '', schematicUuid = null;
  try { const info = await eda.dmt_Schematic.getSchematicPageInfo(pageUuid); pageName = info?.name || ''; schematicUuid = info?.parentSchematicUuid || null; } catch {}
  for (const component of components) component.schematicUuid = schematicUuid;
  return { uuid: pageUuid, name: pageName, schematicUuid, netlist, components, warnings };
}

async function readPages(pageUuids, expectedProjectUuid, options = {}) {
  const before = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  const pages = [];
  const warnings = [];
  try {
    for (const pageUuid of pageUuids) {
      const page = await readPage(pageUuid, expectedProjectUuid);
      warnings.push(...page.warnings);
      pages.push(page);
    }
  } finally {
    if (options.restoreFocus !== false && before) {
      const current = await eda.dmt_SelectControl.getCurrentDocumentInfo();
      if (current?.uuid !== before.uuid) {
        try { await eda.dmt_EditorControl.activateDocument(before.tabId); } catch {}
      }
    }
  }
  return { pages, warnings };
}

async function snapshotFor(hostProjectUuid, pageUuidsInput, restoreFocus = true) {
  const context = assertProject(await projectContext(), hostProjectUuid);
  const selected = pageUuidsInput?.length ? pageUuidsInput : context.pages.map(page => page.uuid);
  for (const pageUuid of selected) if (!context.pages.some(page => page.uuid === pageUuid)) fail('PAGE_NOT_IN_PROJECT', `Page not in project: ${pageUuid}`);
  const read = await readPages(selected, hostProjectUuid, { restoreFocus });
  return { context, pages: read.pages, warnings: read.warnings };
}

function assertExpectedComponent(current, expected, label) {
  if (!expected) return;
  const currentCanonical = canonical(componentProjection(current));
  const expectedCanonical = canonical(componentProjection({ ...expected, pageUuid: current.pageUuid, schematicUuid: current.schematicUuid }));
  if (currentCanonical !== expectedCanonical) fail('SOURCE_CONFLICT', `${label} 在 preview/apply 之间发生了变化；拒绝写入 current=${currentCanonical} expected=${expectedCanonical}`);
}

function findComponent(page, action) {
  const component = (page.components || []).find(item => item.rawPrimitiveId === action.component.rawPrimitiveId || item.rawPrimitiveId === action.rawPrimitiveId);
  if (!component) fail('COMPONENT_NOT_FOUND', `Component not found: ${action.component?.rawPrimitiveId || action.rawPrimitiveId}`);
  const refdes = action.component?.refdes ?? action.refdes;
  if (refdes && component.refdes !== refdes) fail('REFDES_MISMATCH', `Refdes mismatch for ${component.rawPrimitiveId}: expected ${refdes}, current ${component.refdes}`);
  if (action.component?.pageUuid && component.pageUuid !== action.component.pageUuid) fail('PAGE_MISMATCH', 'Component page mismatch');
  return component;
}

function validateSetProperty(page, action) {
  if (!SAFE_PROPERTIES.has(action.property)) fail('UNSUPPORTED_PROPERTY', `Property is not in the safe write whitelist: ${action.property}`);
  const component = findComponent(page, action);
  // Per-action expectedBefore is sequence-aware (a later action may run after an
  // earlier action on the same component); it is enforced at execute time, while
  // the full protected snapshot is checked before any write.
  return { component, current: normalizeValue(component.properties[action.property]) };
}

function validateAddParallel(page, action, allPages) {
  const anchor = findComponent(page, { component: action.anchor });
  if ((anchor.pins || []).length !== 2) fail('UNSUPPORTED_ANCHOR', `Parallel anchor ${anchor.refdes} must have exactly 2 pins`);
  if (action.nonPolarized !== true) fail('UNSUPPORTED_POLARITY', 'First version only supports non-polarized parallel capacitors');
  const anchorNets = new Set(anchor.pins.map(pin => pin.net).filter(Boolean));
  if (anchorNets.size !== 2 || anchor.pins.some(pin => !pin.net)) fail('UNSUPPORTED_ANCHOR_NET', `Parallel anchor ${anchor.refdes} must have two distinct, connected nets`);
  const requestedNets = [action.nets?.pin1, action.nets?.pin2].filter(Boolean);
  if (requestedNets.length !== 2 || new Set(requestedNets).size !== 2) fail('INVALID_NETS', 'Parallel action needs two distinct nets');
  for (const net of requestedNets) if (!anchorNets.has(net)) fail('NET_MISMATCH', `Requested net ${net} is not connected to anchor ${anchor.refdes}`);
  for (const other of allPages) {
    for (const component of other.components || []) {
      if (component.refdes === action.refdes) fail('REFDES_IN_USE', `Refdes already exists: ${action.refdes}`);
    }
  }
  if (!action.device?.libraryUuid || !action.device?.deviceUuid) fail('UNSUPPORTED_DEVICE', 'Parallel device needs a real libraryUuid/deviceUuid mapping');
  if (!action.device.mpn) fail('UNSUPPORTED_DEVICE', 'Parallel device needs Manufacturer Part for BOM verification');
  if (!action.device.supplierPart) fail('UNSUPPORTED_DEVICE', 'Parallel device needs Supplier Part for BOM verification');
  if (action.device.properties?.['Supplier Footprint'] === undefined) fail('UNSUPPORTED_DEVICE', 'Parallel device needs Supplier Footprint for footprint verification');
  return { anchor, anchorNets };
}

function validateDeleteComponent(page, action) {
  const component = findComponent(page, { component: action.component, rawPrimitiveId: action.rawPrimitiveId, refdes: action.refdes });
  return { component };
}

function validateActions(actions, pagesByUuid) {
  const seen = new Set();
  for (const action of actions) {
    if (!action || typeof action !== 'object') fail('INVALID_ACTION', 'Action must be an object');
    if (!action.actionId || seen.has(action.actionId)) fail('DUPLICATE_ACTION_ID', `Duplicate actionId: ${action.actionId}`);
    seen.add(action.actionId);
    const pageUuid = action.component?.pageUuid ?? action.anchor?.pageUuid ?? action.pageUuid;
    const page = pagesByUuid.get(pageUuid);
    if (!page) fail('PAGE_NOT_BOUND', `Action ${action.actionId} targets a page outside the bound page set: ${pageUuid}`);
    if (action.kind === 'set_property') validateSetProperty(page, action);
    else if (action.kind === 'add_parallel_capacitor') validateAddParallel(page, action, [...pagesByUuid.values()]);
    else if (action.kind === 'delete_component') validateDeleteComponent(page, action);
    else fail('UNSUPPORTED_ACTION', `Unsupported action kind: ${action.kind}`);
  }
}

function parallelRoute(from, to, centerX) {
  // Leave the new component away from its other pin first, then turn toward the anchor.
  // A direct horizontal-first route can cross the other pin of the new part and short
  // the two parallel nets (observed in the first real parallel attempt).
  const awayX = from.x <= centerX ? from.x - 100 : from.x + 100;
  return [[from.x, from.y, awayX, from.y], [awayX, from.y, awayX, to.y], [awayX, to.y, to.x, to.y]];
}

async function executeSetProperty(action, pageUuid, hostProjectUuid) {
  await focusPage(pageUuid, hostProjectUuid);
  const current = await eda.sch_PrimitiveComponent.get(action.component.rawPrimitiveId);
  if (!current) fail('COMPONENT_VANISHED', `Component vanished before modify: ${action.component.rawPrimitiveId}`);
  if (current.getState_Designator() !== action.component.refdes) fail('REFDES_MISMATCH', `Component designator changed: ${current.getState_Designator()}`);
  const beforeProps = cleanProperties(current.getState_OtherProperty?.());
  if (!sameValue(normalizeValue(beforeProps[action.property]), action.before)) fail('SOURCE_CONFLICT', `Property ${action.property} changed just before write`);
  if (action.expectedBefore) {
    const beforePage = await readPage(pageUuid, hostProjectUuid);
    const component = findComponent(beforePage, action);
    assertExpectedComponent(component, action.expectedBefore, `器件 ${component.refdes}`);
  }
  const updated = await eda.sch_PrimitiveComponent.modify(action.component.rawPrimitiveId, { otherProperty: { [action.property]: action.after ?? '' } });
  const after = await eda.sch_PrimitiveComponent.get(action.component.rawPrimitiveId);
  if (!after) fail('COMPONENT_VANISHED', `Component vanished after modify: ${action.component.rawPrimitiveId}`);
  const value = normalizeValue(cleanProperties(after.getState_OtherProperty?.())[action.property]);
  if (!sameValue(value, action.after ?? null)) fail('WRITE_NOT_CONFIRMED', `Property ${action.property} did not read back as expected: ${JSON.stringify(value)}`);
  return { primitiveId: updated ? action.component.rawPrimitiveId : action.component.rawPrimitiveId };
}

async function executeAddParallel(action, pageUuid, hostProjectUuid) {
  await focusPage(pageUuid, hostProjectUuid);
  const beforePage = await readPage(pageUuid, hostProjectUuid);
  const anchor = findComponent(beforePage, { component: action.anchor });
  assertExpectedComponent(anchor, action.expectedBefore, `锚点 ${anchor.refdes}`);
  const anchorNets = new Set(anchor.pins.map(pin => pin.net).filter(Boolean));
  for (const net of [action.nets.pin1, action.nets.pin2]) if (!anchorNets.has(net)) fail('NET_MISMATCH', `Requested net ${net} is no longer on anchor`);
  const beforeIds = new Set((await eda.sch_PrimitiveComponent.getAll('part', false) || []).map(item => item.getState_PrimitiveId()));
  const anchorComponent = await eda.sch_PrimitiveComponent.get(action.anchor.rawPrimitiveId);
  if (!anchorComponent) fail('ANCHOR_VANISHED', `Anchor vanished: ${action.anchor.rawPrimitiveId}`);
  const x = action.placement?.x ?? (anchorComponent.getState_X() + 300);
  const y = action.placement?.y ?? anchorComponent.getState_Y();
  const rotation = action.placement?.rotation ?? anchorComponent.getState_Rotation();
  const mirror = action.placement?.mirror ?? false;
  const created = await eda.sch_PrimitiveComponent.create(
    { libraryUuid: action.device.libraryUuid, uuid: action.device.deviceUuid },
    x, y, undefined, rotation, mirror, true, true,
  );
  const after = await eda.sch_PrimitiveComponent.getAll('part', false) || [];
  const primitiveId = (created && created.getState_PrimitiveId()) || after.find(item => !beforeIds.has(item.getState_PrimitiveId()))?.getState_PrimitiveId();
  if (!primitiveId) fail('CREATE_NOT_CONFIRMED', 'No new component appeared after create');
  await eda.sch_PrimitiveComponent.modify(primitiveId, { designator: action.refdes, otherProperty: { ...action.device.properties } });
  const component = await eda.sch_PrimitiveComponent.get(primitiveId);
  if (!component) fail('CREATE_NOT_READABLE', `New component is not readable: ${primitiveId}`);
  if (component.getState_Designator() !== action.refdes) fail('DESIGNATOR_NOT_CONFIRMED', `New component designator is ${component.getState_Designator()}, expected ${action.refdes}`);
  const anchorNetsList = [...anchorNets];
  const newPins = await component.getAllPins();
  const centerX = component.getState_X();
  const wireIds = [];
  const portPrimitiveIds = [];
  let index = 0;
  for (const pin of newPins || []) {
    const number = text(pin.getState_PinNumber?.());
    const net = action.nets?.[`pin${number}`] ?? action.nets?.[number];
    if (!net) fail('PIN_NET_MISSING', `No requested net for new pin ${number}`);
    if (!anchorNetsList.includes(net)) fail('ANCHOR_PIN_MISSING', `No anchor pin on net ${net}`);
    // Use a new net port plus an isolated short wire for each new pin instead of
    // T-junctioning into an existing WIRE group. Deleting the branch then cannot
    // delete a pre-existing VCC/GND wire group (real regression observed in undo).
    const pinX = pin.getState_X();
    const side = pinX < centerX ? -1 : pinX > centerX ? 1 : index % 2 === 0 ? -1 : 1;
    const portX = pinX + side * 300;
    const portY = pin.getState_Y() + index * 100;
    const port = await eda.sch_PrimitiveComponent.createNetPort('BI', net, portX, portY, 0, false);
    if (!port) fail('NET_PORT_CREATE_FAILED', `Cannot create net port for ${net}`);
    const portPins = await port.getAllPins();
    const portPin = (portPins || [])[0];
    if (!portPin) fail('NET_PORT_PIN_MISSING', `Net port ${net} has no pin`);
    const px = portPin.getState_X(), py = portPin.getState_Y();
    const line = Math.abs(py - pin.getState_Y()) < 1e-6
      ? [pinX, pin.getState_Y(), px, py]
      : [[pinX, pin.getState_Y(), px, pin.getState_Y()], [px, pin.getState_Y(), px, py]];
    const wire = await eda.sch_PrimitiveWire.create(line, net);
    if (!wire) fail('WIRE_CREATE_FAILED', `Cannot create parallel wire for pin ${number}`);
    wireIds.push(wire.getState_PrimitiveId());
    portPrimitiveIds.push(port.getState_PrimitiveId());
    index++;
  }
  return { primitiveId, wireIds, portPrimitiveIds, x, y, rotation, mirror };
}

async function connectedWireIds(component) {
  const pins = await component.getAllPins();
  const points = (pins || []).map(pin => [pin.getState_X(), pin.getState_Y()]);
  const wires = await eda.sch_PrimitiveWire.getAll() || [];
  const ids = [];
  for (const wire of wires) {
    let line = [];
    try { line = wire.getState_Line() || []; } catch {}
    const flat = Array.isArray(line[0]) ? line.flat() : line;
    for (let index = 0; index + 1 < flat.length; index += 2) {
      if (points.some(([x, y]) => x === flat[index] && y === flat[index + 1])) { ids.push(wire.getState_PrimitiveId()); break; }
    }
  }
  return ids;
}

async function executeDeleteComponent(action, pageUuid, hostProjectUuid) {
  await focusPage(pageUuid, hostProjectUuid);
  const component = await eda.sch_PrimitiveComponent.get(action.component.rawPrimitiveId);
  if (!component) fail('COMPONENT_NOT_FOUND', `Component not found for delete: ${action.component.rawPrimitiveId}`);
  if (action.expectedBefore) {
    const page = await readPage(pageUuid, hostProjectUuid);
    const current = findComponent(page, { component: action.component });
    assertExpectedComponent(current, action.expectedBefore, `待删除器件 ${current.refdes}`);
  }
  const wireIds = new Set(action.wirePrimitiveIds || []);
  if (action.removeConnectedWires) for (const wireId of await connectedWireIds(component)) wireIds.add(wireId);
  for (const wireId of wireIds) {
    try { await eda.sch_PrimitiveWire.delete(wireId); } catch {}
  }
  for (const primitiveId of action.extraPrimitiveIds || []) {
    try { await eda.sch_PrimitiveComponent.delete(primitiveId); } catch {}
  }
  await eda.sch_PrimitiveComponent.delete(action.component.rawPrimitiveId);
  const current = await eda.sch_PrimitiveComponent.get(action.component.rawPrimitiveId);
  if (current) fail('DELETE_NOT_CONFIRMED', `Component still exists after delete: ${action.component.rawPrimitiveId}`);
  return { deleted: true, wireIds: [...wireIds], portPrimitiveIds: [...(action.extraPrimitiveIds || [])] };
}

async function executeActions(actions, hostProjectUuid) {
  const progress = { appliedActionIds: [], added: [], failedActionId: null, failedPhase: null, error: null };
  for (const action of actions) {
    const pageUuid = action.component?.pageUuid ?? action.anchor?.pageUuid ?? action.pageUuid;
    try {
      if (action.kind === 'set_property') await executeSetProperty(action, pageUuid, hostProjectUuid);
      else if (action.kind === 'add_parallel_capacitor') progress.added.push({ actionId: action.actionId, ...(await executeAddParallel(action, pageUuid, hostProjectUuid)) });
      else if (action.kind === 'delete_component') progress.added.push({ actionId: action.actionId, ...(await executeDeleteComponent(action, pageUuid, hostProjectUuid)) });
      else fail('UNSUPPORTED_ACTION', `Unsupported action: ${action.kind}`);
      progress.appliedActionIds.push(action.actionId);
    } catch (error) {
      progress.failedActionId = action.actionId;
      progress.failedPhase = action.kind;
      progress.error = text(error?.message || error);
      break;
    }
  }
  return progress;
}

function verifyActions(actions, afterPages, beforePages) {
  const details = [];
  let propertiesMatch = true, netsMatch = true, bomMatch = true;
  const afterById = new Map();
  const beforeById = new Map();
  for (const page of afterPages) for (const component of page.components || []) afterById.set(`${page.uuid}:${component.rawPrimitiveId}`, component);
  for (const page of beforePages) for (const component of page.components || []) beforeById.set(`${page.uuid}:${component.rawPrimitiveId}`, component);
  const lastSet = new Map();
  for (const action of actions) if (action.kind === 'set_property') lastSet.set(`${action.component.pageUuid}:${action.component.rawPrimitiveId}:${action.property}`, action.actionId);
  for (const action of actions) {
    const pageUuid = action.component?.pageUuid ?? action.anchor?.pageUuid ?? action.pageUuid;
    if (action.kind === 'set_property') {
      if (lastSet.get(`${pageUuid}:${action.component.rawPrimitiveId}:${action.property}`) !== action.actionId) continue;
      const component = afterById.get(`${pageUuid}:${action.component.rawPrimitiveId}`);
      if (!component) { propertiesMatch = false; details.push(`${action.actionId}: 写入后找不到 ${pageUuid}:${action.component.rawPrimitiveId}`); continue; }
      if (!sameValue(normalizeValue(component.properties[action.property]), action.after ?? null)) { propertiesMatch = false; details.push(`${action.actionId}: 属性 ${action.property} = ${JSON.stringify(component.properties[action.property])}`); }
      const before = beforeById.get(`${pageUuid}:${action.component.rawPrimitiveId}`);
      const beforePins = new Map((before?.pins || []).map(pin => [pin.number, pin.net]));
      for (const pin of component.pins || []) if ((beforePins.get(pin.number) ?? null) !== (pin.net ?? null)) { netsMatch = false; details.push(`${action.actionId}: pin ${pin.number} 网络变化`); }
    } else if (action.kind === 'add_parallel_capacitor') {
      const entry = [...afterById.entries()].find(([key, component]) => component.refdes === action.refdes && key.startsWith(`${action.anchor.pageUuid}:`));
      if (!entry) { propertiesMatch = false; netsMatch = false; bomMatch = false; details.push(`${action.actionId}: 新增器件 ${action.refdes} 缺失`); continue; }
      const component = entry[1];
      if (!component.library.deviceUuid) { propertiesMatch = false; details.push(`${action.actionId}: 新器件没有 project library deviceUuid`); }
      if (component.library.libraryUuid !== action.device.libraryUuid) { propertiesMatch = false; details.push(`${action.actionId}: libraryUuid ${component.library.libraryUuid} != ${action.device.libraryUuid}`); }
      for (const key of Object.keys(action.device.properties || {})) if (!sameValue(component.properties[key], action.device.properties[key])) { propertiesMatch = false; details.push(`${action.actionId}: 属性 ${key} = ${JSON.stringify(component.properties[key])}`); }
      const pinNets = new Map((component.pins || []).map(pin => [pin.number, pin.net]));
      if ((pinNets.get('1') ?? null) !== action.nets.pin1) { netsMatch = false; details.push(`${action.actionId}: 新 pin1 网络 ${pinNets.get('1')}`); }
      if ((pinNets.get('2') ?? null) !== action.nets.pin2) { netsMatch = false; details.push(`${action.actionId}: 新 pin2 网络 ${pinNets.get('2')}`); }
      const bom = component.bomProperties || {};
      if (!['yes', 'true', '1'].includes(text(bom['Add into BOM']).toLowerCase())) { bomMatch = false; details.push(`${action.actionId}: Add into BOM = ${text(bom['Add into BOM'])}`); }
      if (text(bom['Manufacturer Part']) !== action.device.mpn) { bomMatch = false; details.push(`${action.actionId}: Manufacturer Part = ${text(bom['Manufacturer Part'])}`); }
      if (action.device.supplierPart && text(bom['Supplier Part']) !== action.device.supplierPart) { bomMatch = false; details.push(`${action.actionId}: Supplier Part = ${text(bom['Supplier Part'])}`); }
      if (action.device.properties['Supplier Footprint'] !== undefined && text(bom['Supplier Footprint']) !== text(action.device.properties['Supplier Footprint'])) { bomMatch = false; details.push(`${action.actionId}: Supplier Footprint = ${text(bom['Supplier Footprint'])}`); }
      if (component.library.libraryUuid !== action.device.libraryUuid) { propertiesMatch = false; details.push(`${action.actionId}: libraryUuid ${component.library.libraryUuid} != ${action.device.libraryUuid}`); }
    } else if (action.kind === 'delete_component') {
      if (afterById.has(`${pageUuid}:${action.component.rawPrimitiveId}`)) { propertiesMatch = false; details.push(`${action.actionId}: 器件未删除`); }
    }
  }
  return { propertiesMatch, netsMatch, bomMatch, details };
}

async function saveAndReopen(pageUuids, expectedProjectUuid) {
  const perPage = [];
  let allSaved = true;
  for (const pageUuid of pageUuids) {
    try {
      await focusPage(pageUuid, expectedProjectUuid);
      const saved = Boolean(await eda.sch_Document.save());
      perPage.push({ uuid: pageUuid, saved, closed: false, reopened: false });
      if (!saved) allSaved = false;
    } catch {
      perPage.push({ uuid: pageUuid, saved: false, closed: false, reopened: false });
      allSaved = false;
    }
  }
  let consistent = false;
  try { consistent = Boolean((await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 30000 }))?.ok); } catch {}
  let allClosed = true, allReopened = true;
  for (const pageUuid of pageUuids) {
    const record = perPage.find(item => item.uuid === pageUuid);
    try {
      const tab = await eda.dmt_EditorControl.openDocument(pageUuid);
      const closed = tab ? Boolean(await eda.dmt_EditorControl.closeDocument(tab)) : false;
      record.closed = closed;
      if (!closed) allClosed = false;
      await new Promise(resolve => setTimeout(resolve, 300));
      const reopenedTab = await eda.dmt_EditorControl.openDocument(pageUuid);
      let ready = false;
      if (reopenedTab) ready = Boolean(await eda.dmt_EditorControl.waitForDocumentReady(reopenedTab, 30000));
      if (!ready) ready = Boolean(await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 30000));
      if (ready) {
        try { await eda.dmt_EditorControl.activateDocument(reopenedTab || pageUuid); } catch {}
      }
      const focused = await eda.dmt_SelectControl.getCurrentDocumentInfo();
      const reopened = Boolean(ready && focused?.uuid === pageUuid && focused?.parentProjectUuid === expectedProjectUuid);
      record.reopened = reopened;
      if (!reopened) allReopened = false;
    } catch {
      record.closed = false;
      record.reopened = false;
      allClosed = false;
      allReopened = false;
    }
  }
  return { saved: allSaved && consistent, consistent, closed: allClosed, reopened: allClosed && allReopened, pages: perPage };
}

async function applyOrUndo(options) {
  const hostProjectUuid = options.hostProjectUuid;
  const context = assertProject(await projectContext(), hostProjectUuid);
  const pageUuids = (options.pageUuids && options.pageUuids.length) ? options.pageUuids : context.pages.map(page => page.uuid);
  for (const pageUuid of pageUuids) if (!context.pages.some(page => page.uuid === pageUuid)) fail('PAGE_NOT_IN_PROJECT', `Page not in project: ${pageUuid}`);
  const actions = Array.isArray(options.actions) ? options.actions : [];
  if (!actions.length) fail('NO_ACTIONS', 'No actions to execute');
  const before = await snapshotFor(hostProjectUuid, pageUuids, false);
  if (options.expectedCanonical) {
    const currentCanonical = canonical(canonicalSnapshot(before.context, before.pages));
    if (currentCanonical !== options.expectedCanonical) {
      return { status: 'failed', phase: 'precheck', error: 'SOURCE_CONFLICT: 完整受保护快照与 apply 前不一致；拒绝写入', code: 'SOURCE_CONFLICT', before, appliedActionIds: [], added: [], failedActionId: null, saved: false, consistent: false, closed: false, reopened: false, verification: { propertiesMatch: false, netsMatch: false, bomMatch: false, details: ['完整 source canonical 不一致'] } };
    }
  }
  const pagesByUuid = new Map(before.pages.map(page => [page.uuid, page]));
  try { validateActions(actions, pagesByUuid); }
  catch (error) {
    return { status: 'failed', phase: 'precheck', error: text(error?.message || error), code: error?.code || 'PRECHECK_FAILED', before, appliedActionIds: [], added: [], failedActionId: null, saved: false, consistent: false, closed: false, reopened: false, verification: { propertiesMatch: false, netsMatch: false, bomMatch: false, details: [text(error?.message || error)] } };
  }
  const progress = await executeActions(actions, hostProjectUuid);
  const persist = await saveAndReopen(pageUuids, hostProjectUuid);
  let after = null;
  try { after = await snapshotFor(hostProjectUuid, pageUuids, false); }
  catch (error) {
    return { status: 'partial', phase: 'readback', error: text(error?.message || error), code: error?.code || 'READBACK_FAILED', before, after: null, ...progress, ...persist, verification: { propertiesMatch: false, netsMatch: false, bomMatch: false, details: ['回读失败'] } };
  }
  const verification = verifyActions(actions, after.pages, before.pages);
  const allVerified = !progress.failedActionId && verification.propertiesMatch && verification.netsMatch && verification.bomMatch && persist.saved && persist.reopened && persist.closed;
  return {
    status: progress.failedActionId ? 'partial' : allVerified ? 'applied' : 'partial',
    phase: progress.failedActionId ? 'execute' : allVerified ? 'done' : 'verify',
    error: progress.failedActionId ? progress.error : allVerified ? null : `Verification failed: ${verification.details.join('; ')}`,
    code: progress.failedActionId ? 'EXECUTE_FAILED' : allVerified ? null : 'VERIFY_FAILED',
    before, after, ...persist, verification, ...progress,
  };
}

async function verifyPersisted(options) {
  const hostProjectUuid = options.hostProjectUuid;
  const context = assertProject(await projectContext(), hostProjectUuid);
  const pageUuids = (options.pageUuids && options.pageUuids.length) ? options.pageUuids : context.pages.map(page => page.uuid);
  for (const pageUuid of pageUuids) if (!context.pages.some(page => page.uuid === pageUuid)) fail('PAGE_NOT_IN_PROJECT', `Page not in project: ${pageUuid}`);
  const actions = Array.isArray(options.actions) ? options.actions : [];
  const before = await snapshotFor(hostProjectUuid, pageUuids, false);
  const persist = await saveAndReopen(pageUuids, hostProjectUuid);
  const after = await snapshotFor(hostProjectUuid, pageUuids, false);
  const verification = verifyActions(actions, after.pages, before.pages);
  const verified = verification.propertiesMatch && verification.netsMatch && verification.bomMatch && persist.saved && persist.reopened && persist.closed;
  return { status: verified ? 'applied' : 'partial', phase: 'verify-persisted', error: verified ? null : '持久化验证未通过', code: verified ? null : 'VERIFY_FAILED', before, after, ...persist, verification, appliedActionIds: actions.map(action => action.actionId), added: [], failedActionId: verified ? null : null };
}

if (!input || typeof input !== 'object') fail('INVALID_ARGS', 'Missing __CLI__.args object');
if (input.action === 'inspect') {
  const context = assertProject(await projectContext(), input.hostProjectUuid);
  return { context, clientVersion: eda.sys_Environment.getEditorCurrentVersion() };
}
if (input.action === 'snapshot') {
  const result = await snapshotFor(input.hostProjectUuid, input.pageUuids, input.restoreFocus !== false);
  return { ...result, clientVersion: eda.sys_Environment.getEditorCurrentVersion() };
}
if (input.action === 'apply' || input.action === 'undo') {
  const result = await applyOrUndo({ hostProjectUuid: input.hostProjectUuid, pageUuids: input.pageUuids, expectedCanonical: input.expectedCanonical, actions: input.actions });
  return { ...result, requestId: input.requestId || null };
}
if (input.action === 'verify-persisted') {
  const result = await verifyPersisted({ hostProjectUuid: input.hostProjectUuid, pageUuids: input.pageUuids, actions: input.actions });
  return { ...result, requestId: input.requestId || null };
}
fail('UNSUPPORTED_ACTION', `Unsupported action: ${input.action}`);

