import {
  LoadProfileSchema, OperatingScenarioSchema,
  type LoadProfile, type OperatingScenario, type PowerGraph,
} from '@harderagent/contracts';
import { hashValue, isoNow, newId } from './util.js';

export function profileDurationS(profile: LoadProfile): number {
  const states = profile.states.reduce((sum, state) => sum + (state.durationS ?? 1), 0);
  const pulses = profile.pulses.reduce((max, pulse) => Math.max(max, pulse.endS), 0);
  const samples = profile.samples.at(-1)?.timeS ?? 0;
  return Math.max(0.001, states, pulses, samples);
}

function sampleCurrent(sample: LoadProfile['samples'][number], voltageV: number | null): number | null {
  if (sample.currentA != null) return sample.currentA;
  const power = sample.powerW ?? (sample.unit === 'W' ? sample.value : sample.unit === 'mW' && sample.value != null ? sample.value / 1000 : null);
  const raw = sample.unit === 'A' ? sample.value : sample.unit === 'mA' && sample.value != null ? sample.value / 1000 : null;
  if (raw != null) return raw;
  if (power != null && voltageV != null && voltageV > 0) return power / voltageV;
  return null;
}

function stateCurrent(state: LoadProfile['states'][number], voltageV: number | null): number | null {
  if (state.currentA != null) return state.currentA;
  if (state.powerW != null && voltageV != null && voltageV > 0) return state.powerW / voltageV;
  return null;
}

/** 将单个负载配置在相对时间 t（秒）的电流换算为 A；功率点必须使用已绑定轨电压。 */
export function profileCurrentAt(profile: LoadProfile, t: number, voltageV: number | null): number | null {
  if (t < 0) return null;
  if (profile.kind === 'operating_states') {
    let cursor = 0;
    for (const state of profile.states) {
      const duration = state.durationS ?? 1;
      if (t <= cursor + duration) return stateCurrent(state, voltageV);
      cursor += duration;
    }
    return stateCurrent(profile.states.at(-1)!, voltageV);
  }
  if (profile.kind === 'pulses') {
    let total: number | null = null;
    for (const pulse of profile.pulses) {
      const delta = Math.abs(pulse.endCurrentA - pulse.startCurrentA);
      const ramp = delta > 0 ? delta / pulse.slewAps : 0;
      let current: number | null = null;
      if (t < pulse.startS) current = pulse.startCurrentA;
      else if (ramp > 0 && t <= pulse.startS + ramp) current = pulse.startCurrentA + (pulse.endCurrentA - pulse.startCurrentA) * ((t - pulse.startS) / ramp);
      else if (t <= pulse.endS) current = pulse.endCurrentA;
      else if (ramp > 0 && t <= pulse.endS + ramp) current = pulse.endCurrentA + (pulse.startCurrentA - pulse.endCurrentA) * ((t - pulse.endS) / ramp);
      else current = pulse.startCurrentA;
      total = (total ?? 0) + current;
    }
    return total;
  }
  if (!profile.samples.length) return null;
  if (t <= profile.samples[0].timeS) return profile.holdPolicy === 'zero' ? 0 : sampleCurrent(profile.samples[0], voltageV);
  for (let i = 1; i < profile.samples.length; i++) {
    const a = profile.samples[i - 1], b = profile.samples[i];
    if (t <= b.timeS) {
      const av = sampleCurrent(a, voltageV), bv = sampleCurrent(b, voltageV);
      if (av == null || bv == null) return null;
      const ratio = (t - a.timeS) / Math.max(1e-15, b.timeS - a.timeS);
      return av + (bv - av) * ratio;
    }
  }
  return profile.holdPolicy === 'zero' ? 0 : sampleCurrent(profile.samples.at(-1)!, voltageV);
}

export function profileMaxCurrentA(profile: LoadProfile, voltageV: number | null = null): number | null {
  const candidates: number[] = [];
  for (const state of profile.states) { const value = stateCurrent(state, voltageV); if (value != null) candidates.push(value); }
  for (const pulse of profile.pulses) candidates.push(pulse.startCurrentA, pulse.endCurrentA);
  for (const sample of profile.samples) { const value = sampleCurrent(sample, voltageV); if (value != null) candidates.push(value); }
  return candidates.length ? Math.max(...candidates) : null;
}

export function profileMaxPowerW(profile: LoadProfile): number | null {
  const powers: number[] = [];
  for (const state of profile.states) if (state.powerW != null) powers.push(state.powerW);
  for (const sample of profile.samples) if (sample.powerW != null) powers.push(sample.powerW);
  return powers.length ? Math.max(...powers) : null;
}

function transitionTimes(profile: LoadProfile): number[] {
  if (profile.kind === 'operating_states') {
    let cursor = 0; const times: number[] = [0];
    for (const state of profile.states) { cursor += state.durationS ?? 1; times.push(cursor); }
    return times;
  }
  if (profile.kind === 'pulses') {
    const times: number[] = [];
    for (const pulse of profile.pulses) {
      const ramp = Math.abs(pulse.endCurrentA - pulse.startCurrentA) / pulse.slewAps;
      times.push(pulse.startS, Math.min(pulse.endS, pulse.startS + ramp), pulse.endS, pulse.endS + ramp);
    }
    return [...new Set(times)].sort((a, b) => a - b);
  }
  return profile.samples.map(sample => sample.timeS);
}

export function profileStepA(profile: LoadProfile, voltageV: number | null = null): number {
  if (profile.kind === 'pulses') return Math.max(0, ...profile.pulses.map(pulse => Math.abs(pulse.endCurrentA - pulse.startCurrentA)));
  if (profile.kind === 'measured_samples') {
    let max = 0;
    for (let i = 1; i < profile.samples.length; i++) {
      const a = sampleCurrent(profile.samples[i - 1], voltageV), b = sampleCurrent(profile.samples[i], voltageV);
      if (a != null && b != null) max = Math.max(max, Math.abs(b - a));
    }
    return max;
  }
  const currents = profile.states.map(state => stateCurrent(state, voltageV)).filter((value): value is number => value != null);
  return currents.length > 1 ? Math.max(...currents) - Math.min(...currents) : 0;
}

export function validateScenario(_profile: LoadProfile, scenario: OperatingScenario, graph: PowerGraph, profiles: LoadProfile[]): string[] {
  OperatingScenarioSchema.parse(scenario);
  const issues: string[] = [];
  const railIds = new Set(graph.rails.map(item => item.id));
  for (const profile of profiles) if (!railIds.has(profile.railId)) issues.push(`负载配置 ${profile.name} 绑定了不存在的电源轨`);
  for (const binding of scenario.bindings) {
    const bound = profiles.find(item => item.id === binding.profileId);
    if (!bound) issues.push(`场景 ${scenario.name} 绑定不存在的负载配置 ${binding.profileId}`);
    else if (!railIds.has(binding.railId)) issues.push(`场景 ${scenario.name} 的绑定引用了不存在的电源轨`);
    else if (bound.railId !== binding.railId) issues.push(`场景 ${scenario.name} 将负载配置 ${bound.name} 绑定到与配置不同的电源轨`);
    if (binding.startOffsetS + binding.durationS > scenario.durationS + 1e-9) issues.push(`负载配置 ${binding.profileId} 的偏移与持续时间超出场景总时长`);
  }
  const ids = new Set(scenario.bindings.map(binding => binding.profileId));
  for (const trigger of scenario.triggers) {
    if (!ids.has(trigger.profileId) || !ids.has(trigger.afterProfileId)) issues.push('场景触发引用了未绑定配置');
  }
  const adjacency = new Map<string, string[]>();
  for (const trigger of scenario.triggers) adjacency.set(trigger.afterProfileId, [...(adjacency.get(trigger.afterProfileId) ?? []), trigger.profileId]);
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const next of adjacency.get(id) ?? []) if (visit(next)) return true;
    visiting.delete(id); visited.add(id); return false;
  };
  if ([...adjacency.keys()].some(visit)) issues.push('场景触发关系存在环路');
  return issues;
}

export type ScenarioRailStep = {
  railId: string;
  maxStepA: number;
  eventTimeS: number;
  windowStartS: number | null;
  windowEndS: number | null;
  profileIds: string[];
  unknown: boolean;
};

type BindingPlan = { profile: LoadProfile; binding: OperatingScenario['bindings'][number]; offsetS: number; endS: number };
type ScenarioTimeline = { plans: BindingPlan[]; times: number[]; durationS: number; allProfiles: LoadProfile[] };

function resolvePlans(scenario: OperatingScenario, profiles: LoadProfile[], selected?: OperatingScenario['bindings']): ScenarioTimeline {
  const bindings = selected ?? scenario.bindings.filter(binding => binding.enabled);
  const byProfile = new Map(profiles.map(profile => [profile.id, profile]));
  const offsets = new Map<string, number>();
  for (const binding of bindings) offsets.set(binding.profileId, binding.startOffsetS);
  for (let iteration = 0; iteration < bindings.length; iteration++) {
    for (const trigger of scenario.triggers) {
      if (!offsets.has(trigger.profileId) || !offsets.has(trigger.afterProfileId)) continue;
      offsets.set(trigger.profileId, (offsets.get(trigger.afterProfileId) ?? 0) + trigger.delayS);
    }
  }
  const plans: BindingPlan[] = [];
  for (const binding of bindings) {
    const profile = byProfile.get(binding.profileId);
    if (!profile) continue;
    const offsetS = offsets.get(profile.id) ?? binding.startOffsetS;
    const endS = Math.min(scenario.durationS, offsetS + binding.durationS);
    plans.push({ profile, binding, offsetS, endS });
  }
  const times = new Set<number>([0, scenario.durationS]);
  if (scenario.thresholds.measurementWindowStartS != null) times.add(scenario.thresholds.measurementWindowStartS);
  if (scenario.thresholds.measurementWindowEndS != null) times.add(scenario.thresholds.measurementWindowEndS);
  for (const plan of plans) {
    times.add(plan.offsetS);
    times.add(plan.endS);
    for (const relative of transitionTimes(plan.profile)) {
      const time = plan.offsetS + relative;
      if (time >= 0 && time <= scenario.durationS) times.add(roundTime(time));
    }
  }
  return { plans, times: [...times].sort((a, b) => a - b), durationS: scenario.durationS, allProfiles: profiles };
}
function roundTime(value: number) { return Math.round(value * 1e12) / 1e12; }
function planCurrentAt(plan: BindingPlan, t: number, voltage: number | null): number | null {
  if (t < plan.offsetS || t > plan.endS) return 0;
  return profileCurrentAt(plan.profile, t - plan.offsetS, voltage);
}

function directLoadCurrentAt(graph: PowerGraph, timeline: ScenarioTimeline, railId: string, t: number, voltage: number | null, scenario: OperatingScenario | null): number | null {
  let total = 0;
  const boundProfileIds = new Set<string>();
  for (const load of graph.loads.filter(item => item.railId === railId)) {
    const attachedProfiles = timeline.allProfiles.filter(profile => profile.loadId === load.id || load.profileIds.includes(profile.id));
    const plans = timeline.plans.filter(plan => plan.profile.loadId === load.id || load.profileIds.includes(plan.profile.id));
    for (const plan of plans) boundProfileIds.add(plan.profile.id);
    for (const profile of attachedProfiles) boundProfileIds.add(profile.id);
    if (plans.length) {
      // 同一物理负载的多个 profile 是备选波形，不是并联负载；取较大瞬时值，不求和。
      const currents = plans.map(plan => planCurrentAt(plan, t, voltage));
      if (currents.some(value => value == null)) return null;
      total += Math.max(...currents as number[]);
    } else if (attachedProfiles.length > 0 && scenario) {
      // 场景未启用该负载配置（含仅通过 loadId 关联）：动态负载关闭，不用静态值替代。
      total += 0;
    } else if (load.currentA != null) total += load.currentA;
    else if (load.powerW != null && voltage != null && voltage > 0) total += load.powerW / voltage;
    else return null;
  }
  // 未绑定到具体物理负载的 profile 作为独立附加负载；只统计当前场景中启用的绑定。
  for (const plan of timeline.plans.filter(item => (item.binding.railId === railId || item.profile.railId === railId) && !boundProfileIds.has(item.profile.id) && !graph.loads.some(load => load.profileIds.includes(item.profile.id)))) {
    const value = planCurrentAt(plan, t, voltage);
    if (value == null) return null;
    total += value;
  }
  return total;
}

function railCurrentAt(graph: PowerGraph, scenario: OperatingScenario | null, timeline: ScenarioTimeline, railId: string, t: number, visiting = new Set<string>()): number | null {
  if (visiting.has(railId)) return null;
  visiting.add(railId);
  const rail = graph.rails.find(item => item.id === railId);
  if (!rail) return null;
  const effectiveVoltage = rail.kind === 'source' && scenario?.environment.inputVoltageV != null ? scenario.environment.inputVoltageV : rail.voltageTypicalV;
  const direct = directLoadCurrentAt(graph, timeline, railId, t, effectiveVoltage, scenario);
  if (direct == null) return null;
  let total = direct;
  for (const stage of graph.stages.filter(item => item.inputRailId === railId && item.outputRailId)) {
    const outputRail = graph.rails.find(item => item.id === stage.outputRailId);
    const outputCurrent = railCurrentAt(graph, scenario, timeline, stage.outputRailId!, t, visiting);
    if (outputCurrent == null) return null;
    const vin = effectiveVoltage, vout = outputRail?.voltageTypicalV ?? stage.model.voutTypicalV;
    if (vin == null || vout == null || vin <= 0) return null;
    if (stage.kind === 'buck') {
      if (stage.model.efficiency == null || stage.model.idleLossW == null) return null;
      total += (vout * outputCurrent / stage.model.efficiency + stage.model.idleLossW) / vin;
    } else if (stage.kind === 'ldo' || stage.kind === 'load_switch') {
      if (stage.model.quiescentCurrentA == null) return null;
      total += outputCurrent + stage.model.quiescentCurrentA;
    }
  }
  visiting.delete(railId);
  return total;
}

function calculateSteps(scenario: OperatingScenario, profiles: LoadProfile[], graph: PowerGraph, selected?: OperatingScenario['bindings']): Map<string, ScenarioRailStep> {
  const timeline = resolvePlans(scenario, profiles, selected);
  const result = new Map<string, ScenarioRailStep>();
  const rails = graph.rails.filter(rail => ['source', 'converted', 'load'].includes(rail.kind));
  for (const rail of rails) {
    const samples: { t: number; value: number }[] = [];
    let unknown = false;
    for (const time of timeline.times) {
      const value = railCurrentAt(graph, scenario, timeline, rail.id, time);
      if (value == null) { unknown = true; continue; }
      samples.push({ t: time, value });
      // 有限斜坡在事件之间变化，加入窗口中点才能捕捉完整幅度；不使用 event±1e-12。
      const index = timeline.times.indexOf(time);
      if (index + 1 < timeline.times.length) {
        const middle = (time + timeline.times[index + 1]) / 2;
        const midValue = railCurrentAt(graph, scenario, timeline, rail.id, middle);
        if (midValue == null) unknown = true; else samples.push({ t: middle, value: midValue });
      }
    }
    let max = 0, event = 0;
    if (samples.length) {
      const highest = samples.reduce((best, item) => item.value > best.value ? item : best, samples[0]);
      const lowest = samples.reduce((best, item) => item.value < best.value ? item : best, samples[0]);
      max = Math.max(0, highest.value - lowest.value);
      event = highest.t;
    }
    result.set(rail.id, {
      railId: rail.id, maxStepA: max, eventTimeS: event,
      windowStartS: scenario.thresholds.measurementWindowStartS, windowEndS: scenario.thresholds.measurementWindowEndS,
      profileIds: timeline.plans.map(plan => plan.profile.id), unknown,
    });
  }
  return result;
}

/** 计算整板各真实轨的动态电流范围：同刻多个分支按功率相加，不同电压不直接相加。 */
export function scenarioRailSteps(scenario: OperatingScenario, profiles: LoadProfile[], graph: PowerGraph): Map<string, ScenarioRailStep> {
  if (scenario.mode === 'independent') {
    const merged = new Map<string, ScenarioRailStep>();
    for (const binding of scenario.bindings.filter(item => item.enabled)) {
      const one = calculateSteps(scenario, profiles, graph, [binding]);
      for (const [railId, step] of one) {
        const previous = merged.get(railId);
        if (!previous || step.maxStepA > previous.maxStepA) merged.set(railId, step);
        else if (previous && step.unknown) previous.unknown = true;
      }
    }
    return merged;
  }
  return calculateSteps(scenario, profiles, graph);
}

/** 场景轨步骤已经包含共享上游的功率换算；这里不再对独立分支取 max。 */
export function upstreamStepForRail(_graph: PowerGraph, steps: Map<string, ScenarioRailStep>, railId: string, _visited = new Set<string>()): { stepA: number; unknown: boolean; reasons: string[] } {
  const step = steps.get(railId);
  if (!step) return { stepA: 0, unknown: true, reasons: [`缺少 ${railId} 的场景电流轨迹`] };
  return { stepA: step.maxStepA, unknown: step.unknown, reasons: step.unknown ? [`${railId} 存在未知电压/效率/静态电流，动态电流仅为已知下界`] : [] };
}

export function generateScenarios(profiles: LoadProfile[], now = isoNow()): OperatingScenario[] {
  if (!profiles.length) return [];
  const maxDuration = Math.max(...profiles.map(profileDurationS));
  const base = {
    environment: { ambientC: null, inputVoltageV: null, airflow: 'unknown' as const, testPointNote: '' },
    thresholds: { measurementBandwidthHz: null, measurementWindowStartS: null, measurementWindowEndS: null, measurementPoint: '' },
    source: 'generated' as const, createdAt: now, updatedAt: now,
  };
  const independent = OperatingScenarioSchema.parse({
    ...base, id: newId(), name: '独立负载工况', mode: 'independent',
    bindings: profiles.map(profile => ({ profileId: profile.id, railId: profile.railId, startOffsetS: 0, durationS: maxDuration, enabled: true })),
    triggers: [], durationS: maxDuration,
  });
  const simultaneous = OperatingScenarioSchema.parse({
    ...base, id: newId(), name: '同时启动/同时脉冲', mode: 'simultaneous',
    bindings: profiles.map(profile => ({ profileId: profile.id, railId: profile.railId, startOffsetS: 0, durationS: maxDuration, enabled: true })),
    triggers: [], durationS: maxDuration,
  });
  let offset = 0;
  const staggeredBindings = profiles.map((profile, index) => {
    const binding = { profileId: profile.id, railId: profile.railId, startOffsetS: offset, durationS: profileDurationS(profile), enabled: true };
    offset += Math.max(0.001, Math.min(profileDurationS(profile) / 4, 0.05));
    if (index === profiles.length - 1) offset = Math.max(offset, binding.startOffsetS + binding.durationS);
    return binding;
  });
  const staggeredDuration = Math.max(...staggeredBindings.map(binding => binding.startOffsetS + binding.durationS));
  const staggered = OperatingScenarioSchema.parse({
    ...base, id: newId(), name: '错峰上电/错峰脉冲', mode: 'staggered',
    bindings: staggeredBindings,
    triggers: staggeredBindings.slice(1).map((binding, index) => ({ profileId: binding.profileId, afterProfileId: staggeredBindings[index].profileId, delayS: binding.startOffsetS - staggeredBindings[index].startOffsetS })),
    durationS: staggeredDuration,
  });
  return [independent, simultaneous, staggered];
}

export function scenarioProfiles(scenario: OperatingScenario, profiles: LoadProfile[]): LoadProfile[] {
  return scenario.bindings.filter(binding => binding.enabled).map(binding => profiles.find(profile => profile.id === binding.profileId)).filter((profile): profile is LoadProfile => !!profile);
}

export function scenarioHashValue(scenario: OperatingScenario | null, profiles: LoadProfile[], thresholds: unknown): string {
  return hashValue({ scenario, profiles, thresholds });
}
