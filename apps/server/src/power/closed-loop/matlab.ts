import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ClosedLoopArtifact, ClosedLoopStatus } from './types.js';
import type { ModelSpec } from './model.js';
import { runProcess } from './process.js';

export interface MatlabRun {
  status: ClosedLoopStatus;
  id: string;
  version: string | null;
  artifacts: ClosedLoopArtifact[];
  tracePath: string | null;
  controlTracePath: string | null;
  error: string | null;
  directory: string;
}

function specForMatlab(spec: ModelSpec) {
  return {
    nativeModel: 'harder-closed-loop-v1',
    mode: spec.mode,
    stopTimeS: spec.simulation.stopTimeS,
    traceStepS: spec.simulation.traceStepS,
    maxStepS: spec.simulation.maxStepS,
    relTol: spec.simulation.relTol,
    absTol: spec.simulation.absTol,
    source: spec.source,
    rails: spec.rails,
    stages: spec.stages,
    loads: spec.loads,
    channels: spec.channelNames,
    channelLabels: spec.channelLabels,
    control: spec.control,
  };
}

export async function runMatlab(spec: ModelSpec, executable: string, artifactsRoot: string, signal: AbortSignal): Promise<MatlabRun> {
  const id = randomUUID();
  const directory = resolve(artifactsRoot, 'closed-loop', id);
  await mkdir(directory, { recursive: true });
  const tmpRoot = join(directory, '_matlab_runtime');
  const tmp = join(tmpRoot, 'tmp');
  const prefs = join(tmpRoot, 'prefs');
  await mkdir(tmp, { recursive: true });
  await mkdir(prefs, { recursive: true });
  const artifacts: ClosedLoopArtifact[] = [];
  const addFile = async (path: string, name: string) => {
    try { const info = await stat(path); artifacts.push({ name, path, bytes: info.size }); } catch { /* missing */ }
  };
  const specPath = join(directory, 'model_spec.json');
  await writeFile(specPath, JSON.stringify(specForMatlab(spec), null, 2), 'utf8');
  await addFile(specPath, 'model_spec.json');
  const builderSource = await readFile(new URL('./matlab/build_native_closed_loop.m', import.meta.url), 'utf8');
  await writeFile(join(directory, 'build_native_closed_loop.m'), builderSource, 'utf8');
  try { await access(executable); } catch { return { status: 'unsupported', id, version: null, artifacts, tracePath: null, controlTracePath: null, error: `MATLAB 可执行文件不存在：${executable}`, directory }; }
  const logPath = join(directory, 'matlab.log');
  const result = await runProcess(executable, ['-batch', 'build_native_closed_loop', '-sd', directory, '-logfile', logPath], {
    cwd: directory, env: { ...process.env, TEMP: tmp, TMP: tmp, MATLAB_PREFDIR: prefs }, timeoutMs: 300_000, signal,
  });
  let log = '';
  try { log = await readFile(logPath, 'utf8'); } catch { /* builder may fail before log */ }
  const combinedLog = `${log}\n${result.stdout}\n${result.stderr}`;
  await writeFile(logPath, combinedLog, 'utf8').catch(() => {});
  await addFile(logPath, 'matlab.log');
  for (const name of ['harder_closed_loop_native.slx', 'harder_closed_loop_native_workspace.mat', 'trace.csv', 'control.csv']) await addFile(join(directory, name), name);
  const version = combinedLog.match(/MATLAB_VERSION=(.+)/)?.[1]?.trim() ?? null;
  if (result.aborted) return { status: 'cancelled', id, version, artifacts, tracePath: null, controlTracePath: null, error: 'MATLAB cancelled', directory };
  if (result.timedOut) return { status: 'timeout', id, version, artifacts, tracePath: null, controlTracePath: null, error: 'MATLAB timed out', directory };
  if (result.code !== 0) return { status: 'failed', id, version, artifacts, tracePath: null, controlTracePath: null, error: `MATLAB exit ${result.code}: ${combinedLog.slice(-3000)}`, directory };
  const tracePath = join(directory, 'trace.csv');
  const controlTracePath = join(directory, 'control.csv');
  try { await access(tracePath); await access(join(directory, 'harder_closed_loop_native.slx')); } catch {
    return { status: 'failed', id, version, artifacts, tracePath: null, controlTracePath: null, error: 'MATLAB 未生成 trace.csv 或 .slx', directory };
  }
  return { status: 'completed', id, version, artifacts, tracePath, controlTracePath, error: null, directory };
}
