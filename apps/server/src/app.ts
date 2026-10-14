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
  CaptureSchematicSchema,
} from '@harderagent/contracts';
import { converse, probeModel, listModels, ModelError } from '@harderagent/agent';
import { inspectEda, createEdaPartsProvider, createSchematicProvider, LibraryError, type PartsProvider, type SchematicProvider } from '@harderagent/eda-adapter';
import { Store, AppError } from './store.js';
import { ResearchEngine } from './research.js';
import { Schematics, svgWithoutGrid } from './schematics.js';
import { Credentials } from './credentials.js';
import type { Evidence } from '@harderagent/contracts';

export type AppOptions = {
  dataDir: string; apiKey?: string; settings: z.input<typeof SettingsSchema>; webRoot?: string;
  edaProbe?: (path: string) => Promise<EdaCapability>; modelTimeoutMs?: number;
  partsProvider?: PartsProvider; readSource?: (url: string, signal?: AbortSignal) => Promise<Evidence>; researchSource?: 'live' | 'test';
  schematicProvider?: SchematicProvider;
};
export async function createApp(options: AppOptions) {
  const app = Fastify({ logger: false, bodyLimit: 64000 });
  const store = new Store(resolve(options.dataDir), SettingsSchema.parse(options.settings));
  store.recoverRuns();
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
    if (error instanceof z.ZodError) return reply.code(400).send({ error: { code: 'invalid_input', message: '输入格式无效，请检查字段与长度' } });
    if (error instanceof AppError) return reply.code(error.status).send({ error: { code: error.code, message: hide(error.message) } });
    if (error instanceof ModelError) return reply.code(502).send({ error: { code: error.code, message: hide(error.message) } });
    if (error instanceof LibraryError) return reply.code(503).send({ error: { code: 'library_unavailable', message: hide(error.message) } });
    const status = (error as { statusCode?: number }).statusCode;
    return reply.code(status && status < 500 ? status : 500).send({ error: { code: 'request_failed', message: status && status < 500 ? '请求无法处理，请检查请求格式' : '本地服务无法完成请求，请检查数据目录和运行环境' } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'not_found', message: '未找到请求的资源' } }));
  app.addHook('preSerialization', async (_request, _reply, payload) => JSON.parse(safeJson(payload)));

  function enqueue(id: string) {
    const controller = new AbortController();
    const promise = Promise.resolve().then(async () => {
      const run = store.run(id);
      if (run.status === 'cancelled') return;
      if (controller.signal.aborted || run.status === 'cancelling') { store.setState(id, 'cancelled', '已取消；已保存需求仍保留'); return; }
      if (shuttingDown) { store.setState(id, 'blocked', '服务已停止，请手动恢复', true); return; }
      if (!key() || !store.settings().modelName) { store.setState(id, 'blocked', modelCapability().reason); return; }
      store.setState(id, 'running');
      try {
        const pendingResearch = store.runEvents(id).some(e => e.kind === 'tool' && e.payload.name === 'request_research' && e.payload.access === 'research_request');
        const answer = await converse({ settings: store.settings(), apiKey: key(), signal: controller.signal, timeoutMs: options.modelTimeoutMs }, store.detail(run.projectId), name => store.addEvent(id, 'tool', { name, access: name === 'request_research' ? 'research_request' : 'read_only' }), pendingResearch);
        answer.content = hide(answer.content);
        if (shuttingDown) { store.setState(id, 'blocked', '服务曾中断，请核对后手动恢复', true); return; }
        if (controller.signal.aborted) { store.setState(id, 'cancelled', '已停止本次需求对话；已保存的需求仍保留'); return; }
        if (store.project(run.projectId).revision !== run.revision) { store.setState(id, 'blocked', '需求修订已变更，旧回复未写入'); return; }
        if (answer.researchRequested) research.start(run.projectId, run.revision, undefined, { runId: id, answer: answer.content });
        else { store.addAssistant(run, answer.content); store.setState(id, 'completed'); }
      } catch (error) {
        if (shuttingDown) store.setState(id, 'blocked', '服务曾中断；请核对后手动恢复', true);
        else if (controller.signal.aborted) store.setState(id, 'cancelled', '已停止本次需求对话；已保存的需求仍保留');
        else store.setState(id, 'failed', error instanceof ModelError ? hide(error.message) : '本次需求对话失败，已保存内容仍保留');
      }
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
    const run = store.submit(paramsId(request.params, 'id'), hide(input.content), input.baseRevision);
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
  app.put('/api/settings', async request => {
    settingsReady();
    if (jobs.size || probingModel || research.busy) throw new AppError(409, 'settings_busy', '运行或连接测试进行中，请结束后再修改设置');
    const input = SettingsUpdateSchema.parse(request.body);
    const { apiKey, clearApiKey, ...settings } = input;
    const publicJson = JSON.stringify(settings);
    if (safeJson(settings) !== publicJson || (apiKey && Object.values(settings).some(value => value.includes(apiKey)))) throw new AppError(400, 'secret_in_settings', '请将密钥填入独立的 API Key 栏');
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
    const payload = safeJson({ format: 'harderagent-project-v1', exportedAt: new Date().toISOString(), phase: 'P2', integration: { eda: store.schematic(id) ? 'svg_read_only' : 'unverified', research: 'proposal_only', checks: 'not_executed' }, ...detail, research: research.state(id), schematic: schematics.state(id) }, 2);
    const directory = resolve(options.dataDir, 'artifacts');
    await mkdir(directory, { recursive: true });
    const file = `${artifactId}.json`;
    await writeFile(join(directory, file), payload, 'utf8');
    const artifact = { id: artifactId, projectId: id, revision: detail.project.revision, kind: 'project-json' as const, name: `project-r${detail.project.revision}.json`, mediaType: 'application/json', size: Buffer.byteLength(payload), source: 'local' as const, createdAt: new Date().toISOString() };
    store.addArtifact(artifact, file);
    return reply.code(201).send(artifact);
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
  app.post('/api/projects/:id/schematic', async (request, reply) => reply.code(201).send(await schematics.capture(paramsId(request.params, 'id'), CaptureSchematicSchema.parse(request.body))));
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
    await Promise.allSettled([...jobs.values()].map(job => job.promise));
  });
  app.addHook('onClose', async () => { store.close(); });
  return { app, store, research, schematics };
}
