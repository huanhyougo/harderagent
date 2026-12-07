import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  ManufacturingReportSchema,
  type Artifact,
  type BomRow,
  type CplRow,
  type ManufacturingReport,
} from '@harderagent/contracts';
import { AppError, type Store } from './store.js';

function compareDesignator(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function csvCell(value: string | number | null | undefined): string {
  const s = value == null ? '' : String(value);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function formatJlcpcbBomCsv(rows: BomRow[]): string {
  const lines = ['Comment,Designator,Footprint,LCSC Part #'];
  for (const row of rows) {
    lines.push([
      csvCell(row.comment),
      csvCell(row.designators.join(',')),
      csvCell(row.footprint),
      csvCell(row.lcsc ?? ''),
    ].join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export function formatJlcpcbCplCsv(rows: CplRow[]): string {
  const lines = ['Designator,Mid X,Mid Y,Layer,Rotation'];
  for (const row of rows) {
    lines.push([
      csvCell(row.designator),
      csvCell(`${row.midXMm.toFixed(3)}mm`),
      csvCell(`${row.midYMm.toFixed(3)}mm`),
      csvCell(row.layer),
      csvCell(Number(row.rotation.toFixed(1))),
    ].join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export function buildManufacturingReport(store: Store, projectId: string): ManufacturingReport {
  const project = store.project(projectId);
  const sch = store.schematicGeneration(projectId);
  const pcb = store.pcb(projectId);
  const artifacts = store.artifacts(projectId);

  const bomGroupMap = new Map<string, { comment: string; designators: string[]; footprint: string; lcsc: string | null }>();
  const missingLcscRefdes: string[] = [];

  if (sch && sch.placedComponents.length > 0) {
    for (const c of sch.placedComponents) {
      const comment = (c.mpn || c.refdes).trim();
      const footprint = (c.packageName || '').trim();
      const lcsc = c.lcsc && /^C\d+$/i.test(c.lcsc) ? c.lcsc.toUpperCase() : null;
      if (!lcsc) missingLcscRefdes.push(c.refdes);
      const key = `${comment.toUpperCase()}||${footprint.toUpperCase()}||${lcsc ?? ''}`;
      const existing = bomGroupMap.get(key);
      if (existing) existing.designators.push(c.refdes);
      else bomGroupMap.set(key, { comment, designators: [c.refdes], footprint, lcsc });
    }
  } else if (pcb && pcb.components.length > 0) {
    for (const c of pcb.components) {
      const comment = (c.name || c.refdes).trim();
      const footprint = (c.packageName || '').trim();
      missingLcscRefdes.push(c.refdes);
      const key = `${comment.toUpperCase()}||${footprint.toUpperCase()}||`;
      const existing = bomGroupMap.get(key);
      if (existing) existing.designators.push(c.refdes);
      else bomGroupMap.set(key, { comment, designators: [c.refdes], footprint, lcsc: null });
    }
  }

  const bomRows: BomRow[] = [...bomGroupMap.values()]
    .map(g => {
      const sorted = [...g.designators].sort(compareDesignator);
      return {
        comment: g.comment,
        designators: sorted,
        footprint: g.footprint,
        lcsc: g.lcsc,
        quantity: sorted.length,
      };
    })
    .sort((a, b) => compareDesignator(a.designators[0] ?? '', b.designators[0] ?? ''));

  const cplRows: CplRow[] = (pcb?.components ?? [])
    .map(c => ({
      designator: c.refdes,
      midXMm: Number(c.xMm.toFixed(3)),
      midYMm: Number(c.yMm.toFixed(3)),
      layer: (c.layer === 'bottom' ? 'Bottom' : 'Top') as 'Top' | 'Bottom',
      rotation: Number((((c.rotation % 360) + 360) % 360).toFixed(1)),
      packageName: c.packageName,
    }))
    .sort((a, b) => compareDesignator(a.designator, b.designator));

  missingLcscRefdes.sort(compareDesignator);

  const dfmWarnings: string[] = [];
  if (!sch) {
    dfmWarnings.push('尚未生成嘉立创原理图快照，BOM 采购物料映射不完整');
  } else if (sch.snapshot.revision !== project.revision) {
    dfmWarnings.push(`原理图快照绑定旧修订 R${sch.snapshot.revision}（当前为 R${project.revision}）`);
  }
  if (!pcb) {
    dfmWarnings.push('尚未生成嘉立创 PCB 版图快照，暂无法导出贴片坐标表（CPL）');
  } else if (pcb.revision !== project.revision) {
    dfmWarnings.push(`PCB 版图绑定旧修订 R${pcb.revision}（当前为 R${project.revision}）`);
  }
  if (sch && pcb) {
    const schRefs = new Set(sch.placedComponents.map(c => c.refdes.toUpperCase()));
    const pcbRefs = new Set(pcb.components.map(c => c.refdes.toUpperCase()));
    const missingInPcb = [...schRefs].filter(r => !pcbRefs.has(r)).sort(compareDesignator);
    if (missingInPcb.length) dfmWarnings.push(`原理图器件未同步至 PCB：${missingInPcb.join(', ')}`);
  }
  if (missingLcscRefdes.length > 0) {
    dfmWarnings.push(`存在 ${missingLcscRefdes.length} 颗器件未关联立创商城 C 编号（${missingLcscRefdes.join(', ')}），SMT 下单时需人工确认替代料`);
  }
  if (pcb && pcb.ratlineCount > 0) {
    dfmWarnings.push(`PCB 仍存在 ${pcb.ratlineCount} 根未布通飞线`);
  }
  if (pcb && !pcb.drc.passed) {
    dfmWarnings.push(`PCB DRC 检查存在 ${pcb.drc.categoryCount} 类待处理违例`);
  }

  const bomArt = artifacts.find(a => a.kind === 'bom-csv' && a.revision === project.revision) ?? null;
  const cplArt = artifacts.find(a => a.kind === 'cpl-csv' && a.revision === project.revision) ?? null;
  const ready = Boolean(
    sch && pcb
    && sch.snapshot.revision === project.revision
    && pcb.revision === project.revision
    && pcb.ratlineCount === 0
    && pcb.drc.passed,
  );

  return ManufacturingReportSchema.parse({
    projectId,
    revision: project.revision,
    ready,
    hasSchematic: Boolean(sch),
    hasPcb: Boolean(pcb),
    bomRows,
    cplRows,
    missingLcscRefdes,
    dfmWarnings,
    bomArtifactId: bomArt?.id ?? null,
    cplArtifactId: cplArt?.id ?? null,
  });
}

export async function exportManufacturingArtifacts(
  store: Store,
  dataDir: string,
  projectId: string,
): Promise<{ report: ManufacturingReport; bomArtifact: Artifact | null; cplArtifact: Artifact | null }> {
  const project = store.project(projectId);
  const sch = store.schematicGeneration(projectId);
  const pcb = store.pcb(projectId);
  if (!sch && !pcb) {
    throw new AppError(409, 'manufacturing_source_missing', '当前工程尚未生成原理图或 PCB 版图，无法导出制造文件');
  }
  if (sch && sch.snapshot.revision !== project.revision) {
    throw new AppError(409, 'stale_revision', `原理图快照版本 R${sch.snapshot.revision} 与当前需求 R${project.revision} 不一致，请先重新生成或同步`);
  }
  if (pcb && pcb.revision !== project.revision) {
    throw new AppError(409, 'stale_revision', `PCB 快照版本 R${pcb.revision} 与当前需求 R${project.revision} 不一致，请先重新同步排板`);
  }

  const preview = buildManufacturingReport(store, projectId);
  const artifactsDir = resolve(dataDir, 'artifacts');
  await mkdir(artifactsDir, { recursive: true });
  const createdAt = new Date().toISOString();
  const entries: { artifact: Artifact; file: string }[] = [];
  let bomArtifact: Artifact | null = null;
  let cplArtifact: Artifact | null = null;

  if (preview.bomRows.length > 0) {
    const bomCsv = formatJlcpcbBomCsv(preview.bomRows);
    const id = randomUUID();
    const file = `${id}.csv`;
    await writeFile(join(artifactsDir, file), bomCsv, 'utf8');
    bomArtifact = {
      id,
      projectId,
      revision: project.revision,
      kind: 'bom-csv',
      name: `jlcpcb-bom-r${project.revision}.csv`,
      mediaType: 'text/csv; charset=utf-8',
      size: Buffer.byteLength(bomCsv, 'utf8'),
      source: 'local',
      createdAt,
    };
    entries.push({ artifact: bomArtifact, file });
  }

  if (preview.cplRows.length > 0) {
    const cplCsv = formatJlcpcbCplCsv(preview.cplRows);
    const id = randomUUID();
    const file = `${id}.csv`;
    await writeFile(join(artifactsDir, file), cplCsv, 'utf8');
    cplArtifact = {
      id,
      projectId,
      revision: project.revision,
      kind: 'cpl-csv',
      name: `jlcpcb-cpl-r${project.revision}.csv`,
      mediaType: 'text/csv; charset=utf-8',
      size: Buffer.byteLength(cplCsv, 'utf8'),
      source: 'local',
      createdAt,
    };
    entries.push({ artifact: cplArtifact, file });
  }

  if (entries.length > 0) {
    store.addArtifacts(entries);
  }
  if (preview.ready) {
    store.setStage(projectId, 'delivery');
  }

  const report = buildManufacturingReport(store, projectId);
  return { report, bomArtifact, cplArtifact };
}
