import { mkdir, access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  EdaConnectivitySnapshotSchema,
  PlacedSchematicComponentSchema,
  PcbComponentItemSchema,
  PcbPadItemSchema,
  PcbTrackItemSchema,
  PcbViaItemSchema,
  PcbRatlineItemSchema,
  PcbCopperPourItemSchema,
  type EdaConnectivityComponent,
  type EdaConnectivitySnapshot,
  type GenerateSchematicRequest,
  type GeneratePcbLayoutRequest,
  type PlacedSchematicComponent,
  type PcbSnapshot,
} from '@harderagent/contracts';
import { enqueueEda, executeEdaCli, LibraryError } from './parts.js';
import { parseJlcNetlist } from './power.js';
import { inferComponentKindAndProps } from './eprj2.js';
import { hashText } from './hash.js';
import type { SchematicExport } from './schematic.js';

const RawSchematicBuildResultSchema = z.object({
  hostProjectUuid: z.string(),
  hostProjectName: z.string(),
  schematicUuid: z.string(),
  schematicName: z.string(),
  pageUuid: z.string(),
  pageName: z.string(),
  pcbUuid: z.string(),
  boardName: z.string(),
  placedComponents: z.array(PlacedSchematicComponentSchema),
  hostComponents: z.array(z.object({
    componentId: z.string(),
    designator: z.string(),
    name: z.string(),
    mpn: z.string().nullable().optional(),
    properties: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    library: z.object({
      libraryUuid: z.string().nullable().optional(),
      deviceUuid: z.string().nullable().optional(),
      symbolUuid: z.string().nullable().optional(),
      footprintUuid: z.string().nullable().optional(),
    }).optional(),
    pins: z.array(z.object({
      number: z.string(),
      name: z.string(),
      net: z.string().nullable().optional(),
      noConnect: z.boolean().optional(),
    })),
  })),
  unmatchedRequestedPins: z.array(z.string()),
  netlist: z.string(),
  drcViolationCount: z.number().int().nonnegative(),
  svgFileName: z.string(),
  svgBase64: z.string(),
});

const RawPcbBuildResultSchema = z.object({
  hostProjectUuid: z.string(),
  schematicUuid: z.string(),
  pcbUuid: z.string(),
  boardWidthMm: z.number().positive(),
  boardHeightMm: z.number().positive(),
  importedFromSchematic: z.boolean(),
  autoRouted: z.boolean(),
  routeState: z.string(),
  components: z.array(PcbComponentItemSchema),
  pads: z.array(PcbPadItemSchema),
  tracks: z.array(PcbTrackItemSchema),
  vias: z.array(PcbViaItemSchema),
  ratlines: z.array(PcbRatlineItemSchema),
  pours: z.array(PcbCopperPourItemSchema).default([]),
  ratlineCount: z.number().int().nonnegative(),
  trackCount: z.number().int().nonnegative(),
  drc: z.object({
    passed: z.boolean(),
    categoryCount: z.number().int().nonnegative(),
    items: z.array(z.string()),
  }),
});

export type BuiltSchematicBundle = {
  eprj3Path: string;
  sessionId: string;
  hostProjectUuid: string;
  hostProjectName: string;
  schematicUuid: string;
  pageUuid: string;
  pcbUuid: string;
  exported: SchematicExport;
  connectivitySnapshot: EdaConnectivitySnapshot;
  placedComponents: PlacedSchematicComponent[];
  netSummary: { net: string; pinCount: number; members: string[] }[];
  unmatchedRequestedPins: string[];
  drcViolationCount: number;
  netlistVerified: boolean;
};

export type BuiltPcbBundle = z.infer<typeof RawPcbBuildResultSchema> & {
  eprj3Path: string;
  svg: string;
};

export type EdaBuilderProvider = {
  generateSchematic: (targetDir: string, request: Omit<GenerateSchematicRequest, 'baseRevision' | 'syncToPower' | 'powerTemplate'>) => Promise<BuiltSchematicBundle>;
  generatePcb: (eprj3Path: string, identifiers: { schematicUuid?: string; pcbUuid?: string }, request: Omit<GeneratePcbLayoutRequest, 'baseRevision'>) => Promise<BuiltPcbBundle>;
};

export async function ensureSeedEprj3(projectDir: string, boardTitle = 'HarderBoard'): Promise<string> {
  const safeSlug = boardTitle.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'HarderBoard';
  const bundleDir = join(projectDir, safeSlug);
  const manifestPath = join(bundleDir, `${safeSlug}.eprj3`);
  try {
    await access(manifestPath);
    return manifestPath;
  } catch {}

  await mkdir(join(bundleDir, 'sch', 'Schematic1'), { recursive: true });
  await mkdir(join(bundleDir, 'pcb'), { recursive: true });
  await mkdir(join(bundleDir, 'panel'), { recursive: true });

  const boardUuid = '94b876be8cffe93b';
  const schUuid = 'b311b03aa162e5eb';
  const pageUuid = '5a09fff20320c858';
  const pcbUuid = '0d9e2878f67225ff';
  const panelUuid = 'a5419bcf8202918d';
  const ts = Date.now();

  await writeFile(join(bundleDir, 'sch', 'Schematic1', 'Schematic1.ecfg'), [
    `{"type":"DOCHEAD","ticket":2}||{"docType":"SCH","client":"9cf0290803f2b273","uuid":"${schUuid}","updateTime":${ts},"version":"${ts}","editVersion":"4.1.126","user":{}}|`,
    `{"type":"META","ticket":2,"id":"META"}||{"title":"Schematic1","source":"","board":"${boardUuid}","zIndex":null}`,
  ].join('\n'), 'utf8');

  await writeFile(join(bundleDir, 'sch', 'Schematic1', 'P1.esch2'), [
    `{"type":"DOCHEAD","ticket":3}||{"docType":"SCH_PAGE","client":"9cf0290803f2b273","uuid":"${pageUuid}","updateTime":${ts},"version":"${ts}","editVersion":"4.1.126","user":{}}|`,
    `{"type":"META","ticket":3,"id":"META"}||{"title":"P1","schematic":"${schUuid}","source":"","zIndex":1}|`,
    `{"type":"CANVAS","ticket":1,"id":"CANVAS"}||{"originX":0,"originY":0,"yAxisDirection":"up"}|`,
  ].join('\n'), 'utf8');

  await writeFile(join(bundleDir, 'pcb', 'PCB1.epcb2'), [
    `{"type":"DOCHEAD","ticket":4}||{"docType":"PCB","client":"9cf0290803f2b273","uuid":"${pcbUuid}","updateTime":${ts},"version":"${ts}","editVersion":"4.1.126","user":{}}|`,
    `{"type":"META","ticket":4,"id":"META"}||{"title":"PCB1","parent":"","source":"","board":"${boardUuid}","zIndex":null}`,
  ].join('\n'), 'utf8');

  await writeFile(join(bundleDir, 'panel', 'Panel1.epan2'), [
    `{"type":"DOCHEAD","ticket":4}||{"docType":"PANEL","client":"9cf0290803f2b273","uuid":"${panelUuid}","updateTime":${ts},"version":"${ts}","editVersion":"4.1.126","user":{}}|`,
    `{"type":"META","ticket":4,"id":"META"}||{"title":"Panel1","zIndex":null}`,
  ].join('\n'), 'utf8');

  await writeFile(manifestPath, JSON.stringify({
    name: safeSlug,
    owner_uuid: '0819f05c4eef4c71ace90d822a990e87',
    creator_uuid: '0819f05c4eef4c71ace90d822a990e87',
    modifier_uuid: '0819f05c4eef4c71ace90d822a990e87',
    created_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
    updated_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
    content: 'Harder AI generated hardware project',
    archive: false,
    cbb_project: 0,
    thumb: '',
    ticket: 1,
    g_ticket: 1,
    boards: [],
    block_symbol_attrs_groups: {},
    default_sheet: pageUuid,
    branch_uuid: '',
    pcb_count: 0,
    format: 'folder',
    profile: {
      boards: { [boardUuid]: { uuid: boardUuid, title: 'Board1', zIndex: 1 } },
      schematics: { [schUuid]: { uuid: schUuid, name: 'Schematic1', board: boardUuid, source: '', version: String(ts), updateTime: ts } },
      sheets: { [pageUuid]: { uuid: pageUuid, title: 'P1', schematic_uuid: schUuid, zIndex: 1, source: '', version: String(ts), updateTime: ts } },
      pcbs: { [pcbUuid]: { uuid: pcbUuid, title: 'PCB1', board: boardUuid, parent_uuid: '', source: '', version: String(ts), updateTime: ts } },
      panels: { [panelUuid]: { uuid: panelUuid, title: 'Panel1', zIndex: null } },
      blockSymbols: {},
      owner: { uuid: '0819f05c4eef4c71ace90d822a990e87' },
      simSchematics: {},
      simulations: {},
    },
    config: {
      defaultSheet: pageUuid,
      settings: {
        UNIVERSAL: {
          dataType: 'UNIVERSAL',
          data: {
            allowLibRename: true, defaultNetName: true, wireMultipleNet: true,
            netFlagCrossLayerConnection: true, netLabelCrossPageConnection: true,
            busGenerateNetClass: true, relevanceDisplayRow: 'SINGLE',
            relevanceBelongSchPage: 'NAME', relevanceLocation: 'ZONE',
            multipartCrossLayer: true, nonElectronicAddIntoBom: false, nonElectronicUpdatePcb: false,
          },
        },
      },
    },
  }, null, 2), 'utf8');

  return manifestPath;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderPcbSvg(pcb: Pick<PcbSnapshot, 'boardWidthMm' | 'boardHeightMm' | 'components' | 'pads' | 'tracks' | 'vias' | 'ratlines' | 'drc' | 'routeState'> & { pours?: PcbSnapshot['pours'] }): string {
  const pxPerMm = 18;
  const padX = 56;
  const padY = 52;
  const boardW = pcb.boardWidthMm * pxPerMm;
  const boardH = pcb.boardHeightMm * pxPerMm;
  const totalW = Math.round(boardW + padX * 2);
  const totalH = Math.round(boardH + padY * 2 + 28);
  const sx = (xMm: number) => Number((padX + xMm * pxPerMm).toFixed(2));
  const sy = (yMm: number) => Number((padY + (pcb.boardHeightMm - yMm) * pxPerMm).toFixed(2));
  const pours = pcb.pours ?? [];

  const gridLines: string[] = [];
  for (let gx = 0; gx <= pcb.boardWidthMm; gx += 5) {
    const x = sx(gx);
    gridLines.push(`<line x1="${x}" y1="${padY}" x2="${x}" y2="${padY + boardH}" stroke="#133a2c" stroke-width="${gx % 10 === 0 ? 0.9 : 0.45}" />`);
  }
  for (let gy = 0; gy <= pcb.boardHeightMm; gy += 5) {
    const y = sy(gy);
    gridLines.push(`<line x1="${padX}" y1="${y}" x2="${padX + boardW}" y2="${y}" stroke="#133a2c" stroke-width="${gy % 10 === 0 ? 0.9 : 0.45}" />`);
  }

  const clearancePx = 0.28 * pxPerMm;
  const pourMasks: string[] = [];
  const pourRects: string[] = [];
  for (const pour of pours) {
    const maskId = `pour-mask-${pour.layer}`;
    const insetPx = pour.insetMm * pxPerMm;
    const cutouts: string[] = [];
    for (const t of pcb.tracks) {
      if (t.layer === pour.layer && t.net !== pour.net) {
        cutouts.push(`<line x1="${sx(t.x1Mm)}" y1="${sy(t.y1Mm)}" x2="${sx(t.x2Mm)}" y2="${sy(t.y2Mm)}" stroke="black" stroke-width="${(t.widthMm * pxPerMm + clearancePx * 2).toFixed(2)}" stroke-linecap="round" />`);
      }
    }
    for (const p of pcb.pads) {
      if ((p.layer === pour.layer || p.layer === 'multi') && p.net !== pour.net) {
        const w = Math.max(2.4, p.widthMm * pxPerMm) + clearancePx * 2;
        const h = Math.max(2.4, p.heightMm * pxPerMm) + clearancePx * 2;
        cutouts.push(`<g transform="translate(${sx(p.xMm)},${sy(p.yMm)}) rotate(${-p.rotation})"><rect x="${(-w / 2).toFixed(2)}" y="${(-h / 2).toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="2.5" fill="black" /></g>`);
      }
    }
    for (const v of pcb.vias) {
      if (v.net !== pour.net) {
        const ro = Math.max(2.6, (v.outerDiameterMm * pxPerMm) / 2) + clearancePx;
        cutouts.push(`<circle cx="${sx(v.xMm)}" cy="${sy(v.yMm)}" r="${ro.toFixed(2)}" fill="black" />`);
      }
    }
    pourMasks.push(`<mask id="${maskId}"><rect x="0" y="0" width="${totalW}" height="${totalH}" fill="white" />${cutouts.join('')}</mask>`);
    const fill = pour.layer === 'bottom' ? '#1d4ed8' : '#b91c1c';
    const opacity = pour.layer === 'bottom' ? '0.18' : '0.16';
    pourRects.push(`<rect x="${(padX + insetPx).toFixed(2)}" y="${(padY + insetPx).toFixed(2)}" width="${(boardW - insetPx * 2).toFixed(2)}" height="${(boardH - insetPx * 2).toFixed(2)}" rx="4" fill="${fill}" fill-opacity="${opacity}" stroke="${fill}" stroke-opacity="0.45" stroke-width="0.9" stroke-dasharray="5 3" mask="url(#${maskId})" />`);
  }

  const bottomTracks = pcb.tracks.filter(t => t.layer === 'bottom').map(t =>
    `<line x1="${sx(t.x1Mm)}" y1="${sy(t.y1Mm)}" x2="${sx(t.x2Mm)}" y2="${sy(t.y2Mm)}" stroke="#3b82f6" stroke-opacity="0.84" stroke-width="${Math.max(1.4, t.widthMm * pxPerMm)}" stroke-linecap="round" />`,
  );
  const innerTracks = pcb.tracks.filter(t => t.layer === 'other').map(t =>
    `<line x1="${sx(t.x1Mm)}" y1="${sy(t.y1Mm)}" x2="${sx(t.x2Mm)}" y2="${sy(t.y2Mm)}" stroke="#a855f7" stroke-opacity="0.78" stroke-width="${Math.max(1.4, t.widthMm * pxPerMm)}" stroke-linecap="round" />`,
  );
  const topTracks = pcb.tracks.filter(t => t.layer === 'top').map(t =>
    `<line x1="${sx(t.x1Mm)}" y1="${sy(t.y1Mm)}" x2="${sx(t.x2Mm)}" y2="${sy(t.y2Mm)}" stroke="#ef4444" stroke-opacity="0.9" stroke-width="${Math.max(1.4, t.widthMm * pxPerMm)}" stroke-linecap="round" />`,
  );

  const padSvg = pcb.pads.map(p => {
    const cx = sx(p.xMm);
    const cy = sy(p.yMm);
    const w = Math.max(2.4, p.widthMm * pxPerMm);
    const h = Math.max(2.4, p.heightMm * pxPerMm);
    const fill = p.layer === 'bottom' ? '#60a5fa' : p.layer === 'multi' ? '#fbbf24' : '#f87171';
    const rx = /OVAL|ELLIPSE|CIRCLE|ROUND/i.test(p.shape) ? Math.min(w, h) / 2 : 1.5;
    const hole = p.isThroughHole ? `<circle cx="0" cy="0" r="${Math.max(1.2, Math.min(w, h) * 0.28)}" fill="#060c16" stroke="#fde68a" stroke-width="0.7" />` : '';
    const canFitLabel = p.net && w >= 14 && h >= 8;
    const textRot = ((p.rotation % 360) + 360) % 360;
    const flipText = textRot > 90 && textRot < 270 ? ' transform="rotate(180)"' : '';
    const netLabel = canFitLabel ? `<text x="0" y="2.1" text-anchor="middle" font-size="5.8" font-family="monospace" fill="#060c16" font-weight="700"${flipText}>${escapeXml(p.net.slice(0, 6))}</text>` : '';
    return `<g transform="translate(${cx},${cy}) rotate(${-p.rotation})"><rect x="${(-w / 2).toFixed(2)}" y="${(-h / 2).toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="${rx.toFixed(2)}" fill="${fill}" stroke="#fee2e2" stroke-width="0.45" />${hole}${netLabel}</g>`;
  });

  const viaSvg = pcb.vias.map(v => {
    const cx = sx(v.xMm);
    const cy = sy(v.yMm);
    const ro = Math.max(2.6, (v.outerDiameterMm * pxPerMm) / 2);
    const ri = Math.max(1.2, (v.holeDiameterMm * pxPerMm) / 2);
    return `<g><circle cx="${cx}" cy="${cy}" r="${ro.toFixed(2)}" fill="#cbd5e1" stroke="#38bdf8" stroke-width="0.6" /><circle cx="${cx}" cy="${cy}" r="${ri.toFixed(2)}" fill="#060c16" /></g>`;
  });

  const ratSvg = pcb.ratlines.map(r =>
    `<line x1="${sx(r.x1Mm)}" y1="${sy(r.y1Mm)}" x2="${sx(r.x2Mm)}" y2="${sy(r.y2Mm)}" stroke="#38bdf8" stroke-width="1.1" stroke-dasharray="4 3" opacity="0.85" />`,
  );

  const padsByRef = new Map<string, typeof pcb.pads>();
  for (const p of pcb.pads) {
    if (!p.refdes) continue;
    const arr = padsByRef.get(p.refdes) ?? [];
    arr.push(p);
    padsByRef.set(p.refdes, arr);
  }

  const compSvg = pcb.components.map(c => {
    const cx = sx(c.xMm);
    const cy = sy(c.yMm);
    const stroke = c.layer === 'bottom' ? '#93c5fd' : '#f8fafc';
    const memberPads = padsByRef.get(c.refdes) ?? [];
    let boxX = cx - 18, boxY = cy - 11, boxW = 36, boxH = 22;
    if (memberPads.length > 0) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const mp of memberPads) {
        const px = sx(mp.xMm);
        const py = sy(mp.yMm);
        const halfSpan = (Math.max(mp.widthMm, mp.heightMm) * pxPerMm) / 2 + 3.5;
        minX = Math.min(minX, px - halfSpan);
        maxX = Math.max(maxX, px + halfSpan);
        minY = Math.min(minY, py - halfSpan);
        maxY = Math.max(maxY, py + halfSpan);
      }
      boxX = minX;
      boxY = minY;
      boxW = Math.max(16, maxX - minX);
      boxH = Math.max(12, maxY - minY);
    }
    const pin1 = memberPads.find(mp => mp.padNumber === '1' || mp.padNumber.toUpperCase() === 'A1');
    const pin1Dot = pin1
      ? `<circle cx="${(sx(pin1.xMm) - 3).toFixed(2)}" cy="${(sy(pin1.yMm) - 3).toFixed(2)}" r="2.1" fill="#fde047" />`
      : '';
    return `<g>
      <rect x="${boxX.toFixed(2)}" y="${boxY.toFixed(2)}" width="${boxW.toFixed(2)}" height="${boxH.toFixed(2)}" rx="3" fill="none" stroke="${stroke}" stroke-opacity="0.48" stroke-width="0.95" stroke-dasharray="3 2" />
      ${pin1Dot}
      <circle cx="${cx}" cy="${cy}" r="1.9" fill="#22d3ee" opacity="0.85" />
      <text x="${(boxX + boxW / 2).toFixed(2)}" y="${(boxY - 4).toFixed(2)}" text-anchor="middle" font-size="10" font-family="'JetBrains Mono', Consolas, monospace" font-weight="700" fill="#f8fafc">${escapeXml(c.refdes)}</text>
      ${c.packageName ? `<text x="${(boxX + boxW / 2).toFixed(2)}" y="${(boxY + boxH + 10).toFixed(2)}" text-anchor="middle" font-size="7.2" font-family="monospace" fill="#94a3b8">${escapeXml(c.packageName.slice(0, 14))}</text>` : ''}
    </g>`;
  });

  const statusColor = pcb.drc.passed && pcb.ratlines.length === 0 ? '#10b981' : '#f59e0b';
  const pourTag = pours.length ? ` | POUR ${pours[0].net}(${pours.length}L)` : '';
  const statusText = `BOARD ${pcb.boardWidthMm}x${pcb.boardHeightMm}mm | COMP ${pcb.components.length} | TRACKS ${pcb.tracks.length}${pourTag} | RATLINES ${pcb.ratlines.length} | DRC ${pcb.drc.passed ? 'PASS' : `WARN(${pcb.drc.categoryCount})`}`;

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}">`,
    pourMasks.length ? `<defs>${pourMasks.join('')}</defs>` : '',
    `<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="#050b14" />`,
    `<rect x="${padX}" y="${padY}" width="${boardW.toFixed(2)}" height="${boardH.toFixed(2)}" rx="6" fill="#072319" stroke="#eab308" stroke-width="2.2" />`,
    ...gridLines,
    ...pourRects,
    ...bottomTracks,
    ...innerTracks,
    ...topTracks,
    ...viaSvg,
    ...padSvg,
    ...ratSvg,
    ...compSvg,
    `<line x1="${padX}" y1="${padY - 16}" x2="${padX + boardW}" y2="${padY - 16}" stroke="#38bdf8" stroke-width="1" />`,
    `<text x="${padX + boardW / 2}" y="${padY - 22}" text-anchor="middle" font-size="10.5" font-family="monospace" fill="#38bdf8">${pcb.boardWidthMm.toFixed(1)} mm</text>`,
    `<line x1="${padX - 16}" y1="${padY}" x2="${padX - 16}" y2="${padY + boardH}" stroke="#38bdf8" stroke-width="1" />`,
    `<text x="${padX - 24}" y="${padY + boardH / 2}" text-anchor="middle" font-size="10.5" font-family="monospace" fill="#38bdf8" transform="rotate(-90 ${padX - 24} ${padY + boardH / 2})">${pcb.boardHeightMm.toFixed(1)} mm</text>`,
    `<text x="${padX}" y="${totalH - 12}" font-size="10.5" font-family="'JetBrains Mono', Consolas, monospace" fill="${statusColor}">${escapeXml(statusText)}</text>`,
    `</svg>`,
  ].filter(Boolean).join('\n');
}

export function createEdaBuilderProvider(getPath: () => string): EdaBuilderProvider {
  async function withHeadlessSession<T>(eprj3Path: string, actionArgs: Record<string, unknown>, timeoutMs: number, parse: (raw: unknown, sessionId: string) => T): Promise<T> {
    const cliPath = getPath();
    if (!cliPath || !/\.exe$/i.test(cliPath)) throw new LibraryError('请先在设置中配置嘉立创专业版客户端路径');
    return enqueueEda(async () => {
      const opened = z.object({ sessionId: z.uuid() }).passthrough().parse(
        await executeEdaCli(cliPath, ['open', '--path', eprj3Path, '--headless', 'true'], 2_000_000, 45000),
      );
      try {
        const raw = await executeEdaCli(
          cliPath,
          [
            'invoke',
            '--session', opened.sessionId,
            '--ext-uuid', 'eda',
            '--code-file', fileURLToPath(new URL('./eda-build.js', import.meta.url)),
            '--args', JSON.stringify(actionArgs),
            '--timeout', String(timeoutMs),
          ],
          32_000_000,
          timeoutMs + 15000,
        );
        return parse(raw, opened.sessionId);
      } finally {
        try {
          await executeEdaCli(cliPath, ['session', 'close', '--session', opened.sessionId, '--destroy', 'true'], 2_000_000, 15000);
        } catch {}
      }
    });
  }

  return {
    async generateSchematic(targetDir, request) {
      const eprj3Path = await ensureSeedEprj3(targetDir, request.boardTitle || 'HarderBoard');
      return withHeadlessSession(
        eprj3Path,
        { action: 'generate_schematic', ...request },
        120_000,
        (raw, sessionId) => {
          const parsed = RawSchematicBuildResultSchema.parse(raw);
          const netParsed = parseJlcNetlist(parsed.netlist);
          const netMembers = new Map<string, Set<string>>();
          let requestedConnections = 0;
          let matchedInNetlist = 0;

          for (const comp of parsed.placedComponents) {
            for (const pin of comp.pins) {
              const fromHost = netParsed.pins.get(`${comp.refdes}:${pin.pinNumber}`);
              const actualNet = fromHost?.net ?? pin.net;
              if (pin.net) {
                requestedConnections++;
                if (fromHost?.net === pin.net) matchedInNetlist++;
              }
              if (actualNet) {
                if (!netMembers.has(actualNet)) netMembers.set(actualNet, new Set());
                netMembers.get(actualNet)!.add(`${comp.refdes}.${pin.pinNumber}`);
              }
            }
          }

          const netSummary = [...netMembers.entries()]
            .map(([net, set]) => ({ net, pinCount: set.size, members: [...set].sort() }))
            .sort((a, b) => b.pinCount - a.pinCount || a.net.localeCompare(b.net));

          const netlistVerified = requestedConnections > 0
            && matchedInNetlist === requestedConnections
            && parsed.unmatchedRequestedPins.length === 0;

          const components: EdaConnectivityComponent[] = parsed.hostComponents.map(hc => {
            const pins = hc.pins.map(pin => {
              const fromNet = netParsed.pins.get(`${hc.designator}:${pin.number}`);
              return {
                number: pin.number,
                name: pin.name || fromNet?.name || pin.number,
                net: fromNet?.net ?? pin.net ?? null,
                noConnect: Boolean(pin.noConnect),
              };
            });
            const rawProps = hc.properties ?? {};
            const inferred = inferComponentKindAndProps(hc.designator, hc.name, hc.mpn ?? null, rawProps);
            const explicitKind = typeof rawProps.HarderPartKind === 'string' ? rawProps.HarderPartKind : undefined;
            const compObj: EdaConnectivityComponent = {
              hostId: `${parsed.pageUuid}:${hc.componentId}`,
              rawPrimitiveId: hc.componentId,
              refdes: hc.designator,
              name: hc.name || hc.mpn || hc.designator,
              mpn: hc.mpn || null,
              kind: (explicitKind as EdaConnectivityComponent['kind']) || inferred.kind,
              kindSource: 'eda_library',
              pins,
              properties: { ...inferred.enrichedProps, ...rawProps, PageName: parsed.pageName },
              pageUuid: parsed.pageUuid,
              schematicUuid: parsed.schematicUuid,
              library: {
                libraryUuid: hc.library?.libraryUuid ?? null,
                deviceUuid: hc.library?.deviceUuid ?? null,
                symbolUuid: hc.library?.symbolUuid ?? null,
                footprintUuid: hc.library?.footprintUuid ?? null,
              },
              sourceHash: '',
            };
            compObj.sourceHash = hashText(JSON.stringify(compObj));
            return compObj;
          });

          const sourceHash = hashText(JSON.stringify({ eprj3Path, pageUuid: parsed.pageUuid, netlist: parsed.netlist, components }));
          const connectivitySnapshot = EdaConnectivitySnapshotSchema.parse({
            format: 'harderagent-eda-connectivity-v1',
            source: 'eda_live',
            capturedAt: new Date().toISOString(),
            originLabel: `${parsed.hostProjectName} / ${parsed.pageName}`,
            netlistFormat: 'JLCEDA',
            sourceHash,
            host: {
              sessionId,
              hostProjectUuid: parsed.hostProjectUuid,
              hostProjectName: parsed.hostProjectName,
              pages: [{ uuid: parsed.pageUuid, name: parsed.pageName }],
            },
            components,
            warnings: parsed.unmatchedRequestedPins.map(p => `未匹配引脚请求：${p}`),
          });

          const hostPage = {
            uuid: parsed.pageUuid,
            name: parsed.pageName,
            schematicUuid: parsed.schematicUuid,
            schematicName: parsed.schematicName,
          };

          const exported: SchematicExport = {
            sessionId,
            fileName: parsed.svgFileName,
            base64: parsed.svgBase64,
            exportedPages: [hostPage],
            focusRestored: true,
            context: {
              hostProjectUuid: parsed.hostProjectUuid,
              hostProjectName: parsed.hostProjectName,
              currentDocument: { uuid: parsed.pageUuid, documentType: 1 },
              pages: [hostPage],
            },
          };

          return {
            eprj3Path,
            sessionId,
            hostProjectUuid: parsed.hostProjectUuid,
            hostProjectName: parsed.hostProjectName,
            schematicUuid: parsed.schematicUuid,
            pageUuid: parsed.pageUuid,
            pcbUuid: parsed.pcbUuid,
            exported,
            connectivitySnapshot,
            placedComponents: parsed.placedComponents,
            netSummary,
            unmatchedRequestedPins: parsed.unmatchedRequestedPins,
            drcViolationCount: parsed.drcViolationCount,
            netlistVerified,
          };
        },
      );
    },

    async generatePcb(eprj3Path, identifiers, request) {
      return withHeadlessSession(
        eprj3Path,
        {
          action: 'generate_pcb',
          schematicUuid: identifiers.schematicUuid,
          pcbUuid: identifiers.pcbUuid,
          ...request,
        },
        150_000,
        raw => {
          const parsed = RawPcbBuildResultSchema.parse(raw);
          const svg = renderPcbSvg(parsed);
          return { ...parsed, eprj3Path, svg };
        },
      );
    },
  };
}
