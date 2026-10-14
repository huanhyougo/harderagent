// Maintained export-only bridge. Never creates, modifies, saves or closes a design.
const input = __CLI__.args;
async function context() {
  const project = await eda.dmt_Project.getCurrentProjectInfo();
  if (!project) throw new Error('No current project');
  const document = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
  const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
  return {
    hostProjectUuid: project.uuid, hostProjectName: project.friendlyName,
    currentDocument: document ? { uuid: document.uuid, documentType: document.documentType } : null,
    pages: pages.map(p => ({ uuid: p.uuid, name: p.name, schematicUuid: p.parentSchematicUuid, schematicName: schematics.find(s => s.uuid === p.parentSchematicUuid)?.name || '' })),
  };
}
const before = await context();
if (input.action === 'context') return before;
if (input.action !== 'export' || before.hostProjectUuid !== input.hostProjectUuid) throw new Error('Project changed; refresh the target');
const target = before.pages.find(p => p.uuid === input.pageUuid);
if (!target) throw new Error('Target page is not in the bound project');
const original = await eda.dmt_SelectControl.getCurrentDocumentInfo();
if (original?.parentProjectUuid && original.parentProjectUuid !== input.hostProjectUuid) throw new Error('Project changed before page activation');
let result, focusRestored = null;
try {
  const tab = await eda.dmt_EditorControl.openDocument(target.uuid);
  if (!tab || !await eda.dmt_EditorControl.activateDocument(tab)) throw new Error('Cannot activate the target page');
  let focused;
  for (let attempt = 0; attempt < 15; attempt++) {
    focused = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (focused?.uuid === target.uuid && focused.documentType === 1) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (focused?.uuid !== target.uuid || focused.documentType !== 1 || focused.parentProjectUuid !== input.hostProjectUuid) throw new Error('Target page focus does not match');
  const file = await eda.sch_ManufactureData.getSvgFile('harder-schematic');
  if (!file || file.size > 16_000_000) throw new Error('No SVG returned or export is too large');
  const after = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (after?.uuid !== target.uuid || after.parentProjectUuid !== input.hostProjectUuid) throw new Error('Focus changed during export; result discarded');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 32768) chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  result = { context: before, fileName: file.name, base64: btoa(chunks.join('')), exportedPages: before.pages.filter(p => p.schematicUuid === target.schematicUuid) };
} finally {
  const current = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (original && original.uuid !== target.uuid) {
    // Do not steal focus if the user navigated elsewhere during the read.
    focusRestored = current?.uuid === target.uuid ? await eda.dmt_EditorControl.activateDocument(original.tabId) : false;
  }
}
return { ...result, focusRestored };
