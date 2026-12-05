import type { ResearchState, ProposalInput } from '@harderagent/contracts';
import { AppError } from './store.js';

type Electrical = ProposalInput['electrical'];
type Answers = { questionId?: string; question: string; answer: string }[];
const unknownElectrical = (): Electrical => ({ supplyMin: null, supplyMax: null, logicVoltage: null, demandMa: null, capacityMa: null });

// Only explicitly typed questions accept numeric input. Never extract numbers from arbitrary prose.
export function validateAnswers(state: ResearchState, answers: Answers) {
  const questions = state.plan?.questions ?? [];
  if (answers.length !== questions.length || new Set(answers.map(a => a.questionId ?? a.question)).size !== answers.length || answers.some(a => !questions.some(q => a.questionId ? q.id === a.questionId : q.question === a.question))) {
    throw new AppError(409, 'invalid_answers', '请完整回答当前提案的问题，不得重复或添加其他问题');
  }
  const inputs: { moduleKey: string; kind: 'supply_voltage' | 'logic_voltage' | 'demand_ma'; value: number }[] = [];
  for (const q of questions) {
    const answer = answers.find(a => a.questionId ? a.questionId === q.id : a.question === q.question)?.answer.trim();
    if (!answer) throw new AppError(409, 'missing_answer', '请集中回答待确定的关键指标');
    if (!q.validation) throw new AppError(409, 'unclassified_question', '旧关键问题缺少校验类型，请重新研究后确认');
    if (q.validation.kind === 'text') continue;
    const unit = q.validation.kind === 'demand_ma' ? 'mA' : 'V';
    const match = answer.match(new RegExp(`^(\\d+(?:\\.\\d+)?|\\.\\d+)\\s*(?:${unit})?$`, 'i'));
    if (!match || !Number.isFinite(Number(match[1]))) throw new AppError(409, 'invalid_answer_value', `${q.question}：请输入单个非负数值，单位 ${unit}，其他指标请分别回答`);
    inputs.push({ ...q.validation, value: Number(match[1]) });
  }
  return inputs;
}

export function hasFieldEvidence(state: ResearchState, proposal: NonNullable<ResearchState['tasks'][number]['proposal']>, candidateId: string, field: string): boolean {
  const profile = proposal.candidateElectrical.find(p => p.candidateId === candidateId);
  const binding = profile?.fieldEvidence?.find(e => e.field === field);
  if (!binding || binding.source !== 'datasheet' || !profile) return false;
  // A calculation without traced inputs is retained as a calculation proposal, never promoted to verified fact.
  const citation = proposal.citations[binding.citationIndex];
  if (!citation || citation.candidateId !== candidateId) return false;
  const document = state.evidence.find(e => e.id === citation.evidenceId && e.taskId === proposal.taskId);
  const page = document?.pages.find(p => p.page === citation.page);
  const mpn = state.candidates.find(c => c.id === candidateId)?.mpn;
  if (!page?.text.includes(citation.quote) || !mpn || !document?.pages.some(p => p.text.toLowerCase().includes(mpn.toLowerCase()))) return false;
  const value = citation.value.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*(V|mA)$/i);
  const unit = ['demandMa', 'capacityMa'].includes(field) ? 'ma' : 'v';
  return !!value && value[2].toLowerCase() === unit && Number(value[1]) === profile.electrical[field as keyof Electrical] && citation.quote.includes(citation.value);
}

export function revalidateSelection(state: ResearchState, inputs: ReturnType<typeof validateAnswers> = []) {
  const supply = new Map(inputs.filter(i => i.kind === 'supply_voltage').map(i => [i.moduleKey, i.value]));
  for (const task of state.tasks) {
    const p = task.proposal;
    if (!p) continue;
    const candidateId = p.selectedId ?? p.recommendedId;
    const profile = p.candidateElectrical.find(e => e.candidateId === candidateId);
    p.electrical = profile ? { ...profile.electrical } : unknownElectrical();
    p.conflicts = [];
    p.unverified = [];
    if (!profile) p.conflicts.push('当前候选缺少独立电气参数，请重新研究；不能沿用其他候选的参数');
    const candidate = state.candidates.find(c => c.id === candidateId);
    if (!candidate || !p.candidateIds.includes(candidateId ?? '')) p.conflicts.push('当前候选不属于模块提案');
    if (candidate && task.module.lockedMpns.length && !task.module.lockedMpns.includes(candidate.mpn)) p.conflicts.push('当前型号与用户锁定型号不一致');
    if (p.electrical.supplyMin != null && p.electrical.supplyMax != null && p.electrical.supplyMin > p.electrical.supplyMax) p.conflicts.push('供电输入下限高于上限');
    for (const [field, value] of Object.entries(p.electrical)) if (typeof value === 'number' && candidateId && !hasFieldEvidence(state, p, candidateId, field)) p.unverified.push(`${field}：当前候选缺少适用且逐字段绑定的资料/计算证据`);
    for (const input of inputs.filter(i => i.moduleKey === task.module.key)) {
      if (input.kind === 'logic_voltage' && (p.electrical.logicVoltage == null || Math.abs(p.electrical.logicVoltage - input.value) > 1e-9)) p.conflicts.push(`用户逻辑电平 ${input.value} V 与当前候选提案 ${p.electrical.logicVoltage ?? '未知'} V 不一致，请重新研究配置`);
      if (input.kind === 'demand_ma') {
        if (p.electrical.demandMa != null && input.value < p.electrical.demandMa) p.conflicts.push(`用户负载 ${input.value} mA 低于当前候选已知消耗 ${p.electrical.demandMa} mA`);
        p.electrical.demandMa = input.value;
      }
    }
  }
  for (const task of state.tasks) {
    const p = task.proposal;
    if (!p) continue;
    const checkVoltage = (voltage: number, label: string) => {
      if (p.electrical.supplyMin == null || p.electrical.supplyMax == null) p.conflicts.push(`${label}：当前候选供电范围未知，无法核验 ${voltage} V`);
      else if (voltage < p.electrical.supplyMin || voltage > p.electrical.supplyMax) p.conflicts.push(`${label}：${voltage} V 超出当前候选供电范围 ${p.electrical.supplyMin}–${p.electrical.supplyMax} V`);
    };
    const answeredSupply = supply.get(task.module.key);
    if (answeredSupply != null) checkVoltage(answeredSupply, '用户供电回答');
    for (const edge of state.plan?.interfaces ?? []) {
      if (edge.to !== task.module.key) continue;
      const upstream = state.tasks.find(t => t.module.key === edge.from)?.proposal?.electrical;
      if (edge.type === 'power') {
        const voltage = upstream?.logicVoltage ?? edge.voltage;
        if (voltage != null) checkVoltage(voltage, edge.label);
        else p.unverified!.push(`${edge.label}：供电电压未知`);
        if (answeredSupply != null && voltage != null && Math.abs(answeredSupply - voltage) > 1e-9) p.conflicts.push(`${edge.label}：上游 ${voltage} V 与用户供电回答 ${answeredSupply} V 不一致`);
      } else if (edge.type === 'digital' || edge.type === 'analog') {
        const checkSignal = (output: Electrical | undefined, input: Electrical) => {
          const [lowOut, highOut, lowIn, highIn] = edge.type === 'digital'
            ? [output?.outputLowMax, output?.outputHighMin, input.inputLowMax, input.inputHighMin]
            : [output?.analogOutputMin, output?.analogOutputMax, input.analogInputMin, input.analogInputMax];
          if ([lowOut, highOut, lowIn, highIn].some(v => v == null)) p.unverified!.push(`${edge.label}：${edge.type === 'digital' ? '数字输入阈值或输出电平' : '模拟输出/输入范围'}未知`);
          else if (edge.type === 'digital' ? lowOut! > lowIn! || highOut! < highIn! : lowOut! < lowIn! || highOut! > highIn!) p.conflicts.push(`${edge.label}：${edge.type === 'digital' ? '数字逻辑阈值不兼容' : '模拟信号超出输入范围'}`);
        };
        checkSignal(upstream, p.electrical);
        if (edge.direction === 'bidirectional' && upstream) checkSignal(p.electrical, upstream);
        if (!upstream?.referenceDomain || !p.electrical.referenceDomain) p.unverified!.push(`${edge.label}：信号参考地未核验`);
        else if (upstream.referenceDomain !== p.electrical.referenceDomain) p.conflicts.push(`${edge.label}：参考地不同，需要明确隔离或电平转换`);
      } else if (edge.type === 'ground') {
        if (!upstream?.referenceDomain || !p.electrical.referenceDomain) p.unverified!.push(`${edge.label}：参考地尚未明确`);
        else if (upstream.referenceDomain !== p.electrical.referenceDomain) p.conflicts.push(`${edge.label}：参考地连接不一致`);
      } else p.unverified!.push(`${edge.label}：旧接口缺少电气分类，未套用供电范围`);
    }
    {
      const consumers = [...new Set((state.plan?.interfaces ?? []).filter(e => e.from === task.module.key && e.type === 'power').map(e => e.to))];
      const demands = consumers.map(key => state.tasks.find(t => t.module.key === key)?.proposal?.electrical.demandMa);
      const knownDemand = demands.reduce<number>((sum, demand) => sum + (demand ?? 0), 0);
      if (consumers.length && demands.some(v => v == null)) p.unverified!.push(`供电预算未核验：已知负载 ${knownDemand} mA，仍有未知负载，不能作为总负载通过`);
      if (consumers.length && p.electrical.capacityMa == null) p.unverified!.push('供电能力未知，无法核验总负载预算');
      if (p.electrical.capacityMa != null && knownDemand > p.electrical.capacityMa) p.conflicts.push(`已知供电负载 ${knownDemand} mA 超过当前候选 ${p.electrical.capacityMa} mA 容量`);
    }
  }
}
