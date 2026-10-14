import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { unzipSync } from 'fflate';
import { SchematicSnapshotSchema, type CaptureSchematic, type SchematicSnapshot } from '@harderagent/contracts';
import type { SchematicProvider, SchematicExport } from '@harderagent/eda-adapter';
import { Store, AppError } from './store.js';

// Presentation only: retain the original host export and all circuit objects.
// JLCEDA exports a viewport-covering rect filled with its named grid pattern.
export function svgWithoutGrid(svg: string): string {
  const attribute = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`))?.[2];
  const root = svg.match(/<svg\b[^>]*>/)?.[0];
  const box = root && attribute(root, 'viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (!box || box.length !== 4 || box.some(v => !Number.isFinite(v)) || box[2] <= 0 || box[3] <= 0) return svg;
  if (!/<pattern\b[^>]*\sid\s*=\s*(["'])gridPattern\1/.test(svg)) return svg;
  return svg.replace(/<rect\b[^>]*\/\s*>/g, tag => {
    if (attribute(tag, 'fill') !== 'url(#gridPattern)' || attribute(tag, 'stroke') !== 'none' || attribute(tag, 'id') || attribute(tag, 'transform')) return tag;
    const [x, y, width, height] = ['x', 'y', 'width', 'height'].map(name => Number(attribute(tag, name) ?? NaN));
    if (![x, y, width, height].every(Number.isFinite)) return tag;
    return x <= box[0] && y <= box[1] && x + width >= box[0] + box[2] && y + height >= box[1] + box[3] ? '' : tag;
  });
}

export function unpackSchematic(exported: SchematicExport) {
  const data = Buffer.from(exported.base64, 'base64');
  if (!data.length || data.length > 16_000_000) throw new AppError(502, 'invalid_export', '图纸导出为空或超过大小限制');
  let files: Record<string, Uint8Array>;
  if (data[0] === 0x50 && data[1] === 0x4b) {
    let expanded = 0, count = 0;
    try {
      files = unzipSync(data, { filter: file => {
        if (!/\.svg$/i.test(file.name)) return false;
        expanded += file.originalSize;
        if (++count > 100 || expanded > 24_000_000 || file.originalSize > 8_000_000) throw new Error('Export too large');
        return true;
      } });
    } catch { throw new AppError(502, 'invalid_export', '图纸压缩包无效或超过读取限制'); }
  } else files = { [exported.fileName]: data };
  const pages = Object.entries(files).map(([fileName, bytes]) => {
    const svg = Buffer.from(bytes).toString('utf8');
    const root = svg.match(/<svg\b[^>]*>/i)?.[0];
    if (!root || !/<\/svg\s*>\s*$/i.test(svg.trim()) || bytes.length > 8_000_000) throw new AppError(502, 'invalid_svg', '宿主没有返回有效 SVG 图纸');
    const viewBox = root.match(/\bviewBox\s*=\s*["']([^"']+)["']/)?.[1].trim().split(/[\s,]+/).map(Number);
    const width = viewBox?.[2] ?? Number.parseFloat(root.match(/\bwidth\s*=\s*["']([^"']+)/)?.[1] ?? '');
    const height = viewBox?.[3] ?? Number.parseFloat(root.match(/\bheight\s*=\s*["']([^"']+)/)?.[1] ?? '');
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new AppError(502, 'invalid_svg', '图纸尺寸无效');
    const stem = basename(fileName).replace(/\.svg$/i, '');
    const withoutDate = stem.replace(/_\d{4}-\d{2}-\d{2}$/, '');
    const matches = exported.exportedPages.filter(p => stem === p.name || stem.includes(p.uuid) || stem.endsWith(`_${p.name}`) || withoutDate.endsWith(`-${p.name}`));
    const hostPage = exported.exportedPages.length === 1 ? exported.exportedPages[0] : matches.length === 1 ? matches[0] : null;
    return { svg, fileName: basename(fileName), name: hostPage?.name ?? stem, hostPageUuid: hostPage?.uuid ?? null, width, height };
  });
  if (!pages.length) throw new AppError(502, 'invalid_export', '压缩包中没有 SVG 图纸');
  return pages;
}

export class Schematics {
  private active = new Set<string>();
  private pending = new Set<Promise<unknown>>();
  private closing = false;
  constructor(private store: Store, private provider: SchematicProvider, private dataDir: string) {}
  context() { return this.provider.context(); }
  state(projectId: string) { this.store.project(projectId); return this.store.schematic(projectId); }
  capture(projectId: string, target: CaptureSchematic): Promise<SchematicSnapshot> {
    this.store.project(projectId);
    if (this.closing || this.active.has(projectId)) throw new AppError(409, 'capture_active', '图纸正在读取，请等待完成');
    if (this.store.project(projectId).revision !== target.baseRevision) throw new AppError(409, 'stale_revision', '需求修订已改变，请刷新后重新读取');
    this.active.add(projectId);
    const pending = this.captureCurrent(projectId, target).finally(() => { this.active.delete(projectId); this.pending.delete(pending); });
    this.pending.add(pending); return pending;
  }
  private async captureCurrent(projectId: string, target: CaptureSchematic): Promise<SchematicSnapshot> {
    const exported = await this.provider.capture(target);
    if (exported.sessionId !== target.sessionId || exported.context.hostProjectUuid !== target.hostProjectUuid || !exported.context.pages.some(p => p.uuid === target.pageUuid)) throw new AppError(409, 'target_changed', '导出来源与所选工程/图页不一致');
    const pages = unpackSchematic(exported), capturedAt = new Date().toISOString();
    const directory = join(this.dataDir, 'artifacts');
    await mkdir(directory, { recursive: true });
    const snapshot: SchematicSnapshot = {
      id: randomUUID(), projectId, revision: target.baseRevision, sessionId: target.sessionId,
      hostProjectUuid: target.hostProjectUuid, hostProjectName: exported.context.hostProjectName, requestedPageUuid: target.pageUuid,
      capturedAt, source: 'eda', checks: 'not_executed', focusRestored: exported.focusRestored, pages: [],
    };
    const artifacts = [];
    for (const page of pages) {
      const id = randomUUID(), file = `${id}.svg`;
      await writeFile(join(directory, file), page.svg, 'utf8');
      artifacts.push({ metadata: { id, projectId, revision: target.baseRevision, kind: 'schematic-svg' as const, name: `schematic-${id}.svg`, mediaType: 'image/svg+xml', size: Buffer.byteLength(page.svg), source: 'eda' as const, createdAt: capturedAt }, file });
      snapshot.pages.push({ artifactId: id, name: page.name, hostPageUuid: page.hostPageUuid, fileName: page.fileName, width: page.width, height: page.height });
    }
    if (this.store.project(projectId).revision !== target.baseRevision) throw new AppError(409, 'stale_revision', '读取期间需求修订改变，图纸未作为当前结果保存');
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      for (const artifact of artifacts) this.store.addArtifact(artifact.metadata, artifact.file);
      this.store.saveSchematic(snapshot); this.store.db.exec('COMMIT');
    } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
    return SchematicSnapshotSchema.parse(snapshot);
  }
  async close() { this.closing = true; await Promise.allSettled([...this.pending]); }
}
