import { execFile } from 'node:child_process';
import { mkdir, writeFile, readFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import type { EngineAvailability, EngineKind, EngineRunResult, PowerGraph } from '@harderagent/contracts';
import { isoNow, newId, round } from './util.js';

const execute = promisify(execFile);
const MATLAB_DEFAULT = 'D:/MATLAB/R2024b/bin/matlab.exe';
const NGSPICE_DEFAULT = 'C:/Program Files/ngspice/bin/ngspice.exe';
const NGSPICE_PORTABLE = resolve(process.cwd(), '.harder-validation/engine-environment/ngspice/ngspice-47_64/Spice64/bin/ngspice_con.exe');

type EngineContext = {
  artifactsRoot: string;
  graph: PowerGraph;
  scenarioDurationS: number;
  ambientC: number | null;
  signal: AbortSignal;
  template: PowerGraph['template'];
};

export interface PowerEngine {
  readonly kind: EngineKind;
  availability(force?: boolean): Promise<EngineAvailability>;
  cached(): EngineAvailability | null;
  run(context: EngineContext): Promise<EngineRunResult>;
}

function result(kind: EngineKind, template: PowerGraph['template'], status: EngineRunResult['status'], fields: Partial<EngineRunResult> & { fidelity: string }): EngineRunResult {
  const now = isoNow();
  return {
    id: fields.id ?? newId(), engine: kind, template, status, available: fields.available ?? false,
    fidelity: fields.fidelity, version: fields.version ?? null, artifactNames: fields.artifactNames ?? [],
    metrics: fields.metrics ?? {}, error: fields.error ?? null, startedAt: fields.startedAt ?? now, finishedAt: fields.finishedAt ?? now,
  };
}
async function commandAvailable(command: string, args: string[], timeout = 8000, env?: NodeJS.ProcessEnv) {
  try {
    const { stdout, stderr } = await execute(command, args, { timeout, windowsHide: true, maxBuffer: 100_000, env: env ? { ...process.env, ...env } : process.env });
    return { ok: true as const, text: `${stdout}\n${stderr}` };
  } catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : '执行失败' }; }
}
function firstBuck(graph: PowerGraph) { const stages = graph.stages.filter(stage => stage.kind === 'buck'); return stages.length === 1 ? stages[0] : null; }

type SimInputs = { stage: PowerGraph['stages'][number]; vin: number; vout: number; load: number; l: number; c: number; esr: number; fsw: number; duty: number } | { error: string };
function simInputs(graph: PowerGraph, durationS: number): SimInputs {
  const buckStages = graph.stages.filter(item => item.kind === 'buck');
  const conversionStages = graph.stages.filter(item => item.kind !== 'external_input');
  if (buckStages.length !== 1) return { error: `当前引擎适配器只实现单级 Buck 实验模型；该设计有 ${buckStages.length} 个 Buck（总 ${graph.stages.length} 级），多轨闭环不冒充已支持。` };
  if (conversionStages.length !== 1) return { error: `当前引擎适配器不支持多级电源链（${conversionStages.length} 个变换级）；没有执行全链仿真。` };
  const stage = buckStages[0];
  const inputRail = graph.rails.find(rail => rail.id === stage.inputRailId);
  const inductor = graph.parts.find(part => part.id === stage.inductorPartId);
  const caps = graph.decoupling.filter(cap => cap.railId === stage.outputRailId);
  const capsComplete = caps.length > 0 && caps.every(cap => cap.tolerancePct != null && cap.tempDeratingPct != null && cap.biasDeratingPct != null && cap.esrOhm != null);
  if (!capsComplete) return { error: '缺少完整有效电容（容差/温度/偏压/ESR）或没有输出电容；不填默认值。' };
  const c = caps.reduce((sum, item) => sum + item.nominalF * item.quantity * (1 - item.tolerancePct! / 100) * (1 - item.tempDeratingPct! / 100) * (1 - item.biasDeratingPct! / 100), 0);
  const esr = 1 / caps.reduce((sum, item) => sum + item.quantity / item.esrOhm!, 0);
  const load = graph.loads.filter(item => item.railId === stage.outputRailId).reduce((sum, item) => {
    if (item.currentA != null) return sum + item.currentA;
    if (item.powerW != null && stage.model.voutTypicalV != null) return sum + item.powerW / stage.model.voutTypicalV;
    return Number.NaN;
  }, 0);
  const vin = inputRail?.voltageTypicalV ?? null, vout = stage.model.voutTypicalV;
  const l = inductor?.model.inductanceH ?? null, fsw = stage.model.switchingFrequencyHz;
  const missing = [vin == null ? '输入实际电压' : '', vout == null ? '输出电压' : '', Number.isNaN(load) || load <= 0 ? '已知负载电流' : '', l == null ? '电感量' : '', fsw == null ? '开关频率' : '', !(durationS > 0) ? '场景时长' : ''].filter(Boolean);
  if (missing.length) return { error: `缺少/无效：${missing.join('、')}；不会补默认值或裁剪。` };
  const duty = vout! / vin!;
  if (!(vin! >= 0.5 && vin! <= 100 && vout!! >= 0.1 && vout! < vin! && l! > 0 && l! <= 1 && fsw! >= 1000 && fsw! <= 5_000_000 && durationS >= 1e-7 && durationS <= 0.1 && load > 0 && load <= 30)) return { error: '输入超出实验模型允许范围（Vin 0.5–100V、0<Vout<Vin、L≤1H、fsw 1k–5MHz、场景 0.1µs–0.1s、负载≤30A）；未静默裁剪。' };
  return { stage, vin: vin!, vout: vout!, load, l: l!, c, esr, fsw: fsw!, duty };
}

export class NgspiceEngine implements PowerEngine {
  readonly kind = 'ngspice' as const;
  private cache: EngineAvailability | null = null;
  private resolved = process.env.NGSPICE_PATH || NGSPICE_DEFAULT;
  constructor(private readonly configuredPath = process.env.NGSPICE_PATH || NGSPICE_DEFAULT) {}
  cached() { return this.cache; }
  async availability(force = false): Promise<EngineAvailability> {
    if (this.cache && !force) return this.cache;
    const checkedAt = isoNow();
    let path = this.configuredPath;
    try { await access(path); } catch {
      try {
        await access(NGSPICE_PORTABLE);
        path = NGSPICE_PORTABLE;
      } catch {
        const located = await commandAvailable('where.exe', ['ngspice']);
        const candidate = located.ok ? located.text.split(/\r?\n/).map(line => line.trim()).find(line => /ngspice(\.exe)?$/i.test(line)) : undefined;
        if (candidate) path = candidate;
      }
    }
    try {
      await access(path);
      const version = await commandAvailable(path, ['--version']);
      if (!version.ok) return this.cache = { engine: 'ngspice', available: false, capability: 'experimental_single_stage', version: null, reason: `ngspice 可执行文件存在但版本命令失败：${version.error.slice(0, 300)}`, checkedAt, products: [], fidelity: '实验性单级 Buck；多轨闭环不支持。' };
      this.resolved = path;
      return this.cache = { engine: 'ngspice', available: true, capability: 'experimental_single_stage', version: version.text.split(/\r?\n/).find(line => line.trim())?.slice(0, 180) ?? null, reason: '已找到 ngspice 且版本命令成功；仅单级 Buck 实验模型。多级/多轨、闭环控制器未实现，不能作为 V1 通过证据。', checkedAt, products: [], fidelity: '理想开关/二极管 + 线性 L/C/ESR 的开环固定占空比实验瞬态；不含真实控制器、多轨耦合、热或 EMI 模型。' };
    } catch {
      return this.cache = { engine: 'ngspice', available: false, capability: 'unsupported_v1', version: null, reason: `未找到可执行 ngspice（检查 ${this.configuredPath} 或 NGSPICE_PATH）；未运行仿真是明确不可用，不是解析估计。`, checkedAt, products: [], fidelity: '不可用；多级闭环仿真未实现。' };
    }
  }
  async run(context: EngineContext): Promise<EngineRunResult> {
    const startedAt = isoNow(), availability = await this.availability();
    if (!availability.available) return result('ngspice', context.template, 'unavailable', { fidelity: availability.fidelity, version: availability.version, error: availability.reason, startedAt });
    const inputs = simInputs(context.graph, context.scenarioDurationS);
    if ('error' in inputs) return result('ngspice', context.template, 'failed', { fidelity: availability.fidelity, version: availability.version, error: inputs.error, startedAt, available: true });
    const runId = newId(), directory = resolve(context.artifactsRoot, 'power-engines', runId);
    await mkdir(directory, { recursive: true });
    const tran = Math.max(20 / inputs.fsw, context.scenarioDurationS);
    const tstep = tran / 2000;
    const netlist = `* Harder generated bounded single-stage open-loop buck; not a V1 multirail closed-loop model\n.param Vin=${inputs.vin}\n.param Vout=${inputs.vout}\n.param L=${inputs.l}\n.param C=${inputs.c}\n.param ESR=${inputs.esr}\n.param FSW=${inputs.fsw}\n.param D=${inputs.duty}\n.param RLOAD=${inputs.vout / inputs.load}\nV1 in 0 DC {Vin}\nVgate gate 0 PULSE(0 5 0 1n 1n {D/FSW} {1/FSW})\nS1 in sw gate 0 SWMOD\nD1 0 sw DMOD\nL1 sw out {L}\nC1 out cap {C}\nRc cap 0 {ESR}\nRload out 0 {RLOAD}\n.model SWMOD SW(Ron=0.02 Roff=1Meg Vt=2.5)\n.model DMOD D(Is=1e-9 N=1.05 Rs=0.02)\n.options abstol=1e-9 reltol=1e-4 vntol=1e-7\n.tran ${tstep} ${tran} uic\n.meas tran vout_avg AVG V(out) FROM=${tran / 2} TO=${tran}\n.meas tran vout_min MIN V(out) FROM=${tran / 2} TO=${tran}\n.meas tran vout_max MAX V(out) FROM=${tran / 2} TO=${tran}\n.meas tran il_peak MAX I(L1) FROM=${tran / 2} TO=${tran}\n.end\n`;
    const cir = join(directory, 'buck.cir');
    await writeFile(cir, netlist, 'utf8');
    try {
      const engineTemp = join(directory, 'tmp');
      await mkdir(engineTemp, { recursive: true });
      const logPath = join(directory, 'ngspice.log');
      const { stdout, stderr } = await execute(this.resolved, ['-b', '-o', logPath, cir], { timeout: 25_000, windowsHide: true, maxBuffer: 4_000_000, signal: context.signal, env: { ...process.env, TEMP: engineTemp, TMP: engineTemp, TMPDIR: engineTemp } });
      let logText = '';
      try { logText = await readFile(logPath, 'utf8'); } catch { /* log may not exist on startup failure */ }
      const output = `${stdout}\n${stderr}\n${logText}`;
      await writeFile(logPath, output, 'utf8');
      const metric = (name: string) => { const match = output.match(new RegExp(`${name}\\s*=\\s*([-+0-9.eE]+)`)); return match ? Number(match[1]) : null; };
      const metrics: Record<string, number> = {};
      for (const name of ['vout_avg', 'vout_min', 'vout_max', 'il_peak']) { const value = metric(name); if (value != null && Number.isFinite(value)) metrics[name] = round(value, 9); }
      if (metrics.vout_avg == null) return result('ngspice', context.template, 'failed', { id: runId, fidelity: availability.fidelity, version: availability.version, error: 'ngspice 已运行但未输出可解析测量值；原始日志保留', artifactNames: [`power-engines/${runId}/buck.cir`, `power-engines/${runId}/ngspice.log`], metrics, available: true, startedAt });
      return result('ngspice', context.template, 'completed', { id: runId, fidelity: availability.fidelity, version: availability.version, artifactNames: [`power-engines/${runId}/buck.cir`, `power-engines/${runId}/ngspice.log`], metrics, available: true, startedAt, error: '实验性单级开环结果；不能用于全链/闭环通过。' });
    } catch (error) {
      const aborted = context.signal.aborted, message = error instanceof Error ? error.message : 'ngspice 执行失败';
      return result('ngspice', context.template, aborted ? 'cancelled' : /timed? ?out/i.test(message) ? 'timeout' : 'failed', { id: runId, fidelity: availability.fidelity, version: availability.version, error: message.slice(0, 4000), artifactNames: [`power-engines/${runId}/buck.cir`], available: true, startedAt });
    }
  }
}

export class MatlabEngine implements PowerEngine {
  readonly kind = 'matlab' as const;
  private cache: EngineAvailability | null = null;
  constructor(private readonly configuredPath = process.env.MATLAB_PATH || MATLAB_DEFAULT) {}
  cached() { return this.cache; }
  async availability(force = false): Promise<EngineAvailability> {
    if (this.cache && !force) return this.cache;
    const checkedAt = isoNow();
    try { await access(this.configuredPath); } catch {
      return this.cache = { engine: 'matlab', available: false, capability: 'unsupported_v1', version: null, reason: `未找到 MATLAB 可执行文件（${this.configuredPath} 或 MATLAB_PATH）；没有用 MATLAB 数值积分冒充 Simulink。`, checkedAt, products: [], fidelity: '不可用；Simulink/Simscape 多轨闭环未实现。' };
    }
    const probe = await commandAvailable(this.configuredPath, ['-batch', "disp(version); p=ver; fprintf('HARDER_PRODUCTS:%s\\n', strjoin({p.Name},'|'));"], 30_000);
    if (!probe.ok) return this.cache = { engine: 'matlab', available: false, capability: 'unsupported_v1', version: null, reason: `MATLAB 可执行文件存在但启动失败：${probe.error.slice(0, 500)}`, checkedAt, products: [], fidelity: 'MATLAB 启动失败；未执行数值模型。' };
    const products = probe.text.match(/HARDER_PRODUCTS:(.*)/)?.[1]?.split('|').filter(Boolean).slice(0, 200) ?? [];
    const version = probe.text.match(/(\d+\.\d+(?:\.\d+)*)/)?.[1] ?? null;
    return this.cache = { engine: 'matlab', available: true, capability: 'experimental_single_stage', version, reason: 'MATLAB 已启动；执行的是固定单级 Buck 平均模型 ode15s，不是 Simulink/Simscape，也不支持多轨闭环。', checkedAt, products, fidelity: 'MATLAB ode15s 单级平均状态空间 Buck（开环固定占空比、线性 L/C/ESR）；无开关纹波、控制器、多轨耦合或热网络。' };
  }
  async run(context: EngineContext): Promise<EngineRunResult> {
    const startedAt = isoNow(), availability = await this.availability();
    if (!availability.available) return result('matlab', context.template, 'unavailable', { fidelity: availability.fidelity, version: availability.version, error: availability.reason, startedAt });
    const inputs = simInputs(context.graph, context.scenarioDurationS);
    if ('error' in inputs) return result('matlab', context.template, 'failed', { fidelity: availability.fidelity, version: availability.version, error: inputs.error, startedAt, available: true });
    const runId = newId(), directory = resolve(context.artifactsRoot, 'power-engines', runId);
    await mkdir(directory, { recursive: true });
    const duration = context.scenarioDurationS;
    const script = `% Harder generated bounded single-stage averaged Buck model. Do not execute user supplied code.\nVin = ${inputs.vin}; Vout = ${inputs.vout}; L = ${inputs.l}; C = ${inputs.c}; ESR = ${inputs.esr}; FSW = ${inputs.fsw}; D = ${inputs.duty};\nIload = ${inputs.load}; Tend = ${duration}; Rload = Vout / Iload; Rl = 0.02;\node = @(t,x) [ (D*Vin - x(2) - x(1)*Rl)/L; (x(1) - x(2)/Rload)/C ];\nopts = odeset('RelTol',1e-6,'AbsTol',1e-9,'MaxStep',1/(50*FSW));\n[t,x] = ode15s(ode,[0 Tend],[Iload; Vout],opts);\nv = x(:,2) + ESR*(x(:,1) - x(:,2)/Rload);\nfprintf('HARDER_RESULT vout_avg=%.12g vout_min=%.12g vout_max=%.12g il_peak=%.12g\\n', mean(v), min(v), max(v), max(x(:,1)));\n`;
    const file = join(directory, 'run_power_model.m');
    await writeFile(file, script, 'utf8');
    try {
      const command = `run('${file.replace(/'/g, "''").replace(/\\/g, '/')}')`;
      const { stdout, stderr } = await execute(this.configuredPath, ['-batch', command], { timeout: 45_000, windowsHide: true, maxBuffer: 4_000_000, signal: context.signal });
      const output = `${stdout}\n${stderr}`;
      await writeFile(join(directory, 'matlab.log'), output, 'utf8');
      const line = output.split(/\r?\n/).find(item => item.startsWith('HARDER_RESULT'));
      if (!line) return result('matlab', context.template, 'failed', { id: runId, fidelity: availability.fidelity, version: availability.version, error: 'MATLAB 已运行但未返回结果行；原始日志保留', artifactNames: [`power-engines/${runId}/run_power_model.m`, `power-engines/${runId}/matlab.log`], available: true, startedAt });
      const metrics: Record<string, number> = {};
      for (const pair of line.replace('HARDER_RESULT', '').trim().split(/\s+/)) { const [name, text] = pair.split('='); if (name && text && Number.isFinite(Number(text))) metrics[name] = round(Number(text), 9); }
      for (const name of ['vout_avg', 'vout_min', 'vout_max', 'il_peak']) if (metrics[name] == null || !Number.isFinite(metrics[name])) return result('matlab', context.template, 'failed', { id: runId, fidelity: availability.fidelity, version: availability.version, error: `MATLAB 输出缺少有限值 ${name}`, artifactNames: [`power-engines/${runId}/run_power_model.m`, `power-engines/${runId}/matlab.log`], metrics, available: true, startedAt });
      return result('matlab', context.template, 'completed', { id: runId, fidelity: availability.fidelity, version: availability.version, artifactNames: [`power-engines/${runId}/run_power_model.m`, `power-engines/${runId}/matlab.log`], metrics, available: true, startedAt, error: 'MATLAB 平均模型结果；不是 Simulink/Simscape，也不能用于多轨闭环通过。' });
    } catch (error) {
      const aborted = context.signal.aborted, message = error instanceof Error ? error.message : 'MATLAB 执行失败';
      return result('matlab', context.template, aborted ? 'cancelled' : /timed? ?out/i.test(message) ? 'timeout' : 'failed', { id: runId, fidelity: availability.fidelity, version: availability.version, error: message.slice(0, 4000), artifactNames: [`power-engines/${runId}/run_power_model.m`], available: true, startedAt });
    }
  }
}

export class PowerEngineManager {
  readonly engines: PowerEngine[];
  constructor(private readonly artifactsRoot: string) { this.engines = [new NgspiceEngine(), new MatlabEngine()]; }
  async availability(force = false): Promise<EngineAvailability[]> { return Promise.all(this.engines.map(engine => engine.availability(force))); }
  async cachedAvailability(): Promise<EngineAvailability[]> { return this.engines.map(engine => engine.cached()).filter((value): value is EngineAvailability => !!value); }
  get(kind: EngineKind): PowerEngine | undefined { return this.engines.find(engine => engine.kind === kind); }
  async run(kind: EngineKind, context: EngineContext): Promise<EngineRunResult> {
    const engine = this.get(kind);
    if (!engine) return result(kind, context.template, 'unavailable', { fidelity: '未实现', error: '引擎不受支持' });
    return engine.run(context);
  }
}
