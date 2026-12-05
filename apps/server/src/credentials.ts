import { spawn } from 'node:child_process';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { modelProfile, redact } from '@harderagent/agent';
import type { Settings } from '@harderagent/contracts';

type Connection = Pick<Settings, 'modelProtocol' | 'modelBaseUrl'>;
const Profiles = z.record(z.string(), z.string().nullable());
// The fixed command receives secrets via stdin, never process arguments or logs.
function dpapi(data: Buffer, protect: boolean): Promise<Buffer> {
  const script = `Add-Type -AssemblyName System.Security; $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd()); $result = [Security.Cryptography.ProtectedData]::${protect ? 'Protect' : 'Unprotect'}($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))`;
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = []; let size = 0;
    const timer = setTimeout(() => { child.kill(); reject(new Error('Local credential encryption timed out')); }, 10000);
    child.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 1_000_000) child.kill(); else chunks.push(chunk); });
    child.on('error', () => { clearTimeout(timer); reject(new Error('Local credential encryption unavailable')); });
    child.stdin.on('error', () => {});
    child.on('close', code => { clearTimeout(timer); if (code !== 0 || size > 1_000_000) reject(new Error('Cannot access local encrypted credentials')); else resolve(Buffer.from(Buffer.concat(chunks).toString().trim(), 'base64')); });
    child.stdin.end(data.toString('base64'));
  });
}

export class Credentials {
  private profiles: Record<string, string | null> = {};
  private known = new Set<string>();
  private localKey?: Buffer;
  private constructor(private directory: string, private fallback: { profile: string; key: string }) { if (fallback.key) this.known.add(fallback.key); }
  static async open(directory: string, settings: Connection, environmentKey = '') {
    await mkdir(directory, { recursive: true });
    const vault = new Credentials(directory, { profile: modelProfile(settings), key: environmentKey });
    let stored: string;
    try { stored = await readFile(join(directory, 'credentials.enc.json'), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return vault; throw new Error('Cannot read local encrypted credentials'); }
    try {
      const envelope = z.object({ version: z.literal(1), method: z.enum(['dpapi', 'aes-gcm']), data: z.string() }).parse(JSON.parse(stored));
      if (envelope.method !== (process.platform === 'win32' ? 'dpapi' : 'aes-gcm')) throw new Error('Credential platform mismatch');
      const plain = await vault.decrypt(Buffer.from(envelope.data, 'base64'));
      vault.profiles = Profiles.parse(JSON.parse(plain.toString('utf8')));
      for (const key of Object.values(vault.profiles)) if (key) vault.known.add(key);
    } catch { throw new Error('Cannot read local credentials; existing encrypted data has been preserved'); }
    return vault;
  }
  get(settings: Connection): string {
    const profile = modelProfile(settings);
    if (Object.hasOwn(this.profiles, profile)) return this.profiles[profile] ?? '';
    return profile === this.fallback.profile ? this.fallback.key : '';
  }
  hide(text: string) { for (const key of this.known) text = redact(text, key); return text; }
  hidePartial(text: string) {
    const hidden = this.hide(text);
    let end = hidden.length;
    // A credential may straddle deltas. Hold its possible prefix until it can be safely redacted.
    for (const key of this.known) for (let length = Math.min(key.length - 1, hidden.length); length > 0; length--) {
      if (hidden.endsWith(key.slice(0, length))) { end = Math.min(end, hidden.length - length); break; }
    }
    return hidden.slice(0, end);
  }
  private async aesKey(create = false): Promise<Buffer> {
    if (this.localKey) return this.localKey;
    const file = join(this.directory, 'credentials.key');
    try { this.localKey = await readFile(file); }
    catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const key = randomBytes(32); await writeFile(file, key, { mode: 0o600, flag: 'wx' }); this.localKey = key;
    }
    if (this.localKey.length !== 32) throw new Error('Invalid local encryption key');
    return this.localKey;
  }
  private async decrypt(data: Buffer) {
    if (process.platform === 'win32') return dpapi(data, false);
    const decipher = createDecipheriv('aes-256-gcm', await this.aesKey(), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
  }
  async save(settings: Connection, key: string | null) {
    const profiles = { ...this.profiles, [modelProfile(settings)]: key };
    const plain = Buffer.from(JSON.stringify(profiles)); let encrypted: Buffer;
    if (process.platform === 'win32') encrypted = await dpapi(plain, true);
    else {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', await this.aesKey(true), iv);
      const data = Buffer.concat([cipher.update(plain), cipher.final()]);
      encrypted = Buffer.concat([iv, cipher.getAuthTag(), data]);
    }
    const file = join(this.directory, 'credentials.enc.json');
    const temporary = `${file}.tmp`;
    await writeFile(temporary, JSON.stringify({ version: 1, method: process.platform === 'win32' ? 'dpapi' : 'aes-gcm', data: encrypted.toString('base64') }), { mode: 0o600 });
    await rename(temporary, file);
    this.profiles = profiles; if (key) this.known.add(key);
  }
}
