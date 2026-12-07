import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, access } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import type { ServerResponse } from 'node:http';
import {
  Id, CreateProjectSchema, SubmitMessageSchema, SettingsSchema, SettingsUpdateSchema, ModelListRequestSchema,
  type ModelCapability, type EdaCapability, type RunEvent,
  StartResearchSchema, SearchPartsSchema, SelectCandidateSchema, ConfirmSelectionSchema, CandidateSchema,
  CaptureSchematicSchema, PatchRequirementsSchema, UpdateDesignSettingsSchema, ApplyDesignConstraintsSchema, AnalyzeRequirementsSchema,
  ImportPowerGraphSchema, ImportEdaPowerSchema, ImportArchivePowerSchema, UpdatePowerGraphSchema, SaveSequenceSchema, SaveScenariosSchema,
  StartPowerAnalysisSchema, StartOptimizationSchema, ApplyProposalSchema, PreviewEdaProposalSchema, UndoChangeSchema, ExportPowerSchema, SaveClosedLoopTemplateSchema,
  ImportPowerGraphSchema as _ImportPowerGraphSchema, MeasurementImportSchema, EngineAvailabilitySchema,
  GenerateSchematicRequestSchema, GeneratePcbLayoutRequestSchema,
} from '@harderagent/contracts';
import { converse, probeModel, listModels, ModelError } from '@harderagent/agent';
import {
  inspectEda, createEdaPartsProvider, createSchematicProvider, createPowerEdaProvider, createPowerEdaWritebackProvider, createEdaBuilderProvider, LibraryError,
  type PartsProvider, type SchematicProvider, type PowerEdaProvider, type PowerEdaWritebackProvider, type EdaBuilderProvider,
} from '@harderagent/eda-adapter';
import { Store, AppError } from './store.js';
import { ResearchEngine } from './research.js';
import { Schematics, svgWithoutGrid } from './schematics.js';
import { Credentials } from './credentials.js';
import { drawingPreflight, designMarkdown } from './preflight.js';
import { PowerService } from './power/service.js';
import { EdaDesignService } from './pcb.js';
import { createWorkspaceTools } from './agent-tools.js';
import { buildManufacturingReport, exportManufacturingArtifacts } from './manufacturing.js';
import type { Evidence } from '@harderagent/contracts';

export type AppOptions = {
  dataDir: string; apiKey?: string; settings: z.input<typeof SettingsSchema>; webRoot?: string;
  edaProbe?: (path: string) => Promise<EdaCapability>; modelTimeoutMs?: number;
  partsProvider?: PartsProvider; readSource?: (url: string, signal?: AbortSignal) => Promise<Evidence>; researchSource?: 'live' | 'test';
  schematicProvider?: SchematicProvider; powerProvider?: PowerEdaProvider;
  powerWritebackProvider?: PowerEdaWritebackProvider; edaBuilderProvider?: EdaBuilderProvider;
};
export async function createApp(options: AppOptions) {
  const app = Fastify({ logger: false, bodyLimit: 64000 });
  const store = new Store(resolve(options.dataDir), SettingsSchema.parse(options.settings));
  store.recoverRuns();
  store.recoverPowerAnalyses();
  store.recoverPowerOptimizations();
  let credentials: Credentials;
  try { credentials = await Credentials.open(resolve(options.dataDir), SettingsSchema.parse(options.settings), options.apiKey); }
  catch (error) { store.close(); throw error; }
  const key = () => credentials.get(store.settings());
  const hide = (value: string) => credentials.hide(value);
  const safeJson = (value: unknown, space?: number) => JSON.stringify(value, (_name, field) => typeof field === 'string' ? hide(field) : field, space);
  if (safeJson(store.settings()) !== JSON.stringify(store.settings())) {
    store.close();
    throw new Error('Service credentials must not appear in public settings');
  }
  const research = new ResearchEngine(store, { get apiKey() { return key(); }, hide, parts: options.partsProvider ?? createEdaPartsProvider(() => store.settings().cliPath), timeoutMs: options.modelTimeoutMs, readSource: options.readSource, source: options.researchSource });
  const schematics = new Schematics(store, options.schematicProvider ?? createSchematicProvider(() => store.settings().cliPath), resolve(options.dataDir));
  const powerWritebackProvider = options.powerWritebackProvider ?? createPowerEdaWritebackProvider(() => store.settings().cliPath, { journalDir: resolve(options.dataDir, 'eda-writeback-journal') });
  const power = new PowerService(store, options.powerProvider ?? createPowerEdaProvider(() => store.settings().cliPath), resolve(options.dataDir), powerWritebackProvider);
  const edaDesign = new EdaDesignService(store, options.edaBuilderProvider ?? createEdaBuilderProvider(() => store.settings().cliPath), power, resolve(options.dataDir));
  const jobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  const streams = new Set<ServerResponse>();
  let shuttingDown = false;
  let modelCheck: { settings: string; result: ModelCapability } | undefined;
  let edaCheck: { path: string; at: number; promise: Promise<EdaCapability> } | undefined;
  let probingModel = false;
  let savingSettings = false;

  function modelCapability(): ModelCapability {
    const settings = store.settings();
    if (modelCheck?.settings === JSON.stringify(settings)) return modelCheck.result;
    const configured = !!key() && !!settings.modelName;
    return {
      status: configured ? 'unverified' : 'unconfigured', keyConfigured: !!key(),
      baseUrl: settings.modelBaseUrl, model: settings.modelName, checkedAt: null,
      reason: configured ? '已配置；尚未验证工具调用及结果回传' : !key() ? '请在连接设置中配置当前地址的 API Key；需求仍可保存' : '请选择模型名称；需求仍可保存',
    };
  }
  async function edaCapability(force = false) {
    const path = store.settings().cliPath;
    if (!edaCheck || edaCheck.path !== path || force || Date.now() - edaCheck.at > 30000) {
      edaCheck = { path, at: Date.now(), promise: (options.edaProbe ?? inspectEda)(path) };
    }
    return edaCheck.promise;
  }
  const paramsId = (params: unknown, field: string) => Id.parse((params as Record<string, unknown>)[field]);
  function settingsReady() { if (savingSettings) throw new AppError(409, 'settings_busy', '正在保存连接配置，请稍后重试'); }

  app.addHook('onRequest', async request => {
    const host = request.headers.host ?? '';
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) throw new AppError(403, 'invalid_host', '仅允许通过本机地址访问');
    const origin = request.headers.origin;
    const allowedOrigins = new Set([`http://${host}`, 'http://127.0.0.1:5173', 'http://localhost:5173']);
    if ((origin && !allowedOrigins.has(origin)) || request.headers['sec-fetch-site'] === 'cross-site') throw new AppError(403, 'invalid_origin', '请求来源不被允许');
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) && !request.headers['content-type']?.startsWith('application/json')) throw new AppError(415, 'json_required', '写入请求需要 JSON 内容');
    if (savingSettings && request.method !== 'GET') throw new AppError(409, 'settings_busy', '正在保存连接配置，请稍后重试');
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) {
      const first = error.issues[0];
      const path = first?.path.length ? `${first.path.join('.')}：` : '';
      return reply.code(400).send({ error: { code: 'invalid_input', message: `输入格式无效：${path}${first?.message ?? '请检查字段与长度'}` } });
    }
    if (error instanceof AppError) return reply.code(error.status).send({ error: { code: error.code, message: hide(error.message) } });
    if (error instanceof ModelError) return reply.code(502).send({ error: { code: error.code, message: hide(error.message) } });
    if (error instanceof LibraryError) return reply.code(503).send({ error: { code: 'library_unavailable', message: hide(error.message) } });
    const status = (error as { statusCode?: number }).statusCode;
    return reply.code(status && status < 500 ? status : 500).send({ error: { code: 'request_failed', message: status && status < 500 ? '请求无法处理，请检查请求格式' : '本地服务无法完成请求，请检查数据目录和运行环境' } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'not_found', message: '未找到请求的资源' } }));
  app.addHook('preSerialization', async (_request, _reply, payload) => JSON.parse(safeJson(payload)));

  function enqueue(id: string) {
    if (jobs.has(id) || store.run(id).status !== 'queued') return;
    const controller = new AbortController();
    const promise = Promise.resolve().then(async () => {
      const run = store.run(id);
      if (run.status === 'cancelled') return;
      if (controller.signal.aborted || run.status === 'cancelling') { store.setState(id, 'cancelled', '已取消；已保存需求仍保留'); return; }
      if (shuttingDown) { store.setState(id, 'blocked', '服务已停止，请手动恢复', true); return; }
      if (!key() || !store.settings().modelName) { store.setState(id, 'blocked', modelCapability().reason); return; }
      store.setState(id, 'running');
      let responseId = '', partial = '', published = '', timer: ReturnType<typeof setTimeout> | undefined;
      const flush = () => {
        timer = undefined;
        if (controller.signal.aborted || shuttingDown) return;
        const visible = credentials.hidePartial(partial), text = visible.slice(published.length);
        if (text) { store.addEvent(id, 'assistant_delta', { responseId, text }); published = visible; }
      };
      try {
        const pendingResearch = store.runEvents(id).some(e => e.kind === 'tool' && e.payload.name === 'request_research' && e.payload.access === 'research_request');
        const context = store.requirements.context(id), detail = store.detail(run.projectId);
        detail.messages = detail.messages.filter(m => context.messageIds.includes(m.id));
        const wsTools = createWorkspaceTools({ projectId: run.projectId, dataDir: options.dataDir, store, research, edaDesign, power });
        const answer = await converse({ settings: store.settings(), apiKey: key(), signal: controller.signal, timeoutMs: options.modelTimeoutMs, runtime: context, workspaceTools: wsTools.adapter,
          onResponseStart: () => {
            clearTimeout(timer); timer = undefined; partial = ''; published = ''; responseId = randomUUID();
            store.addEvent(id, 'assistant_delta', { responseId, reset: true, text: '' });
          },
          onText: text => { partial += text; if (!timer) { timer = setTimeout(flush, 40); timer.unref(); } },
          onToolIssue: ({ name, code, issues }) => store.addEvent(id, 'notice', JSON.parse(safeJson({ code: 'conversation_tool_rejected', name, error: code, issues }))),
        }, detail, name => store.addEvent(id, 'tool', { name, access: name === 'request_research' ? 'research_request' : name === 'propose_requirements' ? 'requirement_proposal' : wsTools.accessFor(name) }), pendingResearch, store.requirements.ledger(run.projectId));
        clearTimeout(timer); flush();
        answer.content = hide(answer.content);
        if (shuttingDown) { store.setState(id, 'blocked', '服务曾中断，请核对后手动恢复', true); return; }
        if (controller.signal.aborted) { store.setState(id, 'cancelled', '已停止本次需求对话；已保存的需求仍保留'); return; }
        if (store.project(run.projectId).revision !== run.revision) { store.setState(id, 'blocked', '需求修订已变更，旧回复未写入'); return; }
        if (answer.analysis) {
          store.requirements.applyAnalysis(run.projectId, id, JSON.parse(safeJson(answer.analysis)));
          wsTools.syncRevisionsToLatest();
        }
        const currentRun = store.run(id);
        if (answer.researchRequested) research.start(run.projectId, currentRun.revision, undefined, { runId: id, answer: answer.content });
        else { store.addAssistant(currentRun, answer.content); store.setState(id, 'completed'); }
      } catch (error) {
        if (shuttingDown) store.setState(id, 'blocked', '服务曾中断；请核对后手动恢复', true);
        else if (controller.signal.aborted) store.setState(id, 'cancelled', '已停止本次需求对话；已保存的需求仍保留');
        else store.setState(id, 'failed', error instanceof ModelError ? hide(error.message) : '本次需求对话失败，已保存内容仍保留');
      } finally { clearTimeout(timer); }
    }).finally(() => jobs.delete(id));
    jobs.set(id, { controller, promise });
  }

  app.get('/api/health', async () => ({ status: 'ok', phase: 'P2', mode: 'local' }));
  app.get('/api/projects', async () => store.projects());
  app.post('/api/projects', async (request, reply) => reply.code(201).send(store.createProject(hide(CreateProjectSchema.parse(request.body).name))));
  app.get('/api/projects/:id', async request => store.detail(paramsId(request.params, 'id')));
  app.post('/api/projects/:id/messages', async (request, reply) => {
    settingsReady();
    const input = SubmitMessageSchema.parse(request.body);
    const run = store.submit(paramsId(request.params, 'id'), hide(input.content), input.baseRevision, input.requestId);
    const original = store.requirements.ledger(run.projectId).inputs.find(i => i.runId === run.id);
    const currentResearch = research.state(run.projectId);
    if (run.status === 'queued' && original?.classification === 'continue' && currentResearch && !currentResearch.stale && currentResearch.revision === run.revision) {
      const remaining = currentResearch.tasks.some(t => !t.proposal && t.rounds < 12) || !currentResearch.plan;
      if (remaining) {
        try { store.requirements.context(currentResearch.runId); }
        catch (error) { store.setState(run.id, 'blocked', error instanceof AppError ? error.message : '研究上下文无法恢复'); return reply.code(202).send({ runId: run.id, revision: run.revision }); }
      }
      store.addAssistant(run, remaining ? '已保留当前修订的模块成果，将继续剩余任务和预算。' : '当前修订的研究结果已保留，可继续查看方案或确认选型。');
      store.setState(run.id, 'completed');
      if (remaining) research.resume(currentResearch.runId);
      return reply.code(202).send({ runId: run.id, revision: run.revision });
    }
    enqueue(run.id);
    return reply.code(202).send({ runId: run.id, revision: run.revision });
  });
  app.get('/api/runs/:id', async request => store.run(paramsId(request.params, 'id')));
  app.post('/api/runs/:id/cancel', async request => {
    const id = paramsId(request.params, 'id'), run = store.run(id);
    if (['completed', 'cancelled', 'failed'].includes(run.status)) return run;
    store.setState(id, 'cancelling', '已请求停止后续操作');
    if (run.kind === 'research') { research.cancel(id); return store.run(id); }
    const job = jobs.get(id);
    if (job) job.controller.abort();
    else store.setState(id, 'cancelled', '已取消；已保存需求仍保留');
    return store.run(id);
  });
  app.post('/api/runs/:id/resume', async request => {
    settingsReady();
    const id = paramsId(request.params, 'id'), run = store.run(id);
    if (run.kind === 'research') return research.resume(id);
    if (run.status !== 'blocked') throw new AppError(409, 'not_resumable', '此运行不处于可恢复状态');
    if (store.project(run.projectId).revision !== run.revision) throw new AppError(409, 'stale_run', '此运行属于旧需求修订，请取消后提交新需求');
    store.requirements.context(id);
    const other = store.detail(run.projectId).runs.find(r => r.id !== id && (['queued', 'running', 'cancelling'].includes(r.status) || r.recoveryRequired));
    if (other) throw new AppError(409, 'run_active', '工程还有其他运行需要处理');
    store.setState(id, 'queued', '用户已请求恢复需求对话');
    enqueue(id);
    return store.run(id);
  });
  app.get('/api/runs/:id/events', async (request, reply) => {
    const id = paramsId(request.params, 'id');
    store.run(id);
    const query = request.query as Record<string, unknown>;
    const after = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).parse(request.headers['last-event-id'] ?? query.after ?? 0);
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    let cursor = after;
    const send = (event: RunEvent) => {
      if (event.id <= cursor || reply.raw.destroyed) return;
      cursor = event.id;
      reply.raw.write(`id: ${event.id}\nevent: update\ndata: ${safeJson(event)}\n\n`);
    };
    // No await between subscribing and replaying: persisted events cannot fall into a gap.
    store.events.on(id, send);
    for (const event of store.runEvents(id, after)) send(event);
    reply.raw.write(': connected\n\n');
    streams.add(reply.raw);
    const heartbeat = setInterval(() => { if (!reply.raw.destroyed) reply.raw.write(': heartbeat\n\n'); }, 15000);
    heartbeat.unref();
    request.raw.on('close', () => { clearInterval(heartbeat); store.events.off(id, send); streams.delete(reply.raw); });
  });

  app.get('/api/settings', async () => ({ settings: store.settings(), keyConfigured: !!key() }));
  app.get('/api/settings/design', async () => store.requirements.settings());
  app.put('/api/settings/design', async request => {
    const input = UpdateDesignSettingsSchema.parse(request.body);
    if (safeJson(input) !== JSON.stringify(input)) throw new AppError(400, 'secret_in_settings', '设计规则不能包含服务端凭据');
    return store.requirements.saveSettings(input);
  });
  app.get('/api/projects/:id/requirements', async request => store.requirements.ledger(paramsId(request.params, 'id')));
  app.post('/api/projects/:id/requirements/analyze', async (request, reply) => {
    const input = AnalyzeRequirementsSchema.parse(request.body);
    const run = store.analyzeInput(paramsId(request.params, 'id'), input.inputId, input.baseRevision, input.requestId);
    enqueue(run.id); return reply.code(202).send({ runId: run.id, revision: run.revision });
  });
  app.patch('/api/projects/:id/requirements', async request => {
    const input = PatchRequirementsSchema.parse(JSON.parse(safeJson(PatchRequirementsSchema.parse(request.body))));
    return store.requirements.patch(paramsId(request.params, 'id'), input);
  });
  app.post('/api/projects/:id/design-constraints/apply', async request => store.requirements.applyConstraints(paramsId(request.params, 'id'), ApplyDesignConstraintsSchema.parse(request.body)));
  app.get('/api/projects/:id/drawing-preflight', async request => drawingPreflight(store, paramsId(request.params, 'id'), await edaCapability()));
  app.put('/api/settings', async request => {
    settingsReady();
    if (jobs.size || probingModel || research.busy) throw new AppError(409, 'settings_busy', '运行或连接测试进行中，请结束后再修改设置');
    const input = SettingsUpdateSchema.parse(request.body);
    const { apiKey, clearApiKey, ...settings } = input;
    const publicJson = JSON.stringify(settings);
    if (safeJson(settings) !== publicJson || (apiKey && Object.values(settings).some(value => typeof value === 'string' && value.includes(apiKey)))) throw new AppError(400, 'secret_in_settings', '请将密钥填入独立的 API Key 栏');
    savingSettings = true;
    try {
      if (clearApiKey || apiKey) await credentials.save(settings, clearApiKey ? null : apiKey!);
      store.saveSettings(settings); modelCheck = undefined; edaCheck = undefined;
      return { settings, keyConfigured: !!key() };
    } finally { savingSettings = false; }
  });
  app.post('/api/model/models', async request => {
    const input = ModelListRequestSchema.parse(request.body);
    const apiKey = input.clearApiKey ? '' : input.apiKey || credentials.get(input);
    if (!apiKey) throw new AppError(409, 'model_unconfigured', '请先填写当前地址的 API Key');
    return listModels({ settings: input, apiKey, timeoutMs: options.modelTimeoutMs });
  });
  app.get('/api/capabilities', async () => ({ mode: 'local', phase: 'P2', model: modelCapability(), eda: await edaCapability() }));
  app.get('/api/eda/capabilities', async () => edaCapability());
  app.post('/api/eda/check', async () => edaCapability(true));
  app.post('/api/model/check', async () => {
    settingsReady();
    const settings = store.settings();
    if (!key() || !settings.modelName) throw new AppError(409, 'model_unconfigured', modelCapability().reason);
    if (probingModel) throw new AppError(409, 'probe_active', '模型连接测试已在进行中');
    probingModel = true;
    const result: ModelCapability = { ...modelCapability(), checkedAt: new Date().toISOString() };
    try {
      await probeModel({ settings, apiKey: key(), timeoutMs: options.modelTimeoutMs });
      result.status = 'verified'; result.reason = '已验证一次真实工具调用及工具结果回传；仅代表模型接口可用';
    } catch (error) {
      result.status = 'failed'; result.reason = error instanceof ModelError ? hide(error.message) : '模型工具调用验证失败';
    } finally { probingModel = false; }
    modelCheck = { settings: JSON.stringify(settings), result };
    return result;
  });

  app.get('/api/projects/:id/artifacts', async request => {
    const id = paramsId(request.params, 'id'); store.project(id); return store.artifacts(id);
  });
  app.post('/api/projects/:id/exports', async (request, reply) => {
    const id = paramsId(request.params, 'id');
    const detail = store.detail(id), artifactId = randomUUID();
    const payload = safeJson({ format: 'harderagent-project-v1', exportedAt: new Date().toISOString(), phase: 'P2', integration: { eda: store.schematic(id) ? 'svg_read_only' : 'unverified', research: 'proposal_only', checks: 'not_executed' }, ...detail, requirements: store.requirements.ledger(id), research: research.state(id), schematic: schematics.state(id) }, 2);
    const directory = resolve(options.dataDir, 'artifacts');
    await mkdir(directory, { recursive: true });
    const file = `${artifactId}.json`;
    await writeFile(join(directory, file), payload, 'utf8');
    const artifact = { id: artifactId, projectId: id, revision: detail.project.revision, kind: 'project-json' as const, name: `project-r${detail.project.revision}.json`, mediaType: 'application/json', size: Buffer.byteLength(payload), source: 'local' as const, createdAt: new Date().toISOString() };
    store.addArtifact(artifact, file);
    return reply.code(201).send(artifact);
  });
  app.post('/api/projects/:id/design-exports', async (request, reply) => {
    z.object({}).strict().parse(request.body);
    const projectId = paramsId(request.params, 'id'), eda = await edaCapability(), exportedAt = new Date().toISOString(), exportSnapshotId = randomUUID();
    const bundle = { format: 'harderagent-design-v1', exportedAt, exportSnapshotId, project: store.project(projectId),
      requirements: store.requirements.ledger(projectId), research: research.state(projectId), preflight: drawingPreflight(store, projectId, eda) };
    const safeBundle = JSON.parse(safeJson(bundle)) as typeof bundle;
    const directory = resolve(options.dataDir, 'artifacts'); await mkdir(directory, { recursive: true });
    const entries = [];
    for (const [extension, mediaType, payload] of [['json', 'application/json', JSON.stringify(safeBundle, null, 2)], ['md', 'text/markdown; charset=utf-8', designMarkdown(safeBundle)]]) {
      const id = randomUUID(), file = `${id}.${extension}`;
      await writeFile(join(directory, file), payload!, 'utf8');
      const artifact = { id, projectId, revision: bundle.project.revision, kind: extension === 'json' ? 'design-json' as const : 'design-markdown' as const,
        name: `design-r${bundle.project.revision}-${exportSnapshotId.slice(0, 8)}.${extension}`, mediaType: mediaType!, size: Buffer.byteLength(payload!), source: 'local' as const, createdAt: exportedAt };
      entries.push({ artifact, file });
    }
    store.addArtifacts(entries);
    return reply.code(201).send({ exportSnapshotId, artifacts: entries.map(entry => entry.artifact) });
  });
  app.get('/api/projects/:id/artifacts/:artifactId', async (request, reply) => {
    const { metadata, file } = store.artifact(paramsId(request.params, 'id'), paramsId(request.params, 'artifactId'));
    const root = resolve(options.dataDir, 'artifacts'), target = resolve(root, file), rel = relative(root, target);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new AppError(403, 'invalid_artifact', '文件位置不被允许');
    const content = await readFile(target);
    reply.header('Content-Disposition', `attachment; filename="${metadata.name}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.type(metadata.mediaType).send(content);
  });
  app.get('/api/projects/:id/research', async request => research.state(paramsId(request.params, 'id')));
  app.get('/api/eda/schematic-context', async () => schematics.context());
  app.get('/api/projects/:id/schematic', async request => schematics.state(paramsId(request.params, 'id')));
  app.get('/api/projects/:id/schematic/report', async request => edaDesign.schematicReport(paramsId(request.params, 'id')));
  app.post('/api/projects/:id/schematic', async (request, reply) => reply.code(201).send(await schematics.capture(paramsId(request.params, 'id'), CaptureSchematicSchema.parse(request.body))));
  app.post('/api/projects/:id/schematic/generate', { bodyLimit: 1_000_000 }, async (request, reply) => {
    const input = GenerateSchematicRequestSchema.parse(JSON.parse(safeJson(request.body)));
    return reply.code(201).send(await edaDesign.generateSchematic(paramsId(request.params, 'id'), input));
  });
  app.get('/api/projects/:id/pcb', async request => edaDesign.pcbState(paramsId(request.params, 'id')));
  app.post('/api/projects/:id/pcb/layout', { bodyLimit: 1_000_000 }, async (request, reply) => {
    const input = GeneratePcbLayoutRequestSchema.parse(JSON.parse(safeJson(request.body)));
    return reply.code(201).send(await edaDesign.generatePcbLayout(paramsId(request.params, 'id'), input));
  });
  app.get('/api/projects/:id/manufacturing', async request => buildManufacturingReport(store, paramsId(request.params, 'id')));
  app.post('/api/projects/:id/manufacturing/export', async (request, reply) => {
    z.object({}).strict().parse(request.body ?? {});
    return reply.code(201).send(await exportManufacturingArtifacts(store, options.dataDir, paramsId(request.params, 'id')));
  });
  app.get('/api/projects/:id/pcb/svg/:artifactId', async (request, reply) => {
    const query = z.object({ download: z.literal('1').optional() }).strict().parse(request.query);
    const { metadata, file } = store.artifact(paramsId(request.params, 'id'), paramsId(request.params, 'artifactId'));
    if (metadata.kind !== 'pcb-svg') throw new AppError(404, 'not_pcb_svg', '此文件不是 PCB 预览图纸');
    const root = resolve(options.dataDir, 'artifacts'), target = resolve(root, file), rel = relative(root, target);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new AppError(403, 'invalid_artifact', '文件位置不被允许');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox");
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    if (query.download) reply.header('Content-Disposition', `attachment; filename="${metadata.name}"`);
    return reply.type('image/svg+xml').send(await readFile(target));
  });
  app.get('/api/projects/:id/schematic/svg/:artifactId', async (request, reply) => {
    const query = z.object({ view: z.enum(['original', 'clean-v1']).default('original'), download: z.literal('1').optional() }).strict().parse(request.query);
    const { metadata, file } = store.artifact(paramsId(request.params, 'id'), paramsId(request.params, 'artifactId'));
    if (metadata.kind !== 'schematic-svg' || metadata.source !== 'eda') throw new AppError(404, 'not_schematic', '此文件不是嘉立创图纸');
    const root = resolve(options.dataDir, 'artifacts'), target = resolve(root, file), rel = relative(root, target);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new AppError(403, 'invalid_artifact', '文件位置不被允许');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox");
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    if (query.download) reply.header('Content-Disposition', `attachment; filename="${metadata.name.replace(/\.svg$/, query.view === 'clean-v1' ? '-clean.svg' : '.svg')}"`);
    const svg = await readFile(target);
    return reply.type('image/svg+xml').send(query.view === 'clean-v1' ? svgWithoutGrid(svg.toString('utf8')) : svg);
  });
  app.post('/api/projects/:id/research', async (request, reply) => {
    settingsReady();
    const input = StartResearchSchema.parse(request.body);
    const plan = input.plan ? StartResearchSchema.shape.plan.parse(JSON.parse(safeJson(input.plan))) : undefined;
    return reply.code(202).send(research.start(paramsId(request.params, 'id'), input.baseRevision, plan));
  });
  app.get('/api/projects/:id/parts', async request => { const id = paramsId(request.params, 'id'); store.project(id); return z.array(CandidateSchema).parse(store.catalog(id)); });
  app.post('/api/projects/:id/parts/search', async request => research.search(paramsId(request.params, 'id'), SearchPartsSchema.parse(request.body).query));
  app.post('/api/projects/:id/selection', async request => research.select(paramsId(request.params, 'id'), SelectCandidateSchema.parse(request.body)));
  app.post('/api/projects/:id/decisions', async request => {
    const input = ConfirmSelectionSchema.parse(request.body);
    return research.confirm(paramsId(request.params, 'id'), ConfirmSelectionSchema.parse(JSON.parse(safeJson(input))));
  });

  app.get('/api/projects/:id/power', async request => power.workspace(paramsId(request.params, 'id')));
  app.get('/api/power/engines', async request => {
    const query = z.object({ force: z.enum(['0', '1']).optional() }).strict().parse(request.query);
    return power.engineStatus(query.force === '1');
  });
  app.post('/api/power/engines/check', async request => { z.object({}).strict().parse(request.body); return power.engineStatus(true); });
  app.get('/api/eda/local-projects', async () => power.edaDiscovery());
  app.get('/api/eda/power-context', async request => {
    const query = z.object({ sessionId: z.string().min(1).max(200).optional() }).strict().parse(request.query);
    return power.edaContext(query.sessionId);
  });
  app.post('/api/projects/:id/power/import', { bodyLimit: 8_000_000 }, async (request, reply) => {
    const input = ImportPowerGraphSchema.parse(JSON.parse(safeJson(request.body)));
    const design = await power.importSnapshot(paramsId(request.params, 'id'), input.baseRevision, input.template, input.snapshot, input.mergeIntoExisting);
    return reply.code(201).send(design);
  });
  app.post('/api/projects/:id/power/import-archive', { bodyLimit: 512_000 }, async (request, reply) => {
    const input = ImportArchivePowerSchema.parse(JSON.parse(safeJson(request.body)));
    const design = await power.importArchive(paramsId(request.params, 'id'), input);
    return reply.code(201).send(design);
  });
  app.post('/api/projects/:id/power/import-eda', { bodyLimit: 2_000_000 }, async (request, reply) => {
    const input = ImportEdaPowerSchema.parse(JSON.parse(safeJson(request.body)));
    const design = await power.importEda(paramsId(request.params, 'id'), input);
    return reply.code(201).send(design);
  });
  app.put('/api/projects/:id/power/graph', { bodyLimit: 8_000_000 }, async request => {
    const input = UpdatePowerGraphSchema.parse(JSON.parse(safeJson(request.body)));
    return power.saveGraph(paramsId(request.params, 'id'), input);
  });
  app.put('/api/projects/:id/power/sequence', { bodyLimit: 2_000_000 }, async request => {
    const input = SaveSequenceSchema.parse(JSON.parse(safeJson(request.body)));
    return power.saveSequence(paramsId(request.params, 'id'), input);
  });
  app.put('/api/projects/:id/power/scenarios', { bodyLimit: 2_000_000 }, async request => {
    const input = SaveScenariosSchema.parse(JSON.parse(safeJson(request.body)));
    return power.saveScenarios(paramsId(request.params, 'id'), input);
  });
  app.get('/api/projects/:id/power/closed-loop-templates', async request => power.closedLoopTemplates(paramsId(request.params, 'id')));
  app.put('/api/projects/:id/power/closed-loop-templates', async (request, reply) => {
    const input = SaveClosedLoopTemplateSchema.parse(request.body);
    return reply.code(200).send(power.saveClosedLoopTemplate(paramsId(request.params, 'id'), input));
  });
  app.post('/api/projects/:id/power/analyses', async (request, reply) => {
    const input = StartPowerAnalysisSchema.parse(request.body);
    return reply.code(202).send(power.startAnalysis(paramsId(request.params, 'id'), input));
  });
  app.get('/api/projects/:id/power/analyses/:analysisId', async request => power.workspace(paramsId(request.params, 'id')).then(workspace => {
    const run = workspace.analyses.find(item => item.id === paramsId(request.params, 'analysisId'));
    if (!run) throw new AppError(404, 'power_analysis_missing', '该工程中未找到电源分析');
    return run;
  }));
  app.post('/api/projects/:id/power/analyses/:analysisId/cancel', async request => power.cancelAnalysis(paramsId(request.params, 'id'), paramsId(request.params, 'analysisId')));
  app.get('/api/projects/:id/power/analyses/:analysisId/artifact', async (request, reply) => {
    const query = z.object({ path: z.string().min(1).max(300) }).strict().parse(request.query);
    const artifact = await power.engineArtifact(paramsId(request.params, 'id'), paramsId(request.params, 'analysisId'), query.path);
    reply.header('Content-Disposition', `attachment; filename="${artifact.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.type('text/plain; charset=utf-8').send(artifact.content);
  });
  app.post('/api/projects/:id/power/optimizations', async (request, reply) => {
    const input = StartOptimizationSchema.parse(request.body);
    const run = power.optimize(paramsId(request.params, 'id'), input);
    return reply.code(['queued', 'running', 'cancelling'].includes(run.status) ? 202 : 200).send(run);
  });
  app.get('/api/projects/:id/power/optimizations/:optimizationId', async request => {
    const workspace = await power.workspace(paramsId(request.params, 'id'));
    const run = workspace.optimizationRuns.find(item => item.id === paramsId(request.params, 'optimizationId'));
    if (!run) throw new AppError(404, 'power_proposal_missing', '该工程中未找到优化运行');
    return run;
  });
  app.post('/api/projects/:id/power/optimizations/:optimizationId/cancel', async request => power.cancelOptimization(paramsId(request.params, 'id'), paramsId(request.params, 'optimizationId')));
  app.get('/api/projects/:id/power/optimizations/:optimizationId/artifact', async (request, reply) => {
    const query = z.object({ path: z.string().min(1).max(1000) }).strict().parse(request.query);
    const artifact = await power.optimizationArtifact(paramsId(request.params, 'id'), paramsId(request.params, 'optimizationId'), query.path);
    reply.header('Content-Disposition', `attachment; filename="${artifact.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.type('application/octet-stream').send(artifact.content);
  });
  app.get('/api/projects/:id/power/optimizations/:optimizationId/events', async request => {
    const query = z.object({ after: z.coerce.number().int().nonnegative().default(0) }).strict().parse(request.query);
    return power.optimizationEvents(paramsId(request.params, 'id'), paramsId(request.params, 'optimizationId'), query.after);
  });
  app.get('/api/projects/:id/power/optimizations/:optimizationId/sse', async (request, reply) => {
    const projectId = paramsId(request.params, 'id'), id = paramsId(request.params, 'optimizationId');
    power.optimizationEvents(projectId, id);
    reply.hijack();
    const response = reply.raw as ServerResponse;
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    let closed = false;
    const send = (event: unknown) => { if (!closed) response.write(`data: ${JSON.stringify(event)}\n\n`); };
    for (const event of power.optimizationEvents(projectId, id, 0)) send(event);
    const listener = (event: unknown) => send(event);
    store.events.on(`power-opt:${id}`, listener);
    const timer = setInterval(() => { const run = store.optimization(projectId, id); if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)) { send({ type: 'state', status: run.status, final: true }); cleanup(); } }, 1000);
    const cleanup = () => { if (closed) return; closed = true; clearInterval(timer); store.events.off(`power-opt:${id}`, listener); response.end(); };
    request.raw.on('close', cleanup);
  });
  app.get('/api/projects/:id/power/closed-loop-artifact', async (request, reply) => {
    const query = z.object({ analysisId: Id, path: z.string().min(1).max(1000) }).strict().parse(request.query);
    const artifact = await power.closedLoopArtifact(paramsId(request.params, 'id'), query.analysisId, query.path);
    reply.header('Content-Disposition', `attachment; filename="${artifact.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.type('application/octet-stream').send(artifact.content);
  });
  app.post('/api/projects/:id/power/apply/preview', { bodyLimit: 2_000_000 }, async (request, reply) => {
    const input = PreviewEdaProposalSchema.parse(request.body);
    return reply.code(200).send(await power.previewEdaProposal(paramsId(request.params, 'id'), input));
  });
  app.post('/api/projects/:id/power/apply', async (request, reply) => {
    const input = ApplyProposalSchema.parse(request.body);
    return reply.code(201).send(await power.applyProposal(paramsId(request.params, 'id'), input));
  });
  app.post('/api/projects/:id/power/undo', async request => {
    const input = UndoChangeSchema.parse(request.body);
    return power.undo(paramsId(request.params, 'id'), input);
  });
  app.post('/api/projects/:id/power/measurements', { bodyLimit: 6_000_000 }, async (request, reply) => {
    const input = MeasurementImportSchema.parse(request.body);
    return reply.code(201).send(await power.importMeasurement(paramsId(request.params, 'id'), { fileName: input.fileName, csvText: input.csvText, conditions: input.conditions }));
  });
  app.post('/api/projects/:id/power/exports', async (request, reply) => {
    ExportPowerSchema.parse(request.body);
    return reply.code(201).send(await power.export(paramsId(request.params, 'id')));
  });

  if (options.webRoot) {
    try {
      await access(join(options.webRoot, 'index.html'));
      await app.register(fastifyStatic, { root: resolve(options.webRoot), prefix: '/', wildcard: false });
      app.setNotFoundHandler((request, reply) => request.url.startsWith('/api/') ? reply.code(404).send({ error: { code: 'not_found', message: '未找到请求的资源' } }) : reply.sendFile('index.html'));
    } catch { /* During development Vite serves the frontend separately. */ }
  }
  app.addHook('preClose', async () => {
    shuttingDown = true;
    for (const stream of streams) stream.end();
    for (const job of jobs.values()) job.controller.abort();
    await research.close();
    await schematics.close();
    await edaDesign.close();
    await power.close();
    await Promise.allSettled([...jobs.values()].map(job => job.promise));
  });
  app.addHook('onClose', async () => { store.close(); });
  return { app, store, research, schematics, edaDesign, power };
}
