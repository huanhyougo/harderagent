import { readFile } from 'node:fs/promises';
import type { ClosedLoopMetrics, LoadMetrics, MetricWindowConfig, RailMetrics, SourceMetrics, StageMetrics } from './types.js';
import type { ModelLoad, ModelSpec as Spec, ModelStage } from './model.js';

export interface Trace {
  time: number[];
  channels: Record<string, number[]>;
}

function tokens(line: string) {
  return line.trim().split(/[\s,]+/).filter(Boolean);
}

/**
 * Reads a known engine trace. The only permitted non-numeric line is one leading
 * header whose first token is "time"; every later non-empty line must contain exactly
 * one time plus one value per requested channel, all finite. Exact duplicate timestamps
 * are collapsed to the last row (ngspice can emit breakpoint duplicates); otherwise time
 * must be strictly increasing.
 */
export async function readTrace(path: string, channelNames: string[]): Promise<Trace> {
  if (!channelNames.length || new Set(channelNames).size !== channelNames.length) throw new Error('轨迹通道名必须非空且不重复');
  const text = await readFile(path, 'utf8');
  const rows: number[][] = [];
  let headerSeen = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = tokens(line);
    if (!headerSeen && rows.length === 0 && parts[0].toLowerCase() === 'time') {
      if (parts.length !== channelNames.length + 1) throw new Error(`轨迹 ${path} 表头列数 ${parts.length} 与通道数 ${channelNames.length} 不匹配`);
      headerSeen = true;
      continue;
    }
    if (parts.length !== channelNames.length + 1) throw new Error(`轨迹 ${path} 数据行列数 ${parts.length} 与通道数 ${channelNames.length} 不匹配`);
    const values = parts.map(Number);
    if (values.some(value => !Number.isFinite(value))) throw new Error(`轨迹 ${path} 含非有限/非数值数据行：${line.slice(0, 120)}`);
    rows.push(values);
  }
  if (rows.length < 3) throw new Error(`轨迹 ${path} 少于 3 个有效数据点`);
  const time: number[] = [];
  const valuesByRow: number[][] = [];
  for (const row of rows) {
    const t = row[0];
    if (time.length && t < time[time.length - 1] - 1e-15) throw new Error(`轨迹 ${path} 时间倒退（${t} < ${time[time.length - 1]}）`);
    if (time.length && Math.abs(t - time[time.length - 1]) <= 1e-15) {
      valuesByRow[valuesByRow.length - 1] = row.slice(1);
      continue;
    }
    time.push(t);
    valuesByRow.push(row.slice(1));
  }
  if (time.length < 3) throw new Error(`轨迹 ${path} 去重后少于 3 个有效数据点`);
  const channels: Record<string, number[]> = {};
  channelNames.forEach((name, index) => { channels[name] = valuesByRow.map(row => row[index]); });
  return { time, channels };
}

function channel(trace: Trace, name: string) {
  const values = trace.channels[name];
  if (!values || values.length !== trace.time.length) throw new Error(`轨迹缺少完整通道 ${name}`);
  return values;
}

function strictTime(trace: Trace, timeS: number) {
  if (!Number.isFinite(timeS)) throw new Error('时间不是有限值');
  const first = trace.time[0], last = trace.time[trace.time.length - 1];
  if (timeS < first - 1e-15 || timeS > last + 1e-15) throw new Error(`时间 ${timeS} 超出轨迹覆盖范围 ${first}..${last}`);
}

/** Interpolates a channel at a time fully covered by the trace; no out-of-range clamping. */
export function sampleAt(trace: Trace, name: string, timeS: number) {
  strictTime(trace, timeS);
  const values = channel(trace, name);
  if (timeS <= trace.time[0]) return values[0];
  if (timeS >= trace.time[trace.time.length - 1]) return values[values.length - 1];
  let lo = 0, hi = trace.time.length - 1;
  while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (trace.time[mid] <= timeS) lo = mid; else hi = mid; }
  const dt = trace.time[hi] - trace.time[lo];
  return dt > 0 ? values[lo] + (values[hi] - values[lo]) * ((timeS - trace.time[lo]) / dt) : values[hi];
}

interface WindowStats { min: number; max: number; mean: number; rms: number }

/**
 * Statistics over [startS, endS] using exact linear-segment integration, not sample averaging.
 * Both endpoints must be inside the trace and the window must be non-empty.
 */
export function windowStats(trace: Trace, name: string, startS: number, endS: number): WindowStats {
  if (!(endS > startS)) throw new Error(`空/反向统计窗口 ${startS}..${endS}`);
  strictTime(trace, startS); strictTime(trace, endS);
  const atStart = sampleAt(trace, name, startS);
  const atEnd = sampleAt(trace, name, endS);
  let min = Math.min(atStart, atEnd), max = Math.max(atStart, atEnd);
  let integral = 0, squareIntegral = 0;
  for (let i = 0; i + 1 < trace.time.length; i++) {
    const left = Math.max(startS, trace.time[i]);
    const right = Math.min(endS, trace.time[i + 1]);
    if (!(right > left)) continue;
    const vLeft = sampleAt(trace, name, left);
    const vRight = sampleAt(trace, name, right);
    const dt = right - left;
    const slope = (vRight - vLeft) / dt;
    integral += vLeft * dt + 0.5 * slope * dt * dt;
    squareIntegral += vLeft * vLeft * dt + vLeft * slope * dt * dt + (slope * slope) * dt * dt * dt / 3;
    min = Math.min(min, vLeft, vRight);
    max = Math.max(max, vLeft, vRight);
  }
  const duration = endS - startS;
  return { min, max, mean: integral / duration, rms: Math.sqrt(Math.max(0, squareIntegral) / duration) };
}

function coverage(trace: Trace, startS: number, endS: number) {
  const first = trace.time[0], last = trace.time[trace.time.length - 1];
  return startS >= first - 1e-15 && endS <= last + 1e-15;
}

/**
 * First time >= eventEnd from which the channel remains within band for the full hold
 * interval, with the whole hold interval covered by the trace and deadline. Returns null
 * for never-recovered, recovery-after-deadline, or insufficient coverage.
 */
export function recoveryMs(trace: Trace, name: string, nominalV: number, eventEndS: number, bandV: number, holdS: number, maxS: number) {
  const deadline = eventEndS + maxS;
  if (eventEndS < trace.time[0]) return null;
  if (holdS < 0 || maxS < 0) throw new Error('恢复窗口参数非法');
  const candidates: number[] = [];
  if (Math.abs(sampleAt(trace, name, eventEndS) - nominalV) <= bandV) candidates.push(eventEndS);
  for (let i = 0; i + 1 < trace.time.length; i++) {
    const t0 = Math.max(trace.time[i], eventEndS);
    const t1 = trace.time[i + 1];
    if (!(t1 > t0)) continue;
    const v0 = sampleAt(trace, name, t0);
    const v1 = sampleAt(trace, name, t1);
    const in0 = Math.abs(v0 - nominalV) <= bandV;
    const in1 = Math.abs(v1 - nominalV) <= bandV;
    if (in0 && t0 !== eventEndS) candidates.push(t0);
    if (!in0 && in1) {
      const frac = (nominalV - bandV - v0) / (v1 - v0);
      const highFrac = (nominalV + bandV - v0) / (v1 - v0);
      const valid = [frac, highFrac].filter(value => value >= 0 && value <= 1).sort((a, b) => a - b);
      if (valid.length) candidates.push(t0 + valid[0] * (t1 - t0));
    }
    if (t1 > deadline) break;
  }
  candidates.sort((a, b) => a - b);
  for (const candidate of candidates) {
    if (candidate < eventEndS - 1e-15) continue;
    if (holdS <= 0) return Math.max(0, (candidate - eventEndS) * 1000);
    if (candidate + holdS > deadline + 1e-15) break;
    if (!coverage(trace, candidate, candidate + holdS)) continue;
    const stats = windowStats(trace, name, candidate, candidate + holdS);
    if (stats.min >= nominalV - bandV - 1e-12 && stats.max <= nominalV + bandV + 1e-12) return Math.max(0, (candidate - eventEndS) * 1000);
  }
  return null;
}

function railMetrics(trace: Trace, spec: Spec, railIndex: number): RailMetrics {
  const rail = spec.rails[railIndex];
  const metric = spec.metrics.find(item => item.railId === rail.id);
  if (!metric) throw new Error(`缺少 ${rail.id} metric`);
  const channelName = `v${railIndex}`;
  const analysis = windowStats(trace, channelName, metric.analysisStartS, spec.simulation.stopTimeS);
  const steady = windowStats(trace, channelName, metric.steadyStartS, metric.steadyEndS);
  const startupStart = trace.time[0];
  if (startupStart > metric.analysisStartS + 1e-15) throw new Error(`轨迹起点 ${startupStart} 晚于 ${metric.railId} 的 analysisStart`);
  const startup = windowStats(trace, channelName, startupStart, metric.analysisStartS);
  return {
    railId: rail.id, nominalV: metric.nominalV, minV: analysis.min, maxV: analysis.max,
    steadyMeanV: steady.mean, steadyAveragedResidualPpV: steady.max - steady.min, startupMaxV: startup.max,
  };
}

function loadMetrics(trace: Trace, spec: Spec, load: ModelLoad, metric: MetricWindowConfig): LoadMetrics {
  const channelName = `vl${load.index}`;
  const analysis = windowStats(trace, channelName, metric.analysisStartS, spec.simulation.stopTimeS);
  const steady = windowStats(trace, channelName, metric.steadyStartS, metric.steadyEndS);
  let droop: number | null = null;
  let overshoot: number | null = null;
  let recovery: number | null = null;
  let recoveryVerified = false;
  if (load.events.length) {
    let worstDroop = 0, worstOvershoot = 0, worstRecovery = 0;
    let allRecovered = true;
    for (const event of load.events) {
      const end = Math.min(spec.simulation.stopTimeS, event.endS + metric.recoveryMaxS);
      if (!(end > event.startS)) throw new Error(`负载 ${load.name} 事件窗口为空`);
      const transient = windowStats(trace, channelName, event.startS, end);
      worstDroop = Math.max(worstDroop, Math.max(0, metric.nominalV - transient.min));
      worstOvershoot = Math.max(worstOvershoot, Math.max(0, transient.max - metric.nominalV));
      const recovered = recoveryMs(trace, channelName, metric.nominalV, event.endS, metric.recoveryBandV, metric.recoveryHoldS, metric.recoveryMaxS);
      if (recovered == null) allRecovered = false; else worstRecovery = Math.max(worstRecovery, recovered);
    }
    droop = worstDroop; overshoot = worstOvershoot;
    recoveryVerified = allRecovered;
    recovery = allRecovered ? worstRecovery : null;
  }
  return {
    loadId: load.id, railId: spec.rails[load.rail].id, nominalV: metric.nominalV,
    minV: analysis.min, maxV: analysis.max, steadyAveragedResidualPpV: steady.max - steady.min,
    droopV: droop, overshootV: overshoot, recoveryMs: recovery, recoveryVerified,
  };
}

function stageMetrics(trace: Trace, spec: Spec, stage: ModelStage, analysisStartS: number): StageMetrics {
  if (stage.kind === 'load_switch') return { stageId: stage.id, kind: stage.kind, averagedInductorPeakA: null, averagedInductorRmsA: null, saturationA: null };
  const values = windowStats(trace, `i${stage.index}`, analysisStartS, spec.simulation.stopTimeS);
  const peak = Math.max(Math.abs(values.min), Math.abs(values.max));
  return {
    stageId: stage.id, kind: stage.kind,
    // Averaged model values: do NOT include switching ripple or grant saturation acceptance.
    averagedInductorPeakA: stage.kind === 'buck' ? peak : null,
    averagedInductorRmsA: stage.kind === 'buck' ? values.rms : null,
    saturationA: stage.kind === 'buck' ? stage.saturationA : null,
  };
}

export function computeMetrics(trace: Trace, spec: Spec): ClosedLoopMetrics {
  const metrics = spec.metrics;
  if (!metrics.length) throw new Error('缺少 metric 窗口');
  const analysisStart = Math.min(...metrics.map(item => item.analysisStartS));
  // Source steady window is the explicit intersection, never the union of unrelated rail windows.
  const sourceSteadyStart = Math.max(...metrics.map(item => item.steadyStartS));
  const sourceSteadyEnd = Math.min(...metrics.map(item => item.steadyEndS));
  if (!(sourceSteadyEnd > sourceSteadyStart)) throw new Error('各电源轨 steady 窗口没有非空交集，无法定义 source 稳态窗口');
  const sourceVoltage = windowStats(trace, 'vsrc', analysisStart, spec.simulation.stopTimeS);
  const sourceSteady = windowStats(trace, 'vsrc', sourceSteadyStart, sourceSteadyEnd);
  const sourceCurrent = channel(trace, 'isrc');
  let peakCurrent = 0, startupPeak = 0;
  for (let i = 0; i < trace.time.length; i++) {
    if (trace.time[i] < analysisStart) startupPeak = Math.max(startupPeak, Math.abs(sourceCurrent[i]));
    else peakCurrent = Math.max(peakCurrent, Math.abs(sourceCurrent[i]));
  }
  const source: SourceMetrics = {
    railId: spec.rails[0].id, nominalV: spec.source.voltageV,
    minV: sourceVoltage.min, maxV: sourceVoltage.max, steadyMeanV: sourceSteady.mean,
    peakCurrentA: peakCurrent, startupPeakCurrentA: startupPeak,
  };
  const rails: RailMetrics[] = [];
  for (const rail of spec.rails) if (!rail.isSource) rails.push(railMetrics(trace, spec, rail.index));
  const loads: LoadMetrics[] = [];
  for (const load of spec.loads) {
    const rail = spec.rails[load.rail];
    const metric = spec.metrics.find(item => item.railId === rail.id);
    if (!metric) throw new Error(`负载 ${load.name} 的电源轨缺少 metric`);
    loads.push(loadMetrics(trace, spec, load, metric));
  }
  const stages = spec.stages.map(stage => stageMetrics(trace, spec, stage, analysisStart));
  const traceStartS = trace.time[0], traceEndS = trace.time[trace.time.length - 1];
  return {
    source, rails, loads, stages,
    coverage: {
      requestedStartS: 0, requestedEndS: spec.simulation.stopTimeS,
      traceStartS, traceEndS,
      startupCoverageComplete: traceStartS <= 1e-15,
    },
  };
}
