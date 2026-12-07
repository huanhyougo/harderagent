import type { LoadProfile, LoadPulse, OperatingScenario, PowerGraph, SequenceGraph } from '@harderagent/contracts';
import type {
  BuckControllerConfig, ClosedLoopMode, ClosedLoopRequest, ClosedLoopTemplateConfig,
  LdoConfig, LoadPathConfig, LoadSwitchConfig, MetricWindowConfig, StagePathConfig,
} from './types.js';

export class UnsupportedInput extends Error {
  constructor(readonly reason: string) { super(reason); }
}

export interface ModelCapBranch {
  index: number;
  capF: number;
  esrOhm: number;
  eslH: number;
  returnRail: number | null;
}

export interface ModelRail {
  index: number;
  id: string;
  name: string;
  nominalV: number;
  capBranches: ModelCapBranch[];
  isSource: boolean;
}

export interface ModelStageBase {
  index: number;
  id: string;
  refdes: string;
  inputRail: number;
  outputRail: number;
  seriesR: number;
  seriesL: number;
  startS: number;
  softStartS: number;
  saturationA: number | null;
}

export interface ModelBuckStage extends ModelStageBase {
  kind: 'buck';
  controller: BuckControllerConfig;
}
export interface ModelLdoStage extends ModelStageBase {
  kind: 'ldo';
  config: LdoConfig;
}
export interface ModelSwitchStage extends ModelStageBase {
  kind: 'load_switch';
  config: LoadSwitchConfig;
}
export type ModelStage = ModelBuckStage | ModelLdoStage | ModelSwitchStage;

export interface LoadEvent { startS: number; endS: number }

export interface ModelLoad {
  index: number;
  id: string;
  name: string;
  rail: number;
  baseA: number;
  pathR: number;
  /** Absolute time/current breakpoints from t=0 through stopTime. */
  times: number[];
  currents: number[];
  events: LoadEvent[];
}

export interface ModelSpec {
  template: 'average-multirail-v1';
  mode: ClosedLoopMode;
  source: { voltageV: number; resistanceOhm: number; inductanceH: number };
  rails: ModelRail[];
  stages: ModelStage[];
  loads: ModelLoad[];
  metrics: MetricWindowConfig[];
  simulation: {
    stopTimeS: number; traceStepS: number; maxStepS: number;
    relTol: number; absTol: number; loadStartupRampS: number;
  };
  /** Stable channel names in engine trace order. */
  channelNames: string[];
  channelLabels: Record<string, string>;
  assumptions: string[];
  warnings: string[];
  topology: { sourceRailId: string; railIds: string[]; stageIds: string[]; branchCount: number };
  control: {
    mode: ClosedLoopMode;
    sampleTimeS: number | null;
    firstSampleS: number | null;
    integrator: string;
    antiWindup: string;
    computationDelaySamples: number;
    outputHold: string;
    controllerChannels: string[];
  };
  initial: { mode: 'zero' };
}

const MAX_STAGES = 8;
const MAX_LOADS = 8;
const MAX_DURATION_S = 0.2;
const EPS = 1e-12;

function fail(reason: string): never { throw new UnsupportedInput(reason); }
function finite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} 必须是有限数值`);
  return value;
}
function positive(value: unknown, label: string): number {
  const n = finite(value, label);
  if (!(n > 0)) fail(`${label} 必须大于 0`);
  return n;
}
function nonNegative(value: unknown, label: string): number {
  const n = finite(value, label);
  if (!(n >= 0)) fail(`${label} 必须大于等于 0`);
  return n;
}
function roundTime(value: number) { return Math.round(value * 1e12) / 1e12; }

function findById<T extends { id: string }>(items: T[], id: string, label: string) {
  const found = items.find(item => item.id === id);
  if (!found) fail(`${label} ${id} 不存在`);
  return found;
}

function controllerFor(configs: BuckControllerConfig[], stageId: string) {
  const matches = configs.filter(item => item.stageId === stageId);
  if (matches.length !== 1) fail(`Buck ${stageId} 必须恰好有一个显式控制器配置`);
  return matches[0];
}
function pathFor(configs: StagePathConfig[], stageId: string) {
  const matches = configs.filter(item => item.stageId === stageId);
  if (matches.length !== 1) fail(`变换级 ${stageId} 必须恰好有一个显式 series R/L 路径配置`);
  return matches[0];
}
function ldoFor(configs: LdoConfig[], stageId: string) {
  const matches = configs.filter(item => item.stageId === stageId);
  if (matches.length !== 1) fail(`LDO ${stageId} 必须恰好有一个显式模型配置`);
  return matches[0];
}
function switchFor(configs: LoadSwitchConfig[], stageId: string) {
  const matches = configs.filter(item => item.stageId === stageId);
  if (matches.length !== 1) fail(`负载开关 ${stageId} 必须恰好有一个显式模型配置`);
  return matches[0];
}
function timingFor(config: ClosedLoopTemplateConfig, stageId: string, sequence: SequenceGraph) {
  const matches = config.stageTiming.filter(item => item.stageId === stageId);
  if (matches.length !== 1) fail(`变换级 ${stageId} 必须恰好有一个 stageTiming 配置`);
  const timing = matches[0];
  const softStartS = nonNegative(timing.softStartS, `${stageId} softStartS`);
  if (timing.startS != null) return { startS: nonNegative(timing.startS, `${stageId} startS`), softStartS };
  const nodes = sequence.nodes.filter(node => node.stageId === stageId);
  const enabled = nodes.find(node => node.pin === 'en' && node.actualDelayMs != null);
  const power = nodes.find(node => node.pin === 'vout' && node.actualDelayMs != null);
  const delayMs = enabled?.actualDelayMs ?? power?.actualDelayMs;
  if (delayMs == null) fail(`${stageId} 未给出 startS，且 SequenceGraph 无可用实际延时`);
  return { startS: nonNegative(delayMs / 1000, `${stageId} sequence delay`), softStartS };
}

function validateController(controller: BuckControllerConfig, mode: ClosedLoopMode, stopTimeS: number) {
  const referenceV = positive(controller.referenceV, `${controller.stageId} referenceV`);
  const kp = nonNegative(controller.kp, `${controller.stageId} kp`);
  const ki = nonNegative(controller.ki, `${controller.stageId} ki`);
  const dutyMin = finite(controller.dutyMin, `${controller.stageId} dutyMin`);
  const dutyMax = finite(controller.dutyMax, `${controller.stageId} dutyMax`);
  const initial = finite(controller.initialIntegrator, `${controller.stageId} initialIntegrator`);
  if (!(dutyMin >= 0 && dutyMax <= 1 && dutyMin < dutyMax)) fail(`${controller.stageId} 需要 0 <= dutyMin < dutyMax <= 1`);
  if (!(initial >= dutyMin && initial <= dutyMax)) fail(`${controller.stageId} initialIntegrator 必须位于 duty 限幅内`);
  if (mode === 'analog') {
    if (controller.sampleTimeS != null) fail(`${controller.stageId} 模拟模式要求 sampleTimeS=null`);
    if (controller.digital != null) fail(`${controller.stageId} 模拟模式不允许 digital 块`);
  } else {
    if (controller.sampleTimeS == null || !(controller.sampleTimeS > 0)) fail(`${controller.stageId} 数字模式要求显式正 sampleTimeS`);
    if (!(controller.ki > 0)) fail(`${controller.stageId} 数字模式 ki=0 未实现；拒绝在生成器里除以零`);
    const digital = controller.digital;
    if (!digital) fail(`${controller.stageId} 数字模式要求显式 digital 规则块`);
    if (Math.abs(digital.sampleTimeS - controller.sampleTimeS!) > 1e-15) fail(`${controller.stageId} digital.sampleTimeS 必须等于 sampleTimeS`);
    if (!(digital.firstSampleS >= 0 && digital.firstSampleS < stopTimeS)) fail(`${controller.stageId} firstSampleS 必须位于 [0, stopTimeS)`);
    if (!(digital.sampleApertureS > 0)) fail(`${controller.stageId} sampleApertureS 必须为正`);
    if (digital.sampleApertureS >= digital.sampleTimeS / 2) fail(`${controller.stageId} sampleApertureS 必须小于 Ts/2`);
    if (digital.integrator !== 'current_error_update_then_output') fail(`${controller.stageId} 只支持 current_error_update_then_output`);
    if (digital.antiWindup !== 'clamp') fail(`${controller.stageId} 只支持 clamp antiWindup`);
    if (digital.computationDelaySamples !== 0) fail(`${controller.stageId} 只支持零计算延迟`);
    if (digital.outputHold !== 'zoh') fail(`${controller.stageId} 只支持 zoh 输出保持`);
  }
  return { referenceV, kp, ki, dutyMin, dutyMax, initial };
}

type CapEntry = { capF: number; esrOhm: number; eslH: number; returnRailId: string };

function capEntries(graph: PowerGraph, railId: string, railName: string): CapEntry[] {
  const caps = graph.decoupling.filter(cap => cap.railId === railId);
  if (!caps.length) fail(`电源轨 ${railName} 没有显式去耦电容；不填默认电容`);
  const entries: CapEntry[] = [];
  for (const cap of caps) {
    if (cap.tolerancePct == null || cap.tempDeratingPct == null || cap.biasDeratingPct == null || cap.esrOhm == null || cap.eslH == null) {
      fail(`电容 ${cap.refdes} 缺少容差/温度/偏压/ESR/ESL；不填默认值`);
    }
    if (!cap.returnRailId) fail(`电容 ${cap.refdes} 缺少真实回流轨；不按未知地建模`);
    const derate = (1 - cap.tolerancePct / 100) * (1 - cap.tempDeratingPct / 100) * (1 - cap.biasDeratingPct / 100);
    if (!(derate > 0)) fail(`电容 ${cap.refdes} 的有效降额不为正`);
    // Identical parallel units are represented exactly: C scales by quantity, series ESR/ESL divide.
    const capF = cap.nominalF * cap.quantity * derate;
    if (!(capF > 0)) fail(`电容 ${cap.refdes} 的有效电容不为正`);
    entries.push({ capF, esrOhm: cap.esrOhm / cap.quantity, eslH: cap.eslH / cap.quantity, returnRailId: cap.returnRailId });
  }
  if (entries.length > 16) fail(`电源轨 ${railName} 的电容支路数 ${entries.length} 超出有界模板上限 16`);
  return entries;
}

function nominalForRail(graph: PowerGraph, railId: string, metric?: MetricWindowConfig) {
  if (metric) return positive(metric.nominalV, `${railId} nominalV`);
  const rail = graph.rails.find(item => item.id === railId);
  const stage = graph.stages.find(item => item.outputRailId === railId);
  const value = rail?.voltageTypicalV ?? stage?.model.voutTypicalV;
  if (value == null) fail(`电源轨 ${railId} 缺少固定 nominalV；不从未知值推断`);
  return positive(value, `${railId} nominalV`);
}

function loadBaseA(graphLoad: PowerGraph['loads'][number]) {
  if (graphLoad.currentA != null) return nonNegative(graphLoad.currentA, `${graphLoad.name} currentA`);
  if (graphLoad.powerW != null) fail(`负载 ${graphLoad.name} 只有 powerW；有界模板不支持常数功率负载或把功率静默换算成恒流`);
  fail(`负载 ${graphLoad.name} 缺少显式 currentA`);
}

function profileValueAt(profile: LoadProfile, sample: { currentA: number | null; powerW: number | null }) {
  if (sample.currentA != null) return nonNegative(sample.currentA, `${profile.name} sample currentA`);
  if (sample.powerW != null) fail(`负载配置 ${profile.name} 使用 powerW 采样；有界模板不支持常数功率曲线`);
  fail(`负载配置 ${profile.name} 的采样点缺少 currentA`);
}

function resolveBindingStarts(scenario: OperatingScenario) {
  const byProfile = new Map(scenario.bindings.map(binding => [binding.profileId, binding]));
  const cache = new Map<string, number>();
  const visiting = new Set<string>();
  const triggerFor = (profileId: string) => scenario.triggers.find(trigger => trigger.profileId === profileId);
  const resolve = (profileId: string): number => {
    const cached = cache.get(profileId);
    if (cached != null) return cached;
    if (visiting.has(profileId)) fail(`场景触发存在环：${profileId}`);
    visiting.add(profileId);
    const binding = byProfile.get(profileId);
    if (!binding) fail(`场景绑定缺少 profile ${profileId}`);
    let start = nonNegative(binding.startOffsetS, `${profileId} startOffsetS`);
    const trigger = triggerFor(profileId);
    if (trigger) {
      const after = byProfile.get(trigger.afterProfileId);
      if (!after) fail(`触发引用了未绑定的 profile ${trigger.afterProfileId}`);
      start += nonNegative(trigger.delayS, `${profileId} trigger delay`) + resolve(trigger.afterProfileId) + positive(after.durationS, `${trigger.afterProfileId} durationS`);
    }
    visiting.delete(profileId);
    cache.set(profileId, start);
    return start;
  };
  return { byProfile, resolve };
}

type Wave = { times: number[]; currents: number[]; events: LoadEvent[] };

function emptyWave(baseA: number, startupRampS: number, stopTimeS: number): Wave {
  const ramp = Math.min(startupRampS, stopTimeS);
  if (ramp <= 0) return { times: [0, stopTimeS], currents: [baseA, baseA], events: [] };
  return { times: [0, ramp, stopTimeS], currents: [0, baseA, baseA], events: [] };
}

function pushPoint(times: number[], currents: number[], t: number, a: number) {
  const time = roundTime(Math.max(0, t));
  if (times.length && time < times[times.length - 1] - EPS) fail('负载波形时间倒退');
  if (times.length && Math.abs(time - times[times.length - 1]) < EPS) {
    currents[currents.length - 1] = a;
    return;
  }
  if (time > times[times.length - 1] + EPS || times.length === 0) { times.push(time); currents.push(a); }
}

function pulseWave(pulse: LoadPulse, offsetS: number, startupRampS: number, stopTimeS: number): Wave {
  if (pulse.triggerProfileId) fail('pulse.triggerProfileId 未实现；请使用 scenario.triggers 表达触发');
  const start = offsetS + pulse.startS;
  const end = offsetS + pulse.endS;
  if (start < startupRampS - EPS) fail(`脉冲 ${pulse.id} 早于负载启动斜坡结束；不静默裁剪`);
  if (end > stopTimeS + EPS) fail(`脉冲 ${pulse.id} 超出场景时长；不静默裁剪`);
  const slew = positive(pulse.slewAps, `${pulse.id} slewAps`);
  const initial = nonNegative(pulse.startCurrentA, `${pulse.id} startCurrentA`);
  const target = nonNegative(pulse.endCurrentA, `${pulse.id} endCurrentA`);
  const times: number[] = [];
  const currents: number[] = [];
  pushPoint(times, currents, 0, 0);
  pushPoint(times, currents, startupRampS, initial);
  pushPoint(times, currents, start, initial);
  let cursor = start;
  const rampTo = (target: number) => {
    const delta = Math.abs(target - currents[currents.length - 1]);
    cursor += delta / slew;
    pushPoint(times, currents, cursor, target);
  };
  if (Math.abs(target - initial) > EPS) rampTo(target);
  pushPoint(times, currents, Math.max(end, cursor), target);
  cursor = Math.max(end, cursor);
  if (Math.abs(target - initial) > EPS) {
    cursor += Math.abs(target - initial) / slew;
    pushPoint(times, currents, cursor, initial);
  }
  if (cursor > stopTimeS + EPS) fail(`脉冲 ${pulse.id} 的回落到起始值超出场景时长`);
  pushPoint(times, currents, stopTimeS, initial);
  return { times, currents, events: [{ startS: start, endS: end }] };
}

function statesWave(profile: LoadProfile, offsetS: number, startupRampS: number, stopTimeS: number, transitionSlewAps: number): Wave {
  const times: number[] = [];
  const currents: number[] = [];
  const first = profile.states[0];
  if (!first) fail(`负载配置 ${profile.name} 缺少工作状态`);
  if (first.currentA == null) fail(`状态 ${first.id} 只有 powerW 或缺少 currentA；有界模板不支持常数功率曲线`);
  const initial = first.currentA == null ? null : nonNegative(first.currentA, `${first.id} currentA`);
  if (initial == null) fail(`状态 ${first.id} 只有 powerW 或缺少 currentA；有界模板不支持常数功率曲线`);
  if (offsetS < startupRampS - EPS) fail(`负载配置 ${profile.name} 的状态序列早于显式 startup ramp 结束`);
  pushPoint(times, currents, 0, 0);
  pushPoint(times, currents, startupRampS, initial);
  let cursor = offsetS;
  let previous = initial;
  for (const state of profile.states) {
    if (state.durationS == null || !(state.durationS > 0)) fail(`状态 ${state.id} 缺少显式正 durationS`);
    if (state.currentA == null) fail(`状态 ${state.id} 只有 powerW 或缺少 currentA；有界模板不支持常数功率曲线`);
    const target = nonNegative(state.currentA, `${state.id} currentA`);
    const slew = positive(transitionSlewAps, `${profile.name} transitionSlewAps`);
    const delta = Math.abs(target - previous);
    if (delta > EPS) {
      cursor += delta / slew;
      pushPoint(times, currents, cursor, target);
    }
    previous = target;
    cursor += state.durationS;
    pushPoint(times, currents, cursor, target);
  }
  if (cursor > stopTimeS + EPS) fail(`工作状态序列超出场景时长`);
  pushPoint(times, currents, stopTimeS, previous);
  return { times, currents, events: [] };
}

function samplesWave(profile: LoadProfile, offsetS: number, startupRampS: number, stopTimeS: number): Wave {
  const times: number[] = [0];
  const currents: number[] = [0];
  const first = profile.samples[0];
  const last = profile.samples[profile.samples.length - 1];
  if (!first || !last) fail(`负载配置 ${profile.name} 缺少测量采样`);
  if (offsetS + first.timeS < startupRampS - EPS) fail(`负载配置 ${profile.name} 的测量采样早于显式 startup ramp 结束`);
  const initial = profile.holdPolicy === 'zero' ? 0 : profileValueAt(profile, first);
  if (startupRampS > 0) pushPoint(times, currents, startupRampS, initial);
  else pushPoint(times, currents, 0, initial);
  for (const sample of profile.samples) {
    const t = offsetS + sample.timeS;
    if (t > stopTimeS + EPS) fail(`测量采样超出场景时长：${sample.timeS}`);
    pushPoint(times, currents, t, profileValueAt(profile, sample));
  }
  const final = profile.holdPolicy === 'zero' ? 0 : profileValueAt(profile, last);
  pushPoint(times, currents, stopTimeS, final);
  return { times, currents, events: [] };
}

function loadWave(
  baseA: number, profile: LoadProfile | null, offsetS: number, startupRampS: number,
  stopTimeS: number, transitionSlewAps: number,
): Wave {
  if (!profile) return emptyWave(baseA, startupRampS, stopTimeS);
  if (profile.kind === 'pulses') {
    if (profile.pulses.length !== 1) fail(`当前有界模板每个负载仅支持一个脉冲；${profile.name} 有 ${profile.pulses.length} 个`);
    return pulseWave(profile.pulses[0], offsetS, startupRampS, stopTimeS);
  }
  if (profile.kind === 'operating_states') return statesWave(profile, offsetS, startupRampS, stopTimeS, transitionSlewAps);
  return samplesWave(profile, offsetS, startupRampS, stopTimeS);
}

function connectProfileToLoad(graph: PowerGraph, profile: LoadProfile) {
  if (profile.loadId) {
    const load = graph.loads.find(item => item.id === profile.loadId);
    if (!load) fail(`负载配置 ${profile.name} 引用了不存在的 loadId`);
    return load;
  }
  const candidates = graph.loads.filter(item => item.railId === profile.railId);
  if (candidates.length !== 1) fail(`负载配置 ${profile.name} 未给 loadId，且其电源轨不是唯一负载`);
  return candidates[0];
}

export function buildModel(request: ClosedLoopRequest): ModelSpec {
  const { graph, sequence, profiles, scenario, template, mode } = request;
  const config = template;
  if (config.template !== 'average-multirail-v1') fail('只支持 average-multirail-v1 模板');
  if (scenario.durationS > MAX_DURATION_S) fail(`场景 ${scenario.durationS}s 超出有界模板上限 ${MAX_DURATION_S}s`);
  const stopTimeS = positive(scenario.durationS, 'scenario.durationS');
  const sourceV = positive(config.source.voltageV, 'source.voltageV');
  if (scenario.environment.inputVoltageV != null && Math.abs(scenario.environment.inputVoltageV - sourceV) > 1e-9) {
    fail(`source.voltageV (${sourceV}) 与 scenario.environment.inputVoltageV (${scenario.environment.inputVoltageV}) 不一致`);
  }
  const sourceR = positive(config.source.resistanceOhm, 'source.resistanceOhm');
  const sourceL = positive(config.source.inductanceH, 'source.inductanceH');
  const simulation = {
    stopTimeS,
    traceStepS: positive(config.simulation.traceStepS, 'simulation.traceStepS'),
    maxStepS: positive(config.simulation.maxStepS, 'simulation.maxStepS'),
    relTol: positive(config.simulation.relTol, 'simulation.relTol'),
    absTol: positive(config.simulation.absTol, 'simulation.absTol'),
    loadStartupRampS: nonNegative(config.simulation.loadStartupRampS, 'simulation.loadStartupRampS'),
  };

  const externals = graph.stages.filter(stage => stage.kind === 'external_input');
  if (externals.length !== 1) fail(`固定树要求恰好一个 external_input 源级；实际 ${externals.length}`);
  const external = externals[0];
  if (!external.outputRailId) fail('外部源未绑定输出电源轨');
  const sourceRailId = external.outputRailId;
  const conversions = graph.stages.filter(stage => stage.kind !== 'external_input');
  if (conversions.length === 0 || conversions.length > MAX_STAGES) fail(`固定树要求 1–${MAX_STAGES} 个变换级；实际 ${conversions.length}`);

  const byInput = new Map<string, PowerGraph['stages']>();
  const driverByRail = new Map<string, string>();
  for (const stage of conversions) {
    if (!stage.inputRailId || !stage.outputRailId) fail(`变换级 ${stage.refdes} 缺少输入/输出电源轨`);
    if (stage.inputRailId === stage.outputRailId) fail(`变换级 ${stage.refdes} 的输入/输出是同一电源轨`);
    findById(graph.rails, stage.inputRailId, `${stage.refdes} 输入电源轨`);
    findById(graph.rails, stage.outputRailId, `${stage.refdes} 输出电源轨`);
    const driver = driverByRail.get(stage.outputRailId);
    if (driver) fail(`电源轨 ${stage.outputRailId} 由多个变换级驱动（${driver}、${stage.refdes}）；不支持电源合并`);
    driverByRail.set(stage.outputRailId, stage.refdes);
    const siblings = byInput.get(stage.inputRailId) ?? [];
    siblings.push(stage);
    byInput.set(stage.inputRailId, siblings);
  }
  const chain: PowerGraph['stages'] = [];
  const visitedRails = new Set<string>([sourceRailId]);
  const visitedStages = new Set<string>();
  const queue = [sourceRailId];
  while (queue.length) {
    const railId = queue.shift()!;
    for (const stage of byInput.get(railId) ?? []) {
      if (visitedStages.has(stage.id)) fail(`变换级 ${stage.refdes} 出现在多个供电路径中；不支持电源合并/环`);
      if (visitedRails.has(stage.outputRailId!)) fail(`变换级 ${stage.refdes} 的输出形成环或重复电源轨`);
      visitedStages.add(stage.id);
      chain.push(stage);
      visitedRails.add(stage.outputRailId!);
      queue.push(stage.outputRailId!);
    }
  }
  if (chain.length !== conversions.length) fail('存在未从唯一外部源可达的变换级；拒绝孤立/多源/环拓扑');
  if (!chain.some(stage => stage.kind === 'buck')) fail('有界闭环模板要求至少一个 Buck 控制器级；纯 LDO/负载开关树不支持');

  const chainRailIds = [...visitedRails];
  for (const load of graph.loads) if (!chainRailIds.includes(load.railId)) fail(`负载 ${load.name} 位于分支树外电源轨；未实现`);
  if (graph.loads.length > MAX_LOADS) fail(`负载数 ${graph.loads.length} 超出有界模板上限 ${MAX_LOADS}`);

  const metricFor = (railId: string) => {
    const matches = config.metrics.filter(item => item.railId === railId);
    if (matches.length > 1) fail(`电源轨 ${railId} 有多个 metric 配置`);
    return matches[0];
  };
  const rails: ModelRail[] = [];
  const railIndex = new Map<string, number>();
  const pendingCaps = new Map<string, CapEntry[]>();
  const addRail = (railId: string, isSource: boolean) => {
    const rail = findById(graph.rails, railId, '电源轨');
    const entries = capEntries(graph, railId, rail.name);
    const metric = metricFor(railId);
    const nominalV = isSource ? sourceV : nominalForRail(graph, railId, metric);
    const index = rails.length;
    railIndex.set(railId, index);
    pendingCaps.set(railId, entries);
    rails.push({ index, id: rail.id, name: rail.name, nominalV, capBranches: [], isSource });
  };
  addRail(sourceRailId, true);
  for (const stage of chain) addRail(stage.outputRailId!, false);
  for (const rail of rails.filter(item => !item.isSource)) {
    if (!metricFor(rail.id)) fail(`电源轨 ${rail.name} 缺少显式 metric 配置；不推断 nominal/稳态窗口`);
  }
  for (const rail of rails) {
    const entries = pendingCaps.get(rail.id) ?? [];
    rail.capBranches = entries.map((entry, index) => {
      const returnRail = findById(graph.rails, entry.returnRailId, '电容回流轨');
      let returnIndex: number | null;
      if (returnRail.kind === 'ground') returnIndex = null;
      else {
        const mapped = railIndex.get(returnRail.id);
        if (mapped == null) fail(`电容回流轨 ${returnRail.name} 不在固定链中；未实现悬浮/多回流网络`);
        returnIndex = mapped;
      }
      return { index, capF: entry.capF, esrOhm: entry.esrOhm, eslH: entry.eslH, returnRail: returnIndex };
    });
  }

  const stages: ModelStage[] = chain.map((stage, index) => {    const path = pathFor(config.stagePaths, stage.id);
    const pathR = nonNegative(path.resistanceOhm, `${stage.refdes} path resistanceOhm`);
    const pathL = nonNegative(path.inductanceH, `${stage.refdes} path inductanceH`);
    const timing = timingFor(config, stage.id, sequence);
    const output = rails[railIndex.get(stage.outputRailId!)!];
    const input = rails[railIndex.get(stage.inputRailId!)!];
    if (!input || !output) fail(`变换级 ${stage.refdes} 的电源轨不在链中`);
    const saturationA = stage.inductorPartId
      ? (graph.parts.find(part => part.id === stage.inductorPartId)?.model.saturationCurrentA ?? null)
      : null;
    if (stage.kind === 'buck') {
      const controller = controllerFor(config.buckControllers, stage.id);
      validateController(controller, mode, stopTimeS);
      const inductor = stage.inductorPartId ? graph.parts.find(part => part.id === stage.inductorPartId) : undefined;
      if (!inductor) fail(`Buck ${stage.refdes} 缺少电感器件引用`);
      const L = positive(inductor.model.inductanceH, `${stage.refdes} 电感量`);
      const dcr = nonNegative(inductor.model.dcrOhm, `${stage.refdes} 电感 DCR`);
      const seriesL = L + pathL;
      const seriesR = dcr + pathR;
      if (!(seriesL > 0) || !(seriesR > 0)) fail(`Buck ${stage.refdes} 的串联 L/R 必须为正`);
      return { kind: 'buck', index, id: stage.id, refdes: stage.refdes, inputRail: railIndex.get(stage.inputRailId!)!, outputRail: railIndex.get(stage.outputRailId!)!, seriesR, seriesL, startS: timing.startS, softStartS: timing.softStartS, saturationA, controller };
    }
    if (stage.kind === 'ldo') {
      const ldo = ldoFor(config.ldos, stage.id);
      const ref = positive(ldo.referenceV, `${stage.refdes} LDO referenceV`);
      const dropout = nonNegative(ldo.dropoutV, `${stage.refdes} dropoutV`);
      const iq = nonNegative(ldo.quiescentA, `${stage.refdes} quiescentA`);
      const r = positive(ldo.seriesResistanceOhm, `${stage.refdes} seriesResistanceOhm`);
      const l = positive(ldo.seriesInductanceH, `${stage.refdes} seriesInductanceH`);
      const seriesR = r + pathR;
      const seriesL = l + pathL;
      if (!(seriesR > 0) || !(seriesL > 0)) fail(`LDO ${stage.refdes} 的串联 L/R 必须为正`);
      return { kind: 'ldo', index, id: stage.id, refdes: stage.refdes, inputRail: railIndex.get(stage.inputRailId!)!, outputRail: railIndex.get(stage.outputRailId!)!, seriesR, seriesL, startS: timing.startS, softStartS: timing.softStartS, saturationA: null, config: { ...ldo, referenceV: ref, dropoutV: dropout, quiescentA: iq, seriesResistanceOhm: r, seriesInductanceH: l } };
    }
    if (stage.kind === 'load_switch') {
      const sw = switchFor(config.loadSwitches, stage.id);
      const ron = positive(sw.ronOhm, `${stage.refdes} ronOhm`);
      const iq = nonNegative(sw.quiescentA, `${stage.refdes} quiescentA`);
      const seriesR = ron + pathR;
      if (!(seriesR > 0)) fail(`负载开关 ${stage.refdes} 的串联 R 必须为正`);
      if (pathL > 0) fail(`负载开关 ${stage.refdes} 的路径电感 ${pathL}H 未实现；不静默忽略`);
      return { kind: 'load_switch', index, id: stage.id, refdes: stage.refdes, inputRail: railIndex.get(stage.inputRailId!)!, outputRail: railIndex.get(stage.outputRailId!)!, seriesR, seriesL: 0, startS: timing.startS, softStartS: timing.softStartS, saturationA: null, config: { ...sw, ronOhm: ron, quiescentA: iq } };
    }
    fail(`不支持的变换级类型 ${(stage as { kind: string }).kind}`);
  });
  for (const stage of stages) {
    if (stage.startS >= stopTimeS) fail(`变换级 ${stage.refdes} 的 startS=${stage.startS} 不早于场景结束`);
  }

  const profileById = new Map(profiles.map(profile => [profile.id, profile]));
  if (profileById.size !== profiles.length) fail('LoadProfile id 重复');
  const starts = resolveBindingStarts(scenario);
  const warnings: string[] = [];
  const loadProfileByLoad = new Map<string, { profile: LoadProfile; bindingStartS: number; durationS: number }>();
  for (const binding of scenario.bindings) {
    if (!binding.enabled) { warnings.push(`场景绑定 ${binding.profileId} 已禁用，按禁用处理`); continue; }
    const profile = profileById.get(binding.profileId);
    if (!profile) fail(`场景绑定了不存在的负载配置 ${binding.profileId}`);
    if (profile.railId !== binding.railId) fail(`负载配置 ${profile.name} 的 railId 与场景绑定不一致`);
    const load = connectProfileToLoad(graph, profile);
    if (loadProfileByLoad.has(load.id)) fail(`负载 ${load.name} 被多个配置绑定；有界模板不支持叠加`);
    const start = starts.resolve(profile.id);
    loadProfileByLoad.set(load.id, { profile, bindingStartS: start, durationS: positive(binding.durationS, `${profile.id} durationS`) });
  }

  const loads: ModelLoad[] = [];
  for (const load of graph.loads) {
    const railIdx = railIndex.get(load.railId);
    if (railIdx == null) fail(`负载 ${load.name} 的电源轨不在链中`);
    const modes = config.loadModes.filter(item => item.loadId === load.id);
    if (modes.length !== 1) fail(`负载 ${load.name} 必须恰好有一个显式 loadMode 配置`);
    if (modes[0].mode !== 'constant_current') fail(`负载 ${load.name} 的 loadMode=${modes[0].mode} 未实现`);
    const pathMatches = config.loadPaths.filter(item => item.loadId === load.id);
    if (pathMatches.length !== 1) fail(`负载 ${load.name} 必须恰好有一个显式 loadPath 配置`);
    const path = pathMatches[0];
    const pathR = positive(path.resistanceOhm, `${load.name} loadPath resistanceOhm`);
    const transitionSlewAps = positive(path.transitionSlewAps, `${load.name} loadPath transitionSlewAps`);
    const selected = loadProfileByLoad.get(load.id);
    const baseA = loadBaseA(load);
    let wave: Wave;
    if (selected) {
      if (selected.bindingStartS + selected.durationS > stopTimeS + EPS) fail(`负载配置 ${selected.profile.name} 的绑定窗口超出场景时长`);
      wave = loadWave(baseA, selected.profile, selected.bindingStartS, simulation.loadStartupRampS, stopTimeS, transitionSlewAps);
    } else {
      wave = emptyWave(baseA, simulation.loadStartupRampS, stopTimeS);
    }
    loads.push({ index: loads.length, id: load.id, name: load.name, rail: railIdx, baseA, pathR, times: wave.times, currents: wave.currents, events: wave.events });
  }

  for (const metric of config.metrics) {
    if (!chainRailIds.includes(metric.railId)) fail(`metric 配置引用了链外电源轨 ${metric.railId}`);
    const analysisStart = positive(metric.analysisStartS, `${metric.railId} analysisStartS`);
    const steadyStart = nonNegative(metric.steadyStartS, `${metric.railId} steadyStartS`);
    const steadyEnd = nonNegative(metric.steadyEndS, `${metric.railId} steadyEndS`);
    if (!(steadyEnd > steadyStart)) fail(`${metric.railId} steadyEndS 必须大于 steadyStartS`);
    if (!(steadyStart >= analysisStart)) fail(`${metric.railId} steadyStartS 必须不早于 analysisStartS`);
    if (steadyEnd > stopTimeS + EPS) fail(`${metric.railId} steadyEndS 超出场景时长`);
    if (analysisStart >= stopTimeS) fail(`${metric.railId} analysisStartS 必须早于场景结束`);
    positive(metric.recoveryBandV, `${metric.railId} recoveryBandV`);
    nonNegative(metric.recoveryHoldS, `${metric.railId} recoveryHoldS`);
    const recoveryMax = positive(metric.recoveryMaxS, `${metric.railId} recoveryMaxS`);
    if (analysisStart + recoveryMax > stopTimeS + EPS) fail(`${metric.railId} analysisStartS + recoveryMaxS 超出场景时长`);
  }
  for (const load of loads) {
    const metric = config.metrics.find(item => item.railId === rails[load.rail].id);
    if (!metric) fail(`负载 ${load.name} 的电源轨缺少 metric`);
    for (const event of load.events) {
      if (event.endS + metric.recoveryMaxS > stopTimeS + EPS) fail(`负载 ${load.name} 的事件恢复窗口超出场景时长`);
    }
  }

  const channelNames: string[] = [];
  const channelLabels: Record<string, string> = {};
  const addChannel = (name: string, label: string) => { channelNames.push(name); channelLabels[name] = label; };
  addChannel('vsrc', 'source rail voltage');
  addChannel('isrc', 'source inductor current');
  for (const rail of rails.filter(item => !item.isSource)) addChannel(`v${rail.index}`, `${rail.name} rail voltage`);
  for (const stage of stages) addChannel(`i${stage.index}`, `${stage.refdes} stage inductor current`);
  for (const stage of stages.filter((item): item is ModelBuckStage => item.kind === 'buck')) {
    addChannel(`e${stage.index}`, `${stage.refdes} controller error`);
    addChannel(`x${stage.index}`, `${stage.refdes} controller integrator state`);
    addChannel(`d${stage.index}`, `${stage.refdes} duty`);
  }
  for (const load of loads) addChannel(`vl${load.index}`, `${load.name} load-node voltage`);
  for (const load of loads) addChannel(`il${load.index}`, `${load.name} load current`);

  const usedRailNets = new Set(graph.rails.filter(rail => chainRailIds.includes(rail.id)).map(rail => rail.net));
  const modeledPartIds = new Set<string>([
    external.partId, ...chain.map(stage => stage.partId), ...chain.map(stage => stage.inductorPartId).filter((id): id is string => !!id),
    ...graph.loads.map(load => load.partId).filter((id): id is string => !!id),
    ...graph.decoupling.filter(cap => chainRailIds.includes(cap.railId)).map(cap => cap.partId),
  ]);
  for (const part of graph.parts) {
    if (modeledPartIds.has(part.id)) continue;
    const connected = part.pins.some(pin => pin.net != null && usedRailNets.has(pin.net));
    if (!connected) continue;
    if (part.kind === 'test_point') {
      warnings.push(`测试点 ${part.refdes} 接在已使用电源轨，不作为负载、源或反馈参与模型`);
      continue;
    }
    if (part.kind === 'resistor' || part.kind === 'other' || part.kind === 'connector') {
      warnings.push(`外围/辅助器件 ${part.refdes} (${part.kind}) 接在已使用电源轨，未单独作为动态受控负载支路建模`);
      continue;
    }
    fail(`器件 ${part.refdes} (${part.kind}) 接在已使用电源轨但未被建模为 stage/load/decoupling；拒绝把未知连接当成零负载`);
  }

  const usedNodes = new Set<string>([
    ...chainRailIds, ...chain.map(stage => stage.id), ...graph.loads.map(load => load.id),
    ...graph.decoupling.filter(cap => chainRailIds.includes(cap.railId)).map(cap => cap.id),
    ...graph.parts.filter(part => part.pins.some(pin => pin.net != null && usedRailNets.has(pin.net))).map(part => part.id),
  ]);
  for (const unknown of graph.unknowns) {
    const externalSourceUnknown = unknown.nodeId === external.id && (unknown.field === 'inputRailId' || unknown.field === 'ioutMaxA');
    if (usedNodes.has(unknown.nodeId) && unknown.blocking && !externalSourceUnknown) {
      fail(`阻塞未知项 ${unknown.field} 位于已使用节点 ${unknown.nodeId}：${unknown.reason}`);
    }
    warnings.push(`${unknown.blocking ? '阻塞' : '非阻塞'}未知项 ${unknown.field} @ ${unknown.nodeId}: ${unknown.reason}`);
  }

  const assumptions = [
    'Averaged series-stage model: Buck switch node is d*Vin; no switching ripple, dead time, diode reverse recovery or EMI.',
    'LDO is a limited ideal-dropout target behind an explicit series R/L; vendor loop dynamics, current limit and stability are not modeled.',
    'Load switch is a resistive pass element with path R; reverse blocking and gate charge are not modeled; nonzero path L is rejected, not ignored.',
    'Each decoupling entry is a separate shunt branch C + ESR + ESL with its explicit return rail; unlike branches are not collapsed into one ESR/ESL.',
    'Identical parallel units inside one decoupling entry use exact C*quantity and ESR/ESL/quantity; this is not a broadband equivalence across unlike branches.',
    'Loads are ideal current sinks with explicit finite-slew waveforms and explicit series output resistance.',
    'No thermal, phase-margin, PCB transmission-line or EMI model is present.',
    'External source current capability/limit is not enforced; source peak current is reported, not accepted against an unknown limit.',
    'Averaged residual peak-to-peak is not switching ripple; averaged inductor peak/RMS do not include switching ripple and are not a saturation acceptance.',
  ];

  const buckStages = stages.filter((item): item is ModelBuckStage => item.kind === 'buck');
  const controllerChannels = buckStages.flatMap(stage => [`e${stage.index}`, `x${stage.index}`, `d${stage.index}`]);
  let control: ModelSpec['control'];
  if (mode === 'analog') {
    control = {
      mode, sampleTimeS: null, firstSampleS: null, integrator: 'continuous_pi',
      antiWindup: 'none', computationDelaySamples: 0, outputHold: 'continuous', controllerChannels,
    };
  } else {
    const rules = buckStages.map(stage => stage.controller.digital!);
    const first = rules[0];
    for (const rule of rules.slice(1)) {
      if (Math.abs(rule.sampleTimeS - first.sampleTimeS) > 1e-15
        || Math.abs(rule.firstSampleS - first.firstSampleS) > 1e-15
        || Math.abs(rule.sampleApertureS - first.sampleApertureS) > 1e-15) {
        fail('数字 Buck 控制器必须共享相同的 sampleTimeS/firstSampleS/sampleApertureS');
      }
    }
    control = {
      mode, sampleTimeS: first.sampleTimeS, firstSampleS: first.firstSampleS,
      integrator: first.integrator, antiWindup: first.antiWindup,
      computationDelaySamples: first.computationDelaySamples, outputHold: first.outputHold,
      controllerChannels,
    };
  }
  return {
    template: 'average-multirail-v1', mode,
    source: { voltageV: sourceV, resistanceOhm: sourceR, inductanceH: sourceL },
    rails, stages, loads, metrics: config.metrics, simulation,
    channelNames, channelLabels, assumptions, warnings,
    topology: { sourceRailId, railIds: chainRailIds, stageIds: chain.map(stage => stage.id), branchCount: chain.length },
    control, initial: { mode: 'zero' },
  };
}

export function stageEnable(stage: Pick<ModelStage, 'startS' | 'softStartS'>, timeS: number) {
  if (timeS <= stage.startS) return 0;
  if (stage.softStartS <= 0) return 1;
  return Math.min(1, (timeS - stage.startS) / stage.softStartS);
}

export function waveValueAt(load: ModelLoad, timeS: number) {
  const t = Math.max(0, Math.min(timeS, load.times[load.times.length - 1]));
  let lo = 0, hi = load.times.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (load.times[mid] <= t) lo = mid; else hi = mid;
  }
  if (load.times.length === 1 || t <= load.times[0]) return load.currents[0];
  const dt = load.times[hi] - load.times[lo];
  if (!(dt > 0)) return load.currents[hi];
  return load.currents[lo] + (load.currents[hi] - load.currents[lo]) * ((t - load.times[lo]) / dt);
}
