import { mkdir, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ClosedLoopArtifact, ClosedLoopRequest, ClosedLoopResult, ClosedLoopStatus } from './types.js';
import { buildModel, UnsupportedInput, type ModelSpec } from './model.js';
import { runNgspice } from './ngspice.js';
import { computeMetrics, readTrace } from './trace.js';
import { sha256 } from './hash.js';

export * from './types.js';
export { buildModel, UnsupportedInput } from './model.js';

/**
 * Conservative implementation matrix. A status is "supported" only when the exact
 * shared averaged network and controller form have a validated generator and run.
 */
export const CLOSED_LOOP_CAPABILITIES = [
  { engine: 'ngspice' as const, mode: 'analog' as const, status: 'supported' as const, reason: 'Corrected averaged network with per-branch shunt C+ESR+ESL and continuous PI; actual ngspice run required.' },
  { engine: 'ngspice' as const, mode: 'digital' as const, status: 'supported_approximate' as const, reason: 'Two-phase sampled PI/hold with bounded aperture approximation; isolated recurrence validated, not exact-discrete. Actual ngspice run required.' },
  { engine: 'matlab' as const, mode: 'analog' as const, status: 'unsupported' as const, reason: 'A native Simscape .slx generator/workspace exists, but the current model stops on a real algebraic-loop/zero-crossing failure; no completed raw trace, so not supported.' },
  { engine: 'matlab' as const, mode: 'digital' as const, status: 'unsupported' as const, reason: 'Native discrete blocks exist in the generator, but no completed MATLAB digital trace; not fabricated.' },
] as const;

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
  if (request.engine !== 'ngspice') {
    result.unsupportedReason = 'MATLAB/Simulink 的同一网络/同一控制器忠实端口尚未完成；此前 S-function/ode15s 不被接受为闭环验收，因此明确不支持。';
    return finish(result, 'unsupported', started);
  }
  const executable = request.enginePaths?.ngspice;
  if (!executable) {
    result.unsupportedReason = '未提供显式 ngspice 可执行文件路径；不从 PATH/历史记录猜测。';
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
    exactDiscrete: false,
  };

  let run;
  try {
    run = await runNgspice(spec, executable, request.artifactsRoot, request.signal);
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
