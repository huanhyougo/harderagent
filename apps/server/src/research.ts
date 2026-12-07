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
import { revalidateSelection, validateAnswers } from './selection.js';

const time = () => new Date().toISOString();
export class ResearchEngine {
  private jobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private running = 0;
  private waiting: (() => void)[] = [];
  private closing = false;
  private hide(value: string) { return this.options.hide?.(value) ?? redact(value, this.options.apiKey); }
  private safe(value: unknown) { return JSON.parse(JSON.stringify(value, (_name, field) => typeof field === 'string' ? this.hide(field) : field)); }
  constructor(private store: Store, private options: {
    apiKey: string; hide?: (value: string) => string; parts: PartsProvider; timeoutMs?: number; source?: 'live' | 'test';
    readSource?: (url: string, signal?: AbortSignal) => Promise<Evidence>;
  }) {
    for (const project of store.projects()) {
      const state = store.research(project.id);
      if (!state) continue;
      store.archiveDecisions(state);
      for (const task of state.tasks) if (['queued', 'running'].includes(task.status)) { task.status = 'blocked'; task.reason = '服务曾中断，需手动恢复；剩余预算保留'; }
      try {
        revalidateSelection(state, state.decisions.length ? validateAnswers(state, state.decisions.at(-1)!.answers) : []);
        if (state.tasks.some(t => t.proposal?.conflicts.length)) state.decisions = [];
      } catch { state.decisions = []; revalidateSelection(state); }
      if (!state.decisions.length) for (const task of state.tasks) if (task.proposal) task.proposal.confirmed = false;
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
  start(projectId: string, revision: number, plan?: ResearchPlan, handoff?: { runId: string; answer: string }) {
    const project = this.store.project(projectId);
    const context = this.store.requirements.researchContext(projectId);
    if (!context.trim()) throw new AppError(409, 'no_requirement', '请先保存工程需求');
    if (plan) this.validateLocks(plan, context, projectId);
    const state = this.store.createResearchRun(projectId, revision, run => {
      const initial: ResearchState = {
        batchId: randomUUID(), runId: run.id, projectId, revision, plan: plan ?? null, plannerRounds: 0, tasks: [], candidates: [], evidence: [], decisions: [],
        source: this.options.source ?? 'live', stale: false, createdAt: time(), updatedAt: time(),
      };
      if (plan) this.populateTasks(initial, plan);
      return initial;
    }, handoff);
    this.store.addEvent(state.runId, 'notice', { message: '模块研究已排队', batchId: state.batchId });
    this.enqueue(state);
    return state;
  }
  private validateLocks(plan: ResearchPlan, requirement: string, projectId: string) {
    if (plan.modules.some(m => m.lockedMpns.some(mpn => !requirement.includes(mpn)))) throw new AppError(400, 'invalid_lock', '锁定型号必须出现在用户需求中');
    const explicit = [...new Set([...(requirement.match(/\b(?:STM32[A-Z0-9]+|UCC\d+[A-Z0-9]*|TPS\d+[A-Z0-9]*|INA\d+[A-Z0-9]*)\b/g) ?? []),
      ...this.store.requirements.ledger(projectId).snapshot.items.filter(i => i.category === 'part' && i.locked && typeof i.value === 'string').map(i => String(i.value))])];
    for (const mpn of explicit) if (!plan.modules.some(m => m.lockedMpns.includes(mpn))) throw new AppError(400, 'missing_lock', `分发计划必须保留用户型号 ${mpn}`);
  }
  private populateTasks(state: ResearchState, plan: ResearchPlan) {
    state.plan = ResearchPlanSchema.parse(plan);
    for (const q of state.plan.questions) q.id ??= randomUUID();
    const items = this.store.requirements.ledger(state.projectId).snapshot.items;
    for (const module of state.plan.modules) {
      if (module.requirementItemIds?.some(id => !items.some(i => i.id === id))) throw new AppError(400, 'invalid_requirement_reference', '研究模块引用了不存在的需求项');
      module.requirementItemIds = [...new Set([...(module.requirementItemIds ?? []), ...items.filter(i => !i.moduleKey || i.moduleKey === module.key).map(i => i.id)])];
    }
    state.tasks = state.plan.modules.map(module => ({ id: randomUUID(), module, status: 'queued', rounds: 0, reason: null, proposal: null, startedAt: null, updatedAt: time() }));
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
        const runtime = this.store.requirements.context(runId);
        const modelOptions = { settings: this.store.settings(), apiKey: this.options.apiKey, timeoutMs: this.options.timeoutMs, signal: controller.signal, runtime };
        if (!state.plan) {
          const plan = await planResearch(modelOptions, runtime.requirementText, () => {
            const s = this.current(projectId, batchId);
            if (s.plannerRounds >= 20) throw new ModelError('planner_budget', '已达到20轮整合预算');
            s.plannerRounds++; this.store.saveResearch(s);
          });
          if (controller.signal.aborted) throw new ModelError('cancelled', '研究已取消');
          state = this.current(projectId, batchId);
          this.validateLocks(plan, runtime.requirementText, projectId);
          this.populateTasks(state, plan); this.store.saveResearch(state);
          this.store.addEvent(runId, 'notice', { message: `分发 ${state.tasks.length} 个模块研究，最多3个并发`, tasks: state.tasks.map(t => ({ taskId: t.id, title: t.module.title })) });
        }
        while (!controller.signal.aborted) {
          state = this.current(projectId, batchId);
          const pending = state.tasks.filter(t => ['queued', 'blocked'].includes(t.status) && !t.proposal);
          if (!pending.length) break;
          const ready = pending.filter(t => t.module.dependencies.every(key => state.tasks.some(upstream => upstream.module.key === key && upstream.status === 'completed' && upstream.proposal)));
          if (!ready.length) {
            for (const task of pending) { task.status = 'blocked'; task.reason = '上游模块尚无有效提案，未调用模型；已有其他模块成果保留'; }
            this.store.saveResearch(state); break;
          }
          await Promise.allSettled(ready.map(t => this.slot(() => this.workTask(projectId, batchId, t.id, controller.signal))));
        }
        for (let pass = 0; pass < 2 && !controller.signal.aborted; pass++) {
          state = this.current(projectId, batchId); revalidateSelection(state);
          const followups = state.tasks.filter(t => t.proposal?.conflicts.length && t.rounds < 12);
          if (!followups.length || state.plannerRounds >= 20) break;
          const scheduled = [];
          for (const task of followups) {
            if (state.plannerRounds >= 20) break;
            state.plannerRounds++;
            task.proposalHistory = [...(task.proposalHistory ?? []), structuredClone(task.proposal!)].slice(-3);
            task.followupQuestions = task.proposal!.conflicts.slice(0, 20);
            scheduled.push(task.id);
          }
          const before = scheduled.map(id => state.tasks.find(t => t.id === id)!.proposal!.conflicts.slice().sort().join('|')).join('\n');
          this.store.saveResearch(state);
          await Promise.allSettled(scheduled.map(id => this.slot(() => this.workTask(projectId, batchId, id, controller.signal))));
          state = this.current(projectId, batchId); revalidateSelection(state);
          const after = scheduled.map(id => state.tasks.find(t => t.id === id)!.proposal?.conflicts.slice().sort().join('|') ?? '').join('\n');
          this.store.saveResearch(state);
          if (before === after) break; // Repeating the same conflict must not reset budgets or erase prior proposals.
        }
        state = this.current(projectId, batchId);
        if (controller.signal.aborted) for (const task of state.tasks) if (!task.proposal && ['queued', 'blocked'].includes(task.status)) {
          task.status = this.closing ? 'blocked' : 'cancelled'; task.reason = '后续任务已停止，已有成果保留';
        }
        revalidateSelection(state);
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
        const reason = error instanceof AppError || error instanceof ModelError ? this.hide(error.message) : '研究中断，请检查模型与资料来源';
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
      const runtime = this.store.requirements.context(state.runId);
      const input = await researchModule({ settings: this.store.settings(), apiKey: this.options.apiKey, timeoutMs: this.options.timeoutMs, signal, runtime }, {
        requirement: runtime.requirementText, revision: state.revision, task, plan: state.plan!,
        upstream: state.tasks.filter(t => task.module.dependencies.includes(t.module.key)).map(t => ({ moduleKey: t.module.key, revision: state.revision, proposal: t.proposal! })),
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
      task.proposal = { ...this.safe(input), id: randomUUID(), createdAt: time(), selectedId: null, confirmed: false, conflicts: [] };
      revalidateSelection(state);
      task.status = 'completed'; task.reason = input.candidateIds.length ? null : '模块已提交部分成果，尚无可用候选器件'; task.updatedAt = time();
      this.store.saveResearch(state);
      this.store.addEvent(state.runId, 'notice', { taskId, status: 'completed', message: '模块研究提案已保存，未替用户确认' });
    } catch (error) {
      state = this.store.research(projectId)!;
      if (state.batchId !== batchId || state.stale) return;
      task = state.tasks.find(t => t.id === taskId)!;
      task.status = signal.aborted ? this.closing ? 'blocked' : 'cancelled' : 'failed';
      if (task.proposal && !signal.aborted) task.status = 'completed';
      task.reason = error instanceof ModelError || error instanceof AppError ? this.hide(error.message) : '模块研究失败；其他模块成果继续保留'; task.updatedAt = time();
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
    const candidates = rows.map(c => CandidateSchema.parse(this.safe(c)));
    for (const c of candidates) this.store.saveCatalog(projectId, c.id, c);
    return candidates;
  }
  async searchBatch(projectId: string, queries: string[]): Promise<Record<string, Candidate[]>> {
    this.store.project(projectId);
    const clean = [...new Set(queries.map(q => q.trim()).filter(Boolean))].slice(0, 20);
    const rawMap = this.options.parts.searchBatch
      ? await this.options.parts.searchBatch(clean)
      : Object.fromEntries(await Promise.all(clean.map(async q => [q, await this.options.parts.search(q)] as const)));
    const result: Record<string, Candidate[]> = {};
    for (const q of clean) {
      const candidates = (rawMap[q] ?? []).map(c => CandidateSchema.parse(this.safe(c)));
      for (const c of candidates) this.store.saveCatalog(projectId, c.id, c);
      result[q] = candidates;
    }
    return result;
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
      const safe = this.safe(evidence);
      safe.taskId = taskId;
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
      if (new Set(input.candidateElectrical.map(p => p.candidateId)).size !== input.candidateElectrical.length || input.candidateElectrical.some(p => !input.candidateIds.includes(p.candidateId))) throw new Error('电气参数必须唯一绑定本提案候选');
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
  select(projectId: string, input: z.infer<typeof SelectCandidateSchema>) {
    const state = this.current(projectId, input.batchId);
    if (state.revision !== input.revision) throw new AppError(409, 'stale_revision', '选用操作属于旧修订');
    const task = state.tasks.find(t => t.id === input.taskId), proposal = task?.proposal;
    const candidate = state.candidates.find(c => c.id === input.candidateId);
    if (!proposal || proposal.id !== input.proposalId || !proposal.candidateIds.includes(input.candidateId) || !candidate) throw new AppError(409, 'invalid_candidate', '候选不属于当前模块提案');
    if (task!.module.lockedMpns.length && !task!.module.lockedMpns.includes(candidate.mpn)) throw new AppError(409, 'locked_mpn', '不能替换用户锁定型号，请先修改需求');
    proposal.selectedId = candidate.id; proposal.confirmed = false; state.decisions = [];
    for (const t of state.tasks) if (t.proposal) t.proposal.confirmed = false;
    revalidateSelection(state);
    this.store.saveResearch(state); this.store.addEvent(state.runId, 'notice', { taskId: task!.id, message: '候选已选用，尚未集中确认' }); return state;
  }
  confirm(projectId: string, input: z.infer<typeof ConfirmSelectionSchema>) {
    const state = this.current(projectId, input.batchId);
    if (input.requestId) {
      const replay = this.store.requirements.replay<{ accepted: boolean; state: ResearchState; reason: string }>(`decisions:${projectId}`, input.requestId, input);
      if (replay) { if (!replay.accepted) throw new AppError(409, 'selection_conflict', replay.reason); return replay.state; }
    }
    if (state.revision !== input.revision) throw new AppError(409, 'stale_revision', '确认属于旧需求修订');
    if (this.jobs.has(state.runId)) throw new AppError(409, 'research_active', '请等研究停止并完成跨模块检查后再集中确认');
    if (new Set(input.choices.map(c => c.taskId)).size !== state.tasks.length || input.choices.length !== state.tasks.length) throw new AppError(409, 'incomplete_selection', '请为全部模块选用候选器件后集中确认');
    for (const choice of input.choices) {
      const task = state.tasks.find(t => t.id === choice.taskId), p = task?.proposal;
      if (!p || p.id !== choice.proposalId || p.selectedId !== choice.candidateId) throw new AppError(409, 'invalid_selection', '提案已改变或候选未选用，请重新核对');
    }
    state.decisions = [];
    for (const task of state.tasks) if (task.proposal) task.proposal.confirmed = false;
    try {
      revalidateSelection(state, validateAnswers(state, input.answers));
      const conflict = state.tasks.flatMap(t => t.proposal?.conflicts ?? [])[0];
      if (conflict) throw new AppError(409, 'selection_conflict', `选型存在冲突：${conflict}`);
    } catch (error) {
      this.store.commitSelection(state, input, input.requestId, null, error instanceof Error ? this.hide(error.message) : '确认未通过重新核验，旧确认已失效');
      throw error;
    }
    const decisionId = randomUUID();
    state.decisions.push({ ...input, id: decisionId, createdAt: time() });
    for (const task of state.tasks) if (task.proposal) task.proposal.confirmed = true;
    return this.store.commitSelection(state, input, input.requestId, decisionId, '用户已确认本修订的选型意图；需求满足条件时同步记录基线，封装映射和实际电路仍待核验');
  }
  resume(runId: string) {
    const run = this.store.run(runId), state = this.current(run.projectId, this.store.research(run.projectId)?.batchId ?? '');
    if (state.runId !== runId || !['blocked', 'failed', 'completed', 'cancelled'].includes(run.status) || this.jobs.has(runId) || !state.tasks.some(t => !t.proposal && t.rounds < 12) && !!state.plan) throw new AppError(409, 'not_resumable', '此研究运行不能恢复或尚未停止');
    this.store.requirements.context(runId);
    const other = this.store.detail(run.projectId).runs.find(r => r.id !== runId && (['queued', 'running', 'cancelling'].includes(r.status) || r.recoveryRequired));
    if (other) throw new AppError(409, 'run_active', '工程还有其他运行需要处理');
    for (const t of state.tasks) if (!t.proposal && t.rounds < 12) { t.status = 'queued'; t.reason = null; }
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
