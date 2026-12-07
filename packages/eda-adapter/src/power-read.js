// Maintained read-only bridge: reads schematic components, pins and JLCEDA netlist.
// It never creates, modifies, saves or closes a design.
const input = __CLI__.args;

async function context() {
  const project = await eda.dmt_Project.getCurrentProjectInfo();
  if (!project) throw new Error('No current project');
  const document = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
  const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
  return {
    hostProjectUuid: project.uuid,
    hostProjectName: project.friendlyName,
    currentDocument: document ? { uuid: document.uuid, documentType: document.documentType } : null,
    pages: pages.map(p => ({
      uuid: p.uuid, name: p.name, schematicUuid: p.parentSchematicUuid,
      schematicName: schematics.find(s => s.uuid === p.parentSchematicUuid)?.name || '',
    })),
  };
}

const before = await context();
if (input.action === 'context') return before;
if (input.action !== 'read') throw new Error('Unsupported action');
if (before.hostProjectUuid !== input.hostProjectUuid) throw new Error('Project changed; refresh the target');
const requested = Array.isArray(input.pageUuids) && input.pageUuids.length ? input.pageUuids : before.pages.map(p => p.uuid);
const targets = requested.map(uuid => {
  const page = before.pages.find(p => p.uuid === uuid);
  if (!page) throw new Error('Requested page is not in the bound project');
  return page;
});
const original = await eda.dmt_SelectControl.getCurrentDocumentInfo();
if (original?.parentProjectUuid && original.parentProjectUuid !== input.hostProjectUuid) throw new Error('Project changed before page activation');
const warnings = [];
let focusRestored = null;
const pages = [];
try {
  for (const target of targets) {
    const tab = await eda.dmt_EditorControl.openDocument(target.uuid);
    if (!tab) throw new Error(`Cannot open page ${target.name}`);
    if (!(await eda.dmt_EditorControl.waitForDocumentReady(tab))) throw new Error(`Page is not ready: ${target.name}`);
    if (!await eda.dmt_EditorControl.activateDocument(tab)) throw new Error(`Cannot activate page ${target.name}`);
    let focused;
    for (let attempt = 0; attempt < 20; attempt++) {
      focused = await eda.dmt_SelectControl.getCurrentDocumentInfo();
      if (focused?.uuid === target.uuid && focused.documentType === 1) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (focused?.uuid !== target.uuid || focused.documentType !== 1 || focused.parentProjectUuid !== input.hostProjectUuid) throw new Error(`Page focus mismatch: ${target.name}`);
    let netlist = '';
    try {
      netlist = await eda.sch_Netlist.getNetlist('JLCEDA');
    } catch (error) {
      warnings.push(`${target.name}: 读取 JLCEDA 网表失败：${error?.message || error}`);
    }
    if (typeof netlist !== 'string') netlist = String(netlist || '');
    const netPropsByDesignator = new Map();
    try {
      const root = netlist.trim() ? JSON.parse(netlist) : null;
      const walkNet = (node, depth = 0) => {
        if (depth > 4 || !node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(item => walkNet(item, depth + 1)); return; }
        const obj = node;
        const props = obj.props && typeof obj.props === 'object' ? obj.props : null;
        const des = String(obj.designator ?? obj.refdes ?? obj.reference ?? props?.Designator ?? '').trim();
        if (des && props) netPropsByDesignator.set(des, { ...(netPropsByDesignator.get(des) || {}), ...props });
        for (const child of Object.values(obj)) walkNet(child, depth + 1);
      };
      walkNet(root);
    } catch {}
    const components = [];
    let list = [];
    try { list = await eda.sch_PrimitiveComponent.getAll('part', false); }
    catch (error) { warnings.push(`${target.name}: 读取器件失败：${error?.message || error}`); }
    for (const component of list || []) {
      let componentId = '', designator = '', name = '', mpn = null;
      let library = { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null };
      let properties = {};
      let pins = [];
      try { componentId = component.getState_PrimitiveId(); } catch {}
      try { designator = component.getState_Designator() || ''; } catch {}
      try { name = component.getState_Name() || ''; } catch {}
      try {
        const ref = component.getState_Component();
        if (ref && typeof ref === 'object') {
          library = {
            libraryUuid: ref.libraryUuid || null, deviceUuid: ref.uuid || null,
            symbolUuid: ref.symbolUuid || null, footprintUuid: ref.footprintUuid || null,
          };
          if (typeof ref.name === 'string') name = name || ref.name;
        }
      } catch {}
      try {
        const other = component.getState_OtherProperty?.();
        if (other && typeof other === 'object') properties = other;
      } catch {}
      try {
        const rawPins = await component.getAllPins();
        pins = (rawPins || []).map(pin => ({
          number: String(pin.getState_PinNumber?.() ?? ''),
          name: String(pin.getState_PinName?.() ?? ''),
          noConnect: Boolean(pin.getState_NoConnected?.()),
        })).filter(pin => pin.number);
      } catch (error) { warnings.push(`${target.name}/${designator}: 读取引脚失败`); }
      if (!componentId) continue;
      for (const [key, value] of Object.entries(properties)) {
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') delete properties[key];
      }
      const netProps = netPropsByDesignator.get(designator) || {};
      if (typeof properties['Manufacturer Part'] === 'string' && properties['Manufacturer Part']) mpn = properties['Manufacturer Part'];
      else if (typeof properties.MPN === 'string' && properties.MPN) mpn = properties.MPN;
      else if (typeof netProps['Manufacturer Part'] === 'string' && netProps['Manufacturer Part']) mpn = netProps['Manufacturer Part'];
      else if (typeof netProps.MPN === 'string' && netProps.MPN) mpn = netProps.MPN;
      components.push({ componentId, designator, name, mpn, properties, library, pins });
    }
    pages.push({ uuid: target.uuid, name: target.name, netlist, components });
  }
} finally {
  const current = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (original && current?.uuid !== original.uuid) {
    // Do not steal focus if the user navigated elsewhere during the read.
    focusRestored = current?.parentProjectUuid === input.hostProjectUuid && current?.uuid === targets.at(-1)?.uuid
      ? await eda.dmt_EditorControl.activateDocument(original.tabId) : false;
  }
}
return { context: before, pages, focusRestored, warnings };
