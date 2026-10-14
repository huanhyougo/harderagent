import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CandidateSchema, ResearchPlanSchema, ResearchStateSchema, ProposalInputSchema, SelectCandidateSchema, ConfirmSelectionSchema,
  type ResearchState, type ResearchPlan, type ResearchTask, type Candidate, type ProposalInput, type Evidence, type Settings,
} from '@harderagent/contracts';
import { planResearch, researchModule, ModelError, redact } from '@harderagent/agent';
import { type PartsProvider, LibraryError } from '@harderagent/eda-adapter';
import { Store, AppError } from './store.js';
import { readPublicSource } from './sources.js';

const time = () => new Date().toISOString();
export class ResearchEngine {
  private jobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private running = 0;
  private waiting: (() => void)[] = [];
  private closing = false;
  constructor(private store: Store, private options: {
    apiKey: string; parts: PartsProvider; timeoutMs?: number; source?: 'live' | 'test';
    readSource?: (url: string, signal?: AbortSignal) => Promise<Evidence>;
  }) {
    for (const project of store.projects()) {
      const state = store.research(project.id);
      if (!state) continue;
      for (const task of state.tasks) if (['queued', 'running'].includes(task.status)) { task.status = 'blocked'; task.reason = '服务曾中断，需手动恢复；剩余预算保留'; }
      store.saveResearch(state);
    }
  }
  get busy() { return this.jobs.size > 0; }
  private async slot<T>(fn: () => Promise<T>) {
    if (this.running >= 3) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.running++;
    try { return await fn(); }
    finally { const next = this.waiting.shift(); if (next) next(); else this.running--; }
  }
  state(projectId: string) { this.store.project(projectId); return this.store.research(projectId); }
  private current(projectId: string, batchId: string) {
    const state = this.store.research(projectId);
    if (!state || state.batchId !== batchId || state.stale || state.revision !== this.store.project(projectId).revision) throw new AppError(409, 'stale_research', '研究或确认属于旧需求修订，请重新研究');
    return state;
  }
  start(projectId: string, revision: number, plan?: ResearchPlan) {
    const project = this.store.project(projectId);
    if (!project.requirement.trim()) throw new AppError(409, 'no_requirement', '请先保存工程需求');
    if (plan) this.validateLocks(plan, project.requirement);
    const run = this.store.createResearchRun(projectId, revision);
    const state: ResearchState = {
      batchId: randomUUID(), runId: run.id, projectId, revision, plan: plan ?? null, plannerRounds: 0, tasks: [], candidates: [], evidence: [], decisions: [],
      source: this.options.source ?? 'live', stale: false, createdAt: time(), updatedAt: time(),
    };
    if (plan) this.populateTasks(state, plan);
    this.store.saveResearch(state);
    this.store.addEvent(run.id, 'notice', { message: '模块研究已排队', batchId: state.batchId });
    this.enqueue(state);
    return state;
  }
  private validateLocks(plan: ResearchPlan, requirement: string) {
    if (plan.modules.some(m => m.lockedMpns.some(mpn => !requirement.includes(mpn)))) throw new AppError(400, 'invalid_lock', '锁定型号必须出现在用户需求中');
    const explicit = requirement.match(/\b(?:STM32[A-Z0-9]+|UCC\d+[A-Z0-9]*|TPS\d+[A-Z0-9]*|INA\d+[A-Z0-9]*)\b/g) ?? [];
    for (const mpn of explicit) if (!plan.modules.some(m => m.lockedMpns.includes(mpn))) throw new AppError(400, 'missing_lock', `分发计划必须保留用户型号 ${mpn}`);
  }
  private populateTasks(state: ResearchState, plan: ResearchPlan) {
    state.plan = ResearchPlanSchema.parse(plan);
    state.tasks = plan.modules.map(module => ({ id: randomUUID(), module, status: 'queued', rounds: 0, reason: null, proposal: null, startedAt: null, updatedAt: time() }));
  }
  private enqueue(original: ResearchState) {
    const controller = new AbortController();
    const promise = Promise.resolve().then(async () => {
      const { projectId, batchId, runId } = original;
      try {
        if (controller.signal.aborted || this.closing) throw new ModelError('cancelled', '研究已停止');
        let state = this.current(projectId, batchId);
        if (!this.options.apiKey || !this.store.settings().modelName) {
          for (const task of state.tasks) if (task.status !== 'completed') { task.status = 'blocked'; task.reason = '未配置研究模型；只读器件查找仍可使用'; }
          this.store.saveResearch(state); this.store.setState(runId, 'blocked', '未配置服务端模型凭据或模型名称；任务已保存，未调用模型'); return;
        }
        this.store.setState(runId, 'running');
        const modelOptions = { settings: this.store.settings(), apiKey: this.options.apiKey, timeoutMs: this.options.timeoutMs, signal: controller.signal };
        if (!state.plan) {
          const plan = await planResearch(modelOptions, this.store.project(projectId).requirement, () => {
            const s = this.current(projectId, batchId);
            if (s.plannerRounds >= 20) throw new ModelError('planner_budget', '已达到20轮整合预算');
            s.plannerRounds++; this.store.saveResearch(s);
          });
          if (controller.signal.aborted) throw new ModelError('cancelled', '研究已取消');
          state = this.current(projectId, batchId);
          this.validateLocks(plan, this.store.project(projectId).requirement);
          this.populateTasks(state, plan); this.store.saveResearch(state);
          this.store.addEvent(runId, 'notice', { message: `分发 ${state.tasks.length} 个模块研究，最多3个并发`, tasks: state.tasks.map(t => ({ taskId: t.id, title: t.module.title })) });
        }
        const ids = state.tasks.filter(t => ['queued', 'blocked'].includes(t.status) && !t.proposal).map(t => t.id);
        await Promise.allSettled(ids.map(id => this.slot(() => this.workTask(projectId, batchId, id, controller.signal))));
        state = this.current(projectId, batchId);
        for (const t of state.tasks) if (t.proposal) t.proposal.conflicts = this.conflicts(state, t, t.proposal);
        this.store.saveResearch(state);
        if (controller.signal.aborted) {
          this.store.setState(runId, this.closing ? 'blocked' : 'cancelled', this.closing ? '服务停止，研究等待手动恢复' : '已停止研究；保留已经提交的模块成果', this.closing);
        } else {
          const succeeded = state.tasks.filter(t => t.proposal).length;
          this.store.setState(runId, succeeded ? 'completed' : 'failed', `${succeeded}/${state.tasks.length} 个模块提交提案；失败和缺项保留，关键选择仍需用户确认`);
          this.store.setStage(projectId, succeeded ? 'confirmation' : 'research');
        }
      } catch (error) {
        const state = this.store.research(projectId);
        if (state?.batchId === batchId && !state.stale) {
          for (const task of state.tasks) if (['queued', 'running'].includes(task.status)) { task.status = controller.signal.aborted ? this.closing ? 'blocked' : 'cancelled' : 'failed'; task.reason = '研究未完成，已有成果保留'; }
          this.store.saveResearch(state);
        }
        const reason = error instanceof AppError || error instanceof ModelError ? redact(error.message, this.options.apiKey) : '研究中断，请检查模型与资料来源';
        this.store.setState(runId, controller.signal.aborted ? this.closing ? 'blocked' : 'cancelled' : 'failed', reason, this.closing);
      }
    }).finally(() => this.jobs.delete(original.runId));
    this.jobs.set(original.runId, { controller, promise });
  }
  private async workTask(projectId: string, batchId: string, taskId: string, signal: AbortSignal) {
    let state = this.current(projectId, batchId), task = state.tasks.find(t => t.id === taskId)!;
    if (signal.aborted) { task.status = this.closing ? 'blocked' : 'cancelled'; task.reason = '研究已停止'; this.store.saveResearch(state); return; }
    task.status = 'running'; task.startedAt = time(); this.store.saveResearch(state);
    this.store.addEvent(state.runId, 'notice', { taskId, status: 'running', title: task.module.title });
    const allowed = new Set<string>(), evidenceIds = new Set<string>();
    try {
      // Query locked MPNs before research, so the specified device cannot disappear silently.
      for (const query of task.module.lockedMpns) {
        try { const candidates = await this.search(projectId, query); for (const c of candidates) allowed.add(c.id); this.mergeCandidates(projectId, batchId, candidates); }
        catch { this.store.addEvent(state.runId, 'notice', { taskId, message: '锁定型号库查询失败，子代理需提交明确缺项' }); }
      }
      const input = await researchModule({ settings: this.store.settings(), apiKey: this.options.apiKey, timeoutMs: this.options.timeoutMs, signal }, {
        requirement: this.store.project(projectId).requirement, revision: state.revision, task, plan: state.plan!,
      }, async (name, args) => {
        if (signal.aborted) throw new Error('研究已停止');
        const s = this.current(projectId, batchId);
        this.store.addEvent(s.runId, 'tool', { taskId, name, access: 'read_only' });
        return this.execute(projectId, batchId, taskId, allowed, evidenceIds, name, args, signal);
      }, () => {
        const s = this.current(projectId, batchId), t = s.tasks.find(t => t.id === taskId)!;
        if (t.rounds >= 12) throw new ModelError('research_budget', '模块研究预算已用完');
        t.rounds++; t.updatedAt = time(); this.store.saveResearch(s);
      });
      state = this.current(projectId, batchId); task = state.tasks.find(t => t.id === taskId)!;
      if (signal.aborted) throw new Error('已停止');
      const conflicts = this.conflicts(state, task, input);
      task.proposal = { ...JSON.parse(redact(JSON.stringify(input), this.options.apiKey)), id: randomUUID(), createdAt: time(), selectedId: null, confirmed: false, conflicts };
      task.status = 'completed'; task.reason = input.candidateIds.length ? null : '模块已提交部分成果，尚无可用候选器件'; task.updatedAt = time();
      this.store.saveResearch(state);
      this.store.addEvent(state.runId, 'notice', { taskId, status: 'completed', message: '模块研究提案已保存，未替用户确认' });
    } catch (error) {
      state = this.store.research(projectId)!;
      if (state.batchId !== batchId || state.stale) return;
      task = state.tasks.find(t => t.id === taskId)!;
      task.status = signal.aborted ? this.closing ? 'blocked' : 'cancelled' : 'failed';
      task.reason = error instanceof ModelError || error instanceof AppError ? redact(error.message, this.options.apiKey) : '模块研究失败；其他模块成果继续保留'; task.updatedAt = time();
      this.store.saveResearch(state); this.store.addEvent(state.runId, 'notice', { taskId, status: task.status, reason: task.reason });
    }
  }
  private mergeCandidates(projectId: string, batchId: string, candidates: Candidate[]) {
    const s = this.current(projectId, batchId);
    for (const candidate of candidates) { const index = s.candidates.findIndex(c => c.id === candidate.id); if (index < 0) s.candidates.push(candidate); else s.candidates[index] = candidate; }
    this.store.saveResearch(s);
  }
  async search(projectId: string, query: string): Promise<Candidate[]> {
    this.store.project(projectId);
    const rows = await this.options.parts.search(query);
    const candidates = rows.map(c => CandidateSchema.parse(JSON.parse(redact(JSON.stringify(c), this.options.apiKey))));
    for (const c of candidates) this.store.saveCatalog(projectId, c.id, c);
    return candidates;
  }
  private async execute(projectId: string, batchId: string, taskId: string, allowed: Set<string>, evidenceIds: Set<string>, name: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    const state = this.current(projectId, batchId), task = state.tasks.find(t => t.id === taskId)!;
    if (name === 'parts_search') {
      const { query } = z.object({ query: z.string().min(1).max(120) }).strict().parse(raw);
      const rows = await this.search(projectId, query); for (const c of rows) allowed.add(c.id);
      this.mergeCandidates(projectId, batchId, rows); return rows;
    }
    if (name === 'parts_inspect' || name === 'footprints_inspect') {
      const { candidateId } = z.object({ candidateId: z.string() }).strict().parse(raw);
      const candidate = state.candidates.find(c => c.id === candidateId && allowed.has(c.id));
      if (!candidate) throw new Error('器件必须先在本模块通过搜索取得');
      if (name === 'footprints_inspect') return { packageName: candidate.packageName, ...candidate.library, reason: '真实封装已关联，但引脚—焊盘映射与几何尚未完成 P0 核验，不可标为可绘图' };
      const inspected = CandidateSchema.parse(await this.options.parts.inspect(candidate));
      this.mergeCandidates(projectId, batchId, [inspected]); return inspected;
    }
    if (name === 'datasheets_search') {
      const { query } = z.object({ query: z.string() }).strict().parse(raw);
      return { generalSearch: 'unavailable', reason: '未配置通用搜索服务，仅提供实际库返回的资料地址', sources: state.candidates.filter(c => allowed.has(c.id) && (!query || c.mpn.toLowerCase().includes(query.toLowerCase()))).map(c => ({ candidateId: c.id, mpn: c.mpn, url: c.datasheetUrl })) };
    }
    if (name === 'datasheets_read') {
      const { url } = z.object({ url: z.string().url() }).strict().parse(raw);
      const evidence = await (this.options.readSource ?? readPublicSource)(url, signal);
      const safe = JSON.parse(redact(JSON.stringify(evidence), this.options.apiKey));
      const s = this.current(projectId, batchId); s.evidence.push(safe); this.store.saveResearch(s);
      evidenceIds.add(safe.id);
      return safe;
    }
    if (name === 'calculations_evaluate') {
      const a = z.object({ formula: z.enum(['divider', 'power', 'ldo_loss']), a: z.number().finite(), b: z.number().finite(), c: z.number().finite().optional() }).strict().parse(raw);
      const value = a.formula === 'divider' ? a.a * (a.c ?? 0) / (a.b + (a.c ?? 0)) : a.formula === 'power' ? a.a * a.b : (a.a - a.b) * (a.c ?? 0);
      if (!Number.isFinite(value) || (a.formula === 'divider' && (a.b < 0 || (a.c ?? 0) <= 0))) throw new Error('计算输入不符合公式适用条件');
      return { formula: a.formula, inputs: a, value, unit: a.formula === 'divider' ? 'V (a=Vin[V], b=Rtop[ohm], c=Rbottom[ohm])' : a.formula === 'power' ? 'W (a=V[V], b=I[A])' : 'W (a=Vin[V], b=Vout[V], c=I[A])', source: 'calculated' };
    }
    if (name === 'proposal_submit') {
      const input = ProposalInputSchema.parse(raw);
      if (input.taskId !== taskId || input.revision !== state.revision) throw new Error('提案任务或修订不一致');
      if (input.candidateIds.some(id => !allowed.has(id) || !state.candidates.some(c => c.id === id))) throw new Error('候选必须是本模块真实检索返回的器件');
      if (input.recommendedId && !input.candidateIds.includes(input.recommendedId)) throw new Error('推荐器件不属于候选集合');
      if (!input.candidateIds.length && !input.pending.length) throw new Error('无候选时必须说明具体缺项');
      for (const citation of input.citations) {
        const doc = state.evidence.find(e => e.id === citation.evidenceId && evidenceIds.has(e.id));
        const page = doc?.pages.find(p => p.page === citation.page);
        const normalize = (text: string) => text.normalize('NFKC').replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\s+/g, '').toLowerCase();
        if (!input.candidateIds.includes(citation.candidateId) || !page?.text.includes(citation.quote)) throw new Error('参数引用缺少本模块已读取的原文或页号不匹配');
        if (!normalize(citation.quote).includes(normalize(citation.value))) throw new Error('参数值必须来自所引原文，推导或换算值不能标为原文证据');
      }
      return { accepted: true, confirmed: false };
    }
    throw new Error('tool_not_allowed');
  }
  private conflicts(state: ResearchState, task: ResearchTask, input: ProposalInput): string[] {
    const conflicts: string[] = [];
    const recommended = state.candidates.find(c => c.id === input.recommendedId);
    if (recommended && task.module.lockedMpns.length && !task.module.lockedMpns.includes(recommended.mpn)) conflicts.push('推荐型号与用户锁定型号不一致，不能选用替代型号');
    for (const edge of state.plan?.interfaces ?? []) {
      if (edge.to !== task.module.key) continue;
      const upstream = state.tasks.find(t => t.module.key === edge.from)?.proposal?.electrical;
      const voltage = upstream?.logicVoltage ?? edge.voltage;
      if (voltage != null && input.electrical.supplyMin != null && voltage < input.electrical.supplyMin) conflicts.push(`${edge.label}：${voltage} V 低于本模块提案输入下限`);
      if (voltage != null && input.electrical.supplyMax != null && voltage > input.electrical.supplyMax) conflicts.push(`${edge.label}：${voltage} V 高于本模块提案输入上限`);
    }
    if (input.electrical.supplyMin != null && input.electrical.supplyMax != null && input.electrical.supplyMin > input.electrical.supplyMax) conflicts.push('供电输入下限高于上限');
    if (input.electrical.capacityMa != null) {
      const consumers = [...new Set((state.plan?.interfaces ?? []).filter(e => e.from === task.module.key && /供电|电源|power|supply/i.test(e.label)).map(e => e.to))];
      const demands = consumers.map(key => state.tasks.find(t => t.module.key === key)?.proposal?.electrical.demandMa);
      const knownDemand = demands.reduce<number>((total, demand) => total + (demand ?? 0), 0);
      if (knownDemand > input.electrical.capacityMa) conflicts.push(`已知供电负载 ${knownDemand} mA 超过本模块 ${input.electrical.capacityMa} mA 容量；未明确的负载仍待核对`);
    }
    return conflicts;
  }
  select(projectId: string, input: z.infer<typeof SelectCandidateSchema>) {
    const state = this.current(projectId, input.batchId);
    if (state.revision !== input.revision) throw new AppError(409, 'stale_revision', '选用操作属于旧修订');
    const task = state.tasks.find(t => t.id === input.taskId), proposal = task?.proposal;
    const candidate = state.candidates.find(c => c.id === input.candidateId);
    if (!proposal || proposal.id !== input.proposalId || !proposal.candidateIds.includes(input.candidateId) || !candidate) throw new AppError(409, 'invalid_candidate', '候选不属于当前模块提案');
    if (task!.module.lockedMpns.length && !task!.module.lockedMpns.includes(candidate.mpn)) throw new AppError(409, 'locked_mpn', '不能替换用户锁定型号，请先修改需求');
    proposal.selectedId = candidate.id; proposal.confirmed = false; state.decisions = [];
    for (const t of state.tasks) if (t.proposal) t.proposal.confirmed = false;
    this.store.saveResearch(state); this.store.addEvent(state.runId, 'notice', { taskId: task!.id, message: '候选已选用，尚未集中确认' }); return state;
  }
  confirm(projectId: string, input: z.infer<typeof ConfirmSelectionSchema>) {
    const state = this.current(projectId, input.batchId);
    if (state.revision !== input.revision) throw new AppError(409, 'stale_revision', '确认属于旧需求修订');
    if (this.jobs.has(state.runId)) throw new AppError(409, 'research_active', '请等研究停止并完成跨模块检查后再集中确认');
    if (new Set(input.choices.map(c => c.taskId)).size !== state.tasks.length || input.choices.length !== state.tasks.length) throw new AppError(409, 'incomplete_selection', '请为全部模块选用候选器件后集中确认');
    for (const choice of input.choices) {
      const task = state.tasks.find(t => t.id === choice.taskId), p = task?.proposal;
      if (!p || p.id !== choice.proposalId || p.selectedId !== choice.candidateId || p.conflicts.length) throw new AppError(409, 'invalid_selection', '提案已改变、候选未选用或存在冲突，请重新核对');
    }
    for (const q of state.plan?.questions ?? []) if (!input.answers.some(a => a.question === q.question && a.answer.trim())) throw new AppError(409, 'missing_answer', '请集中回答待确定的关键指标');
    state.decisions.push({ ...input, id: randomUUID(), createdAt: time() });
    for (const task of state.tasks) if (task.proposal) task.proposal.confirmed = true;
    this.store.saveResearch(state); this.store.addEvent(state.runId, 'notice', { message: '用户已确认本修订的选型；封装映射、关键参数及实际电路仍待核验' }); return state;
  }
  resume(runId: string) {
    const run = this.store.run(runId), state = this.current(run.projectId, this.store.research(run.projectId)?.batchId ?? '');
    if (state.runId !== runId || run.status !== 'blocked' || this.jobs.has(runId)) throw new AppError(409, 'not_resumable', '此研究运行不能恢复或尚未停止');
    const other = this.store.detail(run.projectId).runs.find(r => r.id !== runId && (['queued', 'running', 'cancelling'].includes(r.status) || r.recoveryRequired));
    if (other) throw new AppError(409, 'run_active', '工程还有其他运行需要处理');
    for (const t of state.tasks) if (t.status === 'blocked') t.status = 'queued';
    this.store.saveResearch(state); this.store.setState(runId, 'queued', '用户请求继续剩余研究预算'); this.enqueue(state); return this.store.run(runId);
  }
  cancel(runId: string) {
    const job = this.jobs.get(runId);
    if (job) job.controller.abort();
    else {
      const run = this.store.run(runId), state = this.store.research(run.projectId);
      if (state?.runId === runId) { for (const t of state.tasks) if (!t.proposal) { t.status = 'cancelled'; t.reason = '用户取消研究'; } this.store.saveResearch(state); }
      this.store.setState(runId, 'cancelled', '已取消研究，已有成果仍保留');
    }
  }
  async close() { this.closing = true; for (const job of this.jobs.values()) job.controller.abort(); await Promise.allSettled([...this.jobs.values()].map(j => j.promise)); }
}
