import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AnalysisRunSchema, EdaChangeSchema, MeasurementRecordSchema, OperatingScenarioSchema, OptimizationRunSchema,
  PowerDesignSchema, PowerWorkspaceSchema, LoadProfileSchema, PowerGraphSchema, SequenceGraphSchema,
  type AnalysisResult, type AnalysisRun, type EdaChangeRecord, type EdaConnectivitySnapshot, type EngineAvailability,
  type EngineKind, type FrozenBaseline, type LoadProfile, type MeasurementRecord, type OperatingScenario,
  type OptimizationConstraint, type OptimizationRun, type PowerDesign, type PowerGraph, type PowerWorkspace,
  type SequenceGraph, type ClosedLoopConfig, type ClosedLoopEvidence, type ClosedLoopTemplateRecord,
  type ClosedLoopComparison, type OptimizationProposal, type ClosedLoopLimits, type PowerEdaWriteTarget,
  SaveClosedLoopTemplateSchema,
} from '@harderagent/contracts';
import {
  listLocalEdaProjects, parseEprj2Project,
  type PowerEdaProvider, type PowerEdaWritebackProvider, type PowerEdaWriteAction, type PowerEdaWritebackTarget,
  type PowerEdaPreviewResult, type PowerEdaApplyResult, type PowerEdaUndoResult,
} from '@harderagent/eda-adapter';
import { AppError, type Store } from '../store.js';
import { analyze, unresolvedInfluenceParts } from './analysis.js';
import { runClosedLoop, CLOSED_LOOP_CAPABILITIES } from './closed-loop/index.js';
import type { ClosedLoopResult, ClosedLoopTemplateConfig } from './closed-loop/types.js';
import { buildPowerGraph, graphHash, sequenceHash } from './graph.js';
import { PowerEngineManager } from './engine.js';
import { optimize, capacitorEligibility, materializeCapacitorCandidate, applyCapacitorCandidateToGraph } from './optimize.js';
import { parseMeasurementCsv, compareMeasurement, buildMeasurementRecord, measurementConditionsValid } from './measurement.js';
import { hashValue, isoNow, newId, stableStringify } from './util.js';
import { validateScenario } from './scenario.js';

const MODEL_VERSION = 'harder-power-v1';
const APPLY_ARTIFACT_ROOT = 'power-exports';

function designHashes(design: Pick<PowerDesign, 'graph' | 'sequence' | 'profiles' | 'scenarios'>) {
  return {
    graphHash: graphHash(design.graph),
    sequenceHash: sequenceHash(design.sequence),
    scenarioHash: hashValue({ profiles: design.profiles, scenarios: design.scenarios }),
  };
}
function freeze(projectId: string, requirementRevision: number, design: PowerDesign, scenarioHash: string, engineVersions: Record<string, string> = {}): FrozenBaseline {
  return {
    requirementRevision, designRevision: design.revision, designId: design.id, graphHash: design.graphHash,
    sequenceHash: design.sequenceHash, scenarioHash, modelVersion: MODEL_VERSION, engineVersions,
    thresholdsHash: hashValue(design.graph.stages.map(stage => stage.constraints)), frozenAt: isoNow(),
  };
}
function scenarioHashFor(design: PowerDesign, scenario: OperatingScenario | null) {
  return hashValue({ scenario, profiles: design.profiles, thresholds: design.graph.stages.map(stage => stage.constraints) });
}
function sameExcept(value: unknown, other: unknown, allowed: string[]): boolean {
  const strip = (input: unknown) => {
    if (!input || typeof input !== 'object') return input;
    return Object.fromEntries(Object.entries(input as Record<string, unknown>).filter(([key]) => !allowed.includes(key)).sort(([a], [b]) => a.localeCompare(b)));
  };
  return stableStringify(strip(value)) === stableStringify(strip(other));
}
function missingDerivedUnknowns(graph: PowerGraph): string[] {
  const issues: string[] = [];
  for (const part of graph.parts) {
    if (part.kind === 'unknown' && !graph.unknowns.some(item => item.nodeId === part.id && item.field === 'partKind')) {
      issues.push(`${part.refdes} 类型仍未解析，但有连接；必须保留 partKind 未知项，不能在未改变器件事实时删除阻塞证据`);
    }
    if (['unknown', 'buck', 'ldo', 'load_switch', 'external_source'].includes(part.kind) && part.pins.some(pin => pin.role === 'unknown' && pin.net) && !graph.unknowns.some(item => item.nodeId === part.id && item.field === 'pinRoles')) {
      issues.push(`${part.refdes} 仍有已连接但未解析的引脚角色；必须保留 pinRoles 未知项`);
    }
  }
  return issues;
}

function reconcileGraph(graph: PowerGraph): string[] {
  const issues: string[] = [];
  for (const stage of graph.stages) {
    const part = graph.parts.find(item => item.id === stage.partId);
    if (!part) continue;
    const rail = graph.rails.find(item => item.id === stage.outputRailId);
    if (rail && rail.kind === 'converted' && rail.voltageTypicalV != null && stage.model.voutTypicalV != null && Math.abs(rail.voltageTypicalV - stage.model.voutTypicalV) > 1e-9) {
      issues.push(`${stage.refdes} 的电源轨 ${rail.name} 为 ${rail.voltageTypicalV} V，但级目标为 ${stage.model.voutTypicalV} V`);
    }
    if (rail && rail.kind === 'source' && stage.kind === 'external_input' && rail.voltageTypicalV != null && stage.model.voutTypicalV != null && Math.abs(rail.voltageTypicalV - stage.model.voutTypicalV) > 1e-9) {
      issues.push(`外部输入 ${stage.refdes} 的电源轨 ${rail.name} 与源目标电压不一致`);
    }
    if (part.locked && JSON.stringify(part.model) !== JSON.stringify(stage.model)) {
      issues.push(`${part.refdes} 器件已锁定，级模型不能在同一请求中修改`);
    }
    // 级模型是分析/生成器的唯一工作点；锁定父器件/阶段不做隐式同步，避免绕过锁定。
    if (part.locked || stage.locked) continue;
    part.model = structuredClone(stage.model);
    part.properties = { ...part.properties, voutV: stage.model.voutTypicalV ?? '', ioutMaxA: stage.model.ioutMaxA ?? '', efficiency: stage.model.efficiency ?? '', idleLossW: stage.model.idleLossW ?? '', uvloV: stage.model.uvloV ?? '', dropoutV: stage.model.dropoutV ?? '', quiescentCurrentA: stage.model.quiescentCurrentA ?? '', fswHz: stage.model.switchingFrequencyHz ?? '' };
    const resolvedStageFields = new Set<string>();
    if (stage.model.voutTypicalV != null) resolvedStageFields.add('voutTypicalV');
    if (stage.model.ioutMaxA != null) resolvedStageFields.add('ioutMaxA');
    if (stage.model.efficiency != null) resolvedStageFields.add('efficiency');
    if (stage.inputRailId != null || stage.kind === 'external_input') resolvedStageFields.add('inputRailId');
    if (stage.outputRailId != null) resolvedStageFields.add('outputRailId');
    if (stage.pinRolesResolved) resolvedStageFields.add('pinRoles');
    if (resolvedStageFields.size > 0) {
      stage.unknownFields = stage.unknownFields.filter(f => !resolvedStageFields.has(f));
      graph.unknowns = graph.unknowns.filter(u => !(u.nodeId === stage.id && resolvedStageFields.has(u.field)));
    }
  }
  for (const cap of graph.decoupling) {
    const part = graph.parts.find(item => item.id === cap.partId);
    if (!part || cap.locked || part.locked) continue;
    part.model.capacitanceF = cap.nominalF;
    part.model.esrOhm = cap.esrOhm;
    part.model.eslH = cap.eslH;
    part.model.ratedVoltageV = cap.ratedVoltageV;
    part.model.tolerancePct = cap.tolerancePct;
    part.model.tempDeratingPct = cap.tempDeratingPct;
    part.model.biasDeratingPct = cap.biasDeratingPct;
    part.properties = { ...part.properties, capacitanceF: cap.nominalF, esrOhm: cap.esrOhm ?? '', eslH: cap.eslH ?? '', ratedVoltageV: cap.ratedVoltageV ?? '', tolerancePct: cap.tolerancePct ?? '', tempDeratingPct: cap.tempDeratingPct ?? '', biasDeratingPct: cap.biasDeratingPct ?? '' };
  }
  for (const load of graph.loads) {
    const part = graph.parts.find(item => item.id === load.partId);
    if (part) part.properties = { ...part.properties, currentA: load.currentA ?? '', powerW: load.powerW ?? '' };
  }
  return issues;
}

function preserveEvidence(previous: PowerGraph, next: PowerGraph) {
  const conflicts: string[] = [];
  const nextParts = new Map(next.parts.map(part => [part.id, part]));
  for (const part of previous.parts) {
    const candidate = nextParts.get(part.id);
    if (!candidate) { conflicts.push(`源对象 ${part.refdes} (${part.id}) 被删除`); continue; }
    if (candidate.sourceHash !== part.sourceHash) conflicts.push(`${part.refdes} 的源哈希被修改`);
    if (candidate.refdes !== part.refdes) conflicts.push(`${part.refdes} 的位号被修改`);
    if (candidate.hostIds.componentId !== part.hostIds.componentId) conflicts.push(`${part.refdes} 的宿主对象 ID 被修改`);
    for (const pin of part.pins) {
      const newPin = candidate.pins.find(item => item.number === pin.number);
      if (!newPin || newPin.net !== pin.net) conflicts.push(`${part.refdes} 引脚 ${pin.number} 的真实网络被修改`);
    }
    // 解锁与修改不能在同一请求完成；只允许锁定状态本身变化。
    if (part.locked && !sameExcept(part, candidate, ['locked'])) conflicts.push(`${part.refdes} 已锁定，除锁定状态外任何字段都不能在同一请求中修改；请先单独解锁`);
  }
  const capById = new Map(previous.decoupling.map(cap => [cap.id, cap]));
  for (const old of previous.decoupling.filter(cap => cap.locked)) {
    const candidate = next.decoupling.find(cap => cap.id === old.id);
    if (!candidate) { conflicts.push(`${old.refdes} 已锁定去耦被删除`); continue; }
    if (!sameExcept(old, candidate, ['locked', 'unlocked'])) conflicts.push(`${old.refdes} 已锁定，容量/ESR/ESL/耐压/降额/数量/回流/器件引用都不能在同一请求中修改；请先单独解锁`);
  }
  const stageById = new Map(previous.stages.map(stage => [stage.id, stage]));
  for (const old of previous.stages.filter(stage => stage.locked)) {
    const candidate = stageById.get(old.id) ? next.stages.find(stage => stage.id === old.id) : undefined;
    if (!candidate) { conflicts.push(`${old.refdes} 已锁定变换级被删除`); continue; }
    if (!sameExcept(old, candidate, ['locked'])) conflicts.push(`${old.refdes} 已锁定，模型/约束/拓扑/引脚/电感/电容引用不能在同一请求中修改；请先单独解锁`);
  }
  const railById = new Map(previous.rails.map(rail => [rail.id, rail]));
  for (const old of previous.rails.filter(rail => rail.locked)) {
    const candidate = next.rails.find(rail => rail.id === old.id);
    if (!candidate) { conflicts.push(`${old.name} 已锁定电源轨被删除`); continue; }
    if (!sameExcept(old, candidate, ['locked'])) conflicts.push(`${old.name} 已锁定，除锁定状态外任何字段都不能修改；请先单独解锁`);
  }
  for (const old of previous.supplyPaths.filter(path => path.locked)) {
    const candidate = next.supplyPaths.find(path => path.id === old.id);
    if (!candidate) { conflicts.push(`供电路径 ${old.id} 已锁定但被删除`); continue; }
    if (!sameExcept(old, candidate, ['locked'])) conflicts.push(`供电路径 ${old.id} 已锁定，R/L/测量点不能修改`);
  }
  for (const old of previous.loads.filter(load => load.locked)) {
    const candidate = next.loads.find(load => load.id === old.id);
    if (!candidate) { conflicts.push(`负载 ${old.id} 已锁定但被删除`); continue; }
    if (!sameExcept(old, candidate, ['locked'])) conflicts.push(`负载 ${old.id} 已锁定，负载参数不能修改`);
  }
  if (!next.parts.some(part => part.kind === 'external_source' || part.kind === 'connector')) conflicts.push('外部直流输入被移除');
  return conflicts;
}

function closedLoopEvidence(result: ClosedLoopResult): ClosedLoopEvidence {
  return {
    id: result.id, engine: result.engine, mode: result.mode, status: result.status, fidelity: result.fidelity,
    version: result.version, startedAt: result.startedAt, finishedAt: result.finishedAt, durationMs: result.durationMs,
    artifacts: result.artifacts.slice(0, 200), tracePath: result.tracePath, metrics: result.metrics as unknown as Record<string, unknown>,
    assumptions: result.assumptions, warnings: result.warnings, scope: result.scope,
    inputHashes: result.inputHashes, unsupportedReason: result.unsupportedReason, error: result.error,
    raw: result as unknown as Record<string, unknown>,
  };
}
function unsupportedClosedLoopEvidence(config: ClosedLoopConfig, reason: string): ClosedLoopEvidence {
  return {
    id: newId(), engine: config.engine, mode: config.mode, status: 'unsupported', fidelity: 'Unsupported combination; no substitute solver is run.',
    version: null, startedAt: isoNow(), finishedAt: isoNow(), durationMs: 0, artifacts: [], tracePath: null,
    metrics: null, assumptions: [], warnings: [], scope: 'none', inputHashes: {}, unsupportedReason: reason,
    error: null, raw: null,
  };
}
function normalizedSourceValue(value: unknown): string {
  if (value == null) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(Number(value)) : 'nonfinite';
  return String(value);
}
function compareEdaSourceRepresentations(read: EdaConnectivitySnapshot, write: { host: { pages: Array<{ uuid: string; name: string }> }; components: Array<{ rawPrimitiveId: string; pageUuid: string; refdes: string; name: string; mpn: string | null; schematicUuid: string | null; library: { libraryUuid: string | null; deviceUuid: string | null; symbolUuid: string | null; footprintUuid: string | null }; properties: Record<string, unknown>; pins: Array<{ number: string; name: string; net: string | null; noConnect: boolean }> }> }): string[] {
  const issues: string[] = [];
  const readPages = new Map(read.host.pages.map(page => [page.uuid, page.name]));
  const writePages = new Map(write.host.pages.map(page => [page.uuid, page.name]));
  if (readPages.size !== writePages.size) issues.push(`图页数量不同：读桥 ${readPages.size}，写桥 ${writePages.size}`);
  for (const [uuid, name] of readPages) {
    if (!writePages.has(uuid)) issues.push(`写桥缺少图页 ${uuid}`);
    else if (writePages.get(uuid) !== name) issues.push(`图页 ${uuid} 名称不同`);
  }
  for (const uuid of writePages.keys()) if (!readPages.has(uuid)) issues.push(`读桥缺少图页 ${uuid}`);
  const readComponents = new Map(read.components.map(component => [`${component.pageUuid ?? ''}:${component.rawPrimitiveId ?? ''}`, component]));
  const writeComponents = new Map(write.components.map(component => [`${component.pageUuid}:${component.rawPrimitiveId}`, component]));
  if (readComponents.size !== writeComponents.size) issues.push(`器件数量不同：读桥 ${readComponents.size}，写桥 ${writeComponents.size}`);
  for (const [key, source] of readComponents) {
    const target = writeComponents.get(key);
    if (!target) { issues.push(`写桥缺少器件 ${key}（${source.refdes}）`); continue; }
    if (source.refdes !== target.refdes) issues.push(`${key} 位号不同：${source.refdes} vs ${target.refdes}`);
    if (source.name !== target.name) issues.push(`${source.refdes} 名称不同：${source.name} vs ${target.name}`);
    if (normalizedSourceValue(source.schematicUuid) !== normalizedSourceValue(target.schematicUuid)) issues.push(`${source.refdes} schematicUuid 不同`);
    if (normalizedSourceValue(source.mpn) !== normalizedSourceValue(target.mpn)) issues.push(`${source.refdes} MPN 不同`);
    for (const field of ['libraryUuid', 'deviceUuid', 'symbolUuid', 'footprintUuid'] as const) {
      if (normalizedSourceValue(source.library[field]) !== normalizedSourceValue(target.library[field])) issues.push(`${source.refdes} library.${field} 不同`);
    }
    const sourceProps = Object.fromEntries(Object.entries(source.properties).filter(([name]) => name !== 'PageName'));
    const propNames = new Set([...Object.keys(sourceProps), ...Object.keys(target.properties)]);
    for (const name of propNames) {
      if (normalizedSourceValue(sourceProps[name]) !== normalizedSourceValue(target.properties[name])) issues.push(`${source.refdes} 属性 ${name} 不同`);
    }
    const sourcePins = new Map(source.pins.map(pin => [pin.number, pin]));
    const targetPins = new Map(target.pins.map(pin => [pin.number, pin]));
    if (sourcePins.size !== targetPins.size) issues.push(`${source.refdes} 引脚数量不同`);
    for (const [number, pin] of sourcePins) {
      const other = targetPins.get(number);
      if (!other) { issues.push(`${source.refdes} 写桥缺少引脚 ${number}`); continue; }
      if ((pin.net ?? null) !== (other.net ?? null)) issues.push(`${source.refdes} 引脚 ${number} 网络不同：${pin.net ?? 'NC'} vs ${other.net ?? 'NC'}`);
      if (Boolean(pin.noConnect) !== Boolean(other.noConnect)) issues.push(`${source.refdes} 引脚 ${number} noConnect 不同`);
    }
  }
  for (const [key, target] of writeComponents) if (!readComponents.has(key)) issues.push(`读桥缺少器件 ${key}（${target.refdes}）`);
  return [...new Set(issues)];
}

function formatCapacitanceValue(farads: number): string {
  if (farads >= 1e-3) return `${Number((farads * 1e3).toPrecision(12))}mF`;
  if (farads >= 1e-6) return `${Number((farads * 1e6).toPrecision(12))}uF`;
  if (farads >= 1e-9) return `${Number((farads * 1e9).toPrecision(12))}nF`;
  return `${Number((farads * 1e12).toPrecision(12))}pF`;
}
function closedLoopConfigHash(config: ClosedLoopConfig) { return hashValue(config); }
function assertTemplateRecord(template: Record<string, unknown>): ClosedLoopTemplateConfig { return template as unknown as ClosedLoopTemplateConfig; }

export function validateClosedLoopLimits(graph: PowerGraph, limits: ClosedLoopLimits): string[] {
  const issues: string[] = [];
  const railIds = new Set(graph.rails.map(rail => rail.id));
  const seen = new Set<string>();
  for (const item of limits.rails) {
    if (!railIds.has(item.railId)) issues.push(`限值引用不存在的电源轨 ${item.railId}`);
    if (seen.has(item.railId)) issues.push(`电源轨 ${item.railId} 的限值重复`);
    seen.add(item.railId);
    if ([item.droopMaxV, item.overshootMaxV, item.recoveryMaxMs, item.minVoltageV].every(value => value == null)) issues.push(`电源轨 ${item.railId} 没有设置任何硬阈值；不能形成验收覆盖`);
  }
  const sourceHasLimit = [limits.source.minVoltageV, limits.source.maxStartupCurrentA, limits.source.maxSteadyCurrentA].some(value => value != null);
  if (!sourceHasLimit) issues.push('source 未设置 minVoltageV/maxStartupCurrentA/maxSteadyCurrentA 中任何硬阈值');
  if (!sourceHasLimit && limits.rails.length === 0) issues.push('闭环模板没有任何硬阈值；拒绝声称可验证');
  return issues;
}

export function analyticalHardFailures(result: AnalysisResult): string[] {
  const failures = Object.entries(result.domains).filter(([, domain]) => domain.status === 'fail').map(([domain, value]) => `analysis/${domain}: ${value.summary}`);
  for (const metric of result.waveformMetrics) if (metric.status === 'fail') failures.push(`analysis/waveform/${metric.metric}: ${metric.point}`);
  return failures;
}

export function compareClosedLoopResults(baseline: ClosedLoopResult, candidate: ClosedLoopResult, limits: ClosedLoopLimits): ClosedLoopComparison {
  const absolute: Record<string, number> = {};
  const relative: Record<string, number> = {};
  const violations: string[] = [];
  const coverageNotes: string[] = [];
  const add = (key: string, before: number | null | undefined, after: number | null | undefined) => {
    if (before == null || after == null || !Number.isFinite(before) || !Number.isFinite(after)) return;
    const delta = after - before;
    absolute[key] = Math.round(delta * 1e12) / 1e12;
    if (Math.abs(before) > 1e-15) relative[key] = Math.round(delta / Math.abs(before) * 1e10) / 1e8;
  };
  const bm = baseline.metrics, cm = candidate.metrics;
  if (!bm || !cm) return {
    baselineRunId: baseline.id, candidateRunId: candidate.id, baselineStatus: baseline.status, candidateStatus: candidate.status,
    absolute, relative: null, hardLimitViolations: ['缺少基线或候选 solver 指标'], coverageNotes: ['无法比较'], averagedTransientPass: false,
  };
  if (baseline.engine !== candidate.engine || baseline.mode !== candidate.mode) violations.push('baseline/candidate 的 engine 或 mode 不一致');
  if ((baseline.version ?? '') !== (candidate.version ?? '')) violations.push('baseline/candidate 的引擎版本不一致');
  for (const key of ['sequence', 'profiles', 'scenario', 'template'] as const) {
    if (baseline.inputHashes[key] !== candidate.inputHashes[key]) violations.push(`baseline/candidate 的 ${key} 假设哈希不一致`);
  }
  const sameSet = (label: string, before: string[], after: string[]) => {
    if (before.length !== after.length || before.some(value => !after.includes(value))) violations.push(`${label} 节点集合不一致；不能比较不同覆盖`);
  };
  sameSet('rails', bm.rails.map(item => item.railId), cm.rails.map(item => item.railId));
  sameSet('loads', bm.loads.map(item => item.loadId), cm.loads.map(item => item.loadId));
  sameSet('stages', bm.stages.map(item => item.stageId), cm.stages.map(item => item.stageId));
  const sourceLimitPresent = [limits.source.minVoltageV, limits.source.maxStartupCurrentA, limits.source.maxSteadyCurrentA].some(value => value != null);
  if (!sourceLimitPresent) coverageNotes.push('源没有显式硬阈值；不能给出完整 averaged transient 通过');
  add('source.minV', bm.source.minV, cm.source.minV);
  add('source.maxV', bm.source.maxV, cm.source.maxV);
  add('source.startupPeakA', bm.source.startupPeakCurrentA, cm.source.startupPeakCurrentA);
  add('source.peakA', bm.source.peakCurrentA, cm.source.peakCurrentA);
  if (limits.source.minVoltageV != null && cm.source.minV < limits.source.minVoltageV) violations.push(`源最低电压 ${cm.source.minV} V < ${limits.source.minVoltageV} V`);
  if (limits.source.maxStartupCurrentA != null && cm.source.startupPeakCurrentA > limits.source.maxStartupCurrentA) violations.push(`源启动峰值 ${cm.source.startupPeakCurrentA} A > ${limits.source.maxStartupCurrentA} A`);
  if (limits.source.maxSteadyCurrentA != null && cm.source.peakCurrentA > limits.source.maxSteadyCurrentA) violations.push(`源峰值/稳态电流 ${cm.source.peakCurrentA} A > ${limits.source.maxSteadyCurrentA} A`);
  for (const load of cm.loads) {
    const before = bm.loads.find(item => item.loadId === load.loadId);
    if (!before) { violations.push(`baseline 缺少负载 ${load.loadId} 的指标`); continue; }
    add(`load:${load.loadId}.minV`, before.minV, load.minV);
    add(`load:${load.loadId}.maxV`, before.maxV, load.maxV);
    add(`load:${load.loadId}.droopV`, before.droopV, load.droopV);
    add(`load:${load.loadId}.overshootV`, before.overshootV, load.overshootV);
    add(`load:${load.loadId}.recoveryMs`, before.recoveryMs, load.recoveryMs);
    add(`load:${load.loadId}.residualPpV`, before.steadyAveragedResidualPpV, load.steadyAveragedResidualPpV);
    const limit = limits.rails.find(item => item.railId === load.railId);
    if (!limit) { coverageNotes.push(`负载 ${load.loadId} 所在轨 ${load.railId} 没有显式限值`); continue; }
    if ([limit.droopMaxV, limit.overshootMaxV, limit.recoveryMaxMs, limit.minVoltageV].every(value => value == null)) { coverageNotes.push(`负载 ${load.loadId} 所在轨没有任何阈值`); continue; }
    if (limit.minVoltageV != null && load.minV < limit.minVoltageV) violations.push(`负载 ${load.loadId} 最低 ${load.minV} V < ${limit.minVoltageV} V（含负载路径压降）`);
    if (limit.droopMaxV != null) {
      if (load.droopV == null) coverageNotes.push(`负载 ${load.loadId} 缺少 droop 事件/指标`); else if (load.droopV > limit.droopMaxV) violations.push(`负载 ${load.loadId} droop ${load.droopV} V > ${limit.droopMaxV} V`);
    }
    if (limit.overshootMaxV != null) {
      if (load.overshootV == null) coverageNotes.push(`负载 ${load.loadId} 缺少 overshoot 事件/指标`); else if (load.overshootV > limit.overshootMaxV) violations.push(`负载 ${load.loadId} overshoot ${load.overshootV} V > ${limit.overshootMaxV} V`);
    }
    if (limit.recoveryMaxMs != null) {
      if (!load.recoveryVerified) coverageNotes.push(`负载 ${load.loadId} recovery 事件未验证/未覆盖`);
      else if (load.recoveryMs == null) violations.push(`负载 ${load.loadId} 有硬恢复阈值但未恢复`);
      else if (load.recoveryMs > limit.recoveryMaxMs) violations.push(`负载 ${load.loadId} recovery ${load.recoveryMs} ms > ${limit.recoveryMaxMs} ms`);
    }
  }
  for (const rail of cm.rails) {
    const before = bm.rails.find(item => item.railId === rail.railId);
    if (!before) { violations.push(`baseline 缺少轨 ${rail.railId} 的指标`); continue; }
    add(`rail:${rail.railId}.minV`, before.minV, rail.minV);
    add(`rail:${rail.railId}.maxV`, before.maxV, rail.maxV);
    add(`rail:${rail.railId}.startupMaxV`, before.startupMaxV, rail.startupMaxV);
    add(`rail:${rail.railId}.residualPpV`, before.steadyAveragedResidualPpV, rail.steadyAveragedResidualPpV);
    const limit = limits.rails.find(item => item.railId === rail.railId);
    if (limit?.minVoltageV != null && rail.minV < limit.minVoltageV) violations.push(`轨 ${rail.railId} 最低 ${rail.minV} V < ${limit.minVoltageV} V`);
  }
  for (const rail of cm.rails) {
    if (!limits.rails.some(item => item.railId === rail.railId)) coverageNotes.push(`轨 ${rail.railId}（含无直接负载旁支）没有显式限值`);
  }
  for (const stage of cm.stages) {
    const before = bm.stages.find(item => item.stageId === stage.stageId);
    if (!before) { violations.push(`baseline 缺少级 ${stage.stageId} 的指标`); continue; }
    add(`stage:${stage.stageId}.averagedInductorPeakA`, before.averagedInductorPeakA, stage.averagedInductorPeakA);
    add(`stage:${stage.stageId}.averagedInductorRmsA`, before.averagedInductorRmsA, stage.averagedInductorRmsA);
  }
  const coverageCheck = (label: string, coverage: { startupCoverageComplete: boolean; traceEndS: number; requestedEndS: number }) => {
    if (!coverage.startupCoverageComplete) coverageNotes.push(`${label} trace 未覆盖 0 s 启动边界；启动/源浪涌不能用于通过`);
    if (coverage.traceEndS < coverage.requestedEndS - 1e-9) coverageNotes.push(`${label} trace 未覆盖请求结束时刻`);
  };
  coverageCheck('baseline', bm.coverage);
  coverageCheck('candidate', cm.coverage);
  const pass = baseline.status === 'completed' && candidate.status === 'completed' && violations.length === 0 && coverageNotes.length === 0;
  return {
    baselineRunId: baseline.id, candidateRunId: candidate.id, baselineStatus: baseline.status, candidateStatus: candidate.status,
    absolute, relative: Object.keys(relative).length ? relative : null, hardLimitViolations: violations,
    coverageNotes: [...new Set(coverageNotes)], averagedTransientPass: pass,
  };
}

export class PowerService {
  readonly engines: PowerEngineManager;
  private readonly jobs = new Map<string, AbortController>();
  private readonly optimizationJobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private readonly liveImports = new Map<string, { sourceHash: string; sessionId: string; hostProjectUuid: string; at: string }>();
  constructor(
    private readonly store: Store,
    private readonly eda: PowerEdaProvider,
    private readonly artifactsRoot: string,
    private readonly edaWriteback?: PowerEdaWritebackProvider,
  ) {
    this.engines = new PowerEngineManager(resolve(artifactsRoot, 'power-engine-artifacts'));
  }

  private project(projectId: string) { return this.store.project(projectId); }
  private current(projectId: string): PowerDesign {
    const design = this.store.powerDesign(projectId);
    if (!design) throw new AppError(404, 'power_design_missing', '该工程尚无电源设计；请先导入真实连接或显式示例');
    return design;
  }
  private assertCurrent(projectId: string, baseRevision: number, baseGraphHash?: string, baseSequenceHash?: string) {
    const design = this.current(projectId);
    const project = this.project(projectId);
    if (design.graph.source.projectRevision !== project.revision) throw new AppError(409, 'power_design_stale', `电源设计绑定需求修订 R${design.graph.source.projectRevision}，当前为 R${project.revision}；请重新导入并核对未知项`);
    if (design.revision !== baseRevision) throw new AppError(409, 'power_design_stale', `电源设计已更新到 D${design.revision}，请刷新后重试`);
    if (baseGraphHash && design.graphHash !== baseGraphHash) throw new AppError(409, 'power_graph_stale', '电源图哈希与基线不一致，请重新载入');
    if (baseSequenceHash && design.sequenceHash !== baseSequenceHash) throw new AppError(409, 'power_graph_stale', '上电序列哈希与基线不一致，请重新载入');
    return design;
  }
  private makeDesign(projectId: string, previous: PowerDesign | null, graph: PowerGraph, sequence: SequenceGraph, profiles: LoadProfile[], scenarios: OperatingScenario[], note: string): PowerDesign {
    const revision = previous ? previous.revision + 1 : 0;
    const hashes = designHashes({ graph, sequence, profiles, scenarios });
    return PowerDesignSchema.parse({
      id: newId(), projectId, revision, parentId: previous?.id ?? null, template: graph.template,
      graph, sequence, profiles, scenarios, ...hashes, createdAt: isoNow(), note,
      verificationLevel: previous?.verificationLevel ?? 'unverified',
    });
  }
  private saveNext(previous: PowerDesign | null, graph: PowerGraph, sequence: SequenceGraph, profiles: LoadProfile[], scenarios: OperatingScenario[], note: string): PowerDesign {
    const project = this.project(graph.source.projectId);
    if (graph.source.projectRevision !== project.revision) throw new AppError(409, 'power_design_stale', `电源图绑定需求修订 R${graph.source.projectRevision}，当前为 R${project.revision}；请重新导入并确认未知项`);
    const design = this.makeDesign(graph.source.projectId, previous, graph, sequence, profiles, scenarios, note);
    this.store.savePowerDesign(design, true, project.revision);
    if (previous && previous.graph.source.sourceHash === design.graph.source.sourceHash) {
      this.store.copyPowerWritebackBaseline(project.id, previous.id, design.id, design.graph.source.sourceHash);
    }
    return design;
  }

  async workspace(projectId: string): Promise<PowerWorkspace> {
    this.project(projectId);
    const design = this.store.powerDesign(projectId);
    const sourceSnapshot = design ? this.store.powerSourceSnapshot(projectId, design.graph.source.sourceHash) as { source?: string; host?: { hostProjectUuid?: string | null } } | null : null;
    const persistedLive = !!sourceSnapshot && sourceSnapshot.source === 'eda_live' && !!design;
    const writeback = design ? this.store.powerWritebackBaseline(projectId, design.id) : null;
    return PowerWorkspaceSchema.parse({
      projectId, projectRevision: this.project(projectId).revision,
      designStale: !!design && design.graph.source.projectRevision !== this.project(projectId).revision,
      design,
      history: this.store.powerDesigns(projectId).map(item => ({ id: item.id, revision: item.revision, template: item.template, createdAt: item.createdAt, note: item.note, parentId: item.parentId })),
      analyses: this.store.powerAnalyses(projectId), optimizationRuns: this.store.powerOptimizations(projectId),
      closedLoopTemplates: this.store.closedLoopTemplates(projectId),
      writebackBaseline: writeback?.baseline ?? null,
      measurements: this.store.powerMeasurements(projectId), changes: this.store.powerChanges(projectId),
      engines: await this.engines.cachedAvailability(),
      closedLoopCapabilities: CLOSED_LOOP_CAPABILITIES.map(item => ({ ...item })),
      eda: {
        status: persistedLive ? 'available' : 'unverified',
        reason: persistedLive ? '已持久化绑定工程的只读源快照；宿主写入状态需由安全回写桥另行验证' : '只读桥可用，但没有与该设计源哈希匹配的持久化 EDA 读取；JSON 导入不会获得宿主验证状态',
        bridge: 'read-only',
        apiReferences: ['SCH_Netlist.getNetlist("JLCEDA")', 'SCH_PrimitiveComponent.getAll / getAllPins', 'DMT_EditorControl.openDocument / activateDocument'],
      },
    });
  }

  closedLoopTemplates(projectId: string): ClosedLoopTemplateRecord[] { return this.store.closedLoopTemplates(projectId); }
  saveClosedLoopTemplate(projectId: string, input: { id: string | null; name: string; engine: 'ngspice' | 'matlab'; mode: 'analog' | 'digital'; template: Record<string, unknown>; limits: ClosedLoopLimits }): ClosedLoopTemplateRecord {
    this.project(projectId);
    const parsed = SaveClosedLoopTemplateSchema.parse(input);
    const design = this.store.powerDesign(projectId);
    if (design) {
      const issues = validateClosedLoopLimits(design.graph, parsed.limits);
      if (issues.length) throw new AppError(400, 'power_closed_loop_limits', issues.join('；'));
    }
    const existing = parsed.id ? this.store.closedLoopTemplate(projectId, parsed.id) : null;
    const record: ClosedLoopTemplateRecord = {
      id: existing?.id ?? newId(), projectId, name: parsed.name, engine: parsed.engine, mode: parsed.mode,
      template: parsed.template, limits: parsed.limits,
      hash: hashValue({ engine: parsed.engine, mode: parsed.mode, template: parsed.template, limits: parsed.limits }),
      createdAt: existing?.createdAt ?? isoNow(), updatedAt: isoNow(),
    };
    return this.store.saveClosedLoopTemplate(record);
  }

  private enginePaths(): { ngspice?: string; matlab?: string } {
    return {
      ...(process.env.NGSPICE_PATH ? { ngspice: process.env.NGSPICE_PATH } : {}),
      ...(process.env.MATLAB_PATH ? { matlab: process.env.MATLAB_PATH } : {}),
    };
  }

  private closedLoopCapability(engine: 'ngspice' | 'matlab', mode: 'analog' | 'digital') {
    return CLOSED_LOOP_CAPABILITIES.find(item => item.engine === engine && item.mode === mode) ?? null;
  }

  async importSnapshot(projectId: string, baseRevision: number, template: PowerGraph['template'], snapshot: EdaConnectivitySnapshot, mergeIntoExisting = false, trustedLive = false): Promise<PowerDesign> {
    const project = this.project(projectId);
    if (project.revision !== baseRevision) throw new AppError(409, 'stale_revision', '工程需求修订已改变，请刷新后再导入');
    if (snapshot.source === 'eda_live' && !trustedLive) throw new AppError(400, 'power_eda_untrusted', 'JSON 导入不能声称来自实时嘉立创读取；请使用只读导入接口');
    if (mergeIntoExisting) throw new AppError(409, 'power_merge_unsupported', '合并导入会覆盖/丢失场景与用户编辑，尚未实现；请新建设计修订并显式核对差异');
    const existing = this.store.powerDesign(projectId);
    const built = buildPowerGraph(snapshot, projectId, project.revision, template);
    const design = this.saveNext(existing, built.graph, built.sequence, [], [], `${snapshot.source === 'eda_live' ? '嘉立创只读连接导入' : '显式 JSON 连接导入'} · ${snapshot.originLabel}`);
    // 持久化可重建源证据；writeback 不能依赖进程内 liveImports 或 capturedAt 之外的内存状态。
    this.store.savePowerSourceSnapshot(projectId, snapshot.sourceHash, snapshot, snapshot.capturedAt);
    return design;
  }

  async importEda(projectId: string, input: { baseRevision: number; template: PowerGraph['template']; sessionId: string; hostProjectUuid: string; hostProjectPath: string; pageUuids: string[] }): Promise<PowerDesign> {
    const read = await this.eda.read({ sessionId: input.sessionId, hostProjectUuid: input.hostProjectUuid, pageUuids: input.pageUuids });
    if (read.snapshot.host.hostProjectUuid !== input.hostProjectUuid) throw new AppError(409, 'power_eda_stale', '读取期间嘉立创工程发生切换，结果已丢弃');
    const target: PowerEdaWritebackTarget = {
      sessionId: input.sessionId, hostProjectUuid: input.hostProjectUuid, hostProjectPath: input.hostProjectPath,
      pageUuids: input.pageUuids, template: input.template,
    };
    // Do both reads before mutating the project. Any disagreement rejects the whole import,
    // never binding a later writeback snapshot to an earlier read-derived graph.
    let writebackSnapshot: { sourceHash: string; snapshot: unknown } | null = null;
    if (this.edaWriteback) {
      const writeback = await this.edaWriteback.readback({ target });
      if (writeback.status === 'ok' && writeback.snapshot && writeback.sourceHash) {
        const differences = compareEdaSourceRepresentations(read.snapshot, writeback.snapshot);
        if (differences.length) throw new AppError(409, 'power_eda_source_mismatch', `导入期间两种读取的源事实不一致，已拒绝导入；请重新读取：${differences.slice(0, 12).join('；')}`);
        writebackSnapshot = { sourceHash: writeback.sourceHash, snapshot: writeback.snapshot };
      }
    }
    const design = await this.importSnapshot(projectId, input.baseRevision, input.template, read.snapshot, false, true);
    if (writebackSnapshot) this.store.savePowerWritebackBaseline(projectId, design.id, design.graph.source.sourceHash, writebackSnapshot.sourceHash, writebackSnapshot.snapshot, target);
    return design;
  }

  async saveGraph(projectId: string, input: { baseDesignRevision: number; baseGraphHash: string; graph: PowerGraph; requestId: string }): Promise<PowerDesign> {
    const scope = `power-graph:${projectId}`;
    const replay = this.store.powerReplay<PowerDesign>(scope, input.requestId, { revision: input.baseDesignRevision, hash: input.baseGraphHash, graph: input.graph });
    if (replay) return replay;
    const previous = this.assertCurrent(projectId, input.baseDesignRevision, input.baseGraphHash);
    const graph = PowerGraphSchema.parse(input.graph);
    if (graph.source.projectId !== projectId) throw new AppError(400, 'invalid_cross_project', '电源图不能引用其他工程');
    if (graph.source.sourceHash !== previous.graph.source.sourceHash) throw new AppError(409, 'power_apply_conflict', '原始 EDA 源哈希被修改；必须保留源证据');
    const conflicts = preserveEvidence(previous.graph, graph);
    if (conflicts.length) throw new AppError(409, 'power_apply_conflict', `图形编辑与锁定/源证据冲突：${conflicts.slice(0, 12).join('；')}`);
    const missingUnknowns = missingDerivedUnknowns(graph);
    if (missingUnknowns.length) throw new AppError(409, 'power_unknown_unresolved', `不能通过删除未知行解除阻塞：${missingUnknowns.slice(0, 8).join('；')}`);
    const contradictions = reconcileGraph(graph);
    if (contradictions.length) throw new AppError(409, 'power_graph_inconsistent', `电源图存在矛盾的同一工作点：${contradictions.slice(0, 8).join('；')}`);
    const stageIds = new Set(graph.stages.map(s => s.id));
    let nextSequence = previous.sequence;
    const hasRemovedStageInSeq = previous.sequence.nodes.some(n => n.stageId != null && !stageIds.has(n.stageId));
    const hasAddedStageMissingInSeq = graph.stages.some(s => !previous.sequence.nodes.some(n => n.stageId === s.id));
    if (hasRemovedStageInSeq || hasAddedStageMissingInSeq) {
      const keptNodes = previous.sequence.nodes.filter(n => n.stageId == null || stageIds.has(n.stageId));
      for (const s of graph.stages) {
        if (!keptNodes.some(n => n.stageId === s.id)) {
          keptNodes.push({ id: `seq:${s.id}:power`, kind: 'stage', label: `${s.refdes} 输出上电`, stageId: s.id, railId: s.outputRailId, refdes: s.refdes, pin: 'vout', thresholdV: s.constraints.voutMinV ?? s.model.voutTypicalV, actualDelayMs: s.riseTimeMs, riseTimeMs: s.riseTimeMs, fallTimeMs: s.fallTimeMs });
        }
      }
      const nodeIds = new Set(keptNodes.map(n => n.id));
      nextSequence = SequenceGraphSchema.parse({
        format: 'harderagent-sequence-graph-v1',
        nodes: keptNodes,
        edges: previous.sequence.edges.filter(e => nodeIds.has(e.from) && nodeIds.has(e.to)),
        requirements: previous.sequence.requirements.filter(r => nodeIds.has(r.upstreamNodeId) && nodeIds.has(r.downstreamNodeId)),
      });
    }
    const design = this.saveNext(previous, graph, nextSequence, previous.profiles, previous.scenarios, '用户编辑电源图');
    this.store.rememberPowerReplay(scope, input.requestId, { revision: input.baseDesignRevision, hash: input.baseGraphHash, graph: input.graph }, design);
    return design;
  }

  async saveSequence(projectId: string, input: { baseDesignRevision: number; baseSequenceHash: string; sequence: SequenceGraph; requestId: string }): Promise<PowerDesign> {
    const scope = `power-sequence:${projectId}`;
    const replay = this.store.powerReplay<PowerDesign>(scope, input.requestId, { revision: input.baseDesignRevision, hash: input.baseSequenceHash, sequence: input.sequence });
    if (replay) return replay;
    const previous = this.assertCurrent(projectId, input.baseDesignRevision, undefined, input.baseSequenceHash);
    const sequence = SequenceGraphSchema.parse(input.sequence);
    // 允许保存含环路/未知延时的序列以便分析给出精确节点诊断；分析不会把循环当成通过。
    const design = this.saveNext(previous, previous.graph, sequence, previous.profiles, previous.scenarios, '用户编辑上电序列');
    this.store.rememberPowerReplay(scope, input.requestId, { revision: input.baseDesignRevision, hash: input.baseSequenceHash, sequence: input.sequence }, design);
    return design;
  }

  async saveScenarios(projectId: string, input: { baseDesignRevision: number; profiles: LoadProfile[]; scenarios: OperatingScenario[]; requestId: string }): Promise<PowerDesign> {
    const scope = `power-scenarios:${projectId}`;
    const replay = this.store.powerReplay<PowerDesign>(scope, input.requestId, { revision: input.baseDesignRevision, profiles: input.profiles, scenarios: input.scenarios });
    if (replay) return replay;
    const previous = this.assertCurrent(projectId, input.baseDesignRevision);
    const profiles = input.profiles.map(profile => LoadProfileSchema.parse(profile));
    const scenarios = input.scenarios.map(scenario => OperatingScenarioSchema.parse(scenario));
    const railIds = new Set(previous.graph.rails.map(rail => rail.id));
    for (const profile of profiles) if (!railIds.has(profile.railId)) throw new AppError(400, 'power_scenario_invalid', `负载配置 ${profile.name} 引用了不存在的电源轨`);
    for (const scenario of scenarios) {
      const bound = profiles.find(profile => scenario.bindings.some(binding => binding.profileId === profile.id)) ?? profiles[0];
      if (!bound) throw new AppError(400, 'power_scenario_invalid', '场景必须绑定至少一个本设计的负载配置');
      const issues = validateScenario(bound, scenario, previous.graph, profiles);
      if (issues.length) throw new AppError(400, 'power_scenario_invalid', issues.join('；'));
    }
    const design = this.saveNext(previous, previous.graph, previous.sequence, profiles, scenarios, '用户编辑负载与场景');
    this.store.rememberPowerReplay(scope, input.requestId, { revision: input.baseDesignRevision, profiles: input.profiles, scenarios: input.scenarios }, design);
    return design;
  }

  startAnalysis(projectId: string, input: { baseDesignRevision: number; scenarioId: string | null; engines: EngineKind[]; thresholdProfile: 'strict' | 'typical'; closedLoop: ClosedLoopConfig | null; requestId: string }): AnalysisRun {
    const scope = `power-analysis:${projectId}`;
    const payload = { baseDesignRevision: input.baseDesignRevision, scenarioId: input.scenarioId, engines: input.engines, thresholdProfile: input.thresholdProfile, closedLoop: input.closedLoop };
    const replay = this.store.powerReplay<{ runId: string }>(scope, input.requestId, payload);
    if (replay) return this.store.powerAnalysis(projectId, replay.runId);
    const design = this.assertCurrent(projectId, input.baseDesignRevision);
    const scenario = input.scenarioId ? (design.scenarios.find(item => item.id === input.scenarioId) ?? null) : (design.scenarios[0] ?? null);
    if (input.scenarioId && !scenario) throw new AppError(404, 'power_scenario_invalid', '所选场景不存在');
    if (input.closedLoop && !scenario) throw new AppError(400, 'power_scenario_invalid', '闭环分析必须显式选择已保存场景');
    if (input.closedLoop) {
      const limitIssues = validateClosedLoopLimits(design.graph, input.closedLoop.limits);
      if (limitIssues.length) throw new AppError(400, 'power_closed_loop_limits', limitIssues.join('；'));
    }
    // 即使组合未支持也创建运行并由 runClosedLoop 返回 explicit unsupported；绝不静默回退。
    const scenarioHash = scenarioHashFor(design, scenario);
    const run = AnalysisRunSchema.parse({
      id: newId(), projectId, designId: design.id, scenarioId: scenario?.id ?? null, scenarioHash, status: 'queued',
      request: payload,
      closedLoopConfig: input.closedLoop,
      result: null, closedLoop: null, error: null, recoveryRequired: false, createdAt: isoNow(), updatedAt: isoNow(),
    });
    this.store.createPowerAnalysis(run);
    this.store.rememberPowerReplay(scope, input.requestId, payload, { runId: run.id });
    void this.runAnalysis(run.id).catch(error => {
      try { this.store.updatePowerAnalysis(run.id, { status: 'failed', error: error instanceof Error ? error.message.slice(0, 4000) : '电源分析失败' }); } catch { /* store may be closing */ }
    });
    return this.store.powerAnalysisById(run.id);
  }

  private async runAnalysis(id: string) {
    const run = this.store.powerAnalysisById(id);
    const controller = new AbortController();
    this.jobs.set(id, controller);
    this.store.updatePowerAnalysis(id, { status: 'running' });
    try {
      const design = this.store.powerDesignById(run.projectId, run.designId);
      const request = run.request as { engines?: EngineKind[]; thresholdProfile?: 'strict' | 'typical'; scenarioId?: string | null };
      const scenario = request.scenarioId ? design.scenarios.find(item => item.id === request.scenarioId) ?? null : design.scenarios[0] ?? null;
      let closedLoop: ClosedLoopEvidence | null = null;
      if (run.closedLoopConfig) {
        if (!scenario) throw new AppError(400, 'power_scenario_invalid', '闭环分析缺少场景');
        const capability = this.closedLoopCapability(run.closedLoopConfig.engine, run.closedLoopConfig.mode);
        if (capability?.status === 'unsupported' || !capability) {
          closedLoop = unsupportedClosedLoopEvidence(run.closedLoopConfig, capability?.reason ?? '该 engine/mode 组合没有已验证的生成器和实际运行证据');
        } else {
          const result = await runClosedLoop({
            graph: design.graph, sequence: design.sequence, profiles: design.profiles, scenario,
            engine: run.closedLoopConfig.engine, mode: run.closedLoopConfig.mode,
            template: assertTemplateRecord(run.closedLoopConfig.template),
            artifactsRoot: resolve(this.artifactsRoot, 'power-closed-loop'),
            signal: controller.signal, enginePaths: this.enginePaths(),
          });
          closedLoop = closedLoopEvidence(result);
        }
      }
      const engineRuns = [];
      for (const kind of request.engines ?? []) {
        if (controller.signal.aborted) break;
        const engineRun = await this.engines.run(kind, {
          artifactsRoot: this.artifactsRoot, graph: design.graph, scenarioDurationS: scenario?.durationS ?? 0.001,
          ambientC: scenario?.environment.ambientC ?? null, signal: controller.signal, template: design.template,
        });
        engineRuns.push(engineRun);
      }
      if (controller.signal.aborted) {
        this.store.updatePowerAnalysis(id, { status: 'cancelled', error: '用户已取消；已完成引擎产物保留，但结果不作为通过证据' });
        return;
      }
      const engineVersions = Object.fromEntries(engineRuns.filter(item => item.version).map(item => [item.engine, item.version!]));
      const baseline = freeze(run.projectId, design.graph.source.projectRevision, design, run.scenarioHash, engineVersions);
      const analysis = analyze({ graph: design.graph, sequence: design.sequence, profiles: design.profiles, scenario, baseline, engines: engineRuns, thresholdProfile: request.thresholdProfile });
      if (controller.signal.aborted) {
        this.store.updatePowerAnalysis(id, { status: 'cancelled', error: '分析在完成前被取消；已完成引擎产物保留' });
        return;
      }
      this.store.updatePowerAnalysis(id, { status: 'completed', result: analysis.result, closedLoop, error: null });
    } catch (error) {
      if (controller.signal.aborted) this.store.updatePowerAnalysis(id, { status: 'cancelled', error: '已取消' });
      else this.store.updatePowerAnalysis(id, { status: 'failed', error: error instanceof Error ? error.message.slice(0, 4000) : '电源分析失败' });
    } finally {
      this.jobs.delete(id);
    }
  }

  cancelAnalysis(projectId: string, id: string): AnalysisRun {
    const run = this.store.powerAnalysis(projectId, id);
    if (['completed', 'cancelled', 'failed', 'interrupted'].includes(run.status)) return run;
    this.store.updatePowerAnalysis(id, { status: 'cancelling' });
    this.jobs.get(id)?.abort();
    if (!this.jobs.has(id)) this.store.updatePowerAnalysis(id, { status: 'cancelled', error: '已取消' });
    return this.store.powerAnalysis(projectId, id);
  }

  optimize(projectId: string, input: { baseDesignRevision: number; baselineAnalysisId: string; constraints: OptimizationConstraint; closedLoop?: ClosedLoopConfig | null; requestId: string }): OptimizationRun {
    const scope = `power-optimization:${projectId}`;
    const payload = { baseDesignRevision: input.baseDesignRevision, baselineAnalysisId: input.baselineAnalysisId, constraints: input.constraints, closedLoop: input.closedLoop ?? null };
    const replay = this.store.powerReplay<{ runId: string }>(scope, input.requestId, payload);
    if (replay) return this.store.optimization(projectId, replay.runId);
    if (input.closedLoop) return this.startClosedLoopOptimization(projectId, input as typeof input & { closedLoop: ClosedLoopConfig }, payload);
    const design = this.assertCurrent(projectId, input.baseDesignRevision);
    const baselineRun = this.store.powerAnalysis(projectId, input.baselineAnalysisId);
    if (baselineRun.status !== 'completed' || !baselineRun.result) throw new AppError(409, 'power_analysis_stale', '基线分析尚未完成');
    if (baselineRun.designId !== design.id || baselineRun.result.evaluatedGraphHash !== design.graphHash || baselineRun.result.evaluatedSequenceHash !== design.sequenceHash) throw new AppError(409, 'power_analysis_stale', '基线分析绑定旧设计；编辑后结果已失效，请重新分析');
    const scenario = baselineRun.scenarioId ? design.scenarios.find(item => item.id === baselineRun.scenarioId) ?? null : design.scenarios[0] ?? null;
    if (scenarioHashFor(design, scenario) !== baselineRun.scenarioHash) throw new AppError(409, 'power_analysis_stale', '场景已改变，基线分析失效');
    const result = optimize({ graph: design.graph, sequence: design.sequence, profiles: design.profiles, scenario, baseline: baselineRun.result, baselineAnalysisId: baselineRun.id, constraints: input.constraints });
    const run = OptimizationRunSchema.parse({ ...result.run, id: newId(), projectId, designId: design.id, baselineAnalysisId: baselineRun.id });
    this.store.saveOptimization(run);
    this.store.rememberPowerReplay(scope, input.requestId, { baseDesignRevision: input.baseDesignRevision, baselineAnalysisId: input.baselineAnalysisId, constraints: input.constraints, closedLoop: input.closedLoop ?? null }, { runId: run.id });
    return run;
  }

  private startClosedLoopOptimization(projectId: string, input: { baseDesignRevision: number; baselineAnalysisId: string; constraints: OptimizationConstraint; closedLoop: ClosedLoopConfig; requestId: string }, payload: unknown): OptimizationRun {
    const design = this.assertCurrent(projectId, input.baseDesignRevision);
    const baselineRun = this.store.powerAnalysis(projectId, input.baselineAnalysisId);
    if (baselineRun.status !== 'completed' || !baselineRun.result) throw new AppError(409, 'power_analysis_stale', '基线分析尚未完成');
    if (baselineRun.designId !== design.id || baselineRun.result.evaluatedGraphHash !== design.graphHash || baselineRun.result.evaluatedSequenceHash !== design.sequenceHash) throw new AppError(409, 'power_analysis_stale', '基线分析绑定旧设计；编辑后结果已失效');
    const scenario = baselineRun.scenarioId ? design.scenarios.find(item => item.id === baselineRun.scenarioId) ?? null : design.scenarios[0] ?? null;
    if (!scenario) throw new AppError(400, 'power_scenario_invalid', '闭环优化必须选择已保存场景');
    if (scenarioHashFor(design, scenario) !== baselineRun.scenarioHash) throw new AppError(409, 'power_analysis_stale', '场景已改变，基线分析失效');
    const limitIssues = validateClosedLoopLimits(design.graph, input.closedLoop.limits);
    if (limitIssues.length) throw new AppError(400, 'power_closed_loop_limits', limitIssues.join('；'));
    const now = isoNow();
    const run = OptimizationRunSchema.parse({
      id: newId(), projectId, designId: design.id, baselineAnalysisId: baselineRun.id, constraints: input.constraints,
      status: 'queued', proposals: [], termination: { rounds: 0, stopReason: 'no_candidate', detail: '等待闭环基线' },
      verified: false, createdAt: now, updatedAt: now, closedLoopConfig: input.closedLoop, closedLoopBaseline: null,
      frozenHashes: {
        graph: design.graphHash, sequence: design.sequenceHash, scenario: baselineRun.scenarioHash,
        profiles: hashValue(design.profiles), template: closedLoopConfigHash(input.closedLoop), requirement: String(design.graph.source.projectRevision),
      },
      missingCoverage: [], progress: { phase: 'queued', completed: 0, total: 1, message: '闭环基线排队' }, error: null, recoveryRequired: false,
    });
    this.store.saveOptimization(run);
    this.store.rememberPowerReplay(`power-optimization:${projectId}`, input.requestId, payload, { runId: run.id });
    const controller = new AbortController();
    const promise = this.runClosedLoopOptimization(projectId, run.id, scenario.id, controller).catch(error => {
      try {
        const current = this.store.optimization(projectId, run.id);
        this.store.saveOptimization({ ...current, status: 'failed', error: error instanceof Error ? error.message.slice(0, 4000) : '闭环优化失败', updatedAt: isoNow() });
      } catch { /* store may be closing */ }
    }).finally(() => { this.optimizationJobs.delete(run.id); });
    this.optimizationJobs.set(run.id, { controller, promise });
    return this.store.optimization(projectId, run.id);
  }

  private eventOptimization(run: OptimizationRun, message: string) {
    this.store.addOptimizationEvent(run.id, { type: 'state', status: run.status, phase: run.progress?.phase, message, updatedAt: run.updatedAt ?? isoNow() });
  }

  private async runClosedLoopOptimization(projectId: string, runId: string, scenarioId: string, controller: AbortController) {
    let run = this.store.optimization(projectId, runId);
    run = this.store.saveOptimization({ ...run, status: 'running', progress: { phase: 'baseline', completed: 0, total: 2, message: '运行闭环基线' }, updatedAt: isoNow() });
    this.eventOptimization(run, '闭环基线开始');
    const design = this.store.powerDesignById(projectId, run.designId);
    const scenario = design.scenarios.find(item => item.id === scenarioId);
    if (!scenario) throw new AppError(409, 'power_scenario_invalid', '优化场景已不存在');
    const config = run.closedLoopConfig;
    if (!config) throw new AppError(400, 'power_analysis_stale', '缺少闭环配置');
    const deadline = Date.now() + run.constraints.maxDurationMs;
    const totalSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(run.constraints.maxDurationMs)]);
    const budgetExpired = () => !controller.signal.aborted && totalSignal.aborted;
    const capability = this.closedLoopCapability(config.engine, config.mode);
    const baseline = !capability || capability.status === 'unsupported'
      ? null
      : await runClosedLoop({
        graph: design.graph, sequence: design.sequence, profiles: design.profiles, scenario,
        engine: config.engine, mode: config.mode, template: assertTemplateRecord(config.template),
        artifactsRoot: resolve(this.artifactsRoot, 'power-closed-loop'), signal: totalSignal, enginePaths: this.enginePaths(),
      });
    if (baseline && budgetExpired() && baseline.status !== 'completed') {
      const evidence = closedLoopEvidence(baseline);
      run = this.store.saveOptimization({ ...run, status: 'failed', closedLoopBaseline: evidence, termination: { rounds: 0, stopReason: 'budget_exhausted', detail: `总预算 ${run.constraints.maxDurationMs} ms 在 baseline 阶段耗尽` }, error: 'budget_exhausted', updatedAt: isoNow() });
      this.eventOptimization(run, '闭环总预算耗尽（baseline）'); return;
    }
    if (!baseline) {
      const evidence = unsupportedClosedLoopEvidence(config, capability?.reason ?? '该 engine/mode 组合没有已验证的生成器和实际运行证据');
      run = this.store.saveOptimization({ ...run, status: 'failed', closedLoopBaseline: evidence, termination: { rounds: 0, stopReason: 'unsupported', detail: evidence.unsupportedReason ?? 'unsupported' }, error: evidence.unsupportedReason, updatedAt: isoNow() });
      this.eventOptimization(run, '闭环组合未支持'); return;
    }
    let baselineEvidence = closedLoopEvidence(baseline);
    run = this.store.saveOptimization({ ...run, closedLoopBaseline: baselineEvidence, updatedAt: isoNow() });
    if (controller.signal.aborted) {
      run = this.store.saveOptimization({ ...run, status: 'cancelled', termination: { rounds: 0, stopReason: 'cancelled', detail: '用户取消基线' }, error: 'cancelled', updatedAt: isoNow() });
      this.eventOptimization(run, '已取消'); return;
    }
    if (baseline.status !== 'completed' || !baseline.metrics) {
      run = this.store.saveOptimization({
        ...run, status: 'failed', closedLoopBaseline: baselineEvidence,
        termination: { rounds: 0, stopReason: baseline.status === 'unsupported' ? 'unsupported' : 'no_candidate', detail: baseline.unsupportedReason ?? baseline.error ?? '基线闭环未完成' },
        error: baseline.unsupportedReason ?? baseline.error ?? 'baseline closed-loop not completed', updatedAt: isoNow(),
      });
      this.eventOptimization(run, '基线闭环不可用/失败'); return;
    }
    const baselineAnalysis = this.store.powerAnalysis(projectId, run.baselineAnalysisId);
    if (!baselineAnalysis.result) throw new AppError(409, 'power_analysis_stale', '基线分析结果缺失');
    const physical = run.constraints.candidateCapacitors.filter(candidate => run.constraints.unlockedCapacitorIds.includes(candidate.capacitorId));
    const proposals: OptimizationProposal[] = [];
    let rounds = 0, bestDroop = Math.max(0, ...baseline.metrics.loads.map(load => load.droopV ?? 0)), noImprovement = 0;
    let stopReason: OptimizationRun['termination']['stopReason'] = 'no_candidate';
    for (const candidate of physical) {
      if (controller.signal.aborted) { stopReason = 'cancelled'; break; }
      if (Date.now() > deadline || budgetExpired()) { stopReason = 'budget_exhausted'; break; }
      if (rounds >= Math.min(3, run.constraints.maxRounds)) { stopReason = 'max_rounds'; break; }
      const built = materializeCapacitorCandidate(design.graph, candidate);
      if (!built) continue;
      rounds += 1;
      run = this.store.saveOptimization({ ...run, progress: { phase: 'candidate', completed: rounds, total: Math.min(3, physical.length + 1), message: `闭环候选 ${rounds}` }, updatedAt: isoNow() });
      this.eventOptimization(run, `评估候选 ${built.edit.refdes}`);
      const candidateAnalysis = analyze({ graph: built.graph, sequence: design.sequence, profiles: design.profiles, scenario, baseline: baselineAnalysis.result.baseline, engines: [] });
      const candidateLoop = await runClosedLoop({
        graph: built.graph, sequence: design.sequence, profiles: design.profiles, scenario,
        engine: config.engine, mode: config.mode, template: assertTemplateRecord(config.template),
        artifactsRoot: resolve(this.artifactsRoot, 'power-closed-loop'), signal: totalSignal, enginePaths: this.enginePaths(),
      });
      if (controller.signal.aborted) { stopReason = 'cancelled'; break; }
      const budgetHit = budgetExpired();
      if (budgetHit && candidateLoop.status !== 'completed') { stopReason = 'budget_exhausted'; break; }
      const candidateEvidence = closedLoopEvidence(candidateLoop);
      const comparison = compareClosedLoopResults(baseline, candidateLoop, config.limits);
      const analyticalHard = analyticalHardFailures(candidateAnalysis.result);
      const unresolved = unresolvedInfluenceParts(built.graph).map(part => `${part.refdes} 未解析连接器件`);
      const hardLimitViolations = [...new Set([...comparison.hardLimitViolations, ...analyticalHard, ...unresolved])];
      const missingCoverage = [
        '环路相位/增益裕度未由 averaged transient 验证',
        '板级热/thetaJA 未由 solver 验证',
        '开关纹波与平均电感峰值不能作为饱和/纹波通过',
        ...comparison.coverageNotes,
      ];
      const solverCompleted = baseline.status === 'completed' && candidateLoop.status === 'completed' && !!candidateLoop.metrics;
      const status: OptimizationProposal['status'] = hardLimitViolations.length ? 'rejected' : solverCompleted && comparison.averagedTransientPass ? 'applicable' : 'unverified';
      const beforeWorstDroop = Math.max(0, ...baseline.metrics.loads.map(load => load.droopV ?? 0));
      const afterWorstDroop = candidateLoop.metrics ? Math.max(0, ...candidateLoop.metrics.loads.map(load => load.droopV ?? 0)) : Number.NaN;
      const improved = Number.isFinite(afterWorstDroop) && afterWorstDroop < beforeWorstDroop - 1e-12;
      const proposal: OptimizationProposal = {
        id: newId(), rank: 1, name: `${built.edit.refdes} → ${candidate.mpn}`,
        status: status === 'applicable' && !improved ? 'unverified' : status,
        summary: solverCompleted
          ? `同工况 averaged transient：最差 droop ${beforeWorstDroop.toFixed(6)} → ${Number.isFinite(afterWorstDroop) ? afterWorstDroop.toFixed(6) : '未知'} V；硬限值违规 ${hardLimitViolations.length}。`
          : `候选闭环状态 ${candidateLoop.status}；不把解析估计或其它引擎结果替代。`,
        edits: [built.edit], analysis: candidateAnalysis.result,
        improvement: {
          worstDroopBeforeV: baseline.metrics ? beforeWorstDroop : null,
          worstDroopAfterV: Number.isFinite(afterWorstDroop) ? afterWorstDroop : null,
          upstreamCurrentBeforeA: baseline.metrics?.source.peakCurrentA ?? null,
          upstreamCurrentAfterA: candidateLoop.metrics?.source.peakCurrentA ?? null,
          costDelta: null, changeCount: 1,
        },
        hardLimitViolations, tradeoffs: ['只改显式解锁实物电容；锁定/父级锁检查在 materialize 中执行。'], verifiedOptimization: false,
        rejectionReasons: hardLimitViolations.length ? hardLimitViolations : status === 'applicable' ? [] : ['闭环证据不足或未改善'],
        closedLoopBaseline: baselineEvidence, closedLoopCandidate: candidateEvidence, closedLoopComparison: comparison,
        verificationScope: 'averaged_transient', missingCoverage,
      };
      proposals.push(proposal);
      // 每完成一个昂贵候选立即持久化其 raw evidence/proposal，取消/崩溃也不丢。
      run = this.store.saveOptimization({ ...run, proposals: [...proposals], progress: { phase: 'candidate_done', completed: rounds, total: Math.min(3, physical.length), message: `候选 ${built.edit.refdes} 完成并持久化` }, updatedAt: isoNow() });
      this.eventOptimization(run, `候选 ${built.edit.refdes} 已持久化`);
      if (budgetHit) { stopReason = 'budget_exhausted'; break; }
      if (proposal.status === 'applicable' && afterWorstDroop < bestDroop - 1e-12) { bestDroop = afterWorstDroop; noImprovement = 0; }
      else noImprovement += 1;
      if (noImprovement >= 2) { stopReason = 'improvement_plateau'; break; }
    }
    const current = this.store.powerDesign(projectId);
    if (current?.id !== design.id || current.graphHash !== design.graphHash) {
      run = this.store.saveOptimization({ ...run, status: 'failed', error: '优化期间设计/修订已改变；结果绑定旧冻结设计，禁止应用', termination: { rounds, stopReason: 'interrupted', detail: '设计已改变' }, updatedAt: isoNow() });
      this.eventOptimization(run, '设计在优化期间变化'); return;
    }
    const ranked = proposals.sort((a, b) => (a.status === 'applicable' ? 0 : a.status === 'unverified' ? 1 : 2) - (b.status === 'applicable' ? 0 : b.status === 'unverified' ? 1 : 2) || (a.improvement.worstDroopAfterV ?? Infinity) - (b.improvement.worstDroopAfterV ?? Infinity)).slice(0, 3).map((p, i) => ({ ...p, rank: i + 1 }));
    const canceled = controller.signal.aborted;
    run = this.store.saveOptimization({
      ...run, status: canceled ? 'cancelled' : ranked.some(p => p.status === 'applicable') ? 'completed' : ranked.length ? 'unknown' : 'failed',
      proposals: ranked, termination: { rounds, stopReason: canceled ? 'cancelled' : stopReason === 'no_candidate' && ranked.length ? 'max_rounds' : stopReason, detail: canceled ? '用户取消' : ranked.some(p => p.status === 'applicable') ? '闭环 averaged transient 候选可用；整板 verified=false' : '没有可应用的闭环候选' },
      verified: false, progress: { phase: 'done', completed: rounds, total: Math.min(3, physical.length), message: canceled ? '已取消' : '完成' }, updatedAt: isoNow(),
    });
    this.eventOptimization(run, run.status);
  }

  private findProposal(projectId: string, proposalId: string): { run: OptimizationRun; proposal: OptimizationRun['proposals'][number] } {
    for (const run of this.store.powerOptimizations(projectId)) {
      const proposal = run.proposals.find(item => item.id === proposalId);
      if (proposal) return { run, proposal };
    }
    throw new AppError(404, 'power_proposal_missing', '未找到该优化候选');
  }

  private assertHostApplied(projectId: string, proposal: OptimizationProposal, target: PowerEdaWritebackTarget, preview: PowerEdaPreviewResult, applied: PowerEdaApplyResult) {
    const failed = !applied.verification.saved || !applied.verification.reopened || !applied.verification.closed || !applied.verification.propertiesMatch || !applied.verification.netsMatch || !applied.verification.bomMatch || !applied.verification.topologyMatch;
    if (!['applied', 'idempotent'].includes(applied.status) || !applied.changeToken || failed) {
      if (applied.changeToken) this.store.savePowerEdaRecovery(projectId, applied.changeToken, { target, previewId: preview.previewId, applied, proposalId: proposal.id }, applied.status);
      throw new AppError(409, 'power_eda_write_failed', `宿主写入未验证通过：${applied.error ?? applied.status}；token=${applied.changeToken ?? 'none'}；恢复=${applied.recovery.instructions}`);
    }
  }

  async previewEdaProposal(projectId: string, input: { baseDesignRevision: number; baseDesignId: string; baseGraphHash: string; proposalId: string; edaTarget: PowerEdaWriteTarget }): Promise<PowerEdaPreviewResult> {
    const base = this.assertCurrent(projectId, input.baseDesignRevision, input.baseGraphHash);
    if (base.id !== input.baseDesignId) throw new AppError(409, 'power_design_stale', '设计副本 ID 不一致');
    const { proposal } = this.findProposal(projectId, input.proposalId);
    if (proposal.status !== 'applicable') throw new AppError(409, 'power_proposal_unverified', '候选不是可应用状态，不能生成宿主写入预览');
    const host = await this.hostApplyProposal(projectId, base, proposal, { requestId: newId(), edaTarget: input.edaTarget, previewOnly: true });
    return host.preview;
  }

  private async hostApplyProposal(projectId: string, base: PowerDesign, proposal: OptimizationProposal, input: { requestId: string; edaTarget: { sessionId: string; hostProjectUuid: string; hostProjectPath: string; pageUuids: string[]; expectedSourceHash: string } | null; edaPreviewId?: string | null; previewOnly?: boolean }): Promise<{ target: PowerEdaWritebackTarget; preview: PowerEdaPreviewResult; applied: PowerEdaApplyResult | null }> {
    if (!this.edaWriteback) throw new AppError(409, 'power_eda_unavailable', '安全 EDA 回写桥未配置；拒绝声称宿主写入');
    if (input.edaPreviewId) {
      const stored = this.store.powerEdaPreview(projectId, input.edaPreviewId);
      if (!stored || stored.designId !== base.id || stored.proposalId !== proposal.id) throw new AppError(409, 'power_eda_stale', '宿主 preview 不存在或绑定旧设计/候选');
      const preview = stored.preview as PowerEdaPreviewResult;
      const target = stored.target as PowerEdaWritebackTarget;
      if (!input.edaTarget) throw new AppError(400, 'power_eda_target_required', 'apply 必须显式回传与 preview 相同的 target');
      const samePages = input.edaTarget.pageUuids.length === target.pageUuids.length && input.edaTarget.pageUuids.every(page => target.pageUuids.includes(page));
      if (input.edaTarget.sessionId !== target.sessionId || input.edaTarget.hostProjectUuid !== target.hostProjectUuid || input.edaTarget.hostProjectPath !== target.hostProjectPath || !samePages || input.edaTarget.expectedSourceHash !== preview.sourceHash) {
        throw new AppError(409, 'power_eda_preview_target_mismatch', 'apply target 与 preview 绑定的 target 不一致；拒绝按旧 preview 写另一个工程/图页');
      }
      if (!input.previewOnly) {
        const applied = await this.edaWriteback.apply({ target, preview, requestId: input.requestId });
        this.assertHostApplied(projectId, proposal, target, preview, applied);
        return { target, preview, applied };
      }
      return { target, preview, applied: null };
    }
    if (!input.edaTarget) throw new AppError(400, 'power_eda_target_required', '宿主写入需要显式 session/project path/page/source hash 绑定');
    const baseline = this.store.powerWritebackBaseline(projectId, base.id);
    if (!baseline) throw new AppError(409, 'power_eda_untrusted', '当前设计没有导入时冻结的写桥基线；不能把当前宿主当历史基线，请重新只读导入');
    if (input.edaTarget.expectedSourceHash !== baseline.baseline.writebackHash) throw new AppError(409, 'power_eda_stale', 'expectedSourceHash 必须等于导入时冻结的写桥 baseline hash');
    if (input.edaTarget.sessionId !== baseline.baseline.sessionId || input.edaTarget.hostProjectUuid !== baseline.baseline.hostProjectUuid || input.edaTarget.hostProjectPath !== baseline.baseline.hostProjectPath) throw new AppError(409, 'power_eda_stale', '回写 session/工程/path 与冻结基线不一致');
    if (input.edaTarget.pageUuids.length !== baseline.baseline.pageUuids.length || input.edaTarget.pageUuids.some(page => !baseline.baseline.pageUuids.includes(page))) throw new AppError(409, 'power_eda_stale', '回写图页与冻结基线不一致');
    const target: PowerEdaWritebackTarget = {
      sessionId: input.edaTarget.sessionId,
      hostProjectUuid: input.edaTarget.hostProjectUuid,
      hostProjectPath: input.edaTarget.hostProjectPath,
      pageUuids: input.edaTarget.pageUuids,
      template: base.template,
    };
    const readback = await this.edaWriteback.readback({ target });
    if (readback.status !== 'ok' || !readback.snapshot || !readback.sourceHash) throw new AppError(409, 'power_eda_conflict', readback.error ?? '宿主回读失败/冲突，拒绝写入');
    if (readback.sourceHash !== baseline.baseline.writebackHash) throw new AppError(409, 'power_eda_conflict', `宿主当前 source hash ${readback.sourceHash} 与导入时写桥基线 ${baseline.baseline.writebackHash} 不一致（手工改图/旧基线）`);
    const actions: PowerEdaWriteAction[] = [];
    for (const edit of proposal.edits) {
      if (!edit.candidateData) throw new AppError(400, 'power_eda_unsupported', '候选没有实物参数，不能宿主写入');
      const part = base.graph.parts.find(item => item.id === edit.partId || item.id === edit.candidateData!.capacitorId);
      if (!part?.hostIds.rawPrimitiveId || !part.hostIds.pageUuid) throw new AppError(409, 'power_eda_stale', `${edit.refdes} 缺 rawPrimitiveId/pageUuid，不能安全绑定宿主图元`);
      if (!input.edaTarget.pageUuids.includes(part.hostIds.pageUuid)) throw new AppError(409, 'power_eda_stale', `${part.refdes} 所在图页未包含在回写绑定中`);
      const component = readback.snapshot.components.find(item => item.hostId === part.id || item.rawPrimitiveId === part.hostIds.rawPrimitiveId);
      if (!component || component.refdes !== part.refdes) throw new AppError(409, 'power_eda_conflict', `宿主未找到匹配 ${part.refdes}，拒绝写入`);
      if (edit.kind === 'add_parallel_capacitor') {
        const parallel = edit.candidateData.parallelDevice;
        if (!parallel) throw new AppError(400, 'power_eda_unsupported', '并联电容动作缺少真实库器件 parallelDevice 参数');
        const pin1 = component.pins.find(pin => pin.number === '1')?.net ?? component.pins[0]?.net ?? null;
        const pin2 = component.pins.find(pin => pin.number === '2')?.net ?? component.pins[1]?.net ?? null;
        if (component.pins.length !== 2 || !pin1 || !pin2 || pin1 === pin2) {
          throw new AppError(409, 'power_eda_unsupported', `锚点 ${component.refdes} 必须有两条已连接且不同的网络才能安全并联`);
        }
        actions.push({
          kind: 'add_parallel_capacitor',
          actionId: `${part.id}:parallel:${edit.refdes}`,
          anchor: { hostId: part.id, rawPrimitiveId: part.hostIds.rawPrimitiveId, pageUuid: part.hostIds.pageUuid, refdes: part.refdes },
          device: {
            libraryUuid: parallel.libraryUuid,
            deviceUuid: parallel.deviceUuid,
            symbolUuid: parallel.symbolUuid,
            footprintUuid: parallel.footprintUuid,
            name: parallel.name,
            mpn: parallel.mpn,
            manufacturer: parallel.manufacturer,
            supplierPart: parallel.supplierPart,
            properties: {
              Value: formatCapacitanceValue(edit.candidateData.capacitanceF),
              capacitanceF: edit.candidateData.capacitanceF,
              esrOhm: edit.candidateData.esrOhm,
              eslH: edit.candidateData.eslH,
              ratedVoltageV: edit.candidateData.ratedVoltageV,
              tolerancePct: edit.candidateData.tolerancePct,
              tempDeratingPct: edit.candidateData.tempDeratingPct,
              biasDeratingPct: edit.candidateData.biasDeratingPct,
              conditions: edit.candidateData.conditions,
              modelSource: 'user',
              'Supplier Footprint': parallel.supplierFootprint,
            },
          },
          refdes: edit.refdes,
          nets: { pin1, pin2 },
          nonPolarized: true,
        });
        continue;
      }
      const genericValuePart = !part.mpn && !part.library.libraryUuid && !part.library.deviceUuid
        && !component.mpn && !component.library.libraryUuid && !component.library.deviceUuid
        && (component.properties.Value !== undefined || part.properties.Value !== undefined);
      if (!genericValuePart) throw new AppError(409, 'power_eda_unsupported', '首版 P1 只允许无 MPN/库身份的泛型可编辑值器件；带 MPN/库映射的器件改值会与 BOM/型号不一致，必须走真实库器件并联（add_parallel_capacitor）或替代能力，当前明确拒绝');
      const fields: Record<string, string | number> = {
        Value: formatCapacitanceValue(edit.candidateData.capacitanceF),
        capacitanceF: edit.candidateData.capacitanceF, esrOhm: edit.candidateData.esrOhm, eslH: edit.candidateData.eslH,
        ratedVoltageV: edit.candidateData.ratedVoltageV, tolerancePct: edit.candidateData.tolerancePct,
        tempDeratingPct: edit.candidateData.tempDeratingPct, biasDeratingPct: edit.candidateData.biasDeratingPct,
        conditions: edit.candidateData.conditions, modelSource: 'user',
      };
      for (const [property, after] of Object.entries(fields)) {
        const before = component.properties[property] ?? part.properties[property] ?? null;
        if (before === after) continue;
        actions.push({
          kind: 'set_property', actionId: `${part.id}:${property}`, property, before, after,
          component: { hostId: part.id, rawPrimitiveId: part.hostIds.rawPrimitiveId, pageUuid: part.hostIds.pageUuid, refdes: part.refdes },
        });
      }
    }
    if (!actions.length) throw new AppError(409, 'power_eda_unsupported', '没有可映射的同器件属性动作；不把 MPN 文本替换当器件替换');
    const preview = await this.edaWriteback.preview({ target, expectedSourceHash: readback.sourceHash, actions, proposalId: proposal.id });
    if (preview.status !== 'ready') throw new AppError(409, 'power_eda_conflict', `宿主预览未通过：${preview.blockedReasons.join('；')}`);
    if (input.previewOnly) {
      this.store.savePowerEdaPreview(projectId, base.id, proposal.id, preview, target);
      return { target, preview, applied: null };
    }
    if (!input.edaPreviewId) throw new AppError(409, 'power_eda_preview_required', '宿主写入前必须先生成并审阅 preview；不能在同一请求里预览后立即写');
    const applied = await this.edaWriteback.apply({ target, preview, requestId: input.requestId });
    this.assertHostApplied(projectId, proposal, target, preview, applied);
    return { target, preview, applied };
  }

  async applyProposal(projectId: string, input: { baseDesignRevision: number; baseDesignId: string; baseGraphHash: string; proposalId: string; requestId: string; allowEdaWrite: boolean; edaTarget: { sessionId: string; hostProjectUuid: string; hostProjectPath: string; pageUuids: string[]; expectedSourceHash: string } | null; edaPreviewId: string | null }): Promise<{ design: PowerDesign; change: EdaChangeRecord; analysis: AnalysisResult | null; verificationRunId: string | null }> {
    const scope = `power-apply:${projectId}`;
    const replay = this.store.powerReplay<{ designId: string; changeId: string }>(scope, input.requestId, input);
    if (replay) {
      const design = this.store.powerDesignById(projectId, replay.designId);
      const change = this.store.powerChange(projectId, replay.changeId);
      return { design, change, analysis: this.store.powerAnalyses(projectId).find(item => item.designId === design.id && item.status === 'completed')?.result ?? null, verificationRunId: null };
    }
    const base = this.assertCurrent(projectId, input.baseDesignRevision, input.baseGraphHash);
    if (base.id !== input.baseDesignId) throw new AppError(409, 'power_design_stale', '设计副本 ID 与当前修订不一致');
    const { run: proposalRun, proposal } = this.findProposal(projectId, input.proposalId);
    if (proposal.status === 'rejected') throw new AppError(409, 'power_proposal_rejected', '该候选已被硬限值拒绝，不能应用');
    if (proposal.status !== 'applicable') throw new AppError(409, 'power_proposal_unverified', '该候选仍为未验证，不能应用；请先解决锚定未知项或提供适用稳定性证据');
    if (proposalRun.constraints.requireStableBeforeApply && proposal.analysis.domains.loop.status !== 'pass') throw new AppError(409, 'power_analysis_stale', '策略要求稳定性证据，但候选环路仍未验证；不能把未验证候选标为可应用');
    if (!proposal.edits.length || proposal.edits.some(edit => !edit.physicalCandidate || !edit.candidateData)) throw new AppError(409, 'power_apply_unsupported', '纯数值扫描不能应用；必须选择具有 MPN/ESR/ESL/耐压/降额证据的实物候选');
    if (proposal.analysis.baseline.graphHash !== base.graphHash || proposal.analysis.baseline.sequenceHash !== base.sequenceHash) throw new AppError(409, 'power_analysis_stale', '候选绑定的原始基线图/序列哈希与当前设计不一致');
    if (proposal.analysis.baseline.designId !== base.id || proposal.analysis.baseline.designRevision !== base.revision) throw new AppError(409, 'power_analysis_stale', '候选绑定的设计副本身份与当前设计不一致');
    if (proposal.analysis.baseline.requirementRevision !== this.project(projectId).revision) throw new AppError(409, 'power_design_stale', '候选绑定的需求修订已过期');
    if (proposalRun.designId !== base.id) throw new AppError(409, 'power_analysis_stale', '优化运行绑定旧设计副本');
    const proposalBaselineRun = this.store.powerAnalysis(projectId, proposalRun.baselineAnalysisId);
    if (proposalBaselineRun.designId !== base.id || proposalBaselineRun.result?.evaluatedSequenceHash !== base.sequenceHash) throw new AppError(409, 'power_analysis_stale', '优化基线分析绑定旧序列/设计');
    if (proposalRun.closedLoopConfig) {
      const frozen = proposalRun.frozenHashes;
      if (frozen.sequence !== base.sequenceHash || frozen.profiles !== hashValue(base.profiles) || frozen.scenario !== proposalBaselineRun.scenarioHash || frozen.template !== closedLoopConfigHash(proposalRun.closedLoopConfig)) throw new AppError(409, 'power_analysis_stale', '闭环优化的 graph/sequence/profiles/scenario/template 冻结身份已变化；禁止应用旧候选');
    }
    const scenarioObj = base.scenarios.find(item => scenarioHashFor(base, item) === proposal.analysis.scenarioHash) ?? null;
    if (!scenarioObj) throw new AppError(409, 'power_analysis_stale', '候选场景在当前设计中已改变，不能按原场景复验');
    if (scenarioHashFor(base, scenarioObj) !== proposal.analysis.scenarioHash) throw new AppError(409, 'power_analysis_stale', '候选场景身份不一致');
    const graph = structuredClone(base.graph);
    for (const edit of proposal.edits) {
      if (edit.pinChange || edit.kind === 'part_substitution') throw new AppError(409, 'power_apply_unsupported', '引脚变化的器件替代必须作为独立候选明确审核，当前候选不能静默替换');
      const data = edit.candidateData!;
      const eligibility = capacitorEligibility(graph, data.capacitorId);
      if (!eligibility.ok || !eligibility.cap || !eligibility.part) throw new AppError(409, 'power_apply_conflict', `候选不满足锁定/解锁与父级约束：${eligibility.reasons.join('；') || '电容不存在'}`);
      const applied = applyCapacitorCandidateToGraph(
        graph,
        data.capacitorId,
        data,
        { capacitanceF: data.capacitanceF, esrOhm: data.esrOhm, eslH: data.eslH, ratedVoltageV: data.ratedVoltageV },
        { lockApplied: true, parallelRefdes: edit.kind === 'add_parallel_capacitor' ? edit.refdes : undefined },
      );
      if (!applied) throw new AppError(409, 'power_apply_conflict', `候选 ${edit.refdes} 无法应用到设计图`);
    }
    const design = this.makeDesign(projectId, base, graph, base.sequence, base.profiles, base.scenarios, `应用优化候选 ${proposal.name}`);
    if (design.graph.source.projectRevision !== this.project(projectId).revision) throw new AppError(409, 'power_design_stale', '应用前的需求修订已改变');
    const verificationAnalysis = proposalRun.closedLoopConfig ? null : analyze({ graph: design.graph, sequence: design.sequence, profiles: design.profiles, scenario: scenarioObj, baseline: freeze(projectId, design.graph.source.projectRevision, design, proposal.analysis.scenarioHash), engines: [] });
    if (verificationAnalysis && verificationAnalysis.result.scenarioHash !== proposal.analysis.scenarioHash) throw new AppError(409, 'power_analysis_stale', '复验场景哈希与候选不一致');
    let host: Awaited<ReturnType<PowerService['hostApplyProposal']>> | null = null;
    let change: EdaChangeRecord;
    const verificationRun = verificationAnalysis ? AnalysisRunSchema.parse({
      id: newId(), projectId, designId: design.id, scenarioId: scenarioObj.id, scenarioHash: proposal.analysis.scenarioHash, status: 'completed',
      request: { baseDesignRevision: design.revision, scenarioId: scenarioObj.id, engines: [], thresholdProfile: 'strict', requestId: newId() },
      result: verificationAnalysis.result, error: null, recoveryRequired: false, createdAt: isoNow(), updatedAt: isoNow(),
    }) : null;
    try {
      host = input.allowEdaWrite ? await this.hostApplyProposal(projectId, base, proposal, input) : null;
      if (host && !host.applied) throw new AppError(500, 'power_eda_write_failed', '宿主写入路径未返回回读结果');
      change = EdaChangeSchema.parse({
        id: newId(), projectId, baseDesignId: base.id, resultingDesignId: design.id, proposalId: proposal.id,
        status: 'applied', edits: proposal.edits, beforeGraphHash: base.graphHash, afterGraphHash: design.graphHash,
        edaWrite: host ? 'verified' : 'not_requested',
        edaDetail: host ? (proposal.edits.some(edit => edit.kind === 'add_parallel_capacitor') ? '宿主真实库并联电容写入已保存/重开/回读验证；工作台设计副本同步记录' : '宿主泛型值器件 Value/物理属性写入已保存/重开/回读验证；工作台设计副本同步记录') : '只应用到工作台设计副本；未请求宿主写入',
        requestId: input.requestId, createdAt: isoNow(), undoneAt: null,
        hostTarget: host ? {
          sessionId: host.target.sessionId, hostProjectUuid: host.target.hostProjectUuid,
          hostProjectPath: host.target.hostProjectPath, pageUuids: host.target.pageUuids,
          expectedSourceHash: (host.target as unknown as { expectedSourceHash?: string }).expectedSourceHash ?? this.store.powerWritebackBaseline(projectId, base.id)?.baseline.writebackHash ?? base.graph.source.sourceHash,
        } : null,
        hostChangeToken: host?.applied!.changeToken ?? null,
        hostSourceHashBefore: host?.applied!.sourceHashBefore ?? null,
        hostSourceHashAfter: host?.applied!.sourceHashAfter ?? null,
        hostVerified: host ? true : false,
        hostRecovery: host?.applied!.recovery.instructions ?? null,
      });
      this.store.transaction(() => {
        const still = this.current(projectId);
        if (still.id !== base.id || still.revision !== base.revision || still.graphHash !== base.graphHash) throw new AppError(409, 'power_apply_conflict', '应用期间当前设计已变化；未写入任何内容');
        this.store.insertPowerDesign(design, true, this.project(projectId).revision);
        this.store.savePowerChange(change);
        if (verificationRun) this.store.createPowerAnalysis(verificationRun);
        if (host?.applied!.readback && host.applied.sourceHashAfter) {
          this.store.savePowerWritebackBaseline(projectId, design.id, design.graph.source.sourceHash, host.applied.sourceHashAfter, host.applied.readback, host.target);
        }
        this.store.rememberPowerReplay(scope, input.requestId, input, { designId: design.id, changeId: change.id });
      });
    } catch (error) {
      if (host?.applied!.changeToken) {
        this.store.savePowerEdaRecovery(projectId, host.applied.changeToken, { target: host.target, previewId: host.preview.previewId, applied: host.applied, designId: base.id }, 'compensating');
        try {
          const compensation = await this.edaWriteback!.undo({ target: host.target, changeToken: host.applied.changeToken, expectedAfterSourceHash: host.applied.sourceHashAfter ?? host.applied.expectedAfterHash, requestId: `${input.requestId}-compensate` });
          const ok = ['undone', 'idempotent'].includes(compensation.status) && compensation.verification.saved && compensation.verification.reopened && compensation.verification.closed && compensation.verification.propertiesMatch && compensation.verification.netsMatch && compensation.verification.topologyMatch && compensation.verification.bomMatch && compensation.sourceHashAfter === host.applied!.sourceHashBefore;
          if (!ok) throw new Error(`undo status=${compensation.status}, restoredHash=${compensation.sourceHashAfter ?? 'none'}, expected=${host.applied!.sourceHashBefore}, error=${compensation.error ?? 'none'}`);
          this.store.savePowerEdaRecovery(projectId, host.applied.changeToken, { target: host.target, previewId: host.preview.previewId, applied: host.applied, compensation, designId: base.id }, 'compensated');
        } catch (compensation) {
          const record = { target: host.target, previewId: host.preview.previewId, applied: host.applied, compensationError: compensation instanceof Error ? compensation.message : String(compensation), designId: base.id };
          this.store.savePowerEdaRecovery(projectId, host.applied.changeToken, record, 'recovery_required');
          throw new AppError(500, 'power_eda_compensation_failed', `宿主写入后数据库失败，且补偿/回读未全部通过；已保存 changeToken=${host.applied.changeToken} 与宿主目标供恢复：${record.compensationError}`);
        }
      }
      throw error;
    }
    if (host && !host.applied?.readback && host.applied?.sourceHashAfter) {
      // 桥没有随 apply 返回可持久化 snapshot 时，立即回读一次；失败则明确不留下“可继续写”的假基线。
      const rb = await this.edaWriteback!.readback({ target: host.target, expectedSourceHash: host.applied.sourceHashAfter });
      if (rb.status === 'ok' && rb.snapshot && rb.sourceHash === host.applied.sourceHashAfter) {
        this.store.savePowerWritebackBaseline(projectId, design.id, design.graph.source.sourceHash, rb.sourceHash, rb.snapshot, host.target);
      }
    }
    let verificationRunId: string | null = null;
    if (proposalRun.closedLoopConfig) {
      try {
        const queued = this.startAnalysis(projectId, {
          baseDesignRevision: design.revision, scenarioId: scenarioObj.id, engines: [], thresholdProfile: 'strict',
          closedLoop: proposalRun.closedLoopConfig, requestId: newId(),
        });
        verificationRunId = queued.id;
      } catch { verificationRunId = null; }
      return { design, change, analysis: null, verificationRunId };
    }
    return { design, change, analysis: verificationAnalysis?.result ?? null, verificationRunId };
  }

  async undo(projectId: string, input: { baseDesignRevision: number; expectedAfterGraphHash: string; requestId: string }): Promise<{ design: PowerDesign; change: EdaChangeRecord }> {
    const scope = `power-undo:${projectId}`;
    const replay = this.store.powerReplay<{ designId: string; changeId: string }>(scope, input.requestId, input);
    if (replay) return { design: this.store.powerDesignById(projectId, replay.designId), change: this.store.powerChange(projectId, replay.changeId) };
    const current = this.assertCurrent(projectId, input.baseDesignRevision);
    const change = this.store.powerChanges(projectId).find(item => item.status === 'applied');
    if (!change) throw new AppError(404, 'power_apply_conflict', '没有可撤回的、由本应用创建的变更');
    if (current.id !== change.resultingDesignId || current.graphHash !== change.afterGraphHash || current.graphHash !== input.expectedAfterGraphHash) {
      throw new AppError(409, 'power_undo_conflict', '当前设计已被用户手工修改或不是该变更的后态；拒绝覆盖，保留用户编辑');
    }
    if (change.proposalId == null) throw new AppError(409, 'power_undo_conflict', '该变更没有可逆的候选记录');
    const base = this.store.powerDesignById(projectId, change.baseDesignId);
    let hostUndone = false;
    if (change.hostChangeToken && change.hostTarget) {
      if (!this.edaWriteback) throw new AppError(409, 'power_eda_unavailable', '宿主回写桥不可用，拒绝只撤回设计副本而留下宿主变更');
      if (!change.hostSourceHashAfter) throw new AppError(409, 'power_undo_conflict', '缺少宿主写入后哈希，不能安全撤回');
      const target: PowerEdaWritebackTarget = {
        sessionId: change.hostTarget.sessionId,
        hostProjectUuid: change.hostTarget.hostProjectUuid,
        hostProjectPath: change.hostTarget.hostProjectPath,
        pageUuids: change.hostTarget.pageUuids,
        template: current.template,
      };
      const hostUndo = await this.edaWriteback.undo({ target, changeToken: change.hostChangeToken, expectedAfterSourceHash: change.hostSourceHashAfter, requestId: input.requestId });
      if (!['undone', 'idempotent'].includes(hostUndo.status) || !hostUndo.verification.saved || !hostUndo.verification.reopened || !hostUndo.verification.closed || !hostUndo.verification.propertiesMatch || !hostUndo.verification.netsMatch || !hostUndo.verification.topologyMatch || !hostUndo.verification.bomMatch || hostUndo.sourceHashAfter !== change.hostSourceHashBefore) {
        this.store.savePowerEdaRecovery(projectId, change.hostChangeToken, { target, applied: hostUndo }, hostUndo.status === 'conflict' ? 'undo_conflict' : 'undo_incomplete');
        throw new AppError(409, 'power_undo_conflict', `宿主撤回未验证通过：${hostUndo.error ?? hostUndo.status}；保留当前设计副本`);
      }
      hostUndone = true;
    }
    const design = this.makeDesign(projectId, current, base.graph, base.sequence, base.profiles, base.scenarios, `撤回应用变更 ${change.id.slice(0, 8)}`);
    const undone = EdaChangeSchema.parse({ ...change, status: 'undone', undoneAt: isoNow() });
    try {
      this.store.transaction(() => {
        const still = this.current(projectId);
        if (still.id !== current.id || still.revision !== current.revision || still.graphHash !== current.graphHash || still.graphHash !== input.expectedAfterGraphHash) throw new AppError(409, 'power_undo_conflict', '撤回期间设计已变化；未写入任何内容');
        this.store.insertPowerDesign(design, true, this.project(projectId).revision);
        this.store.updatePowerChange(undone);
        this.store.copyPowerWritebackBaseline(projectId, change.baseDesignId, design.id, design.graph.source.sourceHash);
        this.store.rememberPowerReplay(scope, input.requestId, input, { designId: design.id, changeId: undone.id });
      });
    } catch (error) {
      if (hostUndone && change.hostChangeToken) {
        this.store.savePowerEdaRecovery(projectId, change.hostChangeToken, { target: change.hostTarget, designId: current.id, note: 'host 已撤销但 DB 撤回失败；禁止重复写回' }, 'db_undo_failed_host_undone');
        throw new AppError(500, 'power_undo_db_failed', `宿主已撤回，但工作台数据库撤回失败；已保存恢复记录 changeToken=${change.hostChangeToken}，请人工核对后修复 DB，禁止盲目重写宿主`);
      }
      throw error;
    }
    return { design, change: undone };
  }

  async importMeasurement(projectId: string, input: { fileName: string; csvText: string; conditions: MeasurementRecord['conditions'] }): Promise<MeasurementRecord> {
    const current = this.current(projectId);
    if (input.conditions.designRevision > current.revision) throw new AppError(409, 'power_design_stale', `测量声明 D${input.conditions.designRevision} 高于当前 D${current.revision}`);
    // 允许候选前后不同设计修订；实验条件必须匹配才可做差值，修订不同本身不拒绝。
    const design = input.conditions.designRevision === current.revision ? current : this.store.powerDesignByRevision(projectId, input.conditions.designRevision);
    const conditionIssues = measurementConditionsValid(input.conditions);
    if (conditionIssues.length) throw new AppError(400, 'power_measurement_invalid', conditionIssues.join('；'));
    const boundScenario = design.scenarios.find(scenario => scenarioHashFor(design, scenario) === input.conditions.scenarioHash);
    if (!boundScenario) throw new AppError(409, 'power_measurement_mismatch', '测量的场景哈希没有绑定当前设计中的任何已保存场景；不能计算优化增益');
    let parsed;
    try { parsed = parseMeasurementCsv(input.csvText); }
    catch (error) { throw new AppError(400, 'power_measurement_invalid', error instanceof Error ? error.message : '测量 CSV 无法解析'); }
    const previous = this.store.powerMeasurements(projectId).find(item => item.conditions.testPoint === input.conditions.testPoint) ?? null;
    const temporary = buildMeasurementRecord({ id: newId(), projectId, designId: design.id, conditions: input.conditions, parsed, csvText: input.csvText, comparison: { match: 'no_baseline', reasons: [], absolute: {}, absoluteUnits: {}, relative: null, relativeUnit: 'percent', zeroBaseline: false, sideBySideOnly: true } });
    const comparison = compareMeasurement(temporary, previous, design.graph);
    const record = MeasurementRecordSchema.parse({ ...temporary, comparison });
    this.store.saveMeasurement(record);
    return record;
  }

  async export(projectId: string): Promise<{ artifacts: { id: string; name: string; mediaType: string }[]; exportedAt: string }> {
    const design = this.current(projectId);
    const exportedAt = isoNow(), snapshotId = randomUUID();
    const analyses = this.store.powerAnalyses(projectId).filter(item => item.designId === design.id);
    const latest = analyses.find(item => item.status === 'completed') ?? null;
    const bundle = {
      format: 'harderagent-power-export-v1', exportedAt, project: this.project(projectId), design,
      analyses, optimizations: this.store.powerOptimizations(projectId), measurements: this.store.powerMeasurements(projectId),
      changes: this.store.powerChanges(projectId), engines: await this.engines.cachedAvailability(),
      closedLoopTemplates: this.store.closedLoopTemplates(projectId),
      writebackBaseline: this.store.powerWritebackBaseline(projectId, design.id)?.baseline ?? null,
      disclaimers: [
        '解析预算为确定性估计，不是 SPICE/Simulink 结果；只有 engineRuns/closedLoop 中 status=completed 的条目是真实运行证据。',
        '闭环仅覆盖声明的 averaged transient 子集；不含开关纹波、板级热、vendor loop 或完整 EN/PGOOD 时序。',
        '宿主写入仅在 change.edaWrite=verified 且 hostVerified=true 时成立；其他变更只应用到工作台设计副本。',
      ],
    };
    const directory = resolve(this.artifactsRoot, APPLY_ARTIFACT_ROOT);
    await mkdir(directory, { recursive: true });
    const json = JSON.stringify(bundle, null, 2);
    const md = this.markdown(bundle, latest);
    const entries = [];
    for (const [extension, mediaType, content] of [['json', 'application/json', json], ['md', 'text/markdown; charset=utf-8', md]] as const) {
      const id = randomUUID(), name = `power-design-D${design.revision}-${snapshotId.slice(0, 8)}.${extension}`, file = `${id}.${extension}`;
      await writeFile(join(directory, file), content, 'utf8');
      const artifact = { id, projectId, revision: design.graph.source.projectRevision, kind: extension === 'json' ? 'power-json' as const : 'power-markdown' as const, name, mediaType, size: Buffer.byteLength(content), source: 'local' as const, createdAt: exportedAt };
      entries.push({ artifact, file: join(APPLY_ARTIFACT_ROOT, file) });
    }
    this.store.addArtifacts(entries);
    return { artifacts: entries.map(item => ({ id: item.artifact.id, name: item.artifact.name, mediaType: item.artifact.mediaType })), exportedAt };
  }

  private markdown(bundle: any, analysisRun: AnalysisRun | null) {
    const analysis = analysisRun?.result ?? null;
    const lines = [`# Harder 电源树设计报告`, '', `- 工程：${bundle.project.name}`, `- 需求修订：R${bundle.project.revision}`, `- 电源设计：D${bundle.design.revision}（${bundle.design.id}）`, `- 模板：${bundle.design.template}`, `- 导出时间：${bundle.exportedAt}`, ''];
    lines.push('## 分析状态', '');
    if (analysis) {
      lines.push(`- 结论：**${analysis.status}**（${analysis.verificationLevel}，verified=${analysis.verified}）`, `- 场景哈希：\`${analysis.scenarioHash}\``, `- 基线图哈希：\`${analysis.baseline.graphHash}\``, '');
      lines.push('| 域 | 状态 | 摘要 |', '|---|---|---|');
      for (const [name, domain] of Object.entries(analysis.domains)) lines.push(`| ${name} | ${domain.status} | ${domain.summary.replace(/\|/g, '/')} |`);
      lines.push('', '## 轨道预算', '', '| 轨道 | 电压 V | 已知电流 A | 限值 A | 状态 |', '|---|---|---|---|---|');
      for (const rail of analysis.railBudgets) lines.push(`| ${rail.name} | ${rail.voltageV ?? '—'} | ${rail.knownCurrentA ?? '—'} | ${rail.limitA ?? '—'} | ${rail.status} |`);
      if (analysis.blockingUnknowns.length) { lines.push('', '## 未知/阻塞项', ''); for (const item of analysis.blockingUnknowns) lines.push(`- ${item}`); }
    } else lines.push('尚无完成的电源分析；不得把未运行标成通过。');
    if (analysisRun?.closedLoop) {
      const loop = analysisRun.closedLoop;
      lines.push('', '## 闭环 solver 证据', '', `- 引擎/模式：${loop.engine}/${loop.mode}`, `- 状态：${loop.status}`, `- scope：${loop.scope ?? '—'}`, `- 版本：${loop.version ?? '—'}`, `- 证据哈希：${Object.entries(loop.inputHashes).map(([k, v]) => `${k}:${String(v).slice(0, 12)}`).join('，')}`, `- 边界：${loop.unsupportedReason ?? loop.error ?? loop.fidelity}`, '');
    }
    lines.push('', '## 优化候选', '', '| 排名 | 状态 | 修改 | 解析 verified | 闭环比较 | 硬限值 |', '|---|---|---|---|---|---|');
    for (const run of bundle.optimizations) for (const proposal of run.proposals) {
      const comparison = proposal.closedLoopComparison;
      lines.push(`| ${proposal.rank} | ${proposal.status} | ${proposal.name.replace(/\|/g, '/')} | ${proposal.verifiedOptimization} | ${comparison ? `${comparison.baselineStatus}→${comparison.candidateStatus}, pass=${comparison.averagedTransientPass}` : '未运行'} | ${(proposal.hardLimitViolations.join('；') || '—').replace(/\|/g, '/')} |`);
    }
    lines.push('', '## 边界说明', ''); for (const item of bundle.disclaimers) lines.push(`- ${item}`);
    return lines.join('\n');
  }

  cancelOptimization(projectId: string, id: string): OptimizationRun {
    const run = this.store.optimization(projectId, id);
    if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)) return run;
    const job = this.optimizationJobs.get(id);
    job?.controller.abort();
    if (!job) return this.store.saveOptimization({ ...run, status: 'cancelled', termination: { ...run.termination, stopReason: 'cancelled', detail: '无可取消的活动任务，标记为 cancelled' }, error: 'cancelled', updatedAt: isoNow() });
    return this.store.saveOptimization({ ...run, status: 'cancelling', progress: run.progress ? { ...run.progress, phase: 'cancelling', message: '正在取消闭环子进程' } : null, updatedAt: isoNow() });
  }
  optimizationEvents(projectId: string, id: string, after = 0) { this.store.optimization(projectId, id); return this.store.optimizationEvents(id, after); }
  async optimizationArtifact(projectId: string, id: string, path: string): Promise<{ content: Buffer; name: string }> {
    const run = this.store.optimization(projectId, id);
    const allowed = new Set([
      ...(run.closedLoopBaseline?.artifacts.map(item => item.path) ?? []),
      ...run.proposals.flatMap(proposal => proposal.closedLoopCandidate?.artifacts.map(item => item.path) ?? []),
    ]);
    if (!allowed.has(path)) throw new AppError(404, 'power_engine_artifact_missing', '该优化没有这条闭环产物记录');
    const target = resolve(path), root = resolve(this.artifactsRoot, 'power-closed-loop'), rel = relative(root, target);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new AppError(403, 'invalid_artifact', '闭环产物不在受控目录');
    return { content: await readFile(target), name: path.split(/[\\/]/).at(-1) ?? 'artifact' };
  }
  async closedLoopArtifact(projectId: string, analysisId: string, path: string): Promise<{ content: Buffer; name: string }> {
    const run = this.store.powerAnalysis(projectId, analysisId);
    const allowed = new Set(run.closedLoop?.artifacts.map(item => item.path) ?? []);
    if (!allowed.has(path)) throw new AppError(404, 'power_engine_artifact_missing', '该分析没有这条闭环产物记录');
    const target = resolve(path), root = resolve(this.artifactsRoot, 'power-closed-loop'), rel = relative(root, target);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new AppError(403, 'invalid_artifact', '闭环产物不在受控目录');
    const content = await readFile(target);
    return { content, name: path.split(/[\\/]/).at(-1) ?? 'artifact' };
  }
  async engineStatus(force = false): Promise<EngineAvailability[]> { return this.engines.availability(force); }
  /** Bounded drain: abort children/analyses, let their finally blocks persist final state before Store.close. */
  async close(): Promise<void> {
    for (const controller of this.jobs.values()) controller.abort();
    for (const job of this.optimizationJobs.values()) job.controller.abort();
    const deadline = Date.now() + 20000;
    while ((this.jobs.size || this.optimizationJobs.size) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  }
  async engineArtifact(projectId: string, analysisId: string, path: string): Promise<{ content: Buffer; name: string }> {
    const run = this.store.powerAnalysis(projectId, analysisId);
    const allowed = new Set(run.result?.engineRuns.flatMap(engine => engine.artifactNames) ?? []);
    if (!allowed.has(path)) throw new AppError(404, 'power_engine_artifact_missing', '该分析没有这条引擎产物记录');
    const root = resolve(this.artifactsRoot), target = resolve(root, path), rel = relative(root, target);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new AppError(403, 'invalid_artifact', '引擎产物路径不被允许');
    const content = await readFile(target);
    return { content, name: path.split('/').at(-1) ?? 'artifact.txt' };
  }
  async importArchive(projectId: string, input: { baseRevision: number; template: PowerGraph['template']; filePath: string; mergeIntoExisting?: boolean }): Promise<PowerDesign> {
    const snapshot = await parseEprj2Project(input.filePath);
    return this.importSnapshot(projectId, input.baseRevision, input.template, snapshot, input.mergeIntoExisting ?? false, false);
  }

  async edaDiscovery() {
    const projects = (await listLocalEdaProjects([
      resolve(process.cwd(), '.harder-validation/eda-writeback'),
    ])).slice(0, 200);
    let sessions: Array<{ sessionId: string; status: string; origin?: string; path?: string | null; title?: string | null; headless?: boolean }> = [];
    if (this.eda.sessions) {
      try {
        const raw = await this.eda.sessions();
        sessions = raw.slice(0, 50).map(s => ({
          sessionId: s.sessionId,
          status: s.status,
          ...(s.origin !== undefined ? { origin: s.origin } : {}),
          path: s.path ?? null,
          title: s.title ?? null,
          ...(s.headless !== undefined ? { headless: s.headless } : {}),
        }));
      } catch {
        sessions = [];
      }
    }
    return { projects, sessions };
  }

  async edaContext(sessionId?: string) { return this.eda.context(sessionId); }
}
