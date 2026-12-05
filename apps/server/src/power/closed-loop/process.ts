import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  error: string | null;
}

async function killTree(pid: number | undefined) {
  if (!pid) return;
  try {
    await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, windowsHide: true });
  } catch {
    // The process may already be gone; close/exit handling below remains authoritative.
  }
}

/**
 * Runs one engine child with a finite timeout and abort support.
 * No shell is used, so generated netlist/model paths cannot inject commands.
 */
export function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal },
): Promise<ProcessResult> {
  const started = Date.now();
  if (options.signal.aborted) {
    return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, aborted: true, durationMs: 0, error: 'cancelled before start' });
  }
  return new Promise(resolve => {
    let stdout = '', stderr = '', settled = false, timedOut = false, aborted = false;
    let child;
    try {
      child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, aborted: false, durationMs: Date.now() - started, error: error instanceof Error ? error.message : 'spawn failed' });
      return;
    }
    const finish = async (code: number | null, error: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      if ((timedOut || aborted) && child.pid) await killTree(child.pid);
      resolve({ code, stdout, stderr, timedOut, aborted, durationMs: Date.now() - started, error });
    };
    const onAbort = () => { aborted = true; void killTree(child.pid); };
    options.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      void killTree(child.pid);
    }, options.timeoutMs);
    const append = (current: string, chunk: Buffer) => {
      const next = current + chunk.toString('utf8');
      return next.length > 20_000_000 ? next.slice(next.length - 20_000_000) : next;
    };
    child.stdout?.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk); });
    child.once('error', error => { void finish(null, error.message); });
    child.once('close', code => {
      const error = aborted ? 'cancelled' : timedOut ? `timeout after ${options.timeoutMs} ms` : code === 0 ? null : `exit code ${code}`;
      void finish(code, error);
    });
  });
}
