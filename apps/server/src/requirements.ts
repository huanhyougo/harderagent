import { randomUUID, createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DesignSettingsSchema, DesignConstraintSnapshotSchema, RequirementInputSchema, RequirementItemSchema,
  RequirementSnapshotSchema, RequirementHistorySchema, RequirementLedgerSchema, ResearchStateSchema,
  PatchRequirementsSchema, UpdateDesignSettingsSchema,
  RequirementAnalysisProposalSchema, requirementValueMatchesQuote, type RequirementAnalysisProposal,
  AgentRunContextSchema, RUNTIME_PROMPT_VERSION, type AgentRunContext,
  RequirementBaselineSchema, type ApplyDesignConstraints, type ResearchState,
  type DesignSettings, type DesignConstraintSnapshot, type RequirementInput, type RequirementItem,
  type RequirementSnapshot, type RequirementLedger, type PatchRequirements, type UpdateDesignSettings,
} from '@harderagent/contracts';
import { AppError } from './store.js';

const now = () => new Date().toISOString();
// Canonical JSON makes an identical retry independent of object property order.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const parse = (value: unknown) => JSON.parse(String(value));

export class RequirementStore {
  constructor(private db: DatabaseSync) { this.migrate(); }
  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  private migrate() {
    this.atomic(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS design_settings (revision INTEGER PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS design_constraint_snapshots (
          id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS requirement_inputs (
          id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), messageId TEXT UNIQUE REFERENCES messages(id), value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS requirement_items (
          id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), key TEXT NOT NULL, value TEXT NOT NULL,
          UNIQUE(projectId, key)
        );
        CREATE TABLE IF NOT EXISTS requirement_history (
          projectId TEXT NOT NULL REFERENCES projects(id), itemId TEXT NOT NULL REFERENCES requirement_items(id),
          revision INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(itemId, revision)
        );
        CREATE TABLE IF NOT EXISTS requirement_snapshots (
          projectId TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY(projectId, revision)
        );
        CREATE TABLE IF NOT EXISTS write_requests (
          scope TEXT NOT NULL, requestId TEXT NOT NULL, digest TEXT NOT NULL, response TEXT NOT NULL,
          PRIMARY KEY(scope, requestId)
        );
        CREATE INDEX IF NOT EXISTS requirement_inputs_by_project ON requirement_inputs(projectId);
        CREATE TABLE IF NOT EXISTS agent_run_contexts (runId TEXT PRIMARY KEY REFERENCES runs(id), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS requirement_baselines (projectId TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(projectId, revision));
        CREATE TABLE IF NOT EXISTS baseline_history (id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS selection_decisions (id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL, value TEXT NOT NULL);
      `);
      this.db.prepare('INSERT OR IGNORE INTO design_settings VALUES (0, ?)').run(JSON.stringify({ revision: 0, constraints: [], updatedAt: now() }));
      for (const row of this.db.prepare('SELECT * FROM projects').all()) {
        const id = String(row.id), revision = Number(row.revision);
        if (this.db.prepare('SELECT 1 FROM requirement_snapshots WHERE projectId=? LIMIT 1').get(id)) continue;
        // Existing projects inherit no newly configured preferences, and old confirmations never become a baseline.
        this.initializeProject(id, revision, true);
        for (const message of this.db.prepare("SELECT * FROM messages WHERE projectId=? AND role='user' ORDER BY rowid").all(id)) {
          this.insertInput({ id: randomUUID(), projectId: id, messageId: String(message.id), runId: message.runId ? String(message.runId) : null,
            kind: 'message', content: String(message.content), receivedRevision: Number(message.revision), processedRevision: null,
            status: 'pending', classification: 'unclassified', createdAt: String(message.createdAt) });
        }
        if (String(row.requirement).trim()) this.insertInput({ id: randomUUID(), projectId: id, messageId: null, runId: null,
          kind: 'legacy_text', content: String(row.requirement), receivedRevision: revision, processedRevision: null,
          status: 'pending', classification: 'unclassified', createdAt: String(row.createdAt) });
      }
      const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
      if (version < 4) this.db.exec('PRAGMA user_version = 4');
    });
  }
  replay<T>(scope: string, requestId: string, payload: unknown): T | undefined {
    const row = this.db.prepare('SELECT * FROM write_requests WHERE scope=? AND requestId=?').get(scope, requestId);
    if (!row) return undefined;
    if (row.digest !== hash(payload)) throw new AppError(409, 'request_id_conflict', '此请求 ID 已用于不同内容，请回读后使用新的请求 ID');
    return parse(row.response) as T;
  }
  remember(scope: string, requestId: string, payload: unknown, response: unknown) {
    this.db.prepare('INSERT INTO write_requests VALUES (?, ?, ?, ?)').run(scope, requestId, hash(payload), JSON.stringify(response));
  }
  settings(): DesignSettings {
    return DesignSettingsSchema.parse(parse(this.db.prepare('SELECT value FROM design_settings ORDER BY revision DESC LIMIT 1').get()!.value));
  }
  saveSettings(raw: UpdateDesignSettings): DesignSettings {
    const input = UpdateDesignSettingsSchema.parse(raw);
    return this.atomic(() => {
      const replay = this.replay<DesignSettings>('design_settings', input.requestId, input);
      if (replay) return replay;
      const previous = this.settings();
      if (input.baseRevision !== previous.revision) throw new AppError(409, 'stale_settings', '设计规则已更新，请重新读取后保存');
      const result = hash(input.constraints) === hash(previous.constraints) ? previous
        : DesignSettingsSchema.parse({ revision: previous.revision + 1, constraints: input.constraints, updatedAt: now() });
      if (result !== previous) this.db.prepare('INSERT INTO design_settings VALUES (?, ?)').run(result.revision, JSON.stringify(result));
      this.remember('design_settings', input.requestId, input, result);
      return result;
    });
  }
  initializeProject(projectId: string, revision = 0, legacy = false) {
    const settings = this.settings();
    const constraints: DesignConstraintSnapshot = { id: randomUUID(), projectId, settingsRevision: legacy ? null : settings.revision,
      constraints: legacy ? [] : settings.constraints.filter(r => r.enabled), createdAt: now() };
    this.db.prepare('INSERT INTO design_constraint_snapshots VALUES (?, ?, ?)').run(constraints.id, projectId, JSON.stringify(constraints));
    const items = this.ruleItems(projectId, constraints, revision);
    for (const item of items) this.db.prepare('INSERT INTO requirement_items VALUES (?, ?, ?, ?)').run(item.id, projectId, item.key, JSON.stringify(item));
    this.saveSnapshot(projectId, revision, items, constraints.id, [], null);
  }
  insertInput(input: RequirementInput) {
    // Legacy text may exceed the new message limit; preserve it verbatim in storage.
    this.db.prepare('INSERT INTO requirement_inputs VALUES (?, ?, ?, ?)').run(input.id, input.projectId, input.messageId, JSON.stringify(input));
  }
  private project(projectId: string) {
    const row = this.db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
    if (!row) throw new AppError(404, 'project_not_found', '工程不存在');
    return row;
  }
  private inputs(projectId: string): RequirementInput[] {
    return this.db.prepare('SELECT value FROM requirement_inputs WHERE projectId=? ORDER BY rowid').all(projectId).map(r => RequirementInputSchema.parse(parse(r.value)));
  }
  input(projectId: string, inputId: string): RequirementInput {
    const input = this.inputs(projectId).find(i => i.id === inputId);
    if (!input) throw new AppError(404, 'input_not_found', '此工程中未找到该输入');
    return input;
  }
  private items(projectId: string): RequirementItem[] {
    return this.db.prepare('SELECT value FROM requirement_items WHERE projectId=? ORDER BY rowid').all(projectId).map(r => RequirementItemSchema.parse(parse(r.value)));
  }
  ledger(projectId: string): RequirementLedger {
    const project = this.project(projectId), revision = Number(project.revision);
    const snapshot = RequirementSnapshotSchema.parse(parse(this.db.prepare('SELECT value FROM requirement_snapshots WHERE projectId=? AND revision=?').get(projectId, revision)!.value));
    const inputs = this.inputs(projectId);
    const constraintSnapshot = DesignConstraintSnapshotSchema.parse(parse(this.db.prepare('SELECT value FROM design_constraint_snapshots WHERE id=? AND projectId=?').get(snapshot.constraintSnapshotId, projectId)!.value));
    return RequirementLedgerSchema.parse({ projectId, revision, inputs, items: this.items(projectId),
      history: this.db.prepare('SELECT value FROM requirement_history WHERE projectId=? ORDER BY revision, rowid').all(projectId).map(r => RequirementHistorySchema.parse(parse(r.value))),
      snapshot: { ...snapshot, status: inputs.some(i => i.status !== 'processed') ? 'pending_analysis' : snapshot.status },
      baseline: (() => { const row = this.db.prepare('SELECT value FROM requirement_baselines WHERE projectId=? AND revision=?').get(projectId, revision); return row ? RequirementBaselineSchema.parse(parse(row.value)) : null; })(), constraintSnapshot });
  }
  private ruleItems(projectId: string, constraints: DesignConstraintSnapshot, revision: number): RequirementItem[] {
    return constraints.constraints.filter(r => r.strength === 'required').map(r => ({ id: randomUUID(), projectId, key: `rule.${r.id}`,
      name: '用户附加硬约束', moduleKey: null, category: 'other', value: r.text, unit: null, originalText: r.text,
      conditions: '', source: { kind: 'user_rule', referenceId: r.id, quote: r.text, page: null, formula: null, inputItemIds: [] },
      locked: true, acceptance: 'specified', verification: 'unverified', verificationMethod: 'unspecified',
      effectiveRevision: revision, removedRevision: null, createdAt: now(), updatedAt: now() }));
  }
  applyConstraints(projectId: string, input: ApplyDesignConstraints): RequirementLedger {
    return this.atomic(() => {
      const replay = this.replay<RequirementLedger>(`constraints:${projectId}`, input.requestId, input);
      if (replay) return replay;
      const project = this.project(projectId), settings = this.settings(), ledger = this.ledger(projectId);
      if (Number(project.revision) !== input.baseRevision) throw new AppError(409, 'stale_revision', '工程修订已改变，请回读后再应用');
      if (settings.revision !== input.settingsRevision) throw new AppError(409, 'stale_settings', '设置已改变，请查看最新规则后再应用');
      if (this.db.prepare("SELECT id FROM runs WHERE projectId=? AND (status IN ('queued','running','cancelling') OR recoveryRequired=1)").get(projectId)) throw new AppError(409, 'run_active', '运行中不能替换规则，请先结束或取消当前运行');
      const enabled = settings.constraints.filter(r => r.enabled);
      if (hash(enabled) === hash(ledger.constraintSnapshot.constraints)) { this.remember(`constraints:${projectId}`, input.requestId, input, ledger); return ledger; }
      const revision = input.baseRevision + 1, time = now(), inputId = randomUUID();
      const constraints: DesignConstraintSnapshot = { id: randomUUID(), projectId, settingsRevision: settings.revision, constraints: enabled, createdAt: time };
      this.db.prepare('INSERT INTO design_constraint_snapshots VALUES (?, ?, ?)').run(constraints.id, projectId, JSON.stringify(constraints));
      const desired = this.ruleItems(projectId, constraints, revision), changedIds: string[] = [];
      for (const before of ledger.items.filter(i => i.source.kind === 'user_rule')) {
        const replacement = desired.find(i => i.key === before.key);
        if (replacement && replacement.value === before.value && before.removedRevision === null) { desired.splice(desired.indexOf(replacement), 1); continue; }
        if (!replacement && before.removedRevision !== null) continue;
        const after = replacement ? { ...replacement, id: before.id, createdAt: before.createdAt } : { ...before, removedRevision: revision, updatedAt: time };
        if (replacement) desired.splice(desired.indexOf(replacement), 1);
        this.db.prepare('UPDATE requirement_items SET value=? WHERE id=?').run(JSON.stringify(after), before.id);
        this.db.prepare('INSERT INTO requirement_history VALUES (?, ?, ?, ?)').run(projectId, after.id, revision, JSON.stringify({ itemId: after.id, revision, before, after, operation: replacement ? 'update' : 'remove', inputId, requestId: input.requestId, createdAt: time })); changedIds.push(after.id);
      }
      for (const after of desired) {
        this.db.prepare('INSERT INTO requirement_items VALUES (?, ?, ?, ?)').run(after.id, projectId, after.key, JSON.stringify(after));
        this.db.prepare('INSERT INTO requirement_history VALUES (?, ?, ?, ?)').run(projectId, after.id, revision, JSON.stringify({ itemId: after.id, revision, before: null, after, operation: 'create', inputId, requestId: input.requestId, createdAt: time })); changedIds.push(after.id);
      }
      this.insertInput({ id: inputId, projectId, messageId: null, runId: null, kind: 'user_edit', content: `应用用户设计规则设置修订 ${settings.revision}`, receivedRevision: input.baseRevision, processedRevision: revision, classification: 'requirement_change', status: 'processed', createdAt: time });
      const row = this.db.prepare('SELECT value FROM research WHERE projectId=?').get(projectId);
      let batchId: string | null = null;
      if (row) {
        const state = ResearchStateSchema.parse(parse(row.value)); batchId = state.batchId; state.stale = true;
        state.tasks = state.tasks.map(t => ({ ...t, status: 'stale', reason: '工程规则已改变，原研究与确认需重新核验' }));
        const value = JSON.stringify(state);
        this.db.prepare('UPDATE research SET value=? WHERE projectId=?').run(value, projectId);
        this.db.prepare('UPDATE research_history SET value=? WHERE batchId=?').run(value, batchId);
      }
      const items = this.items(projectId), requirement = items.filter(i => i.removedRevision === null).map(i => `${i.name}：${typeof i.value === 'object' && i.value !== null ? `${i.value.min}–${i.value.max}` : i.value ?? '待明确'}${i.unit ? ` ${i.unit}` : ''}${i.conditions ? `（${i.conditions}）` : ''}`).join('\n');
      this.db.prepare('UPDATE projects SET revision=?, requirement=?, stage=?, updatedAt=? WHERE id=?').run(revision, requirement, 'requirements', time, projectId);
      this.db.prepare('INSERT INTO revisions VALUES (?, ?, ?, ?)').run(projectId, revision, requirement, time);
      this.saveSnapshot(projectId, revision, items, constraints.id, changedIds, batchId);
      const snapshot = this.ledger(projectId).snapshot;
      snapshot.impact.strategy = 'conservative_all'; snapshot.impact.reason = '用户规则快照改变，保守重新核验全部研究和确认';
      this.db.prepare('UPDATE requirement_snapshots SET value=? WHERE projectId=? AND revision=?').run(JSON.stringify(snapshot), projectId, revision);
      const result = this.ledger(projectId); this.remember(`constraints:${projectId}`, input.requestId, input, result); return result;
    });
  }
  recordBaseline(state: ResearchState, decisionId: string): boolean {
    const ledger = this.ledger(state.projectId), decision = state.decisions.find(d => d.id === decisionId);
    if (ledger.revision !== state.revision || !ledger.snapshot.items.some(i => i.source.kind !== 'user_rule') || ledger.inputs.some(i => i.status !== 'processed') || ledger.snapshot.items.some(i => i.value === null || i.acceptance === 'proposed' || i.verification === 'conflict') || !decision) return false;
    const questions = (state.plan?.questions ?? []).map(q => ({ id: q.id!, itemIds: [], question: q.question, recommendation: q.recommendation, basis: q.basis, blocking: true,
      answer: decision.answers.find(a => a.questionId ? a.questionId === q.id : a.question === q.question)?.answer ?? null, answeredAt: now() }));
    if (questions.some(q => !q.id || !q.answer)) return false;
    const snapshot = { ...ledger.snapshot, questions, status: 'confirmed' as const };
    const baseline = RequirementBaselineSchema.parse({ id: randomUUID(), projectId: state.projectId, revision: state.revision, snapshotId: snapshot.id, decisionIds: [decisionId], createdAt: now() });
    this.db.prepare('UPDATE requirement_snapshots SET value=? WHERE projectId=? AND revision=?').run(JSON.stringify(snapshot), state.projectId, state.revision);
    this.db.prepare('INSERT INTO requirement_baselines VALUES (?, ?, ?) ON CONFLICT(projectId, revision) DO UPDATE SET value=excluded.value').run(state.projectId, state.revision, JSON.stringify(baseline));
    this.db.prepare('INSERT INTO baseline_history VALUES (?, ?, ?, ?)').run(baseline.id, state.projectId, state.revision, JSON.stringify(baseline));
    return true;
  }
  revokeBaseline(projectId: string, revision: number) {
    this.db.prepare('DELETE FROM requirement_baselines WHERE projectId=? AND revision=?').run(projectId, revision);
    const row = this.db.prepare('SELECT value FROM requirement_snapshots WHERE projectId=? AND revision=?').get(projectId, revision);
    if (row) this.db.prepare('UPDATE requirement_snapshots SET value=? WHERE projectId=? AND revision=?').run(JSON.stringify({ ...parse(row.value), status: 'draft' }), projectId, revision);
  }
  researchContext(projectId: string): string {
    const project = this.project(projectId), ledger = this.ledger(projectId);
    // Research can proceed from raw inputs, but those inputs are not an effective requirement or baseline.
    const pending = ledger.inputs.filter(i => i.status !== 'processed' && i.kind !== 'legacy_text');
    return [String(project.requirement), pending.length ? `待结构化的原始输入（不能视为需求基线）：\n${pending.map(i => i.content).join('\n\n')}` : '',
      ledger.constraintSnapshot.constraints.length ? `本工程用户附加规则（偏好用于取舍，硬约束待结构化核验）：\n${ledger.constraintSnapshot.constraints.map(r => `[${r.strength}] ${r.text}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
  }
  private saveSnapshot(projectId: string, revision: number, items: RequirementItem[], constraintSnapshotId: string, changedItemIds: string[], batchId: string | null) {
    const snapshot: RequirementSnapshot = { id: randomUUID(), projectId, revision, items: items.filter(i => i.removedRevision === null),
      constraintSnapshotId, questions: [], status: 'draft', createdAt: now(),
      impact: { changedItemIds, affectedModuleKeys: [...new Set(items.filter(i => changedItemIds.includes(i.id) && i.moduleKey).map(i => i.moduleKey!))],
        invalidatedResearchBatchId: batchId, strategy: changedItemIds.length ? 'conservative_all' : 'none',
        reason: changedItemIds.length ? '尚未建立可证明无影响的依赖关系，保守要求当前研究与确认重新核验' : '有效需求未改变' } };
    this.db.prepare('INSERT INTO requirement_snapshots VALUES (?, ?, ?)').run(projectId, revision, JSON.stringify(RequirementSnapshotSchema.parse(snapshot)));
  }
  captureContext(runId: string, analysisInputId?: string): AgentRunContext {
    const run = this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
    if (!run) throw new AppError(404, 'run_not_found', '运行不存在');
    const projectId = String(run.projectId), ledger = this.ledger(projectId);
    const context: AgentRunContext = { runId, revision: ledger.revision, promptVersion: RUNTIME_PROMPT_VERSION,
      requirementSnapshotId: ledger.snapshot.id, constraintSnapshot: ledger.constraintSnapshot,
      requirementText: this.researchContext(projectId), requirementItemIds: ledger.snapshot.items.map(i => i.id),
      messageIds: this.db.prepare('SELECT id FROM messages WHERE projectId=? ORDER BY rowid').all(projectId).map(r => String(r.id)), createdAt: now(), ...(analysisInputId ? { analysisInputId } : {}) };
    this.db.prepare('INSERT INTO agent_run_contexts VALUES (?, ?)').run(runId, JSON.stringify(context));
    return context;
  }
  context(runId: string): AgentRunContext {
    const row = this.db.prepare('SELECT value FROM agent_run_contexts WHERE runId=?').get(runId);
    if (!row) throw new AppError(409, 'missing_run_context', '旧运行缺少规则和输入快照，请保留成果并启动新的研究');
    const context = AgentRunContextSchema.parse(parse(row.value));
    if (context.promptVersion !== RUNTIME_PROMPT_VERSION) throw new AppError(409, 'prompt_version_changed', '内置规则版本已改变，请保留成果并重新研究，不能静默切换恢复上下文');
    return context;
  }
  binding(runId: string) {
    const row = this.db.prepare('SELECT value FROM agent_run_contexts WHERE runId=?').get(runId);
    if (!row) return { promptVersion: null, constraintSnapshotId: null };
    const context = AgentRunContextSchema.parse(parse(row.value));
    return { promptVersion: context.promptVersion, constraintSnapshotId: context.constraintSnapshot.id };
  }
  private validateAnalysisRun(projectId: string, inputId: string, runId: string) {
    const input = this.input(projectId, inputId);
    const run = this.db.prepare('SELECT * FROM runs WHERE id=? AND projectId=?').get(runId, projectId);
    const context = this.context(runId);
    if (!run || run.kind !== 'conversation' || run.status !== 'running' || input.runId !== runId && context.analysisInputId !== input.id || !['pending', 'needs_clarification'].includes(input.status)) throw new AppError(409, 'invalid_analysis_run', '分析必须绑定当前运行及其待处理输入');
    return input;
  }
  applyAnalysis(projectId: string, runId: string, raw: RequirementAnalysisProposal): RequirementLedger {
    const proposal = RequirementAnalysisProposalSchema.parse(raw);
    if (proposal.changes.length) return this.patch(projectId, { requestId: runId, baseRevision: proposal.baseRevision, inputId: proposal.inputId, changes: proposal.changes }, runId);
    return this.atomic(() => {
      const replay = this.replay<RequirementLedger>(`analysis:${projectId}`, runId, proposal);
      if (replay) return replay;
      if (Number(this.project(projectId).revision) !== proposal.baseRevision) throw new AppError(409, 'stale_revision', '分析属于旧需求修订');
      const input = this.validateAnalysisRun(projectId, proposal.inputId, runId);
      this.db.prepare('UPDATE requirement_inputs SET value=? WHERE id=?').run(JSON.stringify({ ...input,
        status: proposal.classification === 'needs_clarification' ? 'needs_clarification' : 'processed',
        classification: proposal.classification === 'needs_clarification' ? 'unclassified' : proposal.classification, processedRevision: proposal.baseRevision }), input.id);
      const result = this.ledger(projectId);
      this.remember(`analysis:${projectId}`, runId, proposal, result);
      return result;
    });
  }
  patch(projectId: string, raw: PatchRequirements, originatingRunId?: string): RequirementLedger {
    const input = PatchRequirementsSchema.parse(raw);
    return this.atomic(() => {
      const scope = `requirements:${projectId}`, replay = this.replay<RequirementLedger>(scope, input.requestId, input);
      if (replay) return replay;
      const project = this.project(projectId);
      if (Number(project.revision) !== input.baseRevision) throw new AppError(409, 'stale_revision', '工程修订已更新，请回读需求后再修改');
      if (originatingRunId) {
        if (!input.inputId) throw new AppError(400, 'missing_input', '分析缺少来源输入');
        this.validateAnalysisRun(projectId, input.inputId, originatingRunId);
      }
      const active = this.db.prepare("SELECT id FROM runs WHERE projectId=? AND (status IN ('queued','running','cancelling') OR recoveryRequired=1)").all(projectId);
      if (active.some(r => r.id !== originatingRunId)) throw new AppError(409, 'run_active', '请先结束或取消当前工程的运行，再修改有效需求');
      const sourceInput = input.inputId ? this.input(projectId, input.inputId) : null;
      if (sourceInput && sourceInput.status === 'processed') throw new AppError(409, 'input_processed', '该输入已处理，请使用新的输入记录');
      const inputId = sourceInput?.id ?? randomUUID(), time = now(), revision = input.baseRevision + 1;
      const ledger = this.ledger(projectId), items = ledger.items, seen = new Set<string>();
      const changes: { before: RequirementItem | null; after: RequirementItem; operation: 'create' | 'update' | 'remove' }[] = [];
      for (const change of input.changes) {
        const before = change.operation === 'remove' || change.itemId ? items.find(i => i.id === change.itemId) : items.find(i => i.key === change.item.key);
        if ((change.operation === 'remove' || change.itemId) && !before) throw new AppError(404, 'requirement_not_found', '此工程中未找到该需求项');
        const key = before?.key ?? (change.operation === 'upsert' ? change.item.key : '');
        if (before?.source.kind === 'user_rule') throw new AppError(409, 'rule_managed_requirement', '设置规则产生的需求项请通过设计规则设置和应用入口修改');
        if (seen.has(key)) throw new AppError(400, 'duplicate_requirement', '一次变更中不能重复修改同一需求项');
        seen.add(key);
        if (change.operation === 'remove') {
          if (originatingRunId && !sourceInput!.content.includes(change.reason)) throw new AppError(400, 'invalid_source_reference', '删除需求也必须引用当前输入的明确表述');
          if (before!.removedRevision !== null) continue;
          changes.push({ before: before!, after: { ...before!, removedRevision: revision, updatedAt: time }, operation: 'remove' });
        } else {
          const definition = change.item;
          if (before && definition.key !== before.key) throw new AppError(409, 'immutable_requirement_key', '需求键保持稳定，请修改原需求项的值');
          // This endpoint records user edits. Evidence verification and model proposals have separate trust boundaries.
          if (!['user_message', 'user_edit'].includes(definition.source.kind) || definition.verification !== 'unverified') throw new AppError(400, 'invalid_requirement_source', '用户编辑只能记录用户来源；技术核验状态由后续核验服务维护');
          if (sourceInput) {
            if (definition.source.kind !== 'user_message' || definition.source.referenceId !== sourceInput.id || !sourceInput.content.includes(definition.source.quote)) throw new AppError(400, 'invalid_source_reference', '需求必须引用此工程原始输入中的实际表述');
            if (!requirementValueMatchesQuote(definition)) throw new AppError(400, 'invalid_source_value', '参数值或完整型号必须来自所引用的原始输入，不能把模型推测当作用户指定');
            if (originatingRunId && !sourceInput.content.includes(definition.originalText)) throw new AppError(400, 'invalid_source_reference', '分析提案的原始表述必须来自当前输入');
          } else if (definition.source.kind !== 'user_edit' || definition.source.referenceId !== input.requestId) throw new AppError(400, 'invalid_source_reference', '直接编辑的来源必须绑定本次请求 ID');
          const effective = (item: typeof definition) => ({ key: item.key, name: item.name, moduleKey: item.moduleKey, category: item.category,
            value: item.value, unit: item.unit, conditions: item.conditions, locked: item.locked, acceptance: item.acceptance,
            verification: item.verification, verificationMethod: item.verificationMethod });
          if (before?.removedRevision === null && hash(effective(before)) === hash(effective(definition))) continue;
          const after: RequirementItem = { ...definition, id: before?.id ?? randomUUID(), projectId, effectiveRevision: revision, removedRevision: null, createdAt: before?.createdAt ?? time, updatedAt: time };
          changes.push({ before: before ?? null, after, operation: before ? 'update' : 'create' });
        }
      }
      if (!sourceInput) this.insertInput({ id: inputId, projectId, messageId: null, runId: null, kind: 'user_edit', content: input.changes.map(c => c.operation === 'remove' ? c.reason : c.item.originalText).join('\n').slice(0, 12000), receivedRevision: input.baseRevision, processedRevision: changes.length ? revision : input.baseRevision, status: 'processed', classification: 'requirement_change', createdAt: time });
      else this.db.prepare('UPDATE requirement_inputs SET value=? WHERE id=?').run(JSON.stringify({ ...sourceInput, status: 'processed', classification: 'requirement_change', processedRevision: changes.length ? revision : input.baseRevision }), sourceInput.id);
      for (const change of changes) {
        this.db.prepare('INSERT INTO requirement_items VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(change.after.id, projectId, change.after.key, JSON.stringify(change.after));
        const history = { itemId: change.after.id, revision, ...change, inputId, requestId: input.requestId, createdAt: time };
        this.db.prepare('INSERT INTO requirement_history VALUES (?, ?, ?, ?)').run(projectId, change.after.id, revision, JSON.stringify(RequirementHistorySchema.parse(history)));
      }
      if (changes.length) {
        const all = this.items(projectId), requirement = all.filter(i => i.removedRevision === null).map(i => `${i.name}：${i.value === null ? '待明确' : typeof i.value === 'object' ? `${i.value.min}–${i.value.max}` : i.value}${i.unit ? ` ${i.unit}` : ''}${i.conditions ? `（${i.conditions}）` : ''}`).join('\n');
        const researchRow = this.db.prepare('SELECT value FROM research WHERE projectId=?').get(projectId);
        let batchId: string | null = null;
        if (researchRow) {
          const research = ResearchStateSchema.parse(parse(researchRow.value)); batchId = research.batchId;
          research.stale = true; research.updatedAt = time;
          research.tasks = research.tasks.map(t => ({ ...t, status: 'stale', reason: '有效需求已改变，当前提案和确认需重新核验' }));
          const value = JSON.stringify(research);
          this.db.prepare('UPDATE research SET value=? WHERE projectId=?').run(value, projectId);
          this.db.prepare('UPDATE research_history SET value=? WHERE batchId=?').run(value, batchId);
        }
        this.db.prepare('UPDATE projects SET revision=?, requirement=?, stage=?, updatedAt=? WHERE id=?').run(revision, requirement, 'requirements', time, projectId);
        this.db.prepare('INSERT INTO revisions VALUES (?, ?, ?, ?)').run(projectId, revision, requirement, time);
        if (originatingRunId) this.db.prepare('UPDATE runs SET revision=?, updatedAt=? WHERE id=?').run(revision, time, originatingRunId);
        this.saveSnapshot(projectId, revision, all, ledger.constraintSnapshot.id, changes.map(c => c.after.id), batchId);
        if (originatingRunId && this.db.prepare('SELECT 1 FROM agent_run_contexts WHERE runId=?').get(originatingRunId)) {
          const context = this.context(originatingRunId), updated = this.ledger(projectId);
          this.db.prepare('UPDATE agent_run_contexts SET value=? WHERE runId=?').run(JSON.stringify({ ...context, revision,
            requirementSnapshotId: updated.snapshot.id, requirementText: this.researchContext(projectId), requirementItemIds: updated.snapshot.items.map(i => i.id) }), originatingRunId);
        }
      }
      const result = this.ledger(projectId);
      this.remember(scope, input.requestId, input, result);
      return result;
    });
  }
}
