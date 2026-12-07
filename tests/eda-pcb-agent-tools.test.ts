import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../apps/server/src/app.js';
import { ensureSeedEprj3, renderPcbSvg, type EdaBuilderProvider } from '../packages/eda-adapter/src/pcb.js';
import { EdaConnectivitySnapshotSchema } from '../packages/contracts/src/power.js';
import { PcbSnapshotSchema, SchematicGenerationReportSchema } from '../packages/contracts/src/pcb.js';
import { hashText } from '../packages/eda-adapter/src/hash.js';
import { testParts } from './research-fixtures.js';
import { sendModel } from './model-stream-fixtures.js';

function streamSseResponse(res: import('node:http').ServerResponse, message: { content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }) {
  sendModel(res, { choices: [{ message }] });
}

test('ensureSeedEprj3 生成完整隔离的 .eprj3 目录骨架且 renderPcbSvg 输出合规 2D 版图 SVG', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'harder-pcb-unit-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const eprj3Path = await ensureSeedEprj3(join(dir, 'proj1'), 'AI Demo Board');
  const manifest = JSON.parse(await readFile(eprj3Path, 'utf8'));
  assert.equal(manifest.format, 'folder');
  assert.equal(manifest.name, 'AI_Demo_Board');
  assert.ok(manifest.default_sheet);

  const svg = renderPcbSvg({
    boardWidthMm: 45,
    boardHeightMm: 32,
    routeState: 'completed',
    components: [{ refdes: 'U1', name: 'AMS1117-3.3', packageName: 'SOT-223', xMm: 22, yMm: 16, rotation: 0, layer: 'top', padCount: 4 }],
    pads: [{ refdes: 'U1', padNumber: '1', net: 'GND', xMm: 20, yMm: 14, widthMm: 1.2, heightMm: 1.5, rotation: 0, layer: 'top', shape: 'RECT', isThroughHole: false }],
    tracks: [{ net: 'GND', layer: 'top', x1Mm: 10, y1Mm: 14, x2Mm: 20, y2Mm: 14, widthMm: 0.4 }],
    vias: [{ net: 'GND', xMm: 15, yMm: 14, outerDiameterMm: 0.6, holeDiameterMm: 0.3 }],
    ratlines: [],
    pours: [
      { layer: 'top', net: 'GND', insetMm: 0.4, status: 'rebuilt', fillCount: 1 },
      { layer: 'bottom', net: 'GND', insetMm: 0.4, status: 'border_only', fillCount: 0 },
    ],
    drc: { passed: true, categoryCount: 0, items: [] },
  });
  assert.ok(svg.includes('<svg'));
  assert.ok(svg.includes('pour-mask-top'));
  assert.ok(svg.includes('POUR GND(2L)'));
  assert.ok(svg.includes('45.0 mm'));
  assert.ok(svg.includes('32.0 mm'));
  assert.ok(svg.includes('U1'));
  assert.ok(svg.includes('DRC PASS'));
});

test('主 Agent 通过对话工具链完成 AI 分析、AI 画原理图、AI 画 PCB 与电源树稳态分析全闭环并自动对齐修订号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'harder-agent-eda-loop-'));
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const hostProjectUuid = 'proj_host_12345678';
  const schUuid = 'sch_uuid_12345678';
  const pageUuid = 'page_uuid_12345678';
  const pcbUuid = 'pcb_uuid_12345678';

  const mockBuilder: EdaBuilderProvider = {
    async generateSchematic(targetDir, req) {
      const eprj3Path = await ensureSeedEprj3(targetDir, req.boardTitle || 'MockBoard');
      const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500" width="800" height="500"><rect x="10" y="10" width="780" height="480" fill="none" stroke="#000"/></svg>`;
      const compList = [
        {
          hostId: `${pageUuid}:c_j1`,
          rawPrimitiveId: 'c_j1',
          refdes: 'J1',
          name: 'USB-5V',
          mpn: 'TYPE-C-6P',
          kind: 'external_source' as const,
          kindSource: 'eda_library' as const,
          pins: [
            { number: '1', name: 'VBUS', net: 'VIN_5V', noConnect: false },
            { number: '2', name: 'GND', net: 'GND', noConnect: false },
          ],
          properties: { outputVoltageV: 5, maxCurrentA: 2 },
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
            { number: '3', name: 'VIN', net: 'VIN_5V', noConnect: false },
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
          name: '10uF',
          mpn: 'CL21A106KAYNNNE',
          kind: 'capacitor' as const,
          kindSource: 'eda_library' as const,
          pins: [
            { number: '1', name: '1', net: 'VOUT_3V3', noConnect: false },
            { number: '2', name: '2', net: 'GND', noConnect: false },
          ],
          properties: { capacitanceF: 10e-6, esrOhm: 0.015, eslH: 1e-9, ratedVoltageV: 25 },
          pageUuid,
          schematicUuid: schUuid,
          library: { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null },
          sourceHash: hashText('c1'),
        },
        {
          hostId: `${pageUuid}:c_u2`,
          rawPrimitiveId: 'c_u2',
          refdes: 'U2',
          name: 'STM32G030F6P6',
          mpn: 'STM32G030F6P6',
          kind: 'load' as const,
          kindSource: 'eda_library' as const,
          pins: [
            { number: '1', name: 'VDD', net: 'VOUT_3V3', noConnect: false },
            { number: '2', name: 'VSS', net: 'GND', noConnect: false },
          ],
          properties: { currentA: 0.05 },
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
        originLabel: 'MockBoard / P1',
        netlistFormat: 'JLCEDA',
        sourceHash: hashText(JSON.stringify(compList)),
        host: { sessionId, hostProjectUuid, hostProjectName: 'MockBoard', pages: [{ uuid: pageUuid, name: 'P1' }] },
        components: compList,
        warnings: [],
      });
      const hostPage = { uuid: pageUuid, name: 'P1', schematicUuid: schUuid, schematicName: 'Schematic1' };
      return {
        eprj3Path,
        sessionId,
        hostProjectUuid,
        hostProjectName: 'MockBoard',
        schematicUuid: schUuid,
        pageUuid,
        pcbUuid,
        exported: {
          sessionId,
          fileName: 'P1.svg',
          base64: Buffer.from(rawSvg, 'utf8').toString('base64'),
          exportedPages: [hostPage],
          focusRestored: true,
          context: { hostProjectUuid, hostProjectName: 'MockBoard', currentDocument: { uuid: pageUuid, documentType: 1 }, pages: [hostPage] },
        },
        connectivitySnapshot,
        placedComponents: req.components.map((c, idx) => ({
          refdes: c.refdes,
          mpn: c.query,
          lcsc: c.lcsc ?? 'C6186',
          packageName: 'SOT-223',
          libraryUuid: '0819f05c4eef4c71ace90d822a990e87',
          deviceUuid: '0819f05c4eef4c71ace90d822a990e87',
          x: 300 + idx * 200,
          y: 400,
          rotation: 0,
          pins: Object.entries(c.pinNets).map(([pinNumber, net]) => ({ pinNumber, pinName: pinNumber, x: 310, y: 400, net })),
        })),
        netSummary: [
          { net: 'VIN_5V', pinCount: 2, members: ['J1.1', 'U1.3'] },
          { net: 'VOUT_3V3', pinCount: 3, members: ['C1.1', 'U1.2', 'U2.1'] },
          { net: 'GND', pinCount: 4, members: ['C1.2', 'J1.2', 'U1.1', 'U2.2'] },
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
          { refdes: 'J1', name: 'TYPE-C-6P', packageName: 'USB-C', xMm: 8, yMm: 18, rotation: 0, layer: 'top' as const, padCount: 2 },
          { refdes: 'U1', name: 'AMS1117-3.3', packageName: 'SOT-223', xMm: 22, yMm: 18, rotation: 0, layer: 'top' as const, padCount: 4 },
          { refdes: 'C1', name: '10uF', packageName: 'C0805', xMm: 30, yMm: 18, rotation: 90, layer: 'top' as const, padCount: 2 },
          { refdes: 'U2', name: 'STM32G030F6P6', packageName: 'TSSOP-20', xMm: 38, yMm: 18, rotation: 0, layer: 'top' as const, padCount: 20 },
        ],
        pads: [
          { refdes: 'J1', padNumber: '1', net: 'VIN_5V', xMm: 8, yMm: 17, widthMm: 1.0, heightMm: 1.4, rotation: 0, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
          { refdes: 'U1', padNumber: '2', net: 'VOUT_3V3', xMm: 22, yMm: 18, widthMm: 1.2, heightMm: 1.5, rotation: 0, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
          { refdes: 'C1', padNumber: '2', net: 'GND', xMm: 30, yMm: 19, widthMm: 1.0, heightMm: 1.2, rotation: 90, layer: 'top' as const, shape: 'RECT', isThroughHole: false },
        ],
        tracks: [
          { net: 'VIN_5V', layer: 'top' as const, x1Mm: 8, y1Mm: 17, x2Mm: 22, y2Mm: 17, widthMm: 0.4 },
          { net: 'VOUT_3V3', layer: 'top' as const, x1Mm: 22, y1Mm: 18, x2Mm: 38, y2Mm: 18, widthMm: 0.4 },
        ],
        vias: [],
        ratlines: [],
        pours: req.copperPour !== false ? [
          { layer: 'top' as const, net: 'GND', insetMm: 0.4, status: 'rebuilt' as const, fillCount: 1 },
          { layer: 'bottom' as const, net: 'GND', insetMm: 0.4, status: 'rebuilt' as const, fillCount: 1 },
        ] : [],
        ratlineCount: 0,
        trackCount: 2,
        drc: { passed: true, categoryCount: 0, items: [] },
      };
      return { ...parsed, eprj3Path, svg: renderPcbSvg(parsed) };
    },
  };

  let llmStep = 0;
  const mockLlm = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      llmStep++;
      if (llmStep === 1) {
        return streamSseResponse(res, { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_project', arguments: '{}' } }] });
      }
      if (llmStep === 2) {
        const toolMsg = JSON.parse(body.messages.at(-1).content);
        const input = toolMsg.requirements.pendingInput;
        return streamSseResponse(res, {
          content: null,
          tool_calls: [{
            id: 'c2',
            type: 'function',
            function: {
              name: 'propose_requirements',
              arguments: JSON.stringify({
                inputId: input.id,
                baseRevision: 0,
                classification: 'requirement_change',
                changes: [{
                  operation: 'upsert',
                  item: {
                    key: 'supply.vout',
                    name: '输出供电电压',
                    moduleKey: 'power',
                    category: 'electrical',
                    value: 3.3,
                    unit: 'V',
                    originalText: '3.3V',
                    conditions: '',
                    source: { kind: 'user_message', referenceId: input.id, quote: '3.3V', page: null, formula: null, inputItemIds: [] },
                    locked: true,
                    acceptance: 'specified',
                    verification: 'unverified',
                    verificationMethod: 'unspecified',
                  },
                }],
              }),
            },
          }],
        });
      }
      if (llmStep === 3) {
        return streamSseResponse(res, {
          content: null,
          tool_calls: [{
            id: 'c3',
            type: 'function',
            function: {
              name: 'schematic_generate',
              arguments: JSON.stringify({
                boardTitle: 'STM32_Power_Demo',
                syncToPower: true,
                components: [
                  { refdes: 'J1', query: 'USB-C', pinNets: { '1': 'VIN_5V', '2': 'GND' } },
                  { refdes: 'U1', query: 'AMS1117-3.3', lcsc: 'C6186', pinNets: { '1': 'GND', '2': 'VOUT_3V3', '3': 'VIN_5V' } },
                  { refdes: 'C1', query: '10uF 0805', pinNets: { '1': 'VOUT_3V3', '2': 'GND' } },
                  { refdes: 'U2', query: 'STM32G030F6P6', pinNets: { '1': 'VOUT_3V3', '2': 'GND' } },
                ],
              }),
            },
          }],
        });
      }
      if (llmStep === 4) {
        return streamSseResponse(res, {
          content: null,
          tool_calls: [{
            id: 'c4',
            type: 'function',
            function: {
              name: 'pcb_generate_layout',
              arguments: JSON.stringify({ boardWidthMm: 48, boardHeightMm: 36, autoRoute: true }),
            },
          }],
        });
      }
      if (llmStep === 5) {
        return streamSseResponse(res, {
          content: null,
          tool_calls: [{
            id: 'c5',
            type: 'function',
            function: {
              name: 'power_configure_tree',
              arguments: JSON.stringify({
                stageUpdates: [
                  { refdes: 'J1', voutTypicalV: 5.0, ioutMaxA: 2.0 },
                  { refdes: 'U1', voutTypicalV: 3.3, ioutMaxA: 1.0, efficiency: 0.66, dropoutV: 1.1 },
                ],
                loadUpdates: [{ refdesOrName: 'U2', currentA: 0.08 }],
                pulseScenario: { name: 'MCU 动态脉冲', targetLoadRefdesOrName: 'U2', baseCurrentA: 0.05, peakCurrentA: 0.35 },
              }),
            },
          }],
        });
      }
      if (llmStep === 6) {
        return streamSseResponse(res, {
          content: null,
          tool_calls: [{
            id: 'c6',
            type: 'function',
            function: {
              name: 'power_run_analysis',
              arguments: JSON.stringify({ closedLoopEngine: 'ngspice' }),
            },
          }],
        });
      }
      if (llmStep === 7) {
        return streamSseResponse(res, {
          content: null,
          tool_calls: [{
            id: 'c7',
            type: 'function',
            function: {
              name: 'power_optimize_decoupling',
              arguments: JSON.stringify({ targetCapRefdes: 'C1', closedLoopEngine: 'ngspice', applyBestCandidate: true }),
            },
          }],
        });
      }
      if (llmStep === 8) {
        return streamSseResponse(res, {
          content: null,
          tool_calls: [{
            id: 'c8',
            type: 'function',
            function: {
              name: 'pcb_export_manufacturing',
              arguments: '{}',
            },
          }],
        });
      }
      return streamSseResponse(res, {
        content: '已完成 3.3V 需求记录、嘉立创原理图生成（网表已核验）、48×36mm 双面覆铜 PCB 自动布线（DRC 通过、0 飞线）、电源树全链分析与去耦优化应用，并导出嘉立创 BOM & CPL 制造文件。',
      });
    });
  });

  await new Promise<void>(resolve => mockLlm.listen(0, '127.0.0.1', resolve));
  const port = (mockLlm.address() as AddressInfo).port;

  const created = await createApp({
    dataDir: join(dir, 'data'),
    apiKey: 'sk-mock-secret-never-leak-123456',
    settings: {
      modelProtocol: 'openai',
      modelBaseUrl: `http://127.0.0.1:${port}/v1`,
      modelName: 'gpt-6.1-sol',
      modelContextTokens: 128000,
      modelMaxOutputTokens: 4096,
      cliPath: 'C:/mock/lceda-pro.exe',
    },
    partsProvider: testParts,
    edaBuilderProvider: mockBuilder,
    edaProbe: async cliPath => ({ cliPath, installed: true, version: '4.1.126', minimumVersion: '4.1.70', status: 'unverified', checkedAt: new Date().toISOString(), reason: 'mock' }),
  });

  t.after(async () => {
    await created.app.close();
    await new Promise<void>(resolve => mockLlm.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  const projRes = await created.app.inject({ method: 'POST', url: '/api/projects', payload: { name: '全链路 AI 闭环单测' } });
  const proj = projRes.json() as { id: string };

  const msgRes = await created.app.inject({
    method: 'POST',
    url: `/api/projects/${proj.id}/messages`,
    payload: { content: '请做一块 5V 输入转 3.3V 给 STM32 供电的板子，直接画出原理图、48x36mm PCB 并运行电源分析。', baseRevision: 0 },
  });
  assert.equal(msgRes.statusCode, 202);
  const { runId } = msgRes.json() as { runId: string };

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const r = created.store.run(runId);
    if (['completed', 'failed', 'blocked', 'cancelled'].includes(r.status)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const finalRun = created.store.run(runId);
  assert.equal(finalRun.status, 'completed', finalRun.reason ?? '');

  // Requirement bumped project revision to R1 AND all generated schematic/PCB/power snapshots aligned to R1!
  const updatedProj = created.store.project(proj.id);
  assert.equal(updatedProj.revision, 1);

  const schRepRes = await created.app.inject({ method: 'GET', url: `/api/projects/${proj.id}/schematic/report` });
  assert.equal(schRepRes.statusCode, 200);
  const schRep = SchematicGenerationReportSchema.parse(schRepRes.json());
  assert.equal(schRep.netlistVerified, true);
  assert.equal(schRep.snapshot.revision, 1, 'Schematic revision must sync with bumped requirement revision');

  const pcbRes = await created.app.inject({ method: 'GET', url: `/api/projects/${proj.id}/pcb` });
  assert.equal(pcbRes.statusCode, 200);
  const pcbSnap = PcbSnapshotSchema.parse(pcbRes.json());
  assert.equal(pcbSnap.revision, 1);
  assert.equal(pcbSnap.boardWidthMm, 48);
  assert.equal(pcbSnap.boardHeightMm, 36);
  assert.equal(pcbSnap.ratlineCount, 0);
  assert.equal(pcbSnap.drc.passed, true);
  assert.equal(pcbSnap.pours.length, 2);
  assert.equal(pcbSnap.pads[0].refdes, 'J1');
  assert.equal(updatedProj.stage, 'delivery');

  const pcbSvgRes = await created.app.inject({ method: 'GET', url: `/api/projects/${proj.id}/pcb/svg/${pcbSnap.svgArtifactId}` });
  assert.equal(pcbSvgRes.statusCode, 200);
  assert.ok(pcbSvgRes.body.includes('48.0 mm'));
  assert.ok(pcbSvgRes.body.includes('POUR GND(2L)'));

  const mfgRes = await created.app.inject({ method: 'GET', url: `/api/projects/${proj.id}/manufacturing` });
  assert.equal(mfgRes.statusCode, 200);
  const mfg = mfgRes.json();
  assert.equal(mfg.ready, true);
  assert.ok(mfg.bomArtifactId, 'Expected BOM CSV artifact ID');
  assert.ok(mfg.cplArtifactId, 'Expected CPL CSV artifact ID');

  const bomCsvRes = await created.app.inject({ method: 'GET', url: `/api/projects/${proj.id}/artifacts/${mfg.bomArtifactId}` });
  assert.equal(bomCsvRes.statusCode, 200);
  assert.ok(bomCsvRes.body.includes('Comment,Designator,Footprint,LCSC Part #'));
  assert.ok(bomCsvRes.body.includes('AMS1117-3.3,U1,SOT-223,C6186'));

  const cplCsvRes = await created.app.inject({ method: 'GET', url: `/api/projects/${proj.id}/artifacts/${mfg.cplArtifactId}` });
  assert.equal(cplCsvRes.statusCode, 200);
  assert.ok(cplCsvRes.body.includes('Designator,Mid X,Mid Y,Layer,Rotation'));
  assert.ok(cplCsvRes.body.includes('U1,22.000mm,18.000mm,Top,0'));

  const powerRes = await created.app.inject({ method: 'GET', url: `/api/projects/${proj.id}/power` });
  assert.equal(powerRes.statusCode, 200);
  const powerWs = powerRes.json();
  assert.equal(powerWs.designStale, false);
  const toolEvents = created.store.runEvents(runId);
  assert.ok(powerWs.analyses.length >= 1, 'Expected power analysis, events: ' + JSON.stringify(toolEvents));
  assert.equal(powerWs.analyses[0].status, 'completed');
  assert.equal(powerWs.analyses[0].result.baseline.requirementRevision, 1, 'Analysis baseline requirementRevision must sync with R1');
  assert.ok(powerWs.optimizationRuns.length >= 1, 'Expected decoupling optimization run');
  assert.equal(powerWs.optimizationRuns[0].status, 'completed');
  assert.ok(powerWs.changes.length >= 1, 'Expected applyBestCandidate=true to create an applied design copy change');
  assert.equal(powerWs.changes[0].status, 'applied');

  // Verify Undo works cleanly after revision/hash synchronization (no 409 power_undo_conflict!)
  const undoRes = await created.app.inject({
    method: 'POST',
    url: `/api/projects/${proj.id}/power/undo`,
    payload: {
      baseDesignRevision: powerWs.design.revision,
      expectedAfterGraphHash: powerWs.design.graphHash,
      requestId: '99999999-8888-4777-8666-555555555555',
    },
  });
  assert.equal(undoRes.statusCode, 200, undoRes.body);
});
