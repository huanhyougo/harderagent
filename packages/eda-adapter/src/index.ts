import { access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { EdaCapability } from '@harderagent/contracts';

const execFileAsync = promisify(execFile);
export * from './parts.js';
export * from './schematic.js';
export * from './power.js';
export * from './power-writeback.js';
export * from './eprj2.js';
export * from './pcb.js';
export function meetsMinimum(version: string, minimum = '4.1.70'): boolean {
  const a = version.split('.').map(Number), b = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return (a[i] ?? 0) > b[i]; }
  return true;
}
// This probe reads file metadata only. It never launches or writes to the EDA client.
export async function inspectEda(cliPath: string): Promise<EdaCapability> {
  const base = { cliPath, minimumVersion: '4.1.70', checkedAt: new Date().toISOString(), version: null };
  if (!cliPath || !/\.exe$/i.test(cliPath)) return { ...base, installed: false, status: 'missing', reason: '请设置嘉立创专业版客户端的 EXE 路径' };
  try { await access(cliPath); }
  catch { return { ...base, installed: false, status: 'missing', reason: '未找到指定客户端，请检查安装路径' }; }
  if (process.platform !== 'win32') return { ...base, installed: true, status: 'unverified', reason: '当前系统无法读取 Windows 客户端版本；CLI 尚未验证' };
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./inspect-version.ps1', import.meta.url)), '-ClientPath', cliPath], { timeout: 10000, windowsHide: true, maxBuffer: 4096 });
    const version = stdout.trim().match(/\d+\.\d+\.\d+(?:\.\d+)?/)?.[0];
    if (!version) throw new Error('no version');
    const supported = meetsMinimum(version);
    return { ...base, installed: true, version, status: supported ? 'unverified' : 'blocked', reason: supported ? '版本满足最低要求；官方 CLI 和工程操作仍待 P0 实测' : `当前版本 ${version} 低于官方 CLI 要求的 4.1.70；尚未执行宿主操作` };
  } catch { return { ...base, installed: true, status: 'unverified', reason: '客户端存在，但版本读取失败；CLI 尚未验证' }; }
}
