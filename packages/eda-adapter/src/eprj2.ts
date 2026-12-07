import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { access, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { EdaConnectivitySnapshotSchema, type EdaConnectivityComponent, type EdaConnectivitySnapshot } from '@harderagent/contracts';
import { LibraryError } from './parts.js';
import { hashText } from './hash.js';

export type LocalEdaProjectEntry = {
  name: string;
  path: string;
  format: 'eprj3' | 'eprj2' | 'eprj';
  sizeBytes: number;
  updatedAt: string;
};

type SymPin = {
  id: string;
  partId: string;
  x: number;
  y: number;
  name: string;
  number: string;
};

function decodeDataStr(dataStr: unknown): string {
  if (typeof dataStr !== 'string' || !dataStr) return '';
  if (dataStr.startsWith('base64')) {
    return gunzipSync(Buffer.from(dataStr.slice(6), 'base64')).toString('utf8');
  }
  return dataStr;
}

function transformPin(px: number, py: number, cx: number, cy: number, rotDeg: number, mirror: number): [number, number] {
  const mx = mirror ? -px : px;
  const my = py;
  const rad = (((rotDeg % 360) + 360) % 360) * (Math.PI / 180);
  const cos = Math.round(Math.cos(rad));
  const sin = Math.round(Math.sin(rad));
  const rx = Math.round((cx + mx * cos - my * sin) * 10) / 10;
  const ry = Math.round((cy + mx * sin + my * cos) * 10) / 10;
  return [rx, ry];
}

const ptKey = (x: number, y: number) => `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;

function pointOnSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): boolean {
  const tol = 0.2;
  if (Math.abs(x1 - x2) <= tol && Math.abs(px - x1) <= tol) {
    return py >= Math.min(y1, y2) - tol && py <= Math.max(y1, y2) + tol;
  }
  if (Math.abs(y1 - y2) <= tol && Math.abs(py - y1) <= tol) {
    return px >= Math.min(x1, x2) - tol && px <= Math.max(x1, x2) + tol;
  }
  return false;
}

class UnionFind {
  private readonly parent = new Map<string, string>();
  add(k: string) {
    if (!this.parent.has(k)) this.parent.set(k, k);
  }
  find(k: string): string {
    this.add(k);
    let cur = k;
    while (this.parent.get(cur)! !== cur) cur = this.parent.get(cur)!;
    let walk = k;
    while (this.parent.get(walk)! !== cur) {
      const next = this.parent.get(walk)!;
      this.parent.set(walk, cur);
      walk = next;
    }
    return cur;
  }
  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
  keys(): string[] {
    return [...this.parent.keys()];
  }
}

export function inferComponentKindAndProps(
  refdes: string,
  name: string,
  mpn: string | null,
  rawProps: Record<string, string | number | boolean>,
): { kind: EdaConnectivityComponent['kind']; kindSource: EdaConnectivityComponent['kindSource']; enrichedProps: Record<string, string | number | boolean> } {
  const explicit = String(rawProps.HarderPartKind ?? rawProps.PartKind ?? '');
  const supported = new Set(['external_source', 'buck', 'ldo', 'load_switch', 'inductor', 'capacitor', 'resistor', 'load', 'connector', 'test_point', 'other', 'unknown']);
  if (explicit && supported.has(explicit) && explicit !== 'unknown') {
    return { kind: explicit as EdaConnectivityComponent['kind'], kindSource: 'eda_library', enrichedProps: rawProps };
  }
  const upperRef = refdes.trim().toUpperCase();
  const token = `${name} ${mpn ?? ''} ${String(rawProps.Value ?? '')} ${String(rawProps['LCSC Part Name'] ?? '')}`.toUpperCase();
  const props = { ...rawProps };

  if (/^C\d+$/.test(upperRef)) {
    return { kind: 'capacitor', kindSource: 'eda_library', enrichedProps: props };
  }
  if (/^(L|FB)\d+$/.test(upperRef)) {
    return { kind: 'inductor', kindSource: 'eda_library', enrichedProps: props };
  }
  if (/^R\d+$/.test(upperRef)) {
    return { kind: 'resistor', kindSource: 'eda_library', enrichedProps: props };
  }
  if (/^TP\d+$/.test(upperRef)) {
    return { kind: 'test_point', kindSource: 'eda_library', enrichedProps: props };
  }
  if (/^USB\d*$/.test(upperRef) || /USB.*TYPE-C|MICRO-USB/.test(token)) {
    if (props.outputVoltageV === undefined) props.outputVoltageV = 5;
    return { kind: 'external_source', kindSource: 'eda_library', enrichedProps: props };
  }
  if (/^(J|CN|PWR)\d*$/.test(upperRef)) {
    return { kind: 'connector', kindSource: 'eda_library', enrichedProps: props };
  }
  if (/^(D|LED|SW|KEY|Y|X|Q|H|P)\d+$/.test(upperRef) || /UK-B0267|TS-\d+|SKRP|轻触|按键|SN74|74HC|74LVC|74AHC|CH340|CP210|TJA1050|ISO1050|DRV83|FD6288|EG2133|IR210|LM358|LM324|OPA\d+|INA\d+|TL0[78]|KF[\d.]+-[3-9]P/.test(token)) {
    return { kind: 'other', kindSource: 'eda_library', enrichedProps: props };
  }

  // Unambiguous known LDO / Voltage Reference / Buck / Load Switch / MCU families from MPN or device title
  if (/RT9013|AMS1117|TLV1117|LM1117|ME6211|XC6206|LP5907|TLV755|MIC5205|HT7333|TPS7A|ADP71|LM78\d\d|CJ78\d\d|REF3[01]\d\d|REF50\d\d/.test(token)) {
    if (props.voutV === undefined) {
      if (/[-_]?33|3\.3V|3V3|REF3[01]33|REF5033/.test(token)) props.voutV = 3.3;
      else if (/[-_]?50|5\.0V|5V|7805|78M05|78L05|REF5050/.test(token)) props.voutV = 5;
      else if (/[-_]?12|7812/.test(token) && /7812/.test(token)) props.voutV = 12;
      else if (/[-_]?18|1\.8V|1V8/.test(token)) props.voutV = 1.8;
      else if (/[-_]?25|2\.5V|2V5|REF3[01]25|REF5025/.test(token)) props.voutV = 2.5;
      else if (/[-_]?30|3\.0V|REF3[01]30|REF5030/.test(token)) props.voutV = 3.0;
      else if (/[-_]?12|1\.2V|1V2/.test(token)) props.voutV = 1.2;
    }
    return { kind: 'ldo', kindSource: 'eda_library', enrichedProps: props };
  }
  if (/LM5164|TPS54|TPS56|MP1584|MP2359|MP2315|MP24|SY8089|SY8113|SY8|XL1509|XL4015|LM2596|LMR140|RT8279|SCT2|ME3116|JW5/.test(token)) {
    return { kind: 'buck', kindSource: 'eda_library', enrichedProps: props };
  }
  if (/TPS229|SY6280|MT9700|AP2281/.test(token)) {
    return { kind: 'load_switch', kindSource: 'eda_library', enrichedProps: props };
  }
  if (/TMS320F28|F280049|F28335|F28379|F2803|STM32[FGHWL]|GD32[FE]|ESP32|RP2040|NRF52|CH32V|ATMEGA|MSP430|MSPM0/.test(token)) {
    return { kind: 'load', kindSource: 'eda_library', enrichedProps: props };
  }

  return { kind: 'unknown', kindSource: 'unresolved', enrichedProps: props };
}

export async function parseEprj2Project(filePath: string): Promise<EdaConnectivitySnapshot> {
  const resolved = resolve(filePath);
  if (!/\.eprj2?$/i.test(resolved)) {
    throw new LibraryError('直接归档解析当前仅支持嘉立创专业版 .eprj / .eprj2 SQLite 工程文件；.eprj3 文件夹工程请通过宿主会话读取');
  }
  try {
    await access(resolved);
  } catch {
    throw new LibraryError(`未找到指定的 .eprj2 工程文件：${resolved}`);
  }

  const db = new DatabaseSync(resolved, { readOnly: true });
  try {
    const projectRow = db.prepare('SELECT * FROM projects LIMIT 1').get() as Record<string, unknown> | undefined;
    const projectUuid = String(projectRow?.uuid ?? hashText(resolved).slice(0, 32));
    const projectName = String(projectRow?.friendly_name ?? projectRow?.friendlyName ?? projectRow?.name ?? basename(resolved, extname(resolved)));

    const devMap = new Map<string, Record<string, unknown>>();
    for (const d of db.prepare('SELECT * FROM devices').all() as Array<Record<string, unknown>>) {
      if (typeof d.uuid === 'string') devMap.set(d.uuid, d);
    }
    const devAttrs = new Map<string, Record<string, string>>();
    for (const a of db.prepare('SELECT * FROM attributes').all() as Array<Record<string, unknown>>) {
      const du = typeof a.device_uuid === 'string' ? a.device_uuid : '';
      const k = typeof a.key === 'string' ? a.key : '';
      if (!du || !k) continue;
      if (!devAttrs.has(du)) devAttrs.set(du, {});
      devAttrs.get(du)![k] = String(a.value ?? '');
    }

    const symbols = new Map<string, { title: string; pins: SymPin[] }>();
    for (const s of db.prepare('SELECT uuid, title, dataStr FROM components').all() as Array<Record<string, unknown>>) {
      if (typeof s.uuid !== 'string' || !s.dataStr) continue;
      const raw = decodeDataStr(s.dataStr);
      if (!raw.trim()) continue;
      const rows: any[] = [];
      for (const line of raw.trim().split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { rows.push(JSON.parse(line)); } catch {}
      }
      const pAttrs = new Map<string, Record<string, string>>();
      for (const r of rows) {
        if (r[0] === 'ATTR' && typeof r[2] === 'string' && typeof r[3] === 'string') {
          if (!pAttrs.has(r[2])) pAttrs.set(r[2], {});
          pAttrs.get(r[2])![r[3]] = String(r[4] ?? '');
        }
      }
      let currentPartId = '';
      const pins: SymPin[] = [];
      for (const r of rows) {
        if (r[0] === 'PART') {
          currentPartId = String(r[1] ?? '');
        } else if (r[0] === 'PIN') {
          const pa = pAttrs.get(String(r[1])) ?? {};
          pins.push({
            id: String(r[1]),
            partId: currentPartId,
            x: Number(r[4] ?? 0),
            y: Number(r[5] ?? 0),
            name: String(pa.NAME ?? ''),
            number: String(pa.NUMBER ?? ''),
          });
        }
      }
      symbols.set(s.uuid, { title: String(s.title ?? ''), pins });
    }

    const docs = db.prepare('SELECT * FROM documents WHERE docType = 1').all() as Array<Record<string, unknown>>;
    if (!docs.length) {
      throw new LibraryError(`工程 ${projectName} 内没有可读取的原理图图页（docType=1 为空）`);
    }

    const warnings: string[] = ['从本机 .eprj2 SQLite 工程文件直接提取几何引脚与导线网络（非运行态宿主会话读取；若需宿主回写请打开对应 .eprj3 会话）'];
    const pagesMeta: Array<{ uuid: string; name: string }> = [];
    const mergedByKey = new Map<string, EdaConnectivityComponent>();

    for (const doc of docs) {
      const pageUuid = String(doc.uuid ?? '');
      const pageName = String(doc.display_title || doc.title || 'P1');
      const schematicUuid = typeof doc.schematic_uuid === 'string' ? doc.schematic_uuid : null;
      pagesMeta.push({ uuid: pageUuid, name: pageName });

      const raw = decodeDataStr(doc.dataStr);
      if (!raw.trim()) continue;
      const rows: any[] = [];
      for (const line of raw.trim().split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { rows.push(JSON.parse(line)); } catch {}
      }

      const cAttrs = new Map<string, Record<string, string>>();
      for (const r of rows) {
        if (r[0] === 'ATTR' && typeof r[2] === 'string' && typeof r[3] === 'string') {
          if (!cAttrs.has(r[2])) cAttrs.set(r[2], {});
          cAttrs.get(r[2])![r[3]] = String(r[4] ?? '');
        }
      }

      const uf = new UnionFind();
      const segments: Array<[number, number, number, number, string]> = [];
      const explicitNetByPoint = new Map<string, string>();

      for (const r of rows) {
        if (r[0] !== 'WIRE' || !Array.isArray(r[2])) continue;
        const wireId = String(r[1] ?? '');
        const wa = cAttrs.get(wireId) ?? {};
        const wireNet = wa.NET || wa.Net || wa['Net Name'] || '';
        for (const poly of r[2]) {
          if (!Array.isArray(poly) || poly.length < 4) continue;
          for (let i = 0; i + 3 < poly.length; i += 2) {
            const x1 = Number(poly[i]), y1 = Number(poly[i + 1]);
            const x2 = Number(poly[i + 2]), y2 = Number(poly[i + 3]);
            const k1 = ptKey(x1, y1), k2 = ptKey(x2, y2);
            uf.union(k1, k2);
            segments.push([x1, y1, x2, y2, k1]);
            if (wireNet) {
              explicitNetByPoint.set(k1, wireNet);
              explicitNetByPoint.set(k2, wireNet);
            }
          }
        }
      }

      type PlacedPin = { key: string; x: number; y: number; number: string; name: string; noConnect: boolean };
      const allImportantPoints: Array<[number, number, string]> = [];

      // First pass: collect net flags (Global Net Name) & component pins
      const rawComps = rows.filter(r => r[0] === 'COMPONENT');
      const placedByComp = new Map<string, PlacedPin[]>();

      for (const r of rawComps) {
        const compId = String(r[1]);
        const ca = cAttrs.get(compId) ?? {};
        const devUuid = ca.Device || '';
        const da = devAttrs.get(devUuid) ?? {};
        const symUuid = ca.Symbol || da.Symbol || String(r[2] ?? '').split('.')[0];
        const sym = symbols.get(symUuid);
        const cx = Number(r[3] ?? 0), cy = Number(r[4] ?? 0), rot = Number(r[5] ?? 0), mir = Number(r[6] ?? 0);
        const compPartId = String(r[2] ?? '');
        const allSymPins = sym?.pins ?? [];
        const distinctParts = new Set(allSymPins.map(p => p.partId).filter(Boolean));
        const unitPins = distinctParts.size > 1
          ? allSymPins.filter(p => p.partId === compPartId || (compPartId.includes('.') && p.partId.endsWith(`.${compPartId.split('.').pop()}`)))
          : allSymPins;

        const globalNet = ca['Global Net Name'] || (!ca.Designator && (ca.Net || ca['Net Name'])) || '';
        if (globalNet) {
          if (unitPins.length) {
            for (const p of unitPins) {
              const [px, py] = transformPin(p.x, p.y, cx, cy, rot, mir);
              const pk = ptKey(px, py);
              uf.add(pk);
              explicitNetByPoint.set(pk, globalNet);
              allImportantPoints.push([px, py, pk]);
            }
          } else {
            const pk = ptKey(cx, cy);
            uf.add(pk);
            explicitNetByPoint.set(pk, globalNet);
            allImportantPoints.push([cx, cy, pk]);
          }
          continue;
        }

        const pins: PlacedPin[] = unitPins.map(p => {
          const [px, py] = transformPin(p.x, p.y, cx, cy, rot, mir);
          const pk = ptKey(px, py);
          uf.add(pk);
          allImportantPoints.push([px, py, pk]);
          return {
            key: pk,
            x: px,
            y: py,
            number: p.number || p.id,
            name: p.name || p.number || p.id,
            noConnect: /^nc$/i.test(p.name.trim()),
          };
        });
        placedByComp.set(compId, pins);
      }

      // Connect T-junctions: any pin, netflag, or wire endpoint lying along a wire segment joins that segment!
      for (const k of uf.keys()) {
        const [sx, sy] = k.split(',').map(Number);
        allImportantPoints.push([sx, sy, k]);
      }
      for (const [px, py, pk] of allImportantPoints) {
        for (const [x1, y1, x2, y2, sk] of segments) {
          if (pointOnSegment(px, py, x1, y1, x2, y2)) {
            uf.union(pk, sk);
          }
        }
      }

      // Assign canonical net names per connected component
      const rootPoints = new Map<string, Set<string>>();
      for (const k of uf.keys()) {
        const root = uf.find(k);
        if (!rootPoints.has(root)) rootPoints.set(root, new Set());
        rootPoints.get(root)!.add(k);
      }
      const netNameByRoot = new Map<string, string>();
      let autoNetIdx = 1;
      for (const [root, pts] of rootPoints.entries()) {
        let chosen: string | null = null;
        for (const pt of pts) {
          const exp = explicitNetByPoint.get(pt);
          if (exp) {
            chosen = exp;
            break;
          }
        }
        if (chosen) {
          netNameByRoot.set(root, chosen);
        } else if (pts.size >= 2) {
          netNameByRoot.set(root, `NET_${autoNetIdx++}`);
        }
      }

      // Build components (merging multi-unit symbols sharing the same refdes on the page)
      for (const r of rawComps) {
        const compId = String(r[1]);
        const ca = cAttrs.get(compId) ?? {};
        const refdes = (ca.Designator || '').trim();
        if (!refdes) continue;
        const devUuid = ca.Device || '';
        const dev = devMap.get(devUuid);
        const da = devAttrs.get(devUuid) ?? {};
        // Skip mechanical/titleblock items with 0 pins and mechanical refdes
        const placedPins = placedByComp.get(compId) ?? [];
        if (!placedPins.length && /^M\d+$/i.test(refdes)) continue;

        const mpn = (ca['Manufacturer Part'] || da['Manufacturer Part'] || ca.MPN || da.MPN || '').trim() || null;
        const rawValue = (ca.Value || da.Value || '').trim();
        const displayTitle = String(dev?.display_title ?? dev?.title ?? '').trim();
        const rawName = ca.Name && !ca.Name.startsWith('={') ? ca.Name : (rawValue || mpn || displayTitle || refdes);

        const props: Record<string, string | number | boolean> = { PageName: pageName };
        for (const [k, v] of Object.entries({ ...da, ...ca })) {
          if (!v || ['Device', 'Symbol', 'Footprint', 'Reuse Block', 'Group ID', 'Channel ID', 'Relevance'].includes(k)) continue;
          if (v.startsWith('={')) continue;
          props[k] = v;
        }
        if (rawValue) props.Value = rawValue;

        const resolvedPins = placedPins.map(p => {
          const root = uf.find(p.key);
          const net = netNameByRoot.get(root) ?? null;
          return {
            number: p.number,
            name: p.name,
            net,
            noConnect: p.noConnect && !net,
          };
        });

        const { kind, kindSource, enrichedProps } = inferComponentKindAndProps(refdes, `${rawName} ${displayTitle}`, mpn, props);
        const mergeKey = `${pageUuid}:${refdes}`;
        const existing = mergedByKey.get(mergeKey);
        if (existing) {
          const pinByNum = new Map(existing.pins.map(pin => [pin.number, pin]));
          for (const pin of resolvedPins) {
            const prev = pinByNum.get(pin.number);
            if (!prev || (!prev.net && pin.net)) pinByNum.set(pin.number, pin);
          }
          existing.pins = [...pinByNum.values()];
          existing.properties = { ...enrichedProps, ...existing.properties };
        } else {
          mergedByKey.set(mergeKey, {
            hostId: `${pageUuid}:${compId}`,
            rawPrimitiveId: compId,
            refdes,
            name: rawName,
            mpn,
            kind,
            kindSource,
            pins: resolvedPins,
            properties: enrichedProps,
            pageUuid,
            schematicUuid,
            library: {
              libraryUuid: null,
              deviceUuid: devUuid || null,
              symbolUuid: (ca.Symbol || da.Symbol || null),
              footprintUuid: (ca.Footprint || da.Footprint || null),
            },
            sourceHash: '',
          });
        }
      }
    }

    const components = [...mergedByKey.values()]
      .filter(c => c.pins.length > 0 && !(!c.pins.some(p => p.net) && /^M\d+$/i.test(c.refdes)))
      .map(component => ({ ...component, sourceHash: hashText(JSON.stringify(component)) }));

    if (!components.length) throw new LibraryError(`工程 ${projectName} 没有提取到任何有效器件`);
    if (!components.some(c => c.pins.some(p => p.net))) throw new LibraryError(`工程 ${projectName} 没有提取到任何有效网络连接`);

    const sourceHash = hashText(JSON.stringify({ projectUuid, projectName, pagesMeta, components }));
    return EdaConnectivitySnapshotSchema.parse({
      format: 'harderagent-eda-connectivity-v1',
      source: 'json_import',
      capturedAt: new Date().toISOString(),
      originLabel: `${projectName} (.eprj2 本机工程直读)`,
      netlistFormat: 'JLCEDA',
      sourceHash,
      host: {
        sessionId: null,
        hostProjectUuid: projectUuid,
        hostProjectName: projectName,
        pages: pagesMeta,
      },
      components,
      warnings,
    });
  } finally {
    db.close();
  }
}

export async function listLocalEdaProjects(extraDirs: string[] = []): Promise<LocalEdaProjectEntry[]> {
  const defaultDir = join(homedir(), 'Documents', 'LCEDA-Pro', 'projects');
  const roots = [...new Set([defaultDir, ...extraDirs].map(d => resolve(d)))];
  const seen = new Set<string>();
  const found: LocalEdaProjectEntry[] = [];

  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = resolve(join(root, entry.name));
      if (entry.isFile() && /\.eprj2?$/i.test(entry.name)) {
        const key = full.toLowerCase();
        if (seen.has(key)) continue;
        try {
          const info = await stat(full);
          seen.add(key);
          found.push({
            name: basename(entry.name, extname(entry.name)),
            path: full,
            format: /\.eprj2$/i.test(entry.name) ? 'eprj2' : 'eprj',
            sizeBytes: info.size,
            updatedAt: info.mtime.toISOString(),
          });
        } catch {}
      } else if (entry.isDirectory() && !entry.name.endsWith('_backup') && !/^Harder Exp /i.test(entry.name)) {
        const candidateEprj3 = resolve(join(full, `${entry.name}.eprj3`));
        const key = candidateEprj3.toLowerCase();
        if (seen.has(key)) continue;
        try {
          const info = await stat(candidateEprj3);
          seen.add(key);
          found.push({
            name: entry.name,
            path: candidateEprj3,
            format: 'eprj3',
            sizeBytes: info.size,
            updatedAt: info.mtime.toISOString(),
          });
        } catch {}
      }
    }
  }
  return found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
