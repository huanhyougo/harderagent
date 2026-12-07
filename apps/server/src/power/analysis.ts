import {
  AnalysisResultSchema,
  type AnalysisDomain, type AnalysisResult, type ConversionStage, type Decoupling, type FrozenBaseline,
  type LoadProfile, type LoopMetric, type NodeDiagnosis, type OperatingScenario, type PartRecord, type PowerGraph,
  type Rail, type RailBudget, type SequenceGraph, type WaveformMetric,
} from '@harderagent/contracts';
import { hashValue, round } from './util.js';
import { profileCurrentAt, profileMaxCurrentA, scenarioRailSteps, upstreamStepForRail, validateScenario } from './scenario.js';
import { validatePowerGraph } from './graph.js';

export type AnalysisInput = {
  graph: PowerGraph;
  sequence: SequenceGraph;
  profiles: LoadProfile[];
  scenario: OperatingScenario | null;
  baseline: FrozenBaseline;
  engines?: AnalysisResult['engineRuns'];
  thresholdProfile?: 'strict' | 'typical';
};

type Demand = {
  knownPowerW: number | null;
  knownCurrentA: number | null;
  voltageV: number | null;
  hasUnknown: boolean;
  unknownCount: number;
  loadCount: number;
  lowerBound: boolean;
  notes: string[];
};

const dom = (status: AnalysisDomain['status'], summary: string, evidence: string[] = [], level: AnalysisDomain['level'] = 'analytical_estimate'): AnalysisDomain =>
  ({ status, summary, evidence, level });

function aggregate(statuses: AnalysisDomain['status'][]): AnalysisDomain['status'] {
  if (statuses.includes('fail')) return 'fail';
  if (statuses.includes('unknown')) return 'unknown';
  if (statuses.every(status => status === 'not_applicable')) return 'not_applicable';
  return 'pass';
}
function addNode(nodes: NodeDiagnosis[], node: { id: string; kind: NodeDiagnosis['kind']; refdes?: string | null; status: NodeDiagnosis['status']; metric: string; measuredOrEstimated?: number | null; limit?: number | null; unit?: string | null; evidence: string[]; estimate?: boolean }) {
  nodes.push({ id: node.id, kind: node.kind, refdes: node.refdes ?? null, status: node.status, metric: node.metric, measuredOrEstimated: node.measuredOrEstimated ?? null, limit: node.limit ?? null, unit: node.unit ?? null, evidence: node.evidence, estimate: node.estimate ?? true });
}

type CapSet = { count: number; c: number | null; esr: number | null; esl: number | null; unknown: boolean; evidence: string[] };
function capSet(caps: Decoupling[], railId: string): CapSet {
  const selected = caps.filter(cap => cap.railId === railId);
  let c = 0, esrAdmittance = 0, eslAdmittance = 0, unknown = false;
  const evidence: string[] = [];
  const esrValues = selected.map(cap => cap.esrOhm).filter((value): value is number => value != null);
  const eslValues = selected.map(cap => cap.eslH).filter((value): value is number => value != null);
  const heterogeneous = esrValues.length > 1 && Math.max(...esrValues) > Math.min(...esrValues) * 1.1
    || eslValues.length > 1 && Math.max(...eslValues) > Math.min(...eslValues) * 1.1;
  if (heterogeneous) {
    unknown = true;
    evidence.push('多颗不同 ESR/ESL 的电容被折叠为单个集总标量；这不是通用宽带 RLC 等效，边沿/纹波只能视为受限条件估计');
  }
  for (const cap of selected) {
    let factor = 1;
    for (const [name, pct] of [['容差', cap.tolerancePct], ['温度降额', cap.tempDeratingPct], ['直流偏压降额', cap.biasDeratingPct]] as const) {
      if (pct == null) { unknown = true; evidence.push(`${cap.refdes} 缺少${name}条件；有效容量只按标称乐观上界，不能支撑通过判定`); }
      else factor *= Math.max(0, 1 - pct / 100);
    }
    c += cap.nominalF * cap.quantity * factor;
    if (cap.esrOhm == null) { unknown = true; evidence.push(`${cap.refdes} 缺少 ESR`); }
    else esrAdmittance += cap.quantity / cap.esrOhm;
    if (cap.eslH == null) { unknown = true; evidence.push(`${cap.refdes} 缺少 ESL`); }
    else eslAdmittance += cap.quantity / cap.eslH;
    if (cap.returnRailId == null) { unknown = true; evidence.push(`${cap.refdes} 缺少真实回流轨`); }
  }
  return { count: selected.length, c: c > 0 ? c : null, esr: esrAdmittance > 0 ? 1 / esrAdmittance : null, esl: eslAdmittance > 0 ? 1 / eslAdmittance : null, unknown, evidence };
}

type Topology = {
  railById: Map<string, Rail>;
  stagesByInput: Map<string, ConversionStage[]>;
  directLoads: Map<string, { currentA: number; powerW: number; unknown: number; profiles: number; unknownRefs: string[] }>;
  railVoltage: Map<string, number | null>;
  loadCountByRail: Map<string, number>;
};

/** 源派生但未解析/未落入正式 graph 关系的连接器件；可能在任意轨上形成负载/源/调节器。 */
export function unresolvedInfluenceParts(graph: PowerGraph): PartRecord[] {
  const powerNets = new Set(graph.rails.filter(rail => ['source', 'converted', 'load'].includes(rail.kind)).map(rail => rail.net));
  return graph.parts.filter(part => {
    if (!part.pins.some(pin => pin.net)) return false;
    if (part.kind === 'unknown') return true;
    if (part.kind === 'load') return !graph.loads.some(load => load.partId === part.id);
    if (['buck', 'ldo', 'load_switch', 'external_source'].includes(part.kind)) return !graph.stages.some(stage => stage.partId === part.id);
    if (part.kind === 'capacitor') return part.pins.some(pin => pin.net != null && powerNets.has(pin.net)) && !graph.decoupling.some(cap => cap.partId === part.id);
    return false;
  });
}

function topology(graph: PowerGraph, profiles: LoadProfile[], scenario: OperatingScenario | null): Topology {
  const railById = new Map(graph.rails.map(rail => [rail.id, rail]));
  const stagesByInput = new Map<string, ConversionStage[]>();
  for (const stage of graph.stages) if (stage.inputRailId) stagesByInput.set(stage.inputRailId, [...(stagesByInput.get(stage.inputRailId) ?? []), stage]);
  const railVoltage = new Map<string, number | null>(), loadCountByRail = new Map<string, number>();
  for (const rail of graph.rails) railVoltage.set(rail.id, rail.voltageTypicalV);
  if (scenario?.environment.inputVoltageV != null) {
    for (const rail of graph.rails.filter(item => item.kind === 'source')) railVoltage.set(rail.id, scenario.environment.inputVoltageV);
  }
  for (const stage of graph.stages) if (stage.outputRailId && stage.model.voutTypicalV != null) {
    if (railVoltage.get(stage.outputRailId) == null) railVoltage.set(stage.outputRailId, stage.model.voutTypicalV);
  }
  const directLoads = new Map<string, { currentA: number; powerW: number; unknown: number; profiles: number; unknownRefs: string[] }>();
  const enabledProfiles = scenario ? new Set(scenario.bindings.filter(binding => binding.enabled).map(binding => binding.profileId)) : null;
  const accounted = new Set<string>();
  for (const load of graph.loads) {
    const entry = directLoads.get(load.railId) ?? { currentA: 0, powerW: 0, unknown: 0, profiles: 0, unknownRefs: [] };
    loadCountByRail.set(load.railId, (loadCountByRail.get(load.railId) ?? 0) + 1);
    const attached = profiles.filter(profile => load.profileIds.includes(profile.id) || profile.loadId === load.id);
    for (const profile of attached) accounted.add(profile.id);
    const activeProfiles = attached.filter(profile => !enabledProfiles || enabledProfiles.has(profile.id));
    if (activeProfiles.length) {
      // 同一物理负载的多个 profile 是备选工作波形；取该负载峰值，不把备选相加。
      entry.profiles += 1;
      const voltage = railVoltage.get(load.railId) ?? null;
      const values = activeProfiles.map(profile => profileMaxCurrentA(profile, voltage));
      if (values.some(value => value == null)) entry.unknown += 1;
      else entry.currentA += Math.max(...values as number[]);
    } else if (load.profileIds.length > 0 && enabledProfiles) {
      // 场景明确禁用该负载的动态配置：本场景关闭，不用静态值替代。
    } else if (load.currentA != null) entry.currentA += load.currentA;
    else if (load.powerW != null) entry.powerW += load.powerW;
    else entry.unknown += 1;
    directLoads.set(load.railId, entry);
  }
  const orphanProfiles = profiles.filter(profile => !accounted.has(profile.id) && (!enabledProfiles || enabledProfiles.has(profile.id)));
  for (const profile of orphanProfiles) {
    const entry = directLoads.get(profile.railId) ?? { currentA: 0, powerW: 0, unknown: 0, profiles: 0, unknownRefs: [] };
    const max = profileMaxCurrentA(profile, railVoltage.get(profile.railId) ?? null);
    if (max == null) entry.unknown += 1; else { entry.currentA += max; entry.profiles += 1; }
    directLoads.set(profile.railId, entry);
  }
  // 未解析源器件在权威 demand 构造阶段进入对应轨，才能向上游递归传播到所有祖先。
  for (const part of unresolvedInfluenceParts(graph)) {
    for (const rail of graph.rails.filter(item => item.kind !== 'ground' && part.pins.some(pin => pin.net === item.net))) {
      const entry = directLoads.get(rail.id) ?? { currentA: 0, powerW: 0, unknown: 0, profiles: 0, unknownRefs: [] };
      entry.unknown += 1;
      if (!entry.unknownRefs.includes(part.refdes)) entry.unknownRefs.push(part.refdes);
      directLoads.set(rail.id, entry);
    }
  }
  return { railById, stagesByInput, directLoads, railVoltage, loadCountByRail };
}

function demandForRail(topo: Topology, graph: PowerGraph, railId: string, visiting: Set<string>): Demand {
  const rail = topo.railById.get(railId);
  if (!rail) return { knownPowerW: null, knownCurrentA: null, voltageV: null, hasUnknown: true, unknownCount: 1, loadCount: 0, lowerBound: true, notes: ['电源轨不存在'] };
  if (visiting.has(railId)) return { knownPowerW: null, knownCurrentA: null, voltageV: topo.railVoltage.get(railId) ?? null, hasUnknown: true, unknownCount: 1, loadCount: 0, lowerBound: true, notes: [`检测到电源轨环路：${rail.name}`] };
  visiting.add(railId);
  const voltage = topo.railVoltage.get(railId) ?? null;
  const direct = topo.directLoads.get(railId);
  let knownPowerW = 0, knownCurrentA = 0, hasUnknown = false, unknownCount = 0, loadCount = topo.loadCountByRail.get(railId) ?? 0, lowerBound = false;
  const notes: string[] = [];
  if (direct) {
    if (direct.currentA > 0) {
      knownCurrentA += direct.currentA;
      if (voltage == null) { hasUnknown = true; notes.push(`${rail.name} 负载电流已知但电压未知，功率未知`); }
      else knownPowerW += voltage * direct.currentA;
    }
    if (direct.powerW > 0) {
      if (voltage == null) { hasUnknown = true; notes.push(`${rail.name} 负载功率已知但电压未知，不能换算电流`); }
      else { knownPowerW += direct.powerW; knownCurrentA += direct.powerW / voltage; }
    }
    if (direct.unknown > 0) { hasUnknown = true; unknownCount += direct.unknown; lowerBound = true; notes.push(`${rail.name} 含 ${direct.unknown} 个未知负载/配置，仅给出已知下界`); }
  }
  for (const downstream of topo.stagesByInput.get(railId) ?? []) {
    if (!downstream.outputRailId) { hasUnknown = true; unknownCount += 1; lowerBound = true; notes.push(`${downstream.refdes} 输出未知，上游预算不完整`); continue; }
    const out = demandForRail(topo, graph, downstream.outputRailId, visiting);
    hasUnknown ||= out.hasUnknown; unknownCount += out.unknownCount; lowerBound ||= out.lowerBound; loadCount += out.loadCount;
    const outRailV = topo.railVoltage.get(downstream.outputRailId) ?? null;
    if (downstream.kind === 'buck') {
      if (downstream.model.efficiency == null) { hasUnknown = true; lowerBound = true; notes.push(`${downstream.refdes} 效率未知；上游功率仅能取输出下界`); }
      if (downstream.model.idleLossW == null) { hasUnknown = true; lowerBound = true; notes.push(`${downstream.refdes} 空闲损耗未知，未把它当作 0 W`); }
      if (out.knownPowerW == null) { hasUnknown = true; notes.push(`${downstream.refdes} 输出功率未知`); continue; }
      knownPowerW += out.knownPowerW / (downstream.model.efficiency ?? 1) + (downstream.model.idleLossW ?? 0);
      if (voltage != null) knownCurrentA += (out.knownPowerW / (downstream.model.efficiency ?? 1) + (downstream.model.idleLossW ?? 0)) / voltage;
      else hasUnknown = true;
    } else if (downstream.kind === 'ldo') {
      const iq = downstream.model.quiescentCurrentA;
      if (iq == null) { hasUnknown = true; lowerBound = true; notes.push(`${downstream.refdes} 静态电流未知`); }
      if (out.knownCurrentA == null) {
        if (out.knownPowerW != null && outRailV != null && outRailV > 0) { /* 可由已知功率换算电流 */ }
        else { hasUnknown = true; notes.push(`${downstream.refdes} 输出电流未知`); continue; }
      }
      const loadCurrent = out.knownCurrentA ?? (out.knownPowerW! / outRailV!);
      if (voltage != null) { const inputCurrent = loadCurrent + (iq ?? 0); knownCurrentA += inputCurrent; knownPowerW += voltage * inputCurrent; }
      else { hasUnknown = true; notes.push(`${downstream.refdes} 输入电压未知，LDO 输入功率未知`); }
    } else if (downstream.kind === 'load_switch') {
      const iq = downstream.model.quiescentCurrentA;
      if (iq == null) { hasUnknown = true; lowerBound = true; notes.push(`${downstream.refdes} 静态电流未知`); }
      const loadCurrent = out.knownCurrentA ?? (out.knownPowerW != null && outRailV != null ? out.knownPowerW / outRailV : null);
      if (loadCurrent == null) { hasUnknown = true; notes.push(`${downstream.refdes} 输出电流未知`); continue; }
      if (voltage != null) { const inputCurrent = loadCurrent + (iq ?? 0); knownCurrentA += inputCurrent; knownPowerW += voltage * inputCurrent; }
      else { hasUnknown = true; }
    }
    notes.push(...out.notes);
  }
  if (loadCount === 0 && knownPowerW === 0 && knownCurrentA === 0) { hasUnknown = true; notes.push(`${rail.name} 没有已识别的负载，不能按空载通过`); }
  visiting.delete(railId);
  return { knownPowerW, knownCurrentA, voltageV: voltage, hasUnknown, unknownCount, loadCount, lowerBound, notes: [...new Set(notes)] };
}

function computeLoopMetrics(stage: ConversionStage): LoopMetric {
  if (!stage.loopResponse) return { stageId: stage.id, status: 'unknown', phaseMarginDeg: null, gainMarginDb: null, crossings: 0, phaseCrossings: 0, conservative: true, source: 'none', evidence: [`${stage.refdes} 未导入可适用的环路频响；不得由负载阶跃反推相位裕度`] };
  const loop = stage.loopResponse;
  const points = loop.points;
  if (!loop.conditions.trim()) return { stageId: stage.id, status: 'unknown', phaseMarginDeg: null, gainMarginDb: null, crossings: 0, phaseCrossings: 0, conservative: true, source: loop.source, evidence: ['环路频响缺少适用工况/工作点条件，不能判为适用'] };
  for (let i = 1; i < points.length; i++) if (Math.abs(points[i].phaseDeg - points[i - 1].phaseDeg) > 180) {
    return { stageId: stage.id, status: 'unknown', phaseMarginDeg: null, gainMarginDb: null, crossings: 0, phaseCrossings: 0, conservative: true, source: loop.source, evidence: [`频响在 ${points[i - 1].frequencyHz}–${points[i].frequencyHz} Hz 出现 >180° 相位跳变；未声明相位展开约定，拒绝计算虚假裕度`] };
  }
  const zeroCrossings: number[] = [], phaseCrossings: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if ((a.gainDb <= 0 && b.gainDb > 0) || (a.gainDb >= 0 && b.gainDb < 0)) {
      const t = Math.abs(a.gainDb) / Math.max(1e-12, Math.abs(a.gainDb) + Math.abs(b.gainDb));
      zeroCrossings.push(a.phaseDeg + t * (b.phaseDeg - a.phaseDeg));
    }
    if ((a.phaseDeg <= -180 && b.phaseDeg > -180) || (a.phaseDeg >= -180 && b.phaseDeg < -180)) {
      const t = Math.abs(a.phaseDeg + 180) / Math.max(1e-12, Math.abs(a.phaseDeg + 180) + Math.abs(b.phaseDeg + 180));
      phaseCrossings.push(a.gainDb + t * (b.gainDb - a.gainDb));
    }
  }
  const margins = zeroCrossings.map(phase => 180 + phase), gainMargins = phaseCrossings.map(gain => -gain);
  const phaseMargin = margins.length ? Math.min(...margins) : null, gainMargin = gainMargins.length ? Math.min(...gainMargins) : null;
  const pmLimit = stage.constraints.minPhaseMarginDeg, gmLimit = stage.constraints.minGainMarginDb;
  const unstable = margins.some(value => value <= 0);
  const evidence = [`环路数据来源：${loop.source}（${loop.reference}）`, `0 dB 穿越 ${zeroCrossings.length} 次，-180° 穿越 ${phaseCrossings.length} 次；多处穿越取最差值`];
  let status: LoopMetric['status'] = 'unknown';
  if (unstable) { status = 'unstable'; evidence.push(`存在非正相位裕度：${margins.map(value => `${round(value, 2)}°`).join(' / ')}`); }
  else if (phaseMargin == null) { status = 'unknown'; evidence.push('没有可用的 0 dB 穿越，不能定义相位裕度'); }
  else if (pmLimit == null && gmLimit == null) { status = 'unknown'; evidence.push('已导入频响但缺少相位/增益裕度限值'); }
  else {
    const pmFail = pmLimit != null && phaseMargin < pmLimit;
    const gmFail = gainMargin != null && gmLimit != null && gainMargin < gmLimit;
    const gmUnknown = gainMargin == null && gmLimit != null;
    status = pmFail || gmFail ? 'fail' : gmUnknown ? 'unknown' : 'pass';
    evidence.push(`最差相位裕度 ${round(phaseMargin, 2)}°${pmLimit == null ? '' : ` / 限值 ${pmLimit}°`}`, `最差增益裕度 ${gainMargin == null ? '未知' : `${round(gainMargin, 2)} dB`}${gmLimit == null ? '' : ` / 限值 ${gmLimit} dB`}`);
  }
  return { stageId: stage.id, status, phaseMarginDeg: phaseMargin == null ? null : round(phaseMargin, 4), gainMarginDb: gainMargin == null ? null : round(gainMargin, 4), crossings: zeroCrossings.length, phaseCrossings: phaseCrossings.length, conservative: true, source: loop.source, evidence };
}

function directSlewForRail(graph: PowerGraph, profiles: LoadProfile[], railId: string): { slew: number | null; unknown: boolean } {
  let slew = 0;
  for (const profile of profiles.filter(item => item.railId === railId)) {
    for (const pulse of profile.pulses) slew = Math.max(slew, pulse.slewAps);
    for (let i = 1; i < profile.samples.length; i++) {
      const a = profile.samples[i - 1], b = profile.samples[i];
      const currentA = a.currentA ?? null, currentB = b.currentA ?? null;
      if (currentA != null && currentB != null) slew = Math.max(slew, Math.abs(currentB - currentA) / Math.max(1e-15, b.timeS - a.timeS));
    }
  }
  const downstream = graph.stages.filter(stage => stage.inputRailId === railId && stage.outputRailId);
  for (const stage of downstream) {
    const nested = directSlewForRail(graph, profiles, stage.outputRailId!);
    if (nested.unknown) return { slew: null, unknown: true };
    slew = Math.max(slew, nested.slew ?? 0);
  }
  return { slew: slew > 0 ? slew : null, unknown: false };
}

function sequencePath(sequence: SequenceGraph, from: string, to: string): { min: number; max: number; unknown: boolean } | null {
  const byFrom = new Map<string, SequenceGraph['edges']>();
  for (const edge of sequence.edges) byFrom.set(edge.from, [...(byFrom.get(edge.from) ?? []), edge]);
  const seen = new Set<string>();
  const dfs = (node: string): { min: number; max: number; unknown: boolean }[] => {
    if (node === to) return [{ min: 0, max: 0, unknown: false }];
    if (seen.has(node)) return [];
    seen.add(node);
    const result: { min: number; max: number; unknown: boolean }[] = [];
    for (const edge of byFrom.get(node) ?? []) {
      for (const suffix of dfs(edge.to)) {
        result.push({
          min: (edge.minDelayMs ?? 0) + suffix.min,
          max: edge.maxDelayMs == null || suffix.max === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : edge.maxDelayMs + suffix.max,
          unknown: edge.minDelayMs == null || edge.maxDelayMs == null || suffix.unknown,
        });
      }
    }
    seen.delete(node);
    return result;
  };
  const paths = dfs(from);
  if (!paths.length) return null;
  return { min: Math.min(...paths.map(item => item.min)), max: Math.max(...paths.map(item => item.max)), unknown: paths.some(item => item.unknown) };
}

export function analyze(input: AnalysisInput): { result: AnalysisResult; scenarioHash: string; issues: string[] } {
  const { graph, sequence, profiles, scenario } = input;
  const topo = topology(graph, profiles, scenario);
  const nodes: NodeDiagnosis[] = [], waveformMetrics: WaveformMetric[] = [], loopMetrics: LoopMetric[] = [], railBudgets: RailBudget[] = [];
  const issues: string[] = [], blockingUnknowns: string[] = [];
  const domains = {
    power: [] as AnalysisDomain[], regulators: [] as AnalysisDomain[], inductors: [] as AnalysisDomain[],
    capacitors: [] as AnalysisDomain[], waveform: [] as AnalysisDomain[], sequence: [] as AnalysisDomain[],
    loop: [] as AnalysisDomain[], thermal: [] as AnalysisDomain[], startup: [] as AnalysisDomain[],
  };
  const topologyValidation = validatePowerGraph(graph, sequence);
  for (const issue of topologyValidation.issues) blockingUnknowns.push(issue.message);
  if (topologyValidation.powerCycles.length || topologyValidation.multiSource.length) domains.power.push(dom('fail', '电源拓扑存在不受支持的多源或反向流', topologyValidation.issues.map(issue => issue.message)));
  if (topologyValidation.sequenceCycles.length) domains.sequence.push(dom('fail', '上电序列存在环路', topologyValidation.sequenceCycles.map(cycle => cycle.join(' → '))));
  if (scenario) {
    const scenarioIssues = validateScenario(profiles[0], scenario, graph, profiles);
    if (scenarioIssues.length) { blockingUnknowns.push(...scenarioIssues); domains.waveform.push(dom('unknown', '场景绑定不完整', scenarioIssues)); }
  }
  const scenarioHash = hashValue({ scenario, profiles, thresholds: graph.stages.map(stage => stage.constraints) });
  const steps = scenario ? scenarioRailSteps(scenario, profiles, graph) : new Map();

  for (const rail of graph.rails.filter(item => ['source', 'converted', 'load'].includes(item.kind))) {
    const demand = demandForRail(topo, graph, rail.id, new Set());
    const limit = rail.currentMaxA;
    let status: RailBudget['status'] = 'unknown';
    if (limit == null) blockingUnknowns.push(`${rail.name} 缺少载流限值`);
    else if (demand.knownCurrentA != null && demand.knownCurrentA > limit + 1e-12) status = 'fail';
    else if (!demand.hasUnknown && demand.loadCount > 0 && demand.knownCurrentA != null) status = 'pass';
    if (demand.hasUnknown) blockingUnknowns.push(...demand.notes, `${rail.name} 含未知负载/损耗，不能判定整链通过`);
    const evidence = [`${rail.name} 电压 ${demand.voltageV == null ? '未知' : `${round(demand.voltageV, 6)} V`}`, `已知电流 ${demand.knownCurrentA == null ? '未知' : `${round(demand.knownCurrentA, 6)} A`}`, `已知功率 ${demand.knownPowerW == null ? '未知' : `${round(demand.knownPowerW, 6)} W`}`, demand.lowerBound ? '仅已知下界；未知负载仍可能使容量不足' : '负载与已建模损耗均来自已确认数据', ...demand.notes];
    railBudgets.push({ railId: rail.id, name: rail.name, kind: rail.kind, voltageV: demand.voltageV, knownCurrentA: demand.knownCurrentA == null ? null : round(demand.knownCurrentA, 9), knownPowerW: demand.knownPowerW == null ? null : round(demand.knownPowerW, 9), unknownLoads: demand.unknownCount, inputCurrentA: demand.knownCurrentA == null ? null : round(demand.knownCurrentA, 9), limitA: limit, status, lowerBoundOnly: demand.lowerBound || demand.hasUnknown, evidence });
    addNode(nodes, { id: `budget:${rail.id}`, kind: 'rail', status, metric: '电源轨负载电流/功率预算', measuredOrEstimated: demand.knownCurrentA, limit, unit: 'A', evidence });
    domains.power.push(dom(status, `${rail.name} 预算${status === 'pass' ? '满足' : status === 'fail' ? '超出' : '未知'}`, evidence));
  }

  // 源派生但类型未解析的连接器件不能从预算中消失。它们可能是负载、稳压器或源；
  // 保守地将其连接的电源轨标为未知下界，并保留 refdes/源对象证据。
  const unresolvedInfluences = unresolvedInfluenceParts(graph);
  for (const part of unresolvedInfluences) {
    const touched = graph.rails.filter(rail => rail.kind !== 'ground' && part.pins.some(pin => pin.net === rail.net));
    if (!touched.length) continue;
    const touchedNames = touched.map(rail => rail.name).join('、');
    const evidence = [
      `${part.refdes}（源对象 ${part.hostIds.rawPrimitiveId ?? part.id}）类型未解析/未落入正式图关系，但有已连接引脚：${touchedNames}`,
      '它可能是负载、稳压器或外部源，不能当作 0 A 或无关对象；权威 demand 已将其计入所有上游预算，完整预算只能给出已知下界',
    ];
    addNode(nodes, { id: `source-unknown:${part.id}`, kind: 'rail', refdes: part.refdes, status: 'unknown', metric: '未识别但已连接的源器件可能影响供电', evidence });
    domains.power.push(dom('unknown', `${part.refdes} 未识别连接器件保留为未知电气影响`, evidence));
    blockingUnknowns.push(...evidence);
  }

  for (const stage of graph.stages.filter(item => item.kind !== 'external_input')) {
    const evidence: string[] = [];
    let status: AnalysisDomain['status'] = 'pass';
    const inV = stage.inputRailId ? topo.railVoltage.get(stage.inputRailId) ?? null : null;
    const outDemand = stage.outputRailId ? demandForRail(topo, graph, stage.outputRailId, new Set()) : null;
    if (stage.inputRailId == null) { status = 'unknown'; evidence.push('输入电源轨未确定'); }
    if (inV == null) { status = 'unknown'; evidence.push('输入实际电压未知；不用 vinMin 冒充工作点'); }
    if (inV != null && stage.model.vinMinV != null && inV < stage.model.vinMinV) { status = 'fail'; evidence.push(`输入 ${round(inV, 4)} V 低于数据表最小 ${stage.model.vinMinV} V`); }
    if (inV != null && stage.model.vinMaxV != null && inV > stage.model.vinMaxV) { status = 'fail'; evidence.push(`输入 ${round(inV, 4)} V 高于数据表最大 ${stage.model.vinMaxV} V`); }
    if (inV != null && stage.model.uvloV != null && inV < stage.model.uvloV) { status = 'fail'; evidence.push(`输入 ${round(inV, 4)} V 低于 UVLO ${stage.model.uvloV} V`); }
    if (stage.kind === 'ldo') {
      if (stage.model.dropoutV == null || stage.model.voutTypicalV == null) { status = status === 'fail' ? status : 'unknown'; evidence.push('缺少 LDO dropout 或目标输出电压'); }
      else if (inV != null && inV - stage.model.voutTypicalV < stage.model.dropoutV) { status = 'fail'; evidence.push(`LDO 压差 ${round(inV - stage.model.voutTypicalV, 4)} V 小于 dropout ${stage.model.dropoutV} V`); }
    }
    if (stage.model.vinMinV == null || stage.model.vinMaxV == null || stage.model.ioutMaxA == null || stage.model.voutTypicalV == null) { status = status === 'fail' ? status : 'unknown'; evidence.push('缺少输入范围、额定输出电流或目标输出电压'); }
    if (outDemand?.knownCurrentA != null && stage.model.ioutMaxA != null && outDemand.knownCurrentA > stage.model.ioutMaxA + 1e-12) { status = 'fail'; evidence.push(`输出已知下界 ${round(outDemand.knownCurrentA, 6)} A 超过额定 ${stage.model.ioutMaxA} A`); }
    if (outDemand?.hasUnknown) { status = status === 'fail' ? status : 'unknown'; evidence.push('输出含未知负载，不能判定稳压器余量通过'); }
    if (stage.constraints.voutMinV != null && stage.model.voutTypicalV != null && stage.model.voutTypicalV < stage.constraints.voutMinV) { status = 'fail'; evidence.push('目标输出电压低于约束下限'); }
    if (stage.constraints.voutMaxV != null && stage.model.voutTypicalV != null && stage.model.voutTypicalV > stage.constraints.voutMaxV) { status = 'fail'; evidence.push('目标输出电压高于约束上限'); }
    addNode(nodes, { id: `regulator:${stage.id}`, kind: 'stage', refdes: stage.refdes, status, metric: '稳压器输入/UVLO/dropout/电流约束', measuredOrEstimated: inV, limit: stage.model.vinMinV, unit: 'V', evidence });
    domains.regulators.push(dom(status, `${stage.refdes} 稳压器约束${status === 'fail' ? '失败' : status === 'unknown' ? '未知' : '满足'}`, evidence));
    if (status === 'unknown') blockingUnknowns.push(...evidence);
  }

  for (const stage of graph.stages.filter(item => item.kind === 'buck')) {
    const inductor = graph.parts.find(part => part.id === stage.inductorPartId);
    if (!inductor) { domains.inductors.push(dom('unknown', `${stage.refdes} 输出电感未确定`, ['真实连接未找到唯一定感'])); blockingUnknowns.push(`${stage.refdes} 电感未知`); continue; }
    const evidence = [`电感 ${inductor.refdes}，型号 ${inductor.mpn ?? '未知'}，来源 ${inductor.model.modelSource}`, inductor.model.conditions || '缺少制造条件'];
    const inV = stage.inputRailId ? topo.railVoltage.get(stage.inputRailId) ?? null : null, outV = stage.model.voutTypicalV;
    const outDemand = stage.outputRailId ? demandForRail(topo, graph, stage.outputRailId, new Set()) : null;
    const iout = outDemand?.knownCurrentA ?? null;
    const L = inductor.model.inductanceH, fsw = stage.model.switchingFrequencyHz;
    if (inV == null || outV == null || iout == null || L == null || fsw == null) {
      const missing = [inV == null ? '输入电压' : '', outV == null ? '输出电压' : '', iout == null ? '输出电流' : '', L == null ? '电感量' : '', fsw == null ? '开关频率' : ''].filter(Boolean);
      domains.inductors.push(dom('unknown', `${inductor.refdes} 纹波/Ipeak 无法计算`, [...evidence, `缺少：${missing.join('、')}`]));
      blockingUnknowns.push(`${inductor.refdes} 电感峰值/RMS 未知`);
      if (inV != null && outV != null && iout != null && L != null && fsw != null) { /* unreachable */ }
      continue;
    }
    if (inV <= outV) { domains.inductors.push(dom('unknown', `${stage.refdes} 输入不高于输出，非降压工作点`)); blockingUnknowns.push(`${stage.refdes} 不在 Buck 工作区`); continue; }
    const delta = (inV - outV) * outV / (inV * fsw * L);
    const ipeak = iout + delta / 2;
    const irms = Math.sqrt(iout * iout + delta * delta / 12);
    const sat = inductor.model.saturationCurrentA, rmsLimit = inductor.model.rmsCurrentA;
    const conditionKnown = !!inductor.model.conditions.trim();
    const peakStatus = sat == null || !conditionKnown ? 'unknown' : ipeak > sat ? 'fail' : outDemand?.hasUnknown ? 'unknown' : 'pass';
    const rmsStatus = rmsLimit == null || !conditionKnown ? 'unknown' : irms > rmsLimit ? 'fail' : outDemand?.hasUnknown ? 'unknown' : 'pass';
    const peakEvidence = [...evidence, `ΔIL=${round(delta, 6)} A；Ipeak=${round(ipeak, 6)} A；Isat=${sat == null ? '缺少' : `${sat} A`}`, !conditionKnown ? '缺少额定值的制造条件，不能视为已验证' : ''].filter(Boolean);
    const rmsEvidence = [...evidence, `Irms(计算)=${round(irms, 6)} A；Irms(额定)=${rmsLimit == null ? '缺少' : `${rmsLimit} A`}；饱和与热额定分项判定`];
    addNode(nodes, { id: `inductor-peak:${inductor.id}`, kind: 'inductor', refdes: inductor.refdes, status: peakStatus, metric: '电感峰值电流 vs 饱和电流', measuredOrEstimated: round(ipeak, 9), limit: sat, unit: 'A', evidence: peakEvidence });
    addNode(nodes, { id: `inductor-rms:${inductor.id}`, kind: 'inductor', refdes: inductor.refdes, status: rmsStatus, metric: '电感 RMS 电流 vs 热额定', measuredOrEstimated: round(irms, 9), limit: rmsLimit, unit: 'A', evidence: rmsEvidence });
    domains.inductors.push(dom(aggregate([peakStatus, rmsStatus]), `${inductor.refdes} 饱和峰值 ${peakStatus}，RMS 热额定 ${rmsStatus}`, [...peakEvidence, ...rmsEvidence]));
    if (peakStatus === 'unknown' || rmsStatus === 'unknown') blockingUnknowns.push(`${inductor.refdes} 缺少 Isat/Irms、制造条件或输出负载未知`);
    if (outDemand?.hasUnknown) blockingUnknowns.push(`${inductor.refdes} 输出负载含未知项；即使峰值在下界以内也不能判定通过`);
  }

  for (const rail of graph.rails.filter(item => ['source', 'converted', 'load'].includes(item.kind))) {
    const caps = graph.decoupling.filter(cap => cap.railId === rail.id);
    if (!caps.length) {
      domains.capacitors.push(dom('unknown', `${rail.name} 没有可确认的电源对回流去耦`, ['未找到唯一电源网络与真实回流网络的并联电容，不能假定容量充足']));
      blockingUnknowns.push(`${rail.name} 去耦数据缺失`);
      continue;
    }
    const set = capSet(caps, rail.id);
    const evidence = [...set.evidence, `有效容量 ${set.c == null ? '未知' : `${round(set.c * 1e6, 6)} µF`}`, `并联 ESR ${set.esr == null ? '未知' : `${round(set.esr * 1000, 6)} mΩ`}`];
    let status: AnalysisDomain['status'] = set.unknown ? 'unknown' : 'pass';
    if (rail.voltageMaxV == null) { status = 'unknown'; evidence.push(`${rail.name} 缺少最大工作电压，不能核对电容耐压`); }
    for (const cap of caps) {
      if (rail.voltageMaxV != null && cap.ratedVoltageV != null && cap.ratedVoltageV < rail.voltageMaxV) { status = 'fail'; evidence.push(`${cap.refdes} 额定 ${cap.ratedVoltageV} V 低于轨最大 ${rail.voltageMaxV} V`); }
      if (cap.ratedVoltageV == null) { status = status === 'fail' ? status : 'unknown'; evidence.push(`${cap.refdes} 缺少额定电压`); }
    }
    domains.capacitors.push(dom(status, `${rail.name} 去耦有效容量${status === 'pass' ? '已计算' : status === 'fail' ? '额定不足' : '数据不完整'}`, evidence));
    if (set.unknown) blockingUnknowns.push(`${rail.name} 有效容量缺少容差/偏压/温度/ESR/ESL 条件`);
  }

  for (const stage of graph.stages.filter(item => item.kind !== 'external_input' && item.outputRailId)) {
    const rail = topo.railById.get(stage.outputRailId!)!;
    const set = capSet(graph.decoupling.filter(cap => cap.railId === stage.outputRailId), stage.outputRailId!);
    const upstreamStep = upstreamStepForRail(graph, steps, stage.outputRailId!, new Set());
    const step = upstreamStep.stepA;
    const windowStart = scenario?.thresholds.measurementWindowStartS ?? null, windowEnd = scenario?.thresholds.measurementWindowEndS ?? null;
    const bandwidth = scenario?.thresholds.measurementBandwidthHz ?? null, point = scenario?.thresholds.measurementPoint || stage.refdes;
    const path = graph.supplyPaths.find(item => item.fromRailId === stage.inputRailId && item.toRailId === stage.outputRailId);
    const responseTime = stage.model.controllerResponseTimeS;
    const responseSource = stage.model.controllerResponseSource;
    const slewInfo = directSlewForRail(graph, profiles, stage.outputRailId!);
    const pathKnown = path?.resistanceOhm != null && path?.inductanceH != null;
    const baseEvidence = [`${rail.name} 阶跃 ${round(step, 6)} A；测量点 ${point}；窗口 ${windowStart ?? '未定义'}–${windowEnd ?? '未定义'} s；带宽 ${bandwidth == null ? '未知' : `${bandwidth} Hz`}`, '解析条件估计：ΔI·(ESR+Rpath)+ΔI·t_response/Ceff+(ESL+Lpath)·di/dt；不是 SPICE/实测波形'];
    if (stage.constraints.droopMaxV != null) {
      let estimate: number | null = null;
      const evidence = [...baseEvidence];
      if (step <= 0) evidence.push('场景没有该轨的有效跃迁');
      else if (!pathKnown) evidence.push('缺少明确供电路径 R/L；未知路径不能当作 0 Ω/0 H');
      else if (responseTime == null || responseSource === 'unknown') evidence.push('缺少有来源的控制器响应时间；不按测量窗口比例臆造');
      else if (set.c == null || set.esr == null || set.esl == null) evidence.push('有效容量/ESR/ESL 不完整');
      else if (slewInfo.slew == null) evidence.push('缺少有限斜率或采样斜率，ESL 项未知');
      else {
        const pathR = path!.resistanceOhm!, pathL = path!.inductanceH!;
        estimate = step * (set.esr + pathR) + step * responseTime / set.c + (set.esl + pathL) * slewInfo.slew;
        evidence.push(`响应时间 ${responseTime} s（${responseSource}），等效斜率 ${round(slewInfo.slew, 6)} A/s`);
      }
      const status = estimate == null ? 'unknown' : estimate > stage.constraints.droopMaxV ? 'fail' : 'unknown';
      if (estimate != null && status === 'unknown') evidence.push('估计值低于限值，但没有测量/经验证的瞬态模型，不能判为通过');
      waveformMetrics.push({ railId: rail.id, metric: 'droop', value: estimate == null ? null : round(estimate, 9), unit: 'V', limit: stage.constraints.droopMaxV, status, kind: 'analytical_bound', windowStartS: windowStart, windowEndS: windowEnd, bandwidthHz: bandwidth, point, evidence });
      addNode(nodes, { id: `droop:${stage.id}`, kind: 'waveform', refdes: stage.refdes, status, metric: '负载阶跃电压跌落条件估计', measuredOrEstimated: estimate == null ? null : round(estimate, 9), limit: stage.constraints.droopMaxV, unit: 'V', evidence });
      domains.waveform.push(dom(status, `${stage.refdes} 跌落${status === 'fail' ? '条件超限' : status === 'unknown' ? '未验证' : '通过'}`, evidence));
      if (status === 'unknown') blockingUnknowns.push(`${stage.refdes} 跌落缺少路径/响应/电容条件或没有测量证据`);
    }
    const inductor = graph.parts.find(part => part.id === stage.inductorPartId);
    if (stage.kind === 'buck' && inductor?.model.inductanceH && stage.model.switchingFrequencyHz) {
      const inV = stage.inputRailId ? topo.railVoltage.get(stage.inputRailId) : null, outV = stage.model.voutTypicalV;
      if (inV && outV && inV > outV) {
        const delta = (inV - outV) * outV / (inV * stage.model.switchingFrequencyHz * inductor.model.inductanceH);
        if (stage.constraints.rippleMaxV != null) {
          const ripple = set.esr != null && set.c != null ? delta * set.esr + delta / (8 * stage.model.switchingFrequencyHz * set.c) : null;
          const status = ripple == null ? 'unknown' : ripple > stage.constraints.rippleMaxV ? 'fail' : 'unknown';
          const evidence = [`ΔIL=${round(delta, 6)} A；解析纹波 = ΔIL·ESR + ΔIL/(8·fsw·Ceff)；窗口 ${windowStart ?? '未定义'}–${windowEnd ?? '未定义'} s`, '解析估计，不是瞬态波形；低于限值不自动标成通过'];
          waveformMetrics.push({ railId: rail.id, metric: 'ripple', value: ripple == null ? null : round(ripple, 9), unit: 'V', limit: stage.constraints.rippleMaxV, status, kind: 'analytical_bound', windowStartS: windowStart, windowEndS: windowEnd, bandwidthHz: bandwidth, point, evidence });
          addNode(nodes, { id: `ripple:${stage.id}`, kind: 'waveform', refdes: stage.refdes, status, metric: '输出纹波解析估计', measuredOrEstimated: ripple == null ? null : round(ripple, 9), limit: stage.constraints.rippleMaxV, unit: 'V', evidence });
          domains.waveform.push(dom(status, `${stage.refdes} 纹波${status === 'fail' ? '条件超限' : '未验证'}`, evidence));
        }
      }
    }
    if (stage.constraints.overshootMaxV != null) {
      const inL = inductor?.model.inductanceH;
      let overshoot: number | null = null;
      if (set.c != null && set.esr != null && set.esl != null && step > 0 && inL != null && responseTime != null && responseSource !== 'unknown') overshoot = step * Math.sqrt((inL + set.esl) / set.c) + step * set.esr;
      const status = overshoot == null ? 'unknown' : overshoot > stage.constraints.overshootMaxV ? 'fail' : 'unknown';
      const evidence = ['卸载过冲条件估计：ΔI·sqrt((L+ESL)/Ceff)+ΔI·ESR；不是瞬态求解结果', `场景总时长 ${scenario?.durationS ?? '—'} s`];
      waveformMetrics.push({ railId: rail.id, metric: 'overshoot', value: overshoot == null ? null : round(overshoot, 9), unit: 'V', limit: stage.constraints.overshootMaxV, status, kind: 'analytical_bound', windowStartS: windowStart, windowEndS: windowEnd, bandwidthHz: bandwidth, point, evidence });
      addNode(nodes, { id: `overshoot:${stage.id}`, kind: 'waveform', refdes: stage.refdes, status, metric: '卸载过冲条件估计', measuredOrEstimated: overshoot == null ? null : round(overshoot, 9), limit: stage.constraints.overshootMaxV, unit: 'V', evidence });
      domains.waveform.push(dom(status, `${stage.refdes} 过冲${status === 'fail' ? '条件超限' : '未验证'}`, evidence));
    }
    if (stage.constraints.recoveryMaxMs != null) {
      const evidence = ['闭环恢复时间需要闭环瞬态模型或测量；未用 3·(ESR+R)·C 之类的开环时间常数冒充恢复时间'];
      waveformMetrics.push({ railId: rail.id, metric: 'recovery', value: null, unit: 'ms', limit: stage.constraints.recoveryMaxMs, status: 'unknown', kind: 'analytical_bound', windowStartS: windowStart, windowEndS: windowEnd, bandwidthHz: bandwidth, point, evidence });
      domains.waveform.push(dom('unknown', `${stage.refdes} 恢复时间未验证`, evidence));
      blockingUnknowns.push(`${stage.refdes} 缺少闭环恢复模型或实测波形`);
    }
  }

  for (const stage of graph.stages.filter(item => item.kind !== 'external_input')) {
    const metric = computeLoopMetrics(stage);
    loopMetrics.push(metric);
    const nodeStatus = metric.status === 'unstable' ? 'fail' : metric.status;
    addNode(nodes, { id: `loop:${stage.id}`, kind: 'loop', refdes: stage.refdes, status: nodeStatus, metric: metric.phaseMarginDeg == null ? '环路频响裕度（无穿越）' : '最差相位裕度', measuredOrEstimated: metric.phaseMarginDeg, limit: stage.constraints.minPhaseMarginDeg, unit: '°', evidence: metric.evidence });
    domains.loop.push(dom(nodeStatus, `${stage.refdes} 环路${metric.status === 'unstable' ? '不稳定' : metric.status === 'pass' ? '满足导入频响判定' : metric.status === 'fail' ? '裕度不足' : '无法验证'}`, metric.evidence));
    if (nodeStatus === 'unknown' || nodeStatus === 'fail') blockingUnknowns.push(`${stage.refdes} 环路裕度未通过或无法验证`);
  }

  for (const stage of graph.stages.filter(item => item.kind !== 'external_input')) {
    const evidence: string[] = [];
    let loss: number | null = stage.model.powerLossW;
    const inV = stage.inputRailId ? topo.railVoltage.get(stage.inputRailId) ?? null : null;
    const outV = stage.model.voutTypicalV;
    const out = stage.outputRailId ? demandForRail(topo, graph, stage.outputRailId, new Set()) : null;
    const iout = out?.knownCurrentA ?? null;
    if (loss == null && stage.kind === 'ldo') {
      if (inV != null && outV != null && iout != null && stage.model.quiescentCurrentA != null) loss = (inV - outV) * iout + inV * stage.model.quiescentCurrentA;
      else evidence.push('LDO 热损耗无法用 (Vin−Vout)·Iout+Vin·Iq 计算：缺少电压、电流或 Iq');
    } else if (loss == null && stage.kind === 'buck') {
      if (inV != null && outV != null && iout != null && stage.model.efficiency != null && stage.model.idleLossW != null) {
        const pin = outV * iout / stage.model.efficiency + stage.model.idleLossW;
        loss = pin - outV * iout;
      } else evidence.push('Buck 热损耗需要 Vin/Vout/Iout/效率/空闲损耗；不把未知当零');
    } else if (loss == null && stage.kind === 'load_switch') evidence.push('负载开关热损耗缺少 RDS(on) 或明确功率损耗模型');
    const ambient = scenario?.environment.ambientC ?? null;
    let tj: number | null = null;
    if (loss != null && stage.model.thetaJaCPerW != null && ambient != null) tj = ambient + loss * stage.model.thetaJaCPerW;
    const limit = stage.constraints.maxJunctionC ?? stage.model.tjMaxC;
    let status: AnalysisDomain['status'] = 'unknown';
    if (tj != null && limit != null && tj > limit) status = 'fail';
    evidence.push(`Ta=${ambient == null ? '未知' : `${ambient} °C`}，Ploss=${loss == null ? '未知' : `${round(loss, 6)} W`}，thetaJA=${stage.model.thetaJaCPerW == null ? '缺少' : `${stage.model.thetaJaCPerW} °C/W`}`, 'thetaJA 条件性结温；没有板级热模型/实测时不判为通过');
    addNode(nodes, { id: `thermal:${stage.id}`, kind: 'thermal', refdes: stage.refdes, status, metric: '条件性结温估计', measuredOrEstimated: tj == null ? null : round(tj, 4), limit, unit: '°C', evidence });
    domains.thermal.push(dom(status, `${stage.refdes} 结温${status === 'fail' ? '条件性超限' : '未验证'}`, evidence));
    blockingUnknowns.push(`${stage.refdes} 热模型为条件性 thetaJA 估计${status === 'fail' ? '且已超限' : '，不是板级通过'}`);
  }

  for (const stage of graph.stages.filter(item => item.kind !== 'external_input' && item.outputRailId)) {
    const set = capSet(graph.decoupling.filter(cap => cap.railId === stage.outputRailId), stage.outputRailId!);
    const inV = stage.inputRailId ? topo.railVoltage.get(stage.inputRailId) : null, outV = stage.model.voutTypicalV;
    const load = stage.outputRailId ? demandForRail(topo, graph, stage.outputRailId, new Set()).knownCurrentA : null;
    const path = graph.supplyPaths.find(item => item.toRailId === stage.outputRailId);
    let inrush: number | null = null;
    const evidence = [`启动电流在输入节点判定；输出电容器有效容量 ${set.c == null ? '未知' : `${round(set.c * 1e6, 3)} µF`}`, '增大输出电容会同时增加上游浪涌；不是仪器实测'];
    if (set.c != null && inV != null && outV != null && stage.model.softStartMs != null && stage.model.softStartMs > 0 && load != null) {
      const outputChargeCurrent = set.c * outV / (stage.model.softStartMs / 1000) + load;
      if (stage.kind === 'buck') {
        if (stage.model.efficiency == null) evidence.push('Buck 效率未知，输入浪涌未知');
        else inrush = (outV * outputChargeCurrent / stage.model.efficiency + (stage.model.idleLossW ?? 0)) / inV;
      } else if (stage.kind === 'ldo') {
        if (stage.model.quiescentCurrentA == null) evidence.push('LDO Iq 未知，输入浪涌下界未含静态电流');
        else inrush = outputChargeCurrent + stage.model.quiescentCurrentA;
      } else if (stage.kind === 'load_switch') {
        if (stage.model.quiescentCurrentA == null) evidence.push('负载开关 Iq 未知');
        else inrush = outputChargeCurrent + stage.model.quiescentCurrentA;
      }
    } else evidence.push('缺少有效容量、输入/输出电压、软启动时间或负载');
    let status: AnalysisDomain['status'] = 'unknown';
    if (inrush != null && stage.constraints.maxInrushA != null && inrush > stage.constraints.maxInrushA) status = 'fail';
    if (inrush != null && stage.constraints.maxInputCurrentA != null && inrush > stage.constraints.maxInputCurrentA) status = 'fail';
    if (stage.constraints.maxStartupMs != null && stage.model.softStartMs != null && stage.model.softStartMs > stage.constraints.maxStartupMs) status = 'fail';
    addNode(nodes, { id: `inrush:${stage.id}`, kind: 'waveform', refdes: stage.refdes, status, metric: '输入节点启动浪涌条件估计', measuredOrEstimated: inrush == null ? null : round(inrush, 9), limit: stage.constraints.maxInrushA ?? stage.constraints.maxInputCurrentA, unit: 'A', evidence });
    domains.startup.push(dom(status, `${stage.refdes} 启动浪涌${status === 'fail' ? '条件超限' : '未验证'}`, evidence));
    if (status !== 'fail') blockingUnknowns.push(`${stage.refdes} 启动浪涌没有已验证模型/测量`);
  }

  // 上电序列：引用、环路、PGOOD/EN 实际连接、传递延时和最大延时。
  const sequenceNodes = new Map(sequence.nodes.map(node => [node.id, node]));
  const seqStatuses: AnalysisDomain['status'][] = [];
  for (const node of sequence.nodes) if (node.stageId && !graph.stages.some(stage => stage.id === node.stageId)) { seqStatuses.push('fail'); blockingUnknowns.push(`序列节点 ${node.label} 引用了不存在的级`); }
  for (const edge of sequence.edges) {
    if (!sequenceNodes.has(edge.from) || !sequenceNodes.has(edge.to)) { seqStatuses.push('fail'); blockingUnknowns.push(`序列边 ${edge.id} 引用缺失：${edge.from} → ${edge.to}`); }
    if (edge.minDelayMs != null && edge.maxDelayMs != null && edge.minDelayMs > edge.maxDelayMs) { seqStatuses.push('fail'); blockingUnknowns.push(`序列边 ${edge.id} 的最小延时大于最大延时`); }
  }
  for (const cycle of topologyValidation.sequenceCycles) { seqStatuses.push('fail'); blockingUnknowns.push(`上电序列存在不可能环路：${cycle.map(id => sequenceNodes.get(id)?.label ?? id).join(' → ')}`); }
  for (const rule of sequence.requirements) {
    const up = sequenceNodes.get(rule.upstreamNodeId), down = sequenceNodes.get(rule.downstreamNodeId);
    if (!up || !down) { seqStatuses.push('fail'); blockingUnknowns.push(`序列要求引用不存在节点 ${rule.id}`); continue; }
    if (sequence.edges.some(edge => edge.from === rule.downstreamNodeId && edge.to === rule.upstreamNodeId && edge.kind !== 'feedback')) { seqStatuses.push('fail'); blockingUnknowns.push(`时序反向：${down.label} 被要求晚于 ${up.label}，但存在反向依赖`); continue; }
    const path = sequencePath(sequence, rule.upstreamNodeId, rule.downstreamNodeId);
    if (!path) { seqStatuses.push('unknown'); blockingUnknowns.push(`缺少 ${up.label} → ${down.label} 的时序路径`); continue; }
    const pathMin = path.min, pathMax = path.max;
    if (rule.minDelayMs != null && pathMax < rule.minDelayMs) { seqStatuses.push('fail'); blockingUnknowns.push(`时序冲突：${up.label}→${down.label} 实际最晚 ${pathMax} ms，小于要求 ${rule.minDelayMs} ms`); }
    else if (rule.maxDelayMs != null && pathMin > rule.maxDelayMs) { seqStatuses.push('fail'); blockingUnknowns.push(`时序冲突：${up.label}→${down.label} 实际最早 ${pathMin} ms，大于允许 ${rule.maxDelayMs} ms`); }
    else if (!Number.isFinite(pathMax) || path.unknown) { seqStatuses.push('unknown'); blockingUnknowns.push(`时序延时区间未知：${up.label}→${down.label}`); }
    else seqStatuses.push('pass');
  }
  for (const upstream of graph.stages) {
    if (!upstream.pinNets.pgood) continue;
    for (const downstream of graph.stages) {
      if (downstream.id === upstream.id || downstream.pinNets.en !== upstream.pinNets.pgood) continue;
      const up = sequence.nodes.find(node => node.stageId === upstream.id && node.pin === 'pgood');
      const down = sequence.nodes.find(node => node.stageId === downstream.id && node.pin === 'en');
      if (up && down && !sequence.edges.some(edge => edge.from === up.id && edge.to === down.id)) {
        seqStatuses.push('unknown');
        blockingUnknowns.push(`真实网络 ${upstream.pinNets.pgood} 连接 ${upstream.refdes}.PGOOD 与 ${downstream.refdes}.EN，但缺少阈值和延时证据`);
      }
    }
  }
  if (!sequence.requirements.length && !sequence.edges.length) { seqStatuses.push('unknown'); blockingUnknowns.push('未提供 EN/PGOOD 阈值与延时；上电序列未验证'); }
  const seqStatus = aggregate(seqStatuses.length ? seqStatuses : ['unknown']);
  domains.sequence.push(dom(seqStatus, `上电序列${seqStatus === 'fail' ? '存在冲突' : seqStatus === 'unknown' ? '未完整验证' : '满足'}`, blockingUnknowns.filter(item => /时序|序列|PGOOD|EN/.test(item))));

  const domainResult = {
    power: dom(aggregate(domains.power.length ? domains.power.map(item => item.status) : ['unknown']), '电源/功率预算', domains.power.flatMap(item => item.evidence).slice(0, 100)),
    regulators: dom(aggregate(domains.regulators.length ? domains.regulators.map(item => item.status) : ['unknown']), '稳压器约束', domains.regulators.flatMap(item => item.evidence).slice(0, 100)),
    inductors: dom(aggregate(domains.inductors.length ? domains.inductors.map(item => item.status) : ['not_applicable']), '电感饱和与热额定', domains.inductors.flatMap(item => item.evidence).slice(0, 100)),
    capacitors: dom(aggregate(domains.capacitors.length ? domains.capacitors.map(item => item.status) : ['unknown']), '去耦有效容量与电压', domains.capacitors.flatMap(item => item.evidence).slice(0, 100)),
    waveform: dom(aggregate(domains.waveform.length ? domains.waveform.map(item => item.status) : ['unknown']), '跌落/纹波/过冲/恢复条件估计', domains.waveform.flatMap(item => item.evidence).slice(0, 100)),
    sequence: dom(seqStatus, '上电序列与 PGOOD/EN', domains.sequence.flatMap(item => item.evidence).slice(0, 100)),
    loop: dom(aggregate(domains.loop.length ? domains.loop.map(item => item.status) : ['unknown']), '环路相位/增益裕度', domains.loop.flatMap(item => item.evidence).slice(0, 100)),
    thermal: dom(aggregate(domains.thermal.length ? domains.thermal.map(item => item.status) : ['unknown']), '条件性结温', domains.thermal.flatMap(item => item.evidence).slice(0, 100)),
    startup: dom(aggregate(domains.startup.length ? domains.startup.map(item => item.status) : ['not_applicable']), '启动与输入浪涌', domains.startup.flatMap(item => item.evidence).slice(0, 100)),
  };
  const domainStatuses = Object.values(domainResult).map(item => item.status);
  const status: AnalysisResult['status'] = domainStatuses.includes('fail') ? 'fail' : domainStatuses.some(value => value === 'unknown') || blockingUnknowns.length ? 'unknown' : 'pass';
  const uniqueUnknowns = [...new Set(blockingUnknowns)].slice(0, 1000);
  const result = AnalysisResultSchema.parse({
    format: 'harderagent-power-analysis-v1', status, verificationLevel: 'analytical_estimate', verified: false,
    scenarioHash, evaluatedGraphHash: hashValue(graph), evaluatedSequenceHash: hashValue(sequence),
    baseline: input.baseline, domains: domainResult, railBudgets, nodes: nodes.slice(0, 2000), waveformMetrics, loopMetrics,
    engineRuns: input.engines ?? [], blockingUnknowns: uniqueUnknowns,
    notes: [
      '所有数值由确定性代码计算；解析边界不是 SPICE/Simulink 波形，verified 始终为 false。',
      '相位/增益裕度只来自导入、数据表或测量的适用频响；未从负载阶跃反推。',
      'thetaJA 结温是条件性估计，不代表整板实测或保证结温。',
      '未知路径/模型/测量不会按 0 或通过处理。',
      ...(input.thresholdProfile === 'typical' ? ['阈值档位：typical；仅用于比较，不改变硬限值。'] : []),
    ],
  });
  return { result, scenarioHash, issues };
}

export function findWorstDroop(result: AnalysisResult): number | null {
  const values = result.waveformMetrics.filter(metric => metric.metric === 'droop' && metric.value != null).map(metric => metric.value!);
  return values.length ? Math.max(...values) : null;
}
export function findUpstreamCurrent(result: AnalysisResult): number | null {
  const sources = result.railBudgets.filter(budget => budget.kind === 'source' && budget.knownCurrentA != null);
  return sources.length ? Math.max(...sources.map(budget => budget.knownCurrentA!)) : null;
}
