import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CandidateSchema, type Candidate } from '@harderagent/contracts';

const execute = promisify(execFile);
export class LibraryError extends Error {}
export type PartsProvider = { search: (query: string) => Promise<Candidate[]>; inspect: (candidate: Candidate) => Promise<Candidate> };
const Uuid = z.string().regex(/^[a-f\d]{32}$/i);
const Row = z.object({ uuid: Uuid, libraryUuid: Uuid, name: z.string(), description: z.string().optional(), symbolUuid: z.string().optional(), footprintUuid: z.string().optional(), footprintName: z.string().optional(), property: z.record(z.string(), z.unknown()).optional(), association: z.record(z.string(), z.unknown()).optional() });

// One global queue for the CLI bridge, including all read-only module searches.
let queue: Promise<unknown> = Promise.resolve();
export async function cli(executable: string, args: string[], maxBuffer = 2_000_000): Promise<unknown> {
  const next = queue.catch(() => {}).then(async () => {
    try {
      const { stdout } = await execute(executable, args, {
        timeout: 30000, windowsHide: true, maxBuffer,
        // Electron 客户端在继承 ELECTRON_RUN_AS_NODE=1 时会走错入口；仅对 EDA 子进程清空该变量。
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      });
      const envelope = z.object({ ok: z.boolean(), value: z.unknown().optional() }).parse(JSON.parse(stdout.trim()));
      if (!envelope.ok) throw new Error('CLI error');
      return envelope.value;
    } catch { throw new LibraryError('嘉立创读取失败或超时，请确认客户端、目标工程及外部交互权限'); }
  });
  queue = next;
  return next;
}
function normalize(value: unknown): Candidate {
  const row = Row.parse(value), association = row.association ?? {};
  const property = row.property ?? {};
  const p = typeof property.otherProperty === 'object' && property.otherProperty ? property.otherProperty as Record<string, unknown> : property;
  const text = (key: string) => typeof p[key] === 'string' ? String(p[key]) : '';
  const assoc = (key: string): string | null => {
    const value = association[key];
    if (typeof value === 'object' && value) return typeof (value as Record<string, unknown>).uuid === 'string' ? String((value as Record<string, unknown>).uuid) : null;
    return typeof value === 'string' ? value : null;
  };
  const datasheet = text('Datasheet');
  let datasheetUrl: string | null = null;
  try { const u = new URL(datasheet); if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password) datasheetUrl = u.href; } catch {}
  const excluded = new Set(['3D Model', '3D Model Title', '3D Model Transform', 'Symbol', 'Footprint', 'Datasheet', 'Name', 'Description', 'Designator', 'Add into BOM', 'Convert to PCB', 'Manufacturer', 'Manufacturer Part', 'Supplier', 'Supplier Part', 'Supplier Footprint', 'LCSC Part Name', 'JLCPCB Part Class']);
  return CandidateSchema.parse({
    id: `${row.libraryUuid}:${row.uuid}`, mpn: text('Manufacturer Part') || row.name, manufacturer: text('Manufacturer'), description: row.description ?? '',
    lcsc: /^C\d+$/.test(text('Supplier Part')) ? text('Supplier Part') : null,
    packageName: text('Supplier Footprint') || row.footprintName || '',
    library: { libraryUuid: row.libraryUuid, deviceUuid: row.uuid, symbolUuid: row.symbolUuid || text('Symbol') || assoc('symbol') || null, footprintUuid: row.footprintUuid || text('Footprint') || assoc('footprint') || null, mapping: 'unverified' },
    parameters: Object.entries(p).filter(([k, v]) => !excluded.has(k) && ['string', 'number'].includes(typeof v) && String(v).trim()).slice(0, 50).map(([name, value]) => ({ name, value: String(value), source: 'library' })),
    datasheetUrl, stock: null, price: null, fetchedAt: new Date().toISOString(), source: 'eda',
  });
}
export function createEdaPartsProvider(getPath: () => string): PartsProvider {
  async function invoke(action: string, args: Record<string, string>) {
    const path = getPath();
    if (!path || !/\.exe$/i.test(path)) throw new LibraryError('请先配置嘉立创客户端路径');
    const sessions = z.array(z.object({ sessionId: z.string(), status: z.string() })).parse(await cli(path, ['session', 'list'])).filter(s => s.status === 'alive');
    if (sessions.length !== 1) throw new LibraryError(sessions.length ? '存在多个客户端会话，请保留一个待查询会话后重试；本程序不会关闭用户窗口' : '没有可用客户端会话，请打开嘉立创专业版后重试');
    return cli(path, ['invoke', '--session', sessions[0].sessionId, '--ext-uuid', 'eda', '--code-file', fileURLToPath(new URL('./library-read.js', import.meta.url)), '--args', JSON.stringify({ action, ...args }), '--timeout', '25000']);
  }
  return {
    async search(query) { return z.array(z.unknown()).parse(await invoke('search', { query })).map(normalize); },
    async inspect(candidate) {
      Uuid.parse(candidate.library.deviceUuid); Uuid.parse(candidate.library.libraryUuid);
      const value = await invoke('inspect', { deviceUuid: candidate.library.deviceUuid, libraryUuid: candidate.library.libraryUuid });
      if (!value) throw new LibraryError('库中未找到该器件，旧候选不能视为可用');
      return normalize(value);
    },
  };
}
