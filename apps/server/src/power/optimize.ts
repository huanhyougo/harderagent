import {
  OptimizationProposalSchema, OptimizationRunSchema,
  type AnalysisResult, type CapacitorCandidate, type LoadProfile, type OperatingScenario,
  type OptimizationConstraint, type OptimizationProposal, type PowerGraph, type SequenceGraph,
} from '@harderagent/contracts';
import { analyze, findUpstreamCurrent, findWorstDroop } from './analysis.js';
import { isoNow, newId, round, stableStringify } from './util.js';

type Candidate = { capId: string; data: CapacitorCandidate | null; values: { capacitanceF: number; esrOhm: number | null; eslH: number | null; ratedVoltageV: number | null } };

function cloneGraph(graph: PowerGraph): PowerGraph { return structuredClone(graph); }
function findCap(graph: PowerGraph, id: string) { return graph.decoupling.find(cap => cap.id === id || cap.partId === id); }
export function capacitorEligibility(graph: PowerGraph, id: string): { ok: boolean; reasons: string[]; cap: PowerGraph['decoupling'][number] | null; part: PowerGraph['parts'][number] | null } {
  const cap = findCap(graph, id);
  if (!cap) return { ok: false, reasons: ['电容不存在'], cap: null, part: null };
  const part = graph.parts.find(item => item.id === cap.partId) ?? null;
  const reasons: string[] = [];
  if (cap.locked) reasons.push(`${cap.refdes} 已锁定`);
  if (!cap.unlocked) reasons.push(`${cap.refdes} 未显式开放调优`);
  if (!part) reasons.push(`${cap.refdes} 缺少源器件`);
  else if (part.locked) reasons.push(`${part.refdes} 器件已锁定`);
  const rails = graph.rails.filter(rail => rail.id === cap.railId || rail.id === cap.returnRailId);
  for (const rail of rails) if (rail.locked) reasons.push(`父电源轨 ${rail.name} 已锁定`);
  for (const stage of graph.stages) {
    const parent = stage.outputRailId === cap.railId || stage.inputRailId === cap.railId || stage.outputCapacitorPartIds.includes(cap.partId) || stage.inputCapacitorPartIds.includes(cap.partId);
    if (parent && stage.locked) reasons.push(`父变换级 ${stage.refdes} 已锁定`);
  }
  return { ok: reasons.length === 0, reasons, cap, part };
}
function hardFailures(result: AnalysisResult): { domain: string; summary: string }[] {
  return Object.entries(result.domains).filter(([, domain]) => domain.status === 'fail').map(([domain, value]) => ({ domain, summary: value.summary }));
}
function candidateHardFailures(result: AnalysisResult): string[] {
  const failures: string[] = [];
  for (const domain of ['power', 'regulators', 'inductors', 'capacitors', 'sequence', 'loop', 'thermal', 'startup'] as const) {
    if (result.domains[domain].status === 'fail') failures.push(`${domain}: ${result.domains[domain].summary}`);
  }
  for (const metric of result.waveformMetrics) if (metric.status === 'fail') failures.push(`waveform/${metric.metric}: ${metric.point}`);
  return failures;
}
function score(result: AnalysisResult) {
  return { droop: findWorstDroop(result) ?? Number.POSITIVE_INFINITY, upstream: findUpstreamCurrent(result) };
}
function formatCapValue(farads: number): string {
  if (farads >= 1e-3) return `${Number((farads * 1e3).toPrecision(12))}mF`;
  if (farads >= 1e-6) return `${Number((farads * 1e6).toPrecision(12))}uF`;
  if (farads >= 1e-9) return `${Number((farads * 1e9).toPrecision(12))}nF`;
  return `${Number((farads * 1e12).toPrecision(12))}pF`;
}
function nextParallelRefdes(graph: PowerGraph): string {
  const used = new Set(graph.parts.map(item => item.refdes.toUpperCase()));
  let maxNum = 0;
  for (const refdes of used) {
    const match = /^C(\d+)$/i.exec(refdes);
    if (match) maxNum = Math.max(maxNum, Number(match[1]));
  }
  let candidateNum = maxNum + 1;
  while (used.has(`C${candidateNum}`)) candidateNum += 1;
  return `C${candidateNum}`;
}

function editsFor(
  cap: { id: string; partId: string; refdes: string; nominalF: number; esrOhm: number | null; eslH: number | null; ratedVoltageV: number | null },
  candidate: CapacitorCandidate | null,
  mpnBefore: string | null,
  numeric: { capacitanceF: number; esrOhm: number | null; eslH: number | null; ratedVoltageV: number | null },
  genericValue = false,
  parallelRefdes?: string,
): OptimizationProposal['edits'] {
  const data = candidate;
  if (candidate?.actionKind === 'add_parallel_capacitor' && candidate.parallelDevice) {
    return [{
      kind: 'add_parallel_capacitor',
      partId: cap.partId,
      refdes: parallelRefdes ?? candidate.parallelDevice.refdes ?? cap.refdes,
      field: 'parallel_capacitor',
      before: cap.id,
      after: numeric.capacitanceF,
      preservesVout: true,
      pinChange: false,
      requiresReview: true,
      physicalCandidate: true,
      mpnBefore,
      mpnAfter: candidate.parallelDevice.mpn,
      conditionsAfter: candidate.conditions,
      candidateData: data,
    }];
  }
  const afterMpn = candidate ? (genericValue ? null : candidate.mpn) : mpnBefore;
  return [{
    kind: numeric.capacitanceF !== cap.nominalF ? 'change_capacitance' : numeric.esrOhm !== cap.esrOhm ? 'change_esr' : 'change_capacitance',
    partId: cap.partId, refdes: cap.refdes, field: 'capacitor', before: cap.nominalF,
    after: numeric.capacitanceF, preservesVout: true, pinChange: false, requiresReview: true,
    physicalCandidate: !!candidate, mpnBefore, mpnAfter: afterMpn,
    conditionsAfter: candidate?.conditions ?? '',
    candidateData: data,
  }];
}

export function applyCapacitorCandidateToGraph(
  graph: PowerGraph,
  capId: string,
  data: CapacitorCandidate | null,
  numeric: { capacitanceF: number; esrOhm: number | null; eslH: number | null; ratedVoltageV: number | null },
  options: { lockApplied?: boolean; parallelRefdes?: string } = {},
): { cap: PowerGraph['decoupling'][number]; part: PowerGraph['parts'][number]; parallelRefdes?: string } | null {
  const eligibility = capacitorEligibility(graph, capId);
  if (!eligibility.ok || !eligibility.cap || !eligibility.part) return null;
  const cap = eligibility.cap, part = eligibility.part;
  if (data?.actionKind === 'add_parallel_capacitor' && data.parallelDevice) {
    const dev = data.parallelDevice;
    const targetRefdes = options.parallelRefdes ?? dev.refdes ?? nextParallelRefdes(graph);
    if (graph.parts.some(item => item.refdes === targetRefdes)) return null;
    const newPartId = `${part.hostIds.pageUuid ?? 'host'}:parallel:${targetRefdes}`.slice(0, 300);
    const newPart = structuredClone(part);
    newPart.id = newPartId;
    newPart.refdes = targetRefdes;
    newPart.name = dev.name;
    newPart.mpn = dev.mpn;
    newPart.library = {
      libraryUuid: dev.libraryUuid,
      deviceUuid: dev.deviceUuid,
      symbolUuid: dev.symbolUuid,
      footprintUuid: dev.footprintUuid,
      mapping: 'verified',
    };
    newPart.hostIds = { ...part.hostIds, componentId: newPartId, rawPrimitiveId: null };
    newPart.locked = Boolean(options.lockApplied);
    newPart.pins = part.pins.slice(0, 2).map((pin, idx) => ({
      ...pin,
      number: pin.number || String(idx + 1),
      name: pin.name || pin.number || String(idx + 1),
    }));
    newPart.model = {
      ...part.model,
      capacitanceF: data.capacitanceF,
      esrOhm: data.esrOhm,
      eslH: data.eslH,
      ratedVoltageV: data.ratedVoltageV,
      tolerancePct: data.tolerancePct,
      tempDeratingPct: data.tempDeratingPct,
      biasDeratingPct: data.biasDeratingPct,
      conditions: data.conditions,
      modelSource: 'user',
    };
    newPart.properties = {
      Value: formatCapValue(data.capacitanceF),
      capacitanceF: data.capacitanceF,
      esrOhm: data.esrOhm,
      eslH: data.eslH,
      ratedVoltageV: data.ratedVoltageV,
      tolerancePct: data.tolerancePct,
      tempDeratingPct: data.tempDeratingPct,
      biasDeratingPct: data.biasDeratingPct,
      conditions: data.conditions,
      modelSource: 'user',
      'Supplier Footprint': dev.supplierFootprint,
      'Supplier Part': dev.supplierPart,
    };
    const capNewId = graph.decoupling.some(item => item.id === `cap:${targetRefdes}`) ? `cap:${newPartId}`.slice(0, 300) : `cap:${targetRefdes}`;
    const newCap: PowerGraph['decoupling'][number] = {
      id: capNewId,
      partId: newPartId,
      refdes: targetRefdes,
      railId: cap.railId,
      returnRailId: cap.returnRailId,
      nominalF: numeric.capacitanceF,
      quantity: 1,
      tolerancePct: data.tolerancePct,
      tempDeratingPct: data.tempDeratingPct,
      biasDeratingPct: data.biasDeratingPct,
      esrOhm: data.esrOhm,
      eslH: data.eslH,
      ratedVoltageV: data.ratedVoltageV,
      manufacturerConditions: data.conditions,
      unlocked: !options.lockApplied,
      locked: Boolean(options.lockApplied),
    };
    graph.parts.push(newPart);
    graph.decoupling.push(newCap);
    for (const stage of graph.stages) {
      if (stage.outputCapacitorPartIds.includes(part.id) || stage.outputRailId === cap.railId) {
        if (!stage.outputCapacitorPartIds.includes(newPartId)) stage.outputCapacitorPartIds.push(newPartId);
        stage.loopResponse = null;
      }
      if (stage.inputCapacitorPartIds.includes(part.id) || stage.inputRailId === cap.railId) {
        if (!stage.inputCapacitorPartIds.includes(newPartId)) stage.inputCapacitorPartIds.push(newPartId);
      }
    }
    return { cap: newCap, part: newPart, parallelRefdes: targetRefdes };
  }

  cap.nominalF = numeric.capacitanceF;
  if (numeric.esrOhm != null) cap.esrOhm = numeric.esrOhm;
  if (numeric.eslH != null) cap.eslH = numeric.eslH;
  if (numeric.ratedVoltageV != null) cap.ratedVoltageV = numeric.ratedVoltageV;
  if (options.lockApplied) {
    cap.locked = true;
    cap.unlocked = false;
  }
  if (data) {
    const genericValue = !part.mpn && !part.library.libraryUuid && !part.library.deviceUuid;
    cap.tolerancePct = data.tolerancePct;
    cap.tempDeratingPct = data.tempDeratingPct;
    cap.biasDeratingPct = data.biasDeratingPct;
    cap.manufacturerConditions = data.conditions;
    if (!genericValue) {
      part.mpn = data.mpn;
      // 换 MPN 后旧库/符号/封装身份不再属于新物料，必须重新映射或独立替代审核。
      part.library = { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null, mapping: 'unverified' };
    }
    part.model.capacitanceF = data.capacitanceF;
    part.model.esrOhm = data.esrOhm;
    part.model.eslH = data.eslH;
    part.model.ratedVoltageV = data.ratedVoltageV;
    part.model.tolerancePct = data.tolerancePct;
    part.model.tempDeratingPct = data.tempDeratingPct;
    part.model.biasDeratingPct = data.biasDeratingPct;
    part.model.conditions = data.conditions;
    if (options.lockApplied) part.model.modelSource = 'user';
    part.properties = {
      ...part.properties, capacitanceF: data.capacitanceF, esrOhm: data.esrOhm, eslH: data.eslH,
      ratedVoltageV: data.ratedVoltageV, tolerancePct: data.tolerancePct, tempDeratingPct: data.tempDeratingPct,
      biasDeratingPct: data.biasDeratingPct, conditions: data.conditions,
      ...(options.lockApplied ? { modelSource: 'user' } : {}),
      Value: formatCapValue(data.capacitanceF),
    };
  } else {
    part.model.capacitanceF = numeric.capacitanceF;
    part.properties = { ...part.properties, capacitanceF: numeric.capacitanceF };
  }
  // 修改输出电容后，原环路频响不再适用于新网络；不能继续拿旧频响当候选的稳定性通过证据。
  for (const stage of graph.stages.filter(item => item.outputCapacitorPartIds.includes(cap.partId) || item.outputRailId === cap.railId)) {
    stage.loopResponse = null;
  }
  return { cap, part };
}

export function materializeCapacitorCandidate(graph: PowerGraph, data: CapacitorCandidate): { graph: PowerGraph; edit: OptimizationProposal['edits'][number] } | null {
  const copy = structuredClone(graph);
  const eligibility = capacitorEligibility(copy, data.capacitorId);
  if (!eligibility.ok || !eligibility.cap || !eligibility.part) return null;
  const cap = eligibility.cap;
  const before = { nominalF: cap.nominalF, esrOhm: cap.esrOhm, eslH: cap.eslH, ratedVoltageV: cap.ratedVoltageV };
  const partBefore = eligibility.part.mpn;
  const genericValue = !eligibility.part.mpn && !eligibility.part.library.libraryUuid && !eligibility.part.library.deviceUuid;
  const applied = applyCapacitorCandidateToGraph(copy, cap.id, data, { capacitanceF: data.capacitanceF, esrOhm: data.esrOhm, eslH: data.eslH, ratedVoltageV: data.ratedVoltageV });
  if (!applied) return null;
  const edit = editsFor({ ...cap, ...before }, data, partBefore, { capacitanceF: data.capacitanceF, esrOhm: data.esrOhm, eslH: data.eslH, ratedVoltageV: data.ratedVoltageV }, genericValue, applied.parallelRefdes)[0];
  return { graph: copy, edit };
}

export function optimize(input: {
  graph: PowerGraph; sequence: SequenceGraph; profiles: LoadProfile[]; scenario: OperatingScenario | null;
  baseline: AnalysisResult; baselineAnalysisId: string; constraints: OptimizationConstraint;
}): { run: ReturnType<typeof OptimizationRunSchema.parse>; proposals: OptimizationProposal[] } {
  const candidates: Candidate[] = [];
  const unlocked = new Set(input.constraints.unlockedCapacitorIds);
  for (const data of input.constraints.candidateCapacitors) {
    if (!unlocked.has(data.capacitorId)) continue;
    const eligibility = capacitorEligibility(input.graph, data.capacitorId);
    if (!eligibility.ok || !eligibility.cap) continue;
    const cap = eligibility.cap;
    candidates.push({ capId: cap.id, data, values: { capacitanceF: data.capacitanceF, esrOhm: data.esrOhm, eslH: data.eslH, ratedVoltageV: data.ratedVoltageV } });
  }
  if (!candidates.length && input.constraints.candidateCapacitanceF.length) {
    // 仅数值扫描：明确标为未经验证，不能通过应用接口冒充实物替换。
    for (const id of unlocked) {
      const eligibility = capacitorEligibility(input.graph, id);
      if (!eligibility.ok || !eligibility.cap) continue;
      const cap = eligibility.cap;
      for (const value of input.constraints.candidateCapacitanceF) if (value !== cap.nominalF) candidates.push({ capId: cap.id, data: null, values: { capacitanceF: value, esrOhm: cap.esrOhm, eslH: cap.eslH, ratedVoltageV: cap.ratedVoltageV } });
    }
  }
  const proposals: OptimizationProposal[] = [];
  let rounds = 0, bestDroop = findWorstDroop(input.baseline) ?? Number.POSITIVE_INFINITY, noImprovement = 0;
  let stopReason: 'max_rounds' | 'improvement_plateau' | 'budget_exhausted' | 'no_candidate' | 'cancelled' = 'no_candidate';
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (rounds >= input.constraints.maxRounds) { stopReason = 'max_rounds'; break; }
    const graph = cloneGraph(input.graph);
    const cap = findCap(graph, candidate.capId)!;
    const partRecord = graph.parts.find(item => item.id === cap.partId);
    if (partRecord?.locked) continue;
    const partBefore = partRecord?.mpn ?? null;
    const genericBefore = !!partRecord && !partRecord.mpn && !partRecord.library.libraryUuid && !partRecord.library.deviceUuid;
    const capBefore = { nominalF: cap.nominalF, esrOhm: cap.esrOhm, eslH: cap.eslH, ratedVoltageV: cap.ratedVoltageV };
    const applied = applyCapacitorCandidateToGraph(graph, candidate.capId, candidate.data, candidate.values);
    if (!applied) continue;
    const key = stableStringify({
      id: cap.id,
      actionKind: candidate.data?.actionKind ?? 'change_value',
      refdes: applied.cap.refdes,
      cap: [applied.cap.nominalF, applied.cap.esrOhm, applied.cap.eslH, applied.cap.ratedVoltageV],
      mpn: applied.part.mpn,
    });
    if (seen.has(key)) continue;
    seen.add(key);
    rounds += 1;
    const analysis = analyze({ graph, sequence: input.sequence, profiles: input.profiles, scenario: input.scenario, baseline: input.baseline.baseline, engines: [] });
    const edits = editsFor({ ...cap, ...capBefore }, candidate.data, partBefore, candidate.values, genericBefore, applied.parallelRefdes);
    const before = score(input.baseline), after = score(analysis.result);
    const failures = candidateHardFailures(analysis.result);
    const baselineNodeStatus = new Map(input.baseline.nodes.map(node => [node.id, node.status]));
    const worsenedNodes = analysis.result.nodes.filter(node => node.status === 'fail' && baselineNodeStatus.get(node.id) !== 'fail').map(node => `${node.refdes ?? node.id}: ${node.metric}`);
    const improvedDroop = after.droop < before.droop - 1e-12;
    const hardLimitViolations = [...new Set([...failures, ...worsenedNodes])];
    const stabilityUnknown = analysis.result.domains.loop.status !== 'pass';
    const sourceUnknown = graph.parts.some(part => part.kind === 'unknown' && part.pins.some(pin => pin.net));
    const status: OptimizationProposal['status'] = hardLimitViolations.length || !improvedDroop ? 'rejected'
      : candidate.data ? (sourceUnknown || (input.constraints.requireStableBeforeApply && stabilityUnknown) ? 'unverified' : 'applicable') : 'unverified';
    const verified = false; // 解析模型没有可用于闭环/全链验证等级的实测/闭环证据。
    const proposal: OptimizationProposal = {
      id: newId(), rank: 1,
      name: `${edits.map(edit => `${edit.refdes} → ${candidate.data?.mpn ?? `${round(Number(edit.after) * 1e6, 3)} µF（数值扫描）`}`).join('；')}`,
      status,
      summary: improvedDroop
        ? `相同场景下最差解析跌落 ${before.droop === Number.POSITIVE_INFINITY ? '未知' : `${round(before.droop, 6)} V`} → ${after.droop === Number.POSITIVE_INFINITY ? '未知' : `${round(after.droop, 6)} V`}。${hardLimitViolations.length ? '但存在硬限值失败，候选被拒绝。' : '候选可应用为设计副本，但解析结果仍不是实测/闭环验证。'}`
        : '候选未改善最差节点跌落。',
      edits, analysis: analysis.result,
      improvement: { worstDroopBeforeV: Number.isFinite(before.droop) ? before.droop : null, worstDroopAfterV: Number.isFinite(after.droop) ? after.droop : null, upstreamCurrentBeforeA: before.upstream, upstreamCurrentAfterA: after.upstream, costDelta: null, changeCount: edits.length },
      hardLimitViolations: [...new Set(hardLimitViolations)],
      tradeoffs: [
        '仅修改显式解锁的候选电容；锁定器件、电压、反馈目标和内部补偿未改变。',
        '候选修改后旧环路频响被作废；没有把原频响当作新网络稳定性的通过证据。',
        ...(candidate.data ? [] : ['该候选是纯数值扫描，未绑定实物 MPN/ESR/ESL/耐压/降额数据，不能通过应用接口。']),
        '没有测量/经验证的闭环模型，verifiedOptimization 保持 false。',
      ],
      verifiedOptimization: verified,
      rejectionReasons: hardLimitViolations.length ? [...new Set(hardLimitViolations)] : improvedDroop ? [] : ['最差节点跌落未改善'],
      closedLoopBaseline: null, closedLoopCandidate: null, closedLoopComparison: null,
      verificationScope: 'analytical_only', missingCoverage: ['闭环求解器未运行'],
    };
    proposals.push(proposal);
    if (status !== 'rejected' && after.droop < bestDroop - 1e-12) { bestDroop = after.droop; noImprovement = 0; }
    else noImprovement += 1;
    if (noImprovement >= 2) { stopReason = 'improvement_plateau'; break; }
  }
  const ranked = proposals.sort((a, b) => {
    const weight = (proposal: OptimizationProposal) => proposal.status === 'applicable' ? 0 : proposal.status === 'unverified' ? 1 : 2;
    return weight(a) - weight(b)
      || (a.improvement.worstDroopAfterV ?? Number.POSITIVE_INFINITY) - (b.improvement.worstDroopAfterV ?? Number.POSITIVE_INFINITY)
      || a.improvement.changeCount - b.improvement.changeCount;
  }).slice(0, 3).map((proposal, index) => OptimizationProposalSchema.parse({ ...proposal, rank: index + 1 }));
  if (!candidates.length) stopReason = 'no_candidate';
  const run = OptimizationRunSchema.parse({
    id: newId(), projectId: input.graph.source.projectId, designId: input.baseline.baseline.designId,
    baselineAnalysisId: input.baselineAnalysisId, constraints: input.constraints,
    status: ranked.some(proposal => proposal.status === 'applicable') ? 'completed' : ranked.length ? 'unknown' : 'failed',
    proposals: ranked,
    termination: { rounds, stopReason, detail: stopReason === 'no_candidate' ? '没有解锁且具完整物料的候选电容，或候选值与当前值相同；未生成可应用修改。' : stopReason === 'max_rounds' ? '达到最多 3 轮预算。' : stopReason === 'improvement_plateau' ? '连续两轮无改善，提前停止。' : '候选筛选完成。' },
    verified: false, createdAt: isoNow(),
  });
  return { run, proposals: ranked };
}
