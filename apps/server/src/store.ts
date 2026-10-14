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
} from '@harderagent/contracts';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
type Row = Record<string, unknown>;
const now = () => new Date().toISOString();

export class Store {
  readonly db: DatabaseSync;
  readonly events = new EventEmitter();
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
      PRAGMA user_version = 1;
    `);
    this.db.prepare('INSERT OR IGNORE INTO settings(id, value) VALUES (1, ?)').run(JSON.stringify(defaults));
    const legacy = JSON.parse(String(this.db.prepare('SELECT value FROM settings WHERE id=1').get()!.value));
    if (typeof legacy.modelName === 'string' && looksLikeApiKey(legacy.modelName)) legacy.modelName = '';
    this.saveSettings(SettingsSchema.parse(legacy));
    this.events.setMaxListeners(100);
  }
  private transaction<T>(fn: () => T): T {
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
    });
    return this.project(id);
  }
  private parseRun(row: Row): Run { return RunSchema.parse({ ...row, recoveryRequired: !!row.recoveryRequired }); }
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
  submit(id: string, content: string, baseRevision: number): Run {
    const runId = randomUUID(), time = now();
    this.transaction(() => {
      const project = this.project(id);
      if (project.revision !== baseRevision) throw new AppError(409, 'stale_revision', '工程修订已更新，请刷新后再提交');
      const active = this.db.prepare("SELECT id FROM runs WHERE projectId=? AND (status IN ('queued','running','cancelling') OR recoveryRequired=1) LIMIT 1").get(id);
      if (active) throw new AppError(409, 'run_active', '此工程存在进行中或待恢复的运行，请先取消或恢复');
      const revision = project.revision + 1;
      const research = this.research(id);
      if (research) {
        research.stale = true;
        research.tasks = research.tasks.map(t => ({ ...t, status: 'stale', reason: '用户需求已更新，旧提案和确认不适用于新修订' }));
        this.saveResearch(research);
      }
      const requirement = [project.requirement, content].filter(Boolean).join('\n\n');
      this.db.prepare('UPDATE projects SET revision=?, requirement=?, stage=?, updatedAt=? WHERE id=?').run(revision, requirement, 'requirements', time, id);
      this.db.prepare('INSERT INTO revisions VALUES (?, ?, ?, ?)').run(id, revision, requirement, time);
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?)').run(runId, id, revision, 'conversation', 'queued', time, time);
      this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)').run(randomUUID(), id, revision, 'user', content, runId, time);
      this.db.prepare('INSERT INTO events(runId, kind, payload, createdAt) VALUES (?, ?, ?, ?)').run(runId, 'state', JSON.stringify({ status: 'queued' }), time);
    });
    return this.run(runId);
  }
  addEvent(runId: string, kind: RunEvent['kind'], payload: RunEvent['payload']): RunEvent {
    const time = now();
    const result = this.db.prepare('INSERT INTO events(runId, kind, payload, createdAt) VALUES (?, ?, ?, ?)').run(runId, kind, JSON.stringify(payload), time);
    const event = RunEventSchema.parse({ id: Number(result.lastInsertRowid), runId, kind, payload, createdAt: time });
    this.events.emit(runId, event);
    return event;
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
  schematic(projectId: string): SchematicSnapshot | null {
    const row = this.db.prepare('SELECT value FROM schematic_snapshots WHERE projectId=?').get(projectId);
    return row ? SchematicSnapshotSchema.parse(JSON.parse(String(row.value))) : null;
  }
  saveSchematic(snapshot: SchematicSnapshot) {
    this.db.prepare('INSERT INTO schematic_snapshots VALUES (?, ?) ON CONFLICT(projectId) DO UPDATE SET value=excluded.value').run(snapshot.projectId, JSON.stringify(SchematicSnapshotSchema.parse(snapshot)));
  }
}
