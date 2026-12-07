// Isolated test-only entry point for interactive Schematic/PCB/BOM/CPL Studio browser acceptance.
import { resolve } from 'node:path';
import { createApp } from '../apps/server/src/app.ts';
import { ensureSeedEprj3, renderPcbSvg, type EdaBuilderProvider } from '../packages/eda-adapter/src/pcb.ts';
import { EdaConnectivitySnapshotSchema } from '../packages/contracts/src/power.ts';
import { hashText } from '../packages/eda-adapter/src/hash.ts';
import { testParts } from './research-fixtures.ts';

const sessionId = '11111111-2222-4333-8444-555555555555';
const hostProjectUuid = 'proj_host_studio01';
const schUuid = 'sch_uuid_studio01';
const pageUuid = 'page_uuid_studio01';
const pcbUuid = 'pcb_uuid_studio01';

const studioBuilder: EdaBuilderProvider = {
  async generateSchematic(targetDir, req) {
    const eprj3Path = await ensureSeedEprj3(targetDir, req.boardTitle || 'StudioBoard');
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 560" width="900" height="560"><rect x="16" y="16" width="868" height="528" fill="#ffffff" stroke="#0f172a" stroke-width="2"/><text x="60" y="70" font-family="monospace" font-size="18" fill="#0f172a">Harder Studio Schematic · 12V -> 5V -> 3.3V</text></svg>`;
    const compList = [
      {
        hostId: `${pageUuid}:c_j1`,
        rawPrimitiveId: 'c_j1',
        refdes: 'J1',
        name: 'XT30-12V',
        mpn: 'XT30PW-M',
        kind: 'external_source' as const,
        kindSource: 'eda_library' as const,
        pins: [
          { number: '1', name: 'VIN', net: 'VIN_12V', noConnect: false },
          { number: '2', name: 'GND', net: 'GND', noConnect: false },
        ],
        properties: { outputVoltageV: 12, maxCurrentA: 5 },
        pageUuid,
        schematicUuid: schUuid,
        library: { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null },
        sourceHash: hashText('j1'),
      },
      {
        hostId: `${pageUuid}:c_u1`,
        rawPrimitiveId: 'c_u1',
        refdes: 'U1',
        name: 'AMS1117-3.3',
        mpn: 'AMS1117-3.3',
        kind: 'ldo' as const,
        kindSource: 'eda_library' as const,
        pins: [
          { number: '1', name: 'GND', net: 'GND', noConnect: false },
          { number: '2', name: 'VOUT', net: 'VOUT_3V3', noConnect: false },
          { number: '3', name: 'VIN', net: 'VIN_12V', noConnect: false },
        ],
        properties: { voutV: 3.3, ioutMaxA: 1.0, dropoutV: 1.1 },
        pageUuid,
        schematicUuid: schUuid,
        library: { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null },
        sourceHash: hashText('u1'),
      },
      {
        hostId: `${pageUuid}:c_c1`,
        rawPrimitiveId: 'c_c1',
        refdes: 'C1',
        name: '22uF',
        mpn: 'GRM21BR61C226ME44L',
        kind: 'capacitor' as const,
        kindSource: 'eda_library' as const,
        pins: [
          { number: '1', name: '1', net: 'VOUT_3V3', noConnect: false },
          { number: '2', name: '2', net: 'GND', noConnect: false },
        ],
        properties: { capacitanceF: 22e-6, esrOhm: 0.008, eslH: 0.8e-9, ratedVoltageV: 16 },
        pageUuid,
        schematicUuid: schUuid,
        library: { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null },
        sourceHash: hashText('c1'),
      },
      {
        hostId: `${pageUuid}:c_u2`,
        rawPrimitiveId: 'c_u2',
        refdes: 'U2',
        name: 'STM32G030F6P6TR',
        mpn: 'STM32G030F6P6TR',
        kind: 'load' as const,
        kindSource: 'eda_library' as const,
        pins: [
          { number: '1', name: 'VDD', net: 'VOUT_3V3', noConnect: false },
          { number: '2', name: 'VSS', net: 'GND', noConnect: false },
        ],
        properties: { currentA: 0.06 },
        pageUuid,
        schematicUuid: schUuid,
        library: { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null },
        sourceHash: hashText('u2'),
      },
    ];
    const connectivitySnapshot = EdaConnectivitySnapshotSchema.parse({
      format: 'harderagent-eda-connectivity-v1',
      source: 'eda_live',
      capturedAt: new Date().toISOString(),
      originLabel: 'StudioBoard / P1',
      netlistFormat: 'JLCEDA',
      sourceHash: hashText(JSON.stringify(compList)),
      host: { sessionId, hostProjectUuid, hostProjectName: 'StudioBoard', pages: [{ uuid: pageUuid, name: 'P1' }] },
      components: compList,
      warnings: [],
    });
    const hostPage = { uuid: pageUuid, name: 'P1', schematicUuid: schUuid, schematicName: 'Schematic1' };
    return {
      eprj3Path,
      sessionId,
      hostProjectUuid,
      hostProjectName: 'StudioBoard',
      schematicUuid: schUuid,
      pageUuid,
      pcbUuid,
      exported: {
        sessionId,
        fileName: 'P1.svg',
        base64: Buffer.from(rawSvg, 'utf8').toString('base64'),
        exportedPages: [hostPage],
        focusRestored: true,
        context: { hostProjectUuid, hostProjectName: 'StudioBoard', currentDocument: { uuid: pageUuid, documentType: 1 }, pages: [hostPage] },
      },
      connectivitySnapshot,
      placedComponents: [
        { refdes: 'J1', mpn: 'XT30PW-M', lcsc: 'C429952', packageName: 'CONN-TH-XT30', libraryUuid: '0819f05c4eef4c71ace90d822a990e87', deviceUuid: '0819f05c4eef4c71ace90d822a990e87', x: 300, y: 400, rotation: 0, pins: [{ pinNumber: '1', pinName: 'VIN', x: 320, y: 400, net: 'VIN_12V' }, { pinNumber: '2', pinName: 'GND', x: 320, y: 420, net: 'GND' }] },
        { refdes: 'U1', mpn: 'AMS1117-3.3', lcsc: 'C6186', packageName: 'SOT-223', libraryUuid: '0819f05c4eef4c71ace90d822a990e87', deviceUuid: '0819f05c4eef4c71ace90d822a990e87', x: 550, y: 400, rotation: 0, pins: [{ pinNumber: '1', pinName: 'GND', x: 550, y: 420, net: 'GND' }, { pinNumber: '2', pinName: 'VOUT', x: 580, y: 400, net: 'VOUT_3V3' }, { pinNumber: '3', pinName: 'VIN', x: 520, y: 400, net: 'VIN_12V' }] },
        { refdes: 'C1', mpn: 'GRM21BR61C226ME44L', lcsc: 'C45783', packageName: 'C0805', libraryUuid: '0819f05c4eef4c71ace90d822a990e87', deviceUuid: '0819f05c4eef4c71ace90d822a990e87', x: 740, y: 400, rotation: 0, pins: [{ pinNumber: '1', pinName: '1', x: 740, y: 390, net: 'VOUT_3V3' }, { pinNumber: '2', pinName: '2', x: 740, y: 410, net: 'GND' }] },
        { refdes: 'U2', mpn: 'STM32G030F6P6TR', lcsc: 'C529330', packageName: 'TSSOP-20', libraryUuid: '0819f05c4eef4c71ace90d822a990e87', deviceUuid: '0819f05c4eef4c71ace90d822a990e87', x: 960, y: 400, rotation: 0, pins: [{ pinNumber: '1', pinName: 'VDD', x: 930, y: 390, net: 'VOUT_3V3' }, { pinNumber: '2', pinName: 'VSS', x: 930, y: 410, net: 'GND' }] },
      ],
      netSummary: [
        { net: 'GND', pinCount: 4, members: ['C1.2', 'J1.2', 'U1.1', 'U2.2'] },
        { net: 'VOUT_3V3', pinCount: 3, members: ['C1.1', 'U1.2', 'U2.1'] },
        { net: 'VIN_12V', pinCount: 2, members: ['J1.1', 'U1.3'] },
      ],
      unmatchedRequestedPins: [],
      drcViolationCount: 0,
      netlistVerified: true,
    };
  },
  async generatePcb(eprj3Path, _ids, req) {
    const parsed = {
      hostProjectUuid,
      schematicUuid: schUuid,
      pcbUuid,
      boardWidthMm: req.boardWidthMm,
      boardHeightMm: req.boardHeightMm,
      importedFromSchematic: true,
      autoRouted: req.autoRoute,
      routeState: 'completed',
      components: [
        { refdes: 'J1', name: 'XT30PW-M', packageName: 'CONN-TH-XT30', xMm: 9, yMm: 20, rotation: 0, layer: 'top' as const, padCount: 2 },
        { refdes: 'U1', name: 'AMS1117-3.3', packageName: 'SOT-223', xMm: 22, yMm: 22, rotation: 0, layer: 'top' as const, padCount: 4 },
        { refdes: 'C1', name: '22uF', packageName: 'C0805', xMm: 31, yMm: 22, rotation: 90, layer: 'top' as const, padCount: 2 },
        { refdes: 'U2', name: 'STM32G030F6P6TR', packageName: 'TSSOP-20', xMm: 42, yMm: 20, rotation: 0, layer: 'top' as const, padCount: 20 },
      ],
      pads: [
        { refdes: 'J1', padNumber: '1', net: 'VIN_12V', xMm: 9, yMm: 22.5, widthMm: 2.2, heightMm: 2.2, rotation: 0, layer: 'multi' as const, shape: 'OVAL', isThroughHole: true },
        { refdes: 'J1', padNumber: '2', net: 'GND', xMm: 9, yMm: 17.5, widthMm: 2.2, heightMm: 2.2, rotation: 0, layer: 'multi' as const, shape: 'OVAL', isThroughHole: true },
        { refdes: 'U1', padNumber: '1', net: 'GND', xMm: 20, yMm: 19, widthMm: 1.0, heightMm: 1.6, rotation: 0, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
        { refdes: 'U1', padNumber: '2', net: 'VOUT_3V3', xMm: 22, yMm: 25, widthMm: 3.0, heightMm: 1.8, rotation: 0, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
        { refdes: 'U1', padNumber: '3', net: 'VIN_12V', xMm: 24, yMm: 19, widthMm: 1.0, heightMm: 1.6, rotation: 0, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
        { refdes: 'C1', padNumber: '1', net: 'VOUT_3V3', xMm: 31, yMm: 23.2, widthMm: 1.2, heightMm: 1.0, rotation: 90, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
        { refdes: 'C1', padNumber: '2', net: 'GND', xMm: 31, yMm: 20.8, widthMm: 1.2, heightMm: 1.0, rotation: 90, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
        { refdes: 'U2', padNumber: '1', net: 'VOUT_3V3', xMm: 39, yMm: 23, widthMm: 1.5, heightMm: 0.6, rotation: 0, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
        { refdes: 'U2', padNumber: '2', net: 'GND', xMm: 45, yMm: 17, widthMm: 1.5, heightMm: 0.6, rotation: 0, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
      ],
      tracks: [
        { net: 'VIN_12V', layer: 'top' as const, x1Mm: 9, y1Mm: 22.5, x2Mm: 24, y2Mm: 22.5, widthMm: 0.5 },
        { net: 'VIN_12V', layer: 'top' as const, x1Mm: 24, y1Mm: 22.5, x2Mm: 24, y2Mm: 19, widthMm: 0.5 },
        { net: 'VOUT_3V3', layer: 'top' as const, x1Mm: 22, y1Mm: 25, x2Mm: 31, y2Mm: 23.2, widthMm: 0.45 },
        { net: 'VOUT_3V3', layer: 'top' as const, x1Mm: 31, y1Mm: 23.2, x2Mm: 39, y2Mm: 23, widthMm: 0.4 },
        { net: 'GND', layer: 'bottom' as const, x1Mm: 9, y1Mm: 17.5, x2Mm: 45, y2Mm: 17, widthMm: 0.5 },
      ],
      vias: [
        { net: 'GND', xMm: 31, yMm: 18.5, outerDiameterMm: 0.7, holeDiameterMm: 0.35 },
      ],
      ratlines: [],
      pours: req.copperPour !== false ? [
        { layer: 'top' as const, net: 'GND', insetMm: 0.4, status: 'rebuilt' as const, fillCount: 1 },
        { layer: 'bottom' as const, net: 'GND', insetMm: 0.4, status: 'rebuilt' as const, fillCount: 1 },
      ] : [],
      ratlineCount: 0,
      trackCount: 5,
      drc: { passed: true, categoryCount: 0, items: [] },
    };
    return { ...parsed, eprj3Path, svg: renderPcbSvg(parsed) };
  },
};

const { app } = await createApp({
  dataDir: process.env.DATA_DIR!,
  apiKey: '',
  settings: { modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: 'C:/mock/lceda-pro.exe' },
  partsProvider: testParts,
  edaBuilderProvider: studioBuilder,
  webRoot: resolve('apps/web/dist'),
});
await app.listen({ port: Number(process.env.PORT), host: '127.0.0.1' });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => { await app.close(); });
}
