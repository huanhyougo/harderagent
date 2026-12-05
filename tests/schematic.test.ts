import { test } from 'node:test';
import { setRequirement } from './requirement-fixtures.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';
import { createApp } from '../apps/server/src/app.ts';
import { unpackSchematic, svgWithoutGrid } from '../apps/server/src/schematics.ts';
import type { EdaContext } from '@harderagent/contracts';
import type { SchematicExport, SchematicProvider } from '@harderagent/eda-adapter';

const sessionId = randomUUID(), hostProjectUuid = 'testproject001', firstPage = 'testpage0001', secondPage = 'testpage0002';
const context: EdaContext = { sessionId, hostProjectUuid, hostProjectName: 'Test fixture', currentDocument: { uuid: 'originalpcb01', documentType: 3 }, pages: [
  { uuid: firstPage, name: 'power', schematicUuid: 'testschematic01', schematicName: 'fixture' },
  { uuid: secondPage, name: 'sensor', schematicUuid: 'testschematic01', schematicName: 'fixture' },
] };
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200"><path d="M10 10L390 190"/></svg>';
const exported: SchematicExport = { sessionId, context, fileName: 'fixture.zip', focusRestored: true, exportedPages: context.pages, base64: Buffer.from(zipSync({ 'SCH_fixture_1-power_2026-10-14.svg': strToU8(svg), 'SCH_fixture_2-sensor_2026-10-14.svg': strToU8(svg), 'notes.txt': strToU8('not an SVG') })).toString('base64') };
const provider: SchematicProvider = { context: async () => context, capture: async () => exported };
const defaults = { modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: '' };

test('clean SVG view removes the JLCEDA background grid and preserves all circuit and annotation objects', () => {
  const defs = '<defs><pattern id="gridPattern"><g id="gridCell"><path d="M0 0L10 0"/></g></pattern><pattern id="hatchPattern"/></defs>';
  const background = '<rect x="-10" y="-10" width="420" height="220" fill="url(#gridPattern)" stroke="none"/>';
  const content = '<path id="wire1" d="M10 10L390 190"/><text x="20" y="20">R1 10k</text><rect x="0" y="0" width="40" height="20" fill="url(#gridPattern)" stroke="none"/><rect id="component1" x="0" y="0" width="400" height="200" fill="url(#gridPattern)" stroke="none"/><rect x="0" y="0" width="400" height="200" fill="url(#hatchPattern)" stroke="none"/>';
  const wrap = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">${inner}</svg>`;
  assert.equal(svgWithoutGrid(wrap(defs + background + content)), wrap(defs + content));
  assert.equal(svgWithoutGrid(svg), svg);
});

test('clean SVG preview and download preserve the original stored host export', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'harder-clean-svg-'));
  const background = '<rect x="0" y="0" width="400" height="200" fill="url(#gridPattern)" stroke="none"/>';
  const original = svg.replace('<path', '<defs><pattern id="gridPattern"/></defs>' + background + '<path');
  const cleanProvider: SchematicProvider = { context: async () => context, capture: async () => ({ ...exported, fileName: 'one.svg', exportedPages: [context.pages[0]], base64: Buffer.from(original).toString('base64') }) };
  const c = await createApp({ dataDir, settings: defaults, schematicProvider: cleanProvider });
  t.after(async () => { await c.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const project = c.store.createProject('Clean SVG fixture');
  const snapshot = await c.schematics.capture(project.id, { baseRevision: 0, sessionId, hostProjectUuid, pageUuid: firstPage });
  const id = snapshot.pages[0].artifactId;
  const route = `/api/projects/${project.id}/schematic/svg/${id}`;
  const preview = await c.app.inject(`${route}?view=clean-v1`);
  assert.equal(preview.statusCode, 200); assert.equal(preview.body, original.replace(background, ''));
  const download = await c.app.inject(`${route}?view=clean-v1&download=1`);
  assert.equal(download.body, preview.body); assert.match(download.headers['content-disposition']!, /-clean.svg/);
  assert.equal((await c.app.inject(route)).body, original);
  assert.equal((await c.app.inject(`/api/projects/${project.id}/artifacts/${id}`)).body, original);
  assert.equal((await c.app.inject(`${route}?view=unknown`)).statusCode, 400);
  const metadata = c.store.artifact(project.id, id);
  assert.equal(await readFile(join(dataDir, 'artifacts', metadata.file), 'utf8'), original);
  assert.equal(metadata.metadata.size, Buffer.byteLength(original));
});

test('SVG snapshots unpack multi-page exports, persist and remain isolated from other projects', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'harder-schematic-'));
  const apps: Awaited<ReturnType<typeof createApp>>[] = [];
  t.after(async () => { for (const c of apps.reverse()) await c.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const c = await createApp({ dataDir, settings: defaults, schematicProvider: provider }); apps.push(c);
  const project = c.store.createProject('Preview fixture'), other = c.store.createProject('Other');
  assert.equal((await c.app.inject('/api/eda/schematic-context')).json().pages.length, 2);
  const response = await c.app.inject({ method: 'POST', url: `/api/projects/${project.id}/schematic`, payload: { baseRevision: 0, sessionId, hostProjectUuid, pageUuid: secondPage } });
  assert.equal(response.statusCode, 201);
  const snapshot = response.json();
  assert.equal(snapshot.pages.length, 2);
  assert.equal(snapshot.pages[1].hostPageUuid, secondPage);
  assert.equal(snapshot.checks, 'not_executed');
  const imagePath = `/api/projects/${project.id}/schematic/svg/${snapshot.pages[0].artifactId}`;
  const image = await c.app.inject(imagePath);
  assert.equal(image.body, svg);
  assert.ok(image.headers['content-security-policy']?.includes('sandbox'));
  assert.equal(image.headers['x-content-type-options'], 'nosniff');
  assert.equal((await c.app.inject(`/api/projects/${other.id}/schematic/svg/${snapshot.pages[0].artifactId}`)).statusCode, 404);
  const json = (await c.app.inject({ method: 'POST', url: `/api/projects/${project.id}/exports`, payload: {} })).json();
  assert.equal((await c.app.inject(`/api/projects/${project.id}/schematic/svg/${json.id}`)).statusCode, 404);
  await c.app.close();
  const reopened = await createApp({ dataDir, settings: defaults, schematicProvider: provider }); apps.push(reopened);
  assert.equal(reopened.store.schematic(project.id)!.id, snapshot.id);
  assert.equal((await reopened.app.inject(imagePath)).body, svg);
});

test('mismatched targets, concurrent reads and revisions changed during capture cannot replace snapshots', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'harder-schematic-revision-'));
  let mode = 'valid', finish: () => void = () => {};
  const c = await createApp({ dataDir, settings: defaults, schematicProvider: { context: provider.context, capture: async () => {
    if (mode === 'delay') await new Promise<void>(r => { finish = r; });
    return mode === 'mismatch' ? { ...exported, context: { ...context, hostProjectUuid: 'anotherproject' } } : exported;
  } } });
  t.after(async () => { finish(); await c.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const project = c.store.createProject('Revision fixture');
  const target = { baseRevision: 0, sessionId, hostProjectUuid, pageUuid: firstPage };
  const saved = await c.schematics.capture(project.id, target);
  mode = 'mismatch';
  await assert.rejects(c.schematics.capture(project.id, target), /不一致/);
  mode = 'delay';
  const delayed = c.schematics.capture(project.id, target);
  assert.throws(() => c.schematics.capture(project.id, target), /正在读取/);
  setRequirement(c.store, project.id, 'New requirement revision');
  finish();
  await assert.rejects(delayed, /修订改变/);
  assert.equal(c.store.schematic(project.id)!.id, saved.id);
  assert.throws(() => c.schematics.capture(project.id, target), /修订已改变/);
});

test('invalid SVG files, unsafe archive sizes and missing dimensions are refused', () => {
  assert.throws(() => unpackSchematic({ ...exported, fileName: 'one.svg', base64: Buffer.from('<html>No SVG</html>').toString('base64') }), /SVG/);
  assert.throws(() => unpackSchematic({ ...exported, fileName: 'one.svg', base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64') }), /尺寸/);
  const tooLarge = zipSync({ 'large.svg': new Uint8Array(8_000_001) });
  assert.throws(() => unpackSchematic({ ...exported, base64: Buffer.from(tooLarge).toString('base64') }), /超过/);
});

test('the maintained host export restores PCB focus and never overrides user navigation', async () => {
  const code = await readFile(new URL('../packages/eda-adapter/src/schematic-read.js', import.meta.url), 'utf8');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const invoke = new AsyncFunction('eda', '__CLI__', code);
  const original = { uuid: 'originalpcb01', documentType: 3, tabId: 'pcb-tab', parentProjectUuid: hostProjectUuid };
  let current = original, navigated = false, opened = 0;
  const activations: string[] = [];
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: hostProjectUuid, friendlyName: 'Fixture only' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => current },
    dmt_Schematic: { getAllSchematicsInfo: async () => [{ uuid: 'testschematic01', name: 'fixture' }], getAllSchematicPagesInfo: async () => context.pages.map(p => ({ ...p, parentSchematicUuid: p.schematicUuid })) },
    dmt_EditorControl: {
      openDocument: async () => { opened++; return 'page-tab'; },
      activateDocument: async (tab: string) => { activations.push(tab); current = tab === 'pcb-tab' ? original : { uuid: firstPage, documentType: 1, tabId: 'page-tab', parentProjectUuid: hostProjectUuid }; return true; },
    },
    sch_ManufactureData: { getSvgFile: async () => { if (navigated) current = { ...original, uuid: 'usernewpage01', tabId: 'new-tab' }; return new File([svg], 'one.svg'); } },
  };
  const args = { args: { action: 'export', hostProjectUuid, pageUuid: firstPage } };
  const result = await invoke(eda, args);
  assert.equal(result.focusRestored, true);
  assert.equal(current.uuid, original.uuid);
  assert.equal(Buffer.from(result.base64, 'base64').toString(), svg);
  navigated = true; activations.length = 0;
  await assert.rejects(invoke(eda, args), /Focus changed/);
  assert.equal(current.uuid, 'usernewpage01');
  assert.ok(!activations.includes('pcb-tab'));
  const before = opened;
  await assert.rejects(invoke(eda, { args: { ...args.args, hostProjectUuid: 'wrongproject' } }), /Project changed/);
  assert.equal(opened, before);
});
