import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import {
  ProjectSchema, MessageSchema, RunSchema, RunEventSchema, ArtifactSchema, SettingsSchema, looksLikeApiKey,
  type Project, type ProjectDetail, type Run, type RunEvent, type Settings, type Artifact,
  ResearchStateSchema, type ResearchState,
  SchematicSnapshotSchema, type SchematicSnapshot,
  PowerDesignSchema, type PowerDesign, AnalysisRunSchema, type AnalysisRun, AnalysisResultSchema, type AnalysisResult,
  OptimizationRunSchema, type OptimizationRun, MeasurementRecordSchema, type MeasurementRecord,
  EdaChangeSchema, type EdaChangeRecord, PowerWorkspaceSchema, type PowerWorkspace,
  ClosedLoopTemplateRecordSchema, type ClosedLoopTemplateRecord, ClosedLoopConfigSchema, type ClosedLoopConfig,
  PowerEdaWritebackBaselineSchema, type PowerEdaWritebackBaseline,
  SchematicGenerationReportSchema, type SchematicGenerationReport,
  PcbSnapshotSchema, type PcbSnapshot,
} from '@harderagent/contracts';
import { RequirementStore } from './requirements.js';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
type Row = Record<string, unknown>;
const now = () => new Date().toISOString();

export class Store {
  readonly db: DatabaseSync;
  readonly events = new EventEmitter();
  readonly requirements: RequirementStore;
  constructor(dataDir: string, defaults: Settings) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, 'workbench.sqlite'));
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
        stage TEXT NOT NULL, requirement TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revisions (
        projectId TEXT NOT NULL REFERENCES projects(id), number INTEGER NOT NULL,
        requirement TEXT NOT NULL, createdAt TEXT NOT NULL, PRIMARY KEY(projectId, number)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, runId TEXT, createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL,
        kind TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, recoveryRequired INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL REFERENCES runs(id),
        kind TEXT NOT NULL, payload TEXT NOT NULL, createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_by_run ON events(runId, id);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL,
        kind TEXT NOT NULL, name TEXT NOT NULL, mediaType TEXT NOT NULL, size INTEGER NOT NULL,
        source TEXT NOT NULL, createdAt TEXT NOT NULL, file TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research (projectId TEXT PRIMARY KEY REFERENCES projects(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS research_history (batchId TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS catalog (projectId TEXT NOT NULL REFERENCES projects(id), candidateId TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(projectId,candidateId));
      CREATE TABLE IF NOT EXISTS schematic_snapshots (projectId TEXT PRIMARY KEY REFERENCES projects(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS schematic_generations (projectId TEXT PRIMARY KEY REFERENCES projects(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pcb_snapshots (projectId TEXT PRIMARY KEY REFERENCES projects(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS power_designs (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL,
        parentId TEXT, template TEXT NOT NULL, graph TEXT NOT NULL, sequence TEXT NOT NULL, profiles TEXT NOT NULL,
        scenarios TEXT NOT NULL, graphHash TEXT NOT NULL, sequenceHash TEXT NOT NULL, scenarioHash TEXT NOT NULL,
        createdAt TEXT NOT NULL, note TEXT NOT NULL, verificationLevel TEXT NOT NULL,
        UNIQUE(projectId, revision)
      );
      CREATE INDEX IF NOT EXISTS power_designs_by_project ON power_designs(projectId, revision DESC);
      CREATE TABLE IF NOT EXISTS power_current (
        projectId TEXT PRIMARY KEY REFERENCES projects(id), designId TEXT NOT NULL REFERENCES power_designs(id), projectRevision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS power_analyses (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), designId TEXT NOT NULL REFERENCES power_designs(id),
        scenarioId TEXT, scenarioHash TEXT NOT NULL, status TEXT NOT NULL, request TEXT NOT NULL, result TEXT,
        error TEXT, recoveryRequired INTEGER NOT NULL DEFAULT 0, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS power_analyses_by_project ON power_analyses(projectId, createdAt DESC);
      CREATE TABLE IF NOT EXISTS power_optimizations (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), designId TEXT NOT NULL REFERENCES power_designs(id),
        baselineAnalysisId TEXT NOT NULL, value TEXT NOT NULL, createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS power_optimizations_by_project ON power_optimizations(projectId, createdAt DESC);
      CREATE TABLE IF NOT EXISTS power_measurements (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), designId TEXT NOT NULL REFERENCES power_designs(id),
        value TEXT NOT NULL, importedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS power_measurements_by_project ON power_measurements(projectId, importedAt DESC);
      CREATE TABLE IF NOT EXISTS power_changes (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), baseDesignId TEXT NOT NULL,
        resultingDesignId TEXT NOT NULL, value TEXT NOT NULL, createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS power_changes_by_project ON power_changes(projectId, createdAt DESC);
      CREATE TABLE IF NOT EXISTS power_request_replays (scope TEXT PRIMARY KEY, requestId TEXT NOT NULL, payload TEXT NOT NULL, response TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS power_request_replays_v2 (
        scope TEXT NOT NULL, requestId TEXT NOT NULL, payload TEXT NOT NULL, response TEXT NOT NULL,
        PRIMARY KEY(scope, requestId)
      );
      CREATE TABLE IF NOT EXISTS power_closed_loop_templates (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL,
        engine TEXT NOT NULL, mode TEXT NOT NULL, template TEXT NOT NULL, limits TEXT NOT NULL,
        hash TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS power_optimization_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, optimizationId TEXT NOT NULL, payload TEXT NOT NULL, createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS power_source_snapshots (
        projectId TEXT NOT NULL REFERENCES projects(id), sourceHash TEXT NOT NULL, value TEXT NOT NULL,
        capturedAt TEXT NOT NULL, PRIMARY KEY(projectId, sourceHash)
      );
      CREATE TABLE IF NOT EXISTS power_writeback_baselines (
        designId TEXT PRIMARY KEY REFERENCES power_designs(id), projectId TEXT NOT NULL REFERENCES projects(id),
        readSourceHash TEXT NOT NULL, writebackHash TEXT NOT NULL, value TEXT NOT NULL, target TEXT NOT NULL,
        capturedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS power_eda_previews (
        previewId TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), designId TEXT NOT NULL,
        proposalId TEXT NOT NULL, preview TEXT NOT NULL, target TEXT NOT NULL, createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS power_eda_recoveries (
        projectId TEXT NOT NULL REFERENCES projects(id), changeToken TEXT PRIMARY KEY, value TEXT NOT NULL,
        status TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
    `);
    this.db.prepare("INSERT INTO schema_meta(key, value) VALUES ('schema_version', '4') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
    const analysisColumns = new Set((this.db.prepare('PRAGMA table_info(power_analyses)').all() as Row[]).map(row => String(row.name)));
    if (!analysisColumns.has('closedLoop')) this.db.exec('ALTER TABLE power_analyses ADD COLUMN closedLoop TEXT');
    if (!analysisColumns.has('closedLoopConfig')) this.db.exec('ALTER TABLE power_analyses ADD COLUMN closedLoopConfig TEXT');
    const optimizationColumns = new Set((this.db.prepare('PRAGMA table_info(power_optimizations)').all() as Row[]).map(row => String(row.name)));
    if (!optimizationColumns.has('status')) this.db.exec("ALTER TABLE power_optimizations ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'");
    if (!optimizationColumns.has('updatedAt')) this.db.exec('ALTER TABLE power_optimizations ADD COLUMN updatedAt TEXT');
    if (!optimizationColumns.has('recoveryRequired')) this.db.exec('ALTER TABLE power_optimizations ADD COLUMN recoveryRequired INTEGER NOT NULL DEFAULT 0');
    this.db.prepare('INSERT OR IGNORE INTO settings(id, value) VALUES (1, ?)').run(JSON.stringify(defaults));
    const legacy = JSON.parse(String(this.db.prepare('SELECT value FROM settings WHERE id=1').get()!.value));
    if (typeof legacy.modelName === 'string' && looksLikeApiKey(legacy.modelName)) legacy.modelName = '';
    this.saveSettings(SettingsSchema.parse(legacy));
    try { this.requirements = new RequirementStore(this.db); }
    catch (error) { this.db.close(); throw error; }
    this.events.setMaxListeners(100);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  settings(): Settings { return SettingsSchema.parse(JSON.parse(String(this.db.prepare('SELECT value FROM settings WHERE id=1').get()!.value))); }
  saveSettings(settings: Settings) { this.db.prepare('UPDATE settings SET value=? WHERE id=1').run(JSON.stringify(settings)); }
  projects(): Project[] { return this.db.prepare('SELECT * FROM projects ORDER BY updatedAt DESC, rowid DESC').all().map(row => ProjectSchema.parse(row)); }
  project(id: string): Project {
    const row = this.db.prepare('SELECT * FROM projects WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'project_not_found', '工程不存在');
    return ProjectSchema.parse(row);
  }
  createProject(name: string): Project {
    const id = randomUUID(), time = now();
    this.transaction(() => {
      this.db.prepare('INSERT INTO projects VALUES (?, ?, 0, ?, ?, ?, ?)').run(id, name, 'requirements', '', time, time);
      this.db.prepare('INSERT INTO revisions VALUES (?, 0, ?, ?)').run(id, '', time);
      this.requirements.initializeProject(id);
    });
    return this.project(id);
  }
  private parseRun(row: Row): Run { return RunSchema.parse({ ...row, ...this.requirements.binding(String(row.id)), recoveryRequired: !!row.recoveryRequired }); }
  run(id: string): Run {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'run_not_found', '运行不存在');
    return this.parseRun(row);
  }
  detail(id: string): ProjectDetail {
    return {
      project: this.project(id),
      revisions: this.db.prepare('SELECT number, requirement, createdAt FROM revisions WHERE projectId=? ORDER BY number DESC').all(id) as ProjectDetail['revisions'],
      messages: this.db.prepare('SELECT * FROM messages WHERE projectId=? ORDER BY rowid').all(id).map(row => MessageSchema.parse(row)),
      runs: this.db.prepare('SELECT * FROM runs WHERE projectId=? ORDER BY rowid DESC').all(id).map(row => this.parseRun(row)),
      artifacts: this.artifacts(id),
    };
  }
  submit(id: string, content: string, baseRevision: number, requestId: string = randomUUID()): Run {
    const runId = randomUUID(), time = now();
    const savedId = this.transaction(() => {
      const payload = { operation: 'message', content, baseRevision };
      const replay = this.requirements.replay<{ runId: string }>(`messages:${id}`, requestId, payload);
      if (replay) return replay.runId;
      const project = this.project(id);
      if (project.revision !== baseRevision) throw new AppError(409, 'stale_revision', '工程修订已更新，请刷新后再提交');
      const active = this.db.prepare("SELECT id FROM runs WHERE projectId=? AND (status IN ('queued','running','cancelling') OR recoveryRequired=1) LIMIT 1").get(id);
      if (active) throw new AppError(409, 'run_active', '此工程存在进行中或待恢复的运行，请先取消或恢复');
      const revision = project.revision, messageId = randomUUID();
      this.db.prepare('UPDATE projects SET updatedAt=? WHERE id=?').run(time, id);
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?)').run(runId, id, revision, 'conversation', 'queued', time, time);
      this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)').run(messageId, id, revision, 'user', content, runId, time);
      // Recognize only unambiguous short commands here. All other semantics await structured analysis.
      const command = content.trim().replace(/[。！!？?]+$/, '').trim().toLowerCase();
      const classification = /^(继续|继续吧|继续执行|接着做|going|continue)$/.test(command) ? 'continue'
        : /^(解释一下|说明一下|为什么|进度如何|现在什么进度)$/.test(command) ? 'question' : 'unclassified';
      this.requirements.insertInput({ id: randomUUID(), projectId: id, messageId, runId, kind: 'message', content,
        receivedRevision: revision, processedRevision: classification === 'unclassified' ? null : revision,
        status: classification === 'unclassified' ? 'pending' : 'processed', classification, createdAt: time });
      this.requirements.captureContext(runId);
      this.db.prepare('INSERT INTO events(runId, kind, payload, createdAt) VALUES (?, ?, ?, ?)').run(runId, 'state', JSON.stringify({ status: 'queued' }), time);
      this.requirements.remember(`messages:${id}`, requestId, payload, { runId });
      return runId;
    });
    return this.run(savedId);
  }
  addEvent(runId: string, kind: RunEvent['kind'], payload: RunEvent['payload']): RunEvent {
    const time = now();
    const result = this.db.prepare('INSERT INTO events(runId, kind, payload, createdAt) VALUES (?, ?, ?, ?)').run(runId, kind, JSON.stringify(payload), time);
    const event = RunEventSchema.parse({ id: Number(result.lastInsertRowid), runId, kind, payload, createdAt: time });
    this.events.emit(runId, event);
    return event;
  }
  analyzeInput(projectId: string, inputId: string, baseRevision: number, requestId: string): Run {
    const runId = this.transaction(() => {
      const request = { inputId, baseRevision }, scope = `analysis-run:${projectId}`;
      const replay = this.requirements.replay<{ runId: string }>(scope, requestId, request);
      if (replay) return replay.runId;
      if (this.project(projectId).revision !== baseRevision) throw new AppError(409, 'stale_revision', '工程修订已改变');
      const input = this.requirements.input(projectId, inputId);
      if (input.status === 'processed') throw new AppError(409, 'input_processed', '该输入已处理');
      if (this.db.prepare("SELECT id FROM runs WHERE projectId=? AND (status IN ('queued','running','cancelling') OR recoveryRequired=1)").get(projectId)) throw new AppError(409, 'run_active', '请先结束或取消当前运行');
      const id = randomUUID(), time = now();
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?)').run(id, projectId, baseRevision, 'conversation', 'queued', time, time);
      this.requirements.captureContext(id, inputId);
      this.db.prepare('INSERT INTO events(runId, kind, payload, createdAt) VALUES (?, ?, ?, ?)').run(id, 'state', JSON.stringify({ status: 'queued', inputId }), time);
      this.requirements.remember(scope, requestId, request, { runId: id }); return id;
    });
    return this.run(runId);
  }
  setState(id: string, status: Run['status'], reason: string | null = null, recoveryRequired = false) {
    this.db.prepare('UPDATE runs SET status=?, reason=?, recoveryRequired=?, updatedAt=? WHERE id=?').run(status, reason, Number(recoveryRequired), now(), id);
    this.addEvent(id, 'state', { status, reason, recoveryRequired });
  }
  addAssistant(run: Run, content: string) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, run.projectId, run.revision, 'assistant', content, run.id, now());
    this.addEvent(run.id, 'message', { messageId: id });
  }
  runEvents(id: string, after = 0): RunEvent[] {
    this.run(id);
    return this.db.prepare('SELECT * FROM events WHERE runId=? AND id>? ORDER BY id').all(id, after).map(row => RunEventSchema.parse({ ...row, payload: JSON.parse(String(row.payload)) }));
  }
  recoverRuns(): number {
    const runs = this.db.prepare("SELECT * FROM runs WHERE status IN ('queued','running','cancelling','waiting_user')").all();
    for (const row of runs) this.setState(String(row.id), 'blocked', '服务曾中断；请核对需求修订后手动恢复或取消，尚未自动重跑', true);
    return runs.length;
  }
  artifacts(id: string): Artifact[] {
    return this.db.prepare('SELECT * FROM artifacts WHERE projectId=? ORDER BY rowid DESC').all(id).map(row => ArtifactSchema.parse(row));
  }
  addArtifact(artifact: Artifact, file: string) {
    this.db.prepare('INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(artifact.id, artifact.projectId, artifact.revision, artifact.kind, artifact.name, artifact.mediaType, artifact.size, artifact.source, artifact.createdAt, file);
  }
  addArtifacts(entries: { artifact: Artifact; file: string }[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { artifact, file } of entries) this.addArtifact(artifact, file);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  artifact(projectId: string, id: string): { metadata: Artifact; file: string } {
    this.project(projectId);
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id=? AND projectId=?').get(id, projectId);
    if (!row) throw new AppError(404, 'artifact_not_found', '此工程中未找到该文件');
    return { metadata: ArtifactSchema.parse(row), file: String(row.file) };
  }
  close() { this.events.removeAllListeners(); this.db.close(); }
  research(projectId: string): ResearchState | null {
    const row = this.db.prepare('SELECT value FROM research WHERE projectId=?').get(projectId);
    return row ? ResearchStateSchema.parse(JSON.parse(String(row.value))) : null;
  }
  saveResearch(state: ResearchState) {
    state.updatedAt = now();
    const value = JSON.stringify(ResearchStateSchema.parse(state));
    this.db.prepare('INSERT INTO research VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET value=excluded.value').run(state.projectId, value);
    this.db.prepare('INSERT INTO research_history VALUES (?, ?, ?) ON CONFLICT(batchId) DO UPDATE SET value=excluded.value').run(state.batchId, state.projectId, value);
    this.archiveDecisions(state);
  }
  archiveDecisions(state: ResearchState) {
    for (const decision of state.decisions) this.db.prepare('INSERT OR IGNORE INTO selection_decisions VALUES (?, ?, ?, ?)').run(decision.id, state.projectId, decision.revision, JSON.stringify(decision));
  }
  commitSelection(state: ResearchState, request: unknown, requestId: string | undefined, decisionId: string | null, reason: string) {
    let event: RunEvent;
    this.transaction(() => {
      if (this.project(state.projectId).revision !== state.revision) throw new AppError(409, 'stale_revision', '需求修订已改变');
      this.saveResearch(state);
      if (decisionId) this.requirements.recordBaseline(state, decisionId);
      else this.requirements.revokeBaseline(state.projectId, state.revision);
      const createdAt = now(), payload = { message: reason };
      const result = this.db.prepare('INSERT INTO events(runId, kind, payload, createdAt) VALUES (?, ?, ?, ?)').run(state.runId, 'notice', JSON.stringify(payload), createdAt);
      event = RunEventSchema.parse({ id: Number(result.lastInsertRowid), runId: state.runId, kind: 'notice', payload, createdAt });
      if (requestId) this.requirements.remember(`decisions:${state.projectId}`, requestId, request, { accepted: !!decisionId, state, reason });
    });
    this.events.emit(state.runId, event!);
    return state;
  }
  createResearchRun(projectId: string, revision: number, initialize: (run: Run) => ResearchState, handoff?: { runId: string; answer: string }): ResearchState {
    const messageId = handoff ? randomUUID() : null;
    const state = this.transaction(() => {
      if (this.project(projectId).revision !== revision) throw new AppError(409, 'stale_revision', '需求修订已更新，请刷新');
      if (handoff) {
        const conversation = this.run(handoff.runId);
        if (conversation.projectId !== projectId || conversation.revision !== revision || conversation.kind !== 'conversation' || conversation.status !== 'running') throw new AppError(409, 'invalid_handoff', '对话不处于当前修订的可交接状态');
        this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)').run(messageId, projectId, revision, 'assistant', handoff.answer, conversation.id, now());
        this.db.prepare('UPDATE runs SET status=?, reason=?, recoveryRequired=0, updatedAt=? WHERE id=?').run('completed', '回复已保存，已交接模块研究', now(), conversation.id);
      }
      const active = this.db.prepare("SELECT id FROM runs WHERE projectId=? AND (status IN ('queued','running','cancelling') OR recoveryRequired=1)").get(projectId);
      if (active) throw new AppError(409, 'run_active', '请先结束或取消当前工程的运行');
      const id = randomUUID(), time = now();
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?)').run(id, projectId, revision, 'research', 'queued', time, time);
      this.db.prepare('UPDATE projects SET stage=?, updatedAt=? WHERE id=?').run('research', time, projectId);
      const initial = initialize(this.run(id));
      this.saveResearch(initial);
      this.requirements.captureContext(id);
      return initial;
    });
    if (handoff) {
      this.addEvent(handoff.runId, 'message', { messageId });
      this.addEvent(handoff.runId, 'state', { status: 'completed', reason: '回复已保存，已交接模块研究', recoveryRequired: false });
      this.addEvent(handoff.runId, 'notice', { message: '聊天已派发模块研究', researchRunId: state.runId, batchId: state.batchId });
    }
    return state;
  }
  setStage(projectId: string, stage: Project['stage']) { this.db.prepare('UPDATE projects SET stage=?, updatedAt=? WHERE id=?').run(stage, now(), projectId); }
  saveCatalog(projectId: string, candidateId: string, value: unknown) { this.db.prepare('INSERT INTO catalog VALUES (?, ?, ?) ON CONFLICT(projectId,candidateId) DO UPDATE SET value=excluded.value').run(projectId, candidateId, JSON.stringify(value)); }
  catalog(projectId: string): unknown[] { return this.db.prepare('SELECT value FROM catalog WHERE projectId=?').all(projectId).map(r => JSON.parse(String(r.value))); }
  private parsePowerDesign(row: Row): PowerDesign {
    return PowerDesignSchema.parse({
      id: row.id, projectId: row.projectId, revision: row.revision, parentId: row.parentId, template: row.template,
      graph: JSON.parse(String(row.graph)), sequence: JSON.parse(String(row.sequence)), profiles: JSON.parse(String(row.profiles)),
      scenarios: JSON.parse(String(row.scenarios)), graphHash: row.graphHash, sequenceHash: row.sequenceHash, scenarioHash: row.scenarioHash,
      createdAt: row.createdAt, note: row.note, verificationLevel: row.verificationLevel,
    });
  }
  powerDesigns(projectId: string): PowerDesign[] {
    this.project(projectId);
    return this.db.prepare('SELECT * FROM power_designs WHERE projectId=? ORDER BY revision DESC').all(projectId).map(row => this.parsePowerDesign(row));
  }
  powerDesign(projectId: string): PowerDesign | null {
    this.project(projectId);
    const row = this.db.prepare('SELECT d.* FROM power_current c JOIN power_designs d ON d.id=c.designId WHERE c.projectId=?').get(projectId);
    return row ? this.parsePowerDesign(row) : null;
  }
  powerDesignById(projectId: string, designId: string): PowerDesign {
    const row = this.db.prepare('SELECT * FROM power_designs WHERE projectId=? AND id=?').get(projectId, designId);
    if (!row) throw new AppError(404, 'power_design_missing', '该工程中未找到电源设计修订');
    return this.parsePowerDesign(row);
  }
  savePowerDesign(design: PowerDesign, setCurrent = true, projectRevision?: number): PowerDesign {
    this.project(design.projectId);
    const value = PowerDesignSchema.parse(design);
    this.transaction(() => this.insertPowerDesign(value, setCurrent, projectRevision));
    return this.powerDesignById(value.projectId, value.id);
  }
  /** Caller owns the transaction; used for atomic design + change + replay writes. */
  insertPowerDesign(design: PowerDesign, setCurrent = true, projectRevision?: number): PowerDesign {
    this.project(design.projectId);
    const value = PowerDesignSchema.parse(design);
    const existing = this.db.prepare('SELECT id FROM power_designs WHERE projectId=? AND revision=?').get(value.projectId, value.revision);
    if (existing) throw new AppError(409, 'power_design_stale', '电源设计修订已存在；请刷新后再保存');
    this.db.prepare('INSERT INTO power_designs(id, projectId, revision, parentId, template, graph, sequence, profiles, scenarios, graphHash, sequenceHash, scenarioHash, createdAt, note, verificationLevel) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(value.id, value.projectId, value.revision, value.parentId, value.template, JSON.stringify(value.graph), JSON.stringify(value.sequence), JSON.stringify(value.profiles), JSON.stringify(value.scenarios), value.graphHash, value.sequenceHash, value.scenarioHash, value.createdAt, value.note, value.verificationLevel);
    if (setCurrent) this.db.prepare('INSERT INTO power_current(projectId, designId, projectRevision) VALUES (?, ?, ?) ON CONFLICT(projectId) DO UPDATE SET designId=excluded.designId, projectRevision=excluded.projectRevision').run(value.projectId, value.id, projectRevision ?? value.graph.source.projectRevision);
    return this.powerDesignById(value.projectId, value.id);
  }
  powerDesignByRevision(projectId: string, revision: number): PowerDesign {
    const row = this.db.prepare('SELECT * FROM power_designs WHERE projectId=? AND revision=?').get(projectId, revision);
    if (!row) throw new AppError(404, 'power_design_missing', `未找到 D${revision} 电源设计修订`);
    return this.parsePowerDesign(row);
  }
  setPowerCurrent(projectId: string, designId: string, projectRevision: number) {
    this.powerDesignById(projectId, designId);
    this.db.prepare('INSERT INTO power_current(projectId, designId, projectRevision) VALUES (?, ?, ?) ON CONFLICT(projectId) DO UPDATE SET designId=excluded.designId, projectRevision=excluded.projectRevision').run(projectId, designId, projectRevision);
  }
  createPowerAnalysis(run: AnalysisRun) {
    const value = AnalysisRunSchema.parse(run);
    this.db.prepare('INSERT INTO power_analyses(id, projectId, designId, scenarioId, scenarioHash, status, request, result, closedLoop, closedLoopConfig, error, recoveryRequired, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(value.id, value.projectId, value.designId, value.scenarioId, value.scenarioHash, value.status, JSON.stringify(value.request), value.result ? JSON.stringify(value.result) : null, value.closedLoop ? JSON.stringify(value.closedLoop) : null, value.closedLoopConfig ? JSON.stringify(value.closedLoopConfig) : null, value.error, Number(value.recoveryRequired), value.createdAt, value.updatedAt);
    return value;
  }
  updatePowerAnalysis(id: string, patch: Partial<Pick<AnalysisRun, 'status' | 'result' | 'closedLoop' | 'closedLoopConfig' | 'error' | 'recoveryRequired'>>) {
    const current = this.powerAnalysisById(id);
    const value = AnalysisRunSchema.parse({ ...current, ...patch, updatedAt: now() });
    this.db.prepare('UPDATE power_analyses SET status=?, result=?, closedLoop=?, closedLoopConfig=?, error=?, recoveryRequired=?, updatedAt=? WHERE id=?')
      .run(value.status, value.result ? JSON.stringify(value.result) : null, value.closedLoop ? JSON.stringify(value.closedLoop) : null, value.closedLoopConfig ? JSON.stringify(value.closedLoopConfig) : null, value.error, Number(value.recoveryRequired), value.updatedAt, id);
    return value;
  }
  powerAnalysisById(id: string): AnalysisRun {
    const row = this.db.prepare('SELECT * FROM power_analyses WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'power_analysis_missing', '电源分析运行不存在');
    return AnalysisRunSchema.parse({
      ...row, recoveryRequired: !!row.recoveryRequired, request: JSON.parse(String(row.request)),
      result: row.result ? JSON.parse(String(row.result)) : null,
      closedLoop: row.closedLoop ? JSON.parse(String(row.closedLoop)) : null,
      closedLoopConfig: row.closedLoopConfig ? JSON.parse(String(row.closedLoopConfig)) : null,
    });
  }
  powerAnalysis(projectId: string, id: string): AnalysisRun {
    const run = this.powerAnalysisById(id);
    if (run.projectId !== projectId) throw new AppError(404, 'power_analysis_missing', '该工程中未找到电源分析');
    return run;
  }
  powerAnalyses(projectId: string): AnalysisRun[] {
    this.project(projectId);
    return this.db.prepare('SELECT * FROM power_analyses WHERE projectId=? ORDER BY createdAt DESC, rowid DESC LIMIT 100').all(projectId)
      .map(row => AnalysisRunSchema.parse({
        ...row, recoveryRequired: !!row.recoveryRequired, request: JSON.parse(String(row.request)),
        result: row.result ? JSON.parse(String(row.result)) : null,
        closedLoop: row.closedLoop ? JSON.parse(String(row.closedLoop)) : null,
        closedLoopConfig: row.closedLoopConfig ? JSON.parse(String(row.closedLoopConfig)) : null,
      }));
  }
  recoverPowerAnalyses(): number {
    const rows = this.db.prepare("SELECT id FROM power_analyses WHERE status IN ('queued','running','cancelling')").all();
    for (const row of rows) {
      this.updatePowerAnalysis(String(row.id), { status: 'interrupted', recoveryRequired: true, error: '服务曾中断；分析不会自动重跑，请重新发起' });
    }
    return rows.length;
  }
  saveOptimization(run: OptimizationRun) {
    const value = OptimizationRunSchema.parse({ ...run, updatedAt: now() });
    this.db.prepare('INSERT INTO power_optimizations(id, projectId, designId, baselineAnalysisId, value, createdAt, status, updatedAt, recoveryRequired) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value, status=excluded.status, updatedAt=excluded.updatedAt, recoveryRequired=excluded.recoveryRequired')
      .run(value.id, value.projectId, value.designId, value.baselineAnalysisId, JSON.stringify(value), value.createdAt, value.status, value.updatedAt ?? now(), Number(value.recoveryRequired));
    return value;
  }
  powerOptimizations(projectId: string): OptimizationRun[] {
    this.project(projectId);
    return this.db.prepare('SELECT value FROM power_optimizations WHERE projectId=? ORDER BY createdAt DESC, rowid DESC LIMIT 50').all(projectId).map(row => OptimizationRunSchema.parse(JSON.parse(String(row.value))));
  }
  recoverPowerOptimizations(): number {
    const rows = this.db.prepare("SELECT id, value FROM power_optimizations WHERE status IN ('queued','running','cancelling')").all();
    for (const row of rows) {
      const run = OptimizationRunSchema.parse(JSON.parse(String(row.value)));
      this.saveOptimization({ ...run, status: 'interrupted', recoveryRequired: true, error: '服务曾中断；子进程状态未知，未自动重跑', termination: { ...run.termination, stopReason: 'interrupted', detail: '服务中断；请核对后重新发起' } });
    }
    return rows.length;
  }
  closedLoopTemplates(projectId: string): ClosedLoopTemplateRecord[] {
    this.project(projectId);
    return this.db.prepare('SELECT * FROM power_closed_loop_templates WHERE projectId=? ORDER BY updatedAt DESC').all(projectId)
      .map(row => ClosedLoopTemplateRecordSchema.parse({ ...row, template: JSON.parse(String(row.template)), limits: JSON.parse(String(row.limits)) }));
  }
  closedLoopTemplate(projectId: string, id: string): ClosedLoopTemplateRecord {
    const row = this.db.prepare('SELECT * FROM power_closed_loop_templates WHERE projectId=? AND id=?').get(projectId, id);
    if (!row) throw new AppError(404, 'power_template_missing', '未找到闭环模板');
    return ClosedLoopTemplateRecordSchema.parse({ ...row, template: JSON.parse(String(row.template)), limits: JSON.parse(String(row.limits)) });
  }
  saveClosedLoopTemplate(record: ClosedLoopTemplateRecord): ClosedLoopTemplateRecord {
    const value = ClosedLoopTemplateRecordSchema.parse({ ...record, updatedAt: now() });
    this.db.prepare('INSERT INTO power_closed_loop_templates(id, projectId, name, engine, mode, template, limits, hash, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, engine=excluded.engine, mode=excluded.mode, template=excluded.template, limits=excluded.limits, hash=excluded.hash, updatedAt=excluded.updatedAt')
      .run(value.id, value.projectId, value.name, value.engine, value.mode, JSON.stringify(value.template), JSON.stringify(value.limits), value.hash, value.createdAt, value.updatedAt);
    return value;
  }
  savePowerSourceSnapshot(projectId: string, sourceHash: string, value: unknown, capturedAt: string) {
    this.db.prepare('INSERT INTO power_source_snapshots(projectId, sourceHash, value, capturedAt) VALUES (?, ?, ?, ?) ON CONFLICT(projectId, sourceHash) DO UPDATE SET value=excluded.value')
      .run(projectId, sourceHash, JSON.stringify(value), capturedAt);
  }
  powerSourceSnapshot(projectId: string, sourceHash: string): unknown | null {
    const row = this.db.prepare('SELECT value FROM power_source_snapshots WHERE projectId=? AND sourceHash=?').get(projectId, sourceHash);
    return row ? JSON.parse(String(row.value)) : null;
  }
  savePowerWritebackBaseline(projectId: string, designId: string, readSourceHash: string, writebackHash: string, snapshot: unknown, target: unknown) {
    const capturedAt = now();
    this.db.prepare('INSERT INTO power_writeback_baselines(designId, projectId, readSourceHash, writebackHash, value, target, capturedAt) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(designId) DO UPDATE SET readSourceHash=excluded.readSourceHash, writebackHash=excluded.writebackHash, value=excluded.value, target=excluded.target, capturedAt=excluded.capturedAt')
      .run(designId, projectId, readSourceHash, writebackHash, JSON.stringify(snapshot), JSON.stringify(target), capturedAt);
    return this.powerWritebackBaseline(projectId, designId);
  }
  powerWritebackBaseline(projectId: string, designId: string): { baseline: PowerEdaWritebackBaseline; snapshot: unknown; target: unknown } | null {
    const row = this.db.prepare('SELECT * FROM power_writeback_baselines WHERE projectId=? AND designId=?').get(projectId, designId);
    if (!row) return null;
    const target = JSON.parse(String(row.target));
    const baseline = PowerEdaWritebackBaselineSchema.parse({
      designId: String(row.designId), readSourceHash: String(row.readSourceHash), writebackHash: String(row.writebackHash),
      sessionId: target.sessionId, hostProjectUuid: String(row.target ? target.hostProjectUuid : ''), hostProjectPath: String(target.hostProjectPath),
      pageUuids: target.pageUuids, capturedAt: String(row.capturedAt),
    });
    return { baseline, snapshot: JSON.parse(String(row.value)), target };
  }
  copyPowerWritebackBaseline(projectId: string, fromDesignId: string, toDesignId: string, readSourceHash: string): boolean {
    const current = this.powerWritebackBaseline(projectId, fromDesignId);
    if (!current) return false;
    this.savePowerWritebackBaseline(projectId, toDesignId, readSourceHash, current.baseline.writebackHash, current.snapshot, current.target);
    return true;
  }
  savePowerEdaPreview(projectId: string, designId: string, proposalId: string, preview: { previewId: string }, target: unknown) {
    this.db.prepare('INSERT INTO power_eda_previews(previewId, projectId, designId, proposalId, preview, target, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(previewId) DO UPDATE SET preview=excluded.preview')
      .run(preview.previewId, projectId, designId, proposalId, JSON.stringify(preview), JSON.stringify(target), now());
  }
  powerEdaPreview(projectId: string, previewId: string): { designId: string; proposalId: string; preview: unknown; target: unknown; createdAt: string } | null {
    const row = this.db.prepare('SELECT * FROM power_eda_previews WHERE projectId=? AND previewId=?').get(projectId, previewId);
    return row ? { designId: String(row.designId), proposalId: String(row.proposalId), preview: JSON.parse(String(row.preview)), target: JSON.parse(String(row.target)), createdAt: String(row.createdAt) } : null;
  }
  savePowerEdaRecovery(projectId: string, changeToken: string, value: unknown, status: string) {
    const time = now();
    this.db.prepare('INSERT INTO power_eda_recoveries(projectId, changeToken, value, status, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(changeToken) DO UPDATE SET value=excluded.value, status=excluded.status, updatedAt=excluded.updatedAt')
      .run(projectId, changeToken, JSON.stringify(value), status, time, time);
  }
  powerEdaRecovery(projectId: string, changeToken: string): unknown | null {
    const row = this.db.prepare('SELECT value FROM power_eda_recoveries WHERE projectId=? AND changeToken=?').get(projectId, changeToken);
    return row ? JSON.parse(String(row.value)) : null;
  }
  addOptimizationEvent(id: string, payload: unknown) {
    const time = now();
    const result = this.db.prepare('INSERT INTO power_optimization_events(optimizationId, payload, createdAt) VALUES (?, ?, ?)').run(id, JSON.stringify(payload), time);
    this.events.emit(`power-opt:${id}`, { id: Number(result.lastInsertRowid), payload, createdAt: time });
  }
  optimizationEvents(id: string, after = 0) {
    return this.db.prepare('SELECT * FROM power_optimization_events WHERE optimizationId=? AND id>? ORDER BY id').all(id, after)
      .map(row => ({ id: Number(row.id), payload: JSON.parse(String(row.payload)), createdAt: String(row.createdAt) }));
  }
  optimization(projectId: string, id: string): OptimizationRun {
    const row = this.db.prepare('SELECT value FROM power_optimizations WHERE projectId=? AND id=?').get(projectId, id);
    if (!row) throw new AppError(404, 'power_proposal_missing', '优化运行或候选不存在');
    return OptimizationRunSchema.parse(JSON.parse(String(row.value)));
  }
  saveMeasurement(record: MeasurementRecord) {
    const value = MeasurementRecordSchema.parse(record);
    this.db.prepare('INSERT INTO power_measurements(id, projectId, designId, value, importedAt) VALUES (?, ?, ?, ?, ?)')
      .run(value.id, value.projectId, value.designId, JSON.stringify(value), value.importedAt);
    return value;
  }
  powerMeasurements(projectId: string): MeasurementRecord[] {
    this.project(projectId);
    return this.db.prepare('SELECT value FROM power_measurements WHERE projectId=? ORDER BY importedAt DESC, rowid DESC LIMIT 100').all(projectId).map(row => MeasurementRecordSchema.parse(JSON.parse(String(row.value))));
  }
  savePowerChange(change: EdaChangeRecord) {
    const value = EdaChangeSchema.parse(change);
    this.db.prepare('INSERT INTO power_changes(id, projectId, baseDesignId, resultingDesignId, value, createdAt) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
      .run(value.id, value.projectId, value.baseDesignId, value.resultingDesignId, JSON.stringify(value), value.createdAt);
    return value;
  }
  powerChanges(projectId: string): EdaChangeRecord[] {
    this.project(projectId);
    return this.db.prepare('SELECT value FROM power_changes WHERE projectId=? ORDER BY createdAt DESC, rowid DESC LIMIT 100').all(projectId).map(row => EdaChangeSchema.parse(JSON.parse(String(row.value))));
  }
  powerChange(projectId: string, id: string): EdaChangeRecord {
    const row = this.db.prepare('SELECT value FROM power_changes WHERE projectId=? AND id=?').get(projectId, id);
    if (!row) throw new AppError(404, 'power_change_missing', '未找到该电源变更记录');
    return EdaChangeSchema.parse(JSON.parse(String(row.value)));
  }
  updatePowerChange(change: EdaChangeRecord) {
    this.savePowerChange(change);
  }
  powerReplay<T>(scope: string, requestId: string, payload: unknown): T | null {
    const row = this.db.prepare('SELECT payload, response FROM power_request_replays_v2 WHERE scope=? AND requestId=?').get(scope, requestId);
    if (!row) return null;
    if (String(row.payload) !== JSON.stringify(payload)) throw new AppError(409, 'power_request_conflict', '同一 requestId 携带了不同请求内容；拒绝复用旧结果');
    return JSON.parse(String(row.response)) as T;
  }
  rememberPowerReplay(scope: string, requestId: string, payload: unknown, response: unknown) {
    this.db.prepare('INSERT INTO power_request_replays_v2(scope, requestId, payload, response) VALUES (?, ?, ?, ?) ON CONFLICT(scope,requestId) DO UPDATE SET payload=excluded.payload, response=excluded.response')
      .run(scope, requestId, JSON.stringify(payload), JSON.stringify(response));
  }
  schematic(projectId: string): SchematicSnapshot | null {
    const row = this.db.prepare('SELECT value FROM schematic_snapshots WHERE projectId=?').get(projectId);
    return row ? SchematicSnapshotSchema.parse(JSON.parse(String(row.value))) : null;
  }
  saveSchematic(snapshot: SchematicSnapshot) {
    this.db.prepare('INSERT INTO schematic_snapshots VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET value=excluded.value').run(snapshot.projectId, JSON.stringify(SchematicSnapshotSchema.parse(snapshot)));
  }
  schematicGeneration(projectId: string): SchematicGenerationReport | null {
    const row = this.db.prepare('SELECT value FROM schematic_generations WHERE projectId=?').get(projectId);
    return row ? SchematicGenerationReportSchema.parse(JSON.parse(String(row.value))) : null;
  }
  saveSchematicGeneration(projectId: string, report: SchematicGenerationReport) {
    this.db.prepare('INSERT INTO schematic_generations VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET value=excluded.value')
      .run(projectId, JSON.stringify(SchematicGenerationReportSchema.parse(report)));
  }
  pcb(projectId: string): PcbSnapshot | null {
    const row = this.db.prepare('SELECT value FROM pcb_snapshots WHERE projectId=?').get(projectId);
    return row ? PcbSnapshotSchema.parse(JSON.parse(String(row.value))) : null;
  }
  savePcb(snapshot: PcbSnapshot) {
    this.db.prepare('INSERT INTO pcb_snapshots VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET value=excluded.value')
      .run(snapshot.projectId, JSON.stringify(PcbSnapshotSchema.parse(snapshot)));
  }
}
