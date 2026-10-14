import { z } from 'zod';
import { ErrorSchema } from '@harderagent/contracts';

export async function api<T>(path: string, schema: z.ZodType<T>, method = 'GET', body?: unknown, timeoutMs = 120000): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { method, headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}), signal: AbortSignal.timeout(timeoutMs) });
  } catch { throw new Error('无法连接本机服务，请确认后端已启动'); }
  let data: unknown;
  try { data = await response.json(); } catch { throw new Error('本机服务返回了无法识别的内容'); }
  if (!response.ok) {
    const parsed = ErrorSchema.safeParse(data);
    throw new Error(parsed.success ? parsed.data.error.message : '请求未完成，请稍后重试');
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error('服务数据与界面契约不一致，请刷新页面');
  return parsed.data;
}
export function readLocal(key: string): string | null { try { return localStorage.getItem(key); } catch { return null; } }
export function writeLocal(key: string, value: string) { try { localStorage.setItem(key, value); } catch { /* Storage may be disabled. */ } }
