import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../store.js';

export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}
export function stableStringify(value: unknown): string { return JSON.stringify(canonical(value)); }
export function hashValue(value: unknown): string { return createHash('sha256').update(stableStringify(value)).digest('hex'); }
export function hashText(text: string): string { return createHash('sha256').update(text, 'utf8').digest('hex'); }
export function newId() { return randomUUID(); }
export function fail(status: number, code: string, message: string): never { throw new AppError(status, code, message); }
export function numberProp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim().replace(/[,\s]/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
export function round(value: number, digits = 9): number { const scale = 10 ** digits; return Math.round(value * scale) / scale; }
export function clamp(value: number, min: number, max: number): number { return Math.min(max, Math.max(min, value)); }
export function uniqueBy<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter(row => { const id = key(row); if (seen.has(id)) return false; seen.add(id); return true; });
}
export function isoNow() { return new Date().toISOString(); }
