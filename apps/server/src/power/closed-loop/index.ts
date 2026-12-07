import { mkdir, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ClosedLoopArtifact, ClosedLoopRequest, ClosedLoopResult, ClosedLoopStatus } from './types.js';
import { buildModel, UnsupportedInput, type ModelSpec } from './model.js';
import { runMatlab } from './matlab.js';
import { runNgspice } from './ngspice.js';
import { computeMetrics, readTrace } from './trace.js';
import { sha256 } from './hash.js';

export * from './types.js';
export { buildModel, UnsupportedInput } from './model.js';

/**
 * Conservative implementation matrix. A status is "supported" only when the exact
 * shared averaged network and controller form have a validated generator and run.
 */
export interface ClosedLoopCapability {
  readonly engine: 'ngspice' | 'matlab';
  readonly mode: 'analog' | 'digital';
  readonly status: 'supported' | 'supported_approximate' | 'unsupported';
  readonly reason: string;
}

export const CLOSED_LOOP_CAPABILITIES: readonly ClosedLoopCapability[] = [
  { engine: 'ngspice', mode: 'analog', status: 'supported', reason: 'Corrected averaged network with per-branch shunt C+ESR+ESL and continuous PI; actual ngspice run required.' },
  { engine: 'ngspice', mode: 'digital', status: 'supported_approximate', reason: 'Two-phase sampled PI/hold with bounded aperture approximation; isolated recurrence validated, not exact-discrete. Actual ngspice run required.' },
  { engine: 'matlab', mode: 'analog', status: 'supported', reason: 'Native Simscape Physical Signals branching averaged network with continuous PI and NE_TRAPEZOIDAL_ADVANCER solver (zero algebraic loops); actual MATLAB/Simulink run required.' },
  { engine: 'matlab', mode: 'digital', status: 'supported', reason: 'Native Simscape PS Asynchronous Sample & Hold exact-discrete zero-delay ZOH PI (current_error_update_then_output, clamp anti-windup, computationDelaySamples=0); actual MATLAB/Simulink run required.' },
];

const FIDELITY = [
  'Bounded averaged one-source DAG model (source → branching Buck/LDO/load-switch stages → loads).',
  'No switching ripple, dead time, diode recovery, thermal, EMI or vendor IC control loop.',
  'Capacitors are individual shunt C+ESR+ESL branches to their declared return rails.',
  'Averaged residual is not switching ripple; averaged inductor currents do not include switching ripple.',
  'Digital ngspice uses a finite-aperture sample/hold approximation; MATLAB/Simulink exact-discrete status is separate and not implied.',
].join(' ');

function iso() { return new Date().toISOString(); }

function baseResult(request: ClosedLoopRequest, id: string, startedAt: string): ClosedLoopResult {
  return {
    id, engine: request.engine, mode: request.mode, status: 'failed', fidelity: FIDELITY, version: null,
    startedAt, finishedAt: iso(), durationMs: 0, artifacts: [], tracePath: null, channels: {},
    metrics: null, assumptions: [], warnings: [], scope: 'single_source_dag_average',
    topology: { sourceRailId: '', railIds: [], stageIds: [], branchCount: 0 },
    control: null,
    inputHashes: hashes(request), unsupportedReason: null, error: null,
  };
}

function hashes(request: ClosedLoopRequest, model?: unknown) {
  return {
    graph: sha256(request.graph), sequence: sha256(request.sequence), profiles: sha256(request.profiles),
    scenario: sha256(request.scenario), template: sha256(request.template),
    model: sha256(model ?? { unsupported: true }),
  };
}

async function writeJson(path: string, value: unknown) {
  await writeFile(path, JSON.stringify(value, null, 2), 'utf8');
}

async function fileArtifact(name: string, path: string): Promise<ClosedLoopArtifact | null> {
  try {
    const info = await stat(path);
    return { name, path, bytes: info.size };
  } catch { return null; }
}

function finish(result: ClosedLoopResult, status: ClosedLoopStatus, started: number) {
  result.status = status;
  result.finishedAt = iso();
  result.durationMs = Math.max(0, Date.now() - started);
  return result;
}

/**
 * Runs the bounded closed-loop template. This implementation intentionally returns
 * explicit `unsupported` statuses for combinations whose shared physical/controller
 * model is not validated; it never substitutes an unrelated solver result.
 */
export async function runClosedLoop(request: ClosedLoopRequest): Promise<ClosedLoopResult> {
  const started = Date.now();
  const id = randomUUID();
  const result = baseResult(request, id, iso());
  if (request.signal.aborted) {
    result.error = 'cancelled before start';
    return finish(result, 'cancelled', started);
  }
  const executable = request.engine === 'ngspice' ? request.enginePaths?.ngspice : request.enginePaths?.matlab;
  if (!executable) {
    result.unsupportedReason = `未提供显式 ${request.engine} 可执行文件路径；不从 PATH/历史记录猜测。`;
    return finish(result, 'unsupported', started);
  }
  let spec: ModelSpec;
  try {
    spec = buildModel(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.error = message;
    if (error instanceof UnsupportedInput) result.unsupportedReason = message;
    return finish(result, error instanceof UnsupportedInput ? 'unsupported' : 'failed', started);
  }
  result.inputHashes = hashes(request, spec);
  result.assumptions = spec.assumptions;
  result.warnings = [...spec.warnings];
  result.channels = spec.channelLabels;
  result.scope = 'single_source_dag_average';
  result.topology = spec.topology;
  result.control = {
    ...spec.control,
    exactDiscrete: spec.control.mode === 'digital' && request.engine === 'matlab',
  };

  let run;
  try {
    run = request.engine === 'ngspice'
      ? await runNgspice(spec, executable, request.artifactsRoot, request.signal)
      : await runMatlab(spec, executable, request.artifactsRoot, request.signal);
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    return finish(result, 'failed', started);
  }
  result.id = run.id;
  result.version = run.version;
  result.artifacts = [...run.artifacts];
  result.tracePath = run.tracePath;
  const runDir = run.directory;
  const metadataArtifacts = await Promise.all([
    (async () => { const path = resolve(runDir, 'input.json'); await writeJson(path, {
      engine: request.engine, mode: request.mode, graph: request.graph, sequence: request.sequence,
      profiles: request.profiles, scenario: request.scenario, template: request.template,
    }); return fileArtifact('input.json', path); })(),
    (async () => { const path = resolve(runDir, 'model.json'); await writeJson(path, spec); return fileArtifact('model.json', path); })(),
    (async () => { const path = resolve(runDir, 'hashes.json'); await writeJson(path, { ...result.inputHashes, executable, version: run.version }); return fileArtifact('hashes.json', path); })(),
    (async () => { const path = resolve(runDir, 'channels.json'); await writeJson(path, spec.channelLabels); return fileArtifact('channels.json', path); })(),
  ]);
  for (const artifact of metadataArtifacts) if (artifact && !result.artifacts.some(item => item.path === artifact.path)) result.artifacts.push(artifact);
  if (run.status !== 'completed' || !run.tracePath) {
    result.error = run.error;
    if (run.status === 'unsupported') result.unsupportedReason = run.error;
    return finish(result, run.status, started);
  }
  try {
    const trace = await readTrace(run.tracePath, spec.channelNames);
    result.metrics = computeMetrics(trace, spec);
    return finish(result, 'completed', started);
  } catch (error) {
    result.error = `轨迹/指标验证失败：${error instanceof Error ? error.message : String(error)}`;
    return finish(result, 'failed', started);
  }
}
