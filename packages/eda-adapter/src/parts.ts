import { execFile } from 'node:child_process';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CandidateSchema, type Candidate } from '@harderagent/contracts';

const execute = promisify(execFile);
export class LibraryError extends Error {}
export type PartsProvider = {
  search: (query: string) => Promise<Candidate[]>;
  searchBatch?: (queries: string[]) => Promise<Record<string, Candidate[]>>;
  inspect: (candidate: Candidate) => Promise<Candidate>;
};
const Uuid = z.string().regex(/^[a-f\d]{32}$/i);
const Row = z.object({ uuid: Uuid, libraryUuid: Uuid, name: z.string(), description: z.string().optional(), symbolUuid: z.string().optional(), footprintUuid: z.string().optional(), footprintName: z.string().optional(), property: z.record(z.string(), z.unknown()).optional(), association: z.record(z.string(), z.unknown()).optional() });

// One global queue for the CLI bridge, including all read-only module searches.
let queue: Promise<unknown> = Promise.resolve();
export function enqueueEda<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.catch(() => {}).then(task);
  queue = next;
  return next;
}
export async function executeEdaCli(executable: string, args: string[], maxBuffer = 2_000_000, timeout = 30000): Promise<unknown> {
  let stdout = '';
  try {
    const res = await execute(executable, args, {
      timeout, windowsHide: true, maxBuffer,
      // Electron 客户端在继承 ELECTRON_RUN_AS_NODE=1 时会走错入口；仅对 EDA 子进程清空该变量。
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
    });
    stdout = res.stdout;
  } catch (err) {
    const out = typeof (err as { stdout?: unknown })?.stdout === 'string' ? String((err as { stdout?: string }).stdout).trim() : '';
    if (out) {
      try {
        const parsed = JSON.parse(out) as { ok?: boolean; error?: { message?: string } };
        if (parsed?.error?.message) throw new LibraryError(`嘉立创执行失败：${parsed.error.message}`);
      } catch (inner) {
        if (inner instanceof LibraryError) throw inner;
      }
    }
    throw new LibraryError('嘉立创读取失败或超时，请确认客户端、目标工程及外部交互权限');
  }
  try {
    const envelope = z.object({ ok: z.boolean(), value: z.unknown().optional(), error: z.object({ message: z.string().optional() }).optional() }).parse(JSON.parse(stdout.trim()));
    if (!envelope.ok) throw new LibraryError(envelope.error?.message ? `嘉立创执行失败：${envelope.error.message}` : '嘉立创读取失败或超时，请确认客户端、目标工程及外部交互权限');
    return envelope.value;
  } catch (err) {
    if (err instanceof LibraryError) throw err;
    throw new LibraryError('嘉立创读取失败或超时，请确认客户端、目标工程及外部交互权限');
  }
}
export async function cli(executable: string, args: string[], maxBuffer = 2_000_000, timeout = 30000): Promise<unknown> {
  return enqueueEda(() => executeEdaCli(executable, args, maxBuffer, timeout));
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
  const searchCache = new Map<string, { at: number; items: Candidate[] }>();
  const CACHE_TTL_MS = 10 * 60_000;

  async function invoke(action: string, args: Record<string, unknown>, timeoutMs = 30000) {
    const path = getPath();
    if (!path || !/\.exe$/i.test(path)) throw new LibraryError('请先配置嘉立创客户端路径');
    return enqueueEda(async () => {
      const sessions = z.array(z.object({
        sessionId: z.string(),
        status: z.string(),
        origin: z.string().optional(),
        headless: z.boolean().optional(),
      }).passthrough()).parse(await executeEdaCli(path, ['session', 'list'])).filter(s => s.status === 'alive');
      const codeFile = fileURLToPath(new URL('./library-read.js', import.meta.url));
      if (sessions.length >= 1) {
        const chosen = sessions.find(s => s.origin === 'user' || s.headless === false) ?? sessions[0];
        return executeEdaCli(path, ['invoke', '--session', chosen.sessionId, '--ext-uuid', 'eda', '--code-file', codeFile, '--args', JSON.stringify({ action, ...args }), '--timeout', String(timeoutMs)], 8_000_000, timeoutMs + 5000);
      }
      // Headless standalone fallback when no desktop JLCEDA Pro window is open
      const scratchRoot = await mkdtemp(join(tmpdir(), 'harder-lib-'));
      const projDir = join(scratchRoot, 'LibQuery');
      await mkdir(join(projDir, 'SHEET', 's1'), { recursive: true });
      const projUuid = randomUUID().replace(/-/g, '');
      const schUuid = randomUUID().replace(/-/g, '');
      const pageUuid = randomUUID().replace(/-/g, '');
      await writeFile(join(projDir, 'SHEET', 's1', '1.esch2'), [
        JSON.stringify(['DOCHEAD', { docType: 'SCH_PAGE', version: '2.0.0', uuid: pageUuid }]),
        JSON.stringify(['META', { uuid: pageUuid, name: 'P1', schematic: schUuid }]),
      ].join('\n') + '\n', 'utf8');
      const eprj3 = join(projDir, 'LibQuery.eprj3');
      await writeFile(eprj3, JSON.stringify({
        editorVersion: '3.0.0', uuid: projUuid, name: 'LibQuery', default_sheet: pageUuid, format: 'folder',
        profile: { boards: {}, schematics: { [schUuid]: { uuid: schUuid, name: 'Schematic1' } }, sheets: { [pageUuid]: { uuid: pageUuid, title: 'P1', schematic_uuid: schUuid, zIndex: 1 } }, pcbs: {}, panels: {}, blockSymbols: {}, simSchematics: {}, simulations: {} },
      }), 'utf8');
      let tempSid: string | null = null;
      try {
        const opened = z.object({ sessionId: z.string() }).passthrough().parse(await executeEdaCli(path, ['open', '--path', eprj3, '--headless', 'true'], 2_000_000, 40000));
        tempSid = opened.sessionId;
        return await executeEdaCli(path, ['invoke', '--session', tempSid, '--ext-uuid', 'eda', '--code-file', codeFile, '--args', JSON.stringify({ action, ...args }), '--timeout', String(timeoutMs)], 8_000_000, timeoutMs + 5000);
      } finally {
        if (tempSid) {
          try { await executeEdaCli(path, ['session', 'close', '--session', tempSid, '--destroy', 'true'], 2_000_000, 15000); } catch {}
        }
        await rm(scratchRoot, { recursive: true, force: true }).catch(() => {});
      }
    });
  }
  return {
    async search(query) {
      const key = query.trim().toLowerCase();
      const cached = searchCache.get(key);
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.items;
      const items = z.array(z.unknown()).parse(await invoke('search', { query })).map(normalize);
      searchCache.set(key, { at: Date.now(), items });
      return items;
    },
    async searchBatch(queries) {
      const out: Record<string, Candidate[]> = {};
      const missing: string[] = [];
      for (const rawQ of queries) {
        const q = rawQ.trim();
        if (!q) continue;
        const cached = searchCache.get(q.toLowerCase());
        if (cached && Date.now() - cached.at < CACHE_TTL_MS) out[q] = cached.items;
        else if (!missing.includes(q)) missing.push(q);
      }
      if (missing.length > 0) {
        const rawMap = z.record(z.string(), z.array(z.unknown())).parse(
          await invoke('search_batch', { queries: missing }, Math.min(90000, 25000 + missing.length * 3000)),
        );
        const nowTs = Date.now();
        for (const q of missing) {
          const items = (rawMap[q] ?? []).map(normalize);
          searchCache.set(q.toLowerCase(), { at: nowTs, items });
          out[q] = items;
        }
      }
      return out;
    },
    async inspect(candidate) {
      Uuid.parse(candidate.library.deviceUuid); Uuid.parse(candidate.library.libraryUuid);
      const value = await invoke('inspect', { deviceUuid: candidate.library.deviceUuid, libraryUuid: candidate.library.libraryUuid });
      if (!value) throw new LibraryError('库中未找到该器件，旧候选不能视为可用');
      return normalize(value);
    },
  };
}
