import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../apps/server/src/app.ts';
import { Store } from '../apps/server/src/store.ts';
import { probeModel, converse } from '@harderagent/agent';
import { meetsMinimum } from '@harderagent/eda-adapter';
import type { Settings, ProjectDetail } from '@harderagent/contracts';
import { setRequirement } from './requirement-fixtures.ts';
import { sendModel } from './model-stream-fixtures.ts';

const defaults: Settings = { modelProtocol: 'openai', modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: 'C:/test/client.exe' };
const edaProbe = async (cliPath: string) => ({ cliPath, installed: true, version: '3.2.149', minimumVersion: '4.1.60', status: 'blocked' as const, checkedAt: new Date().toISOString(), reason: '测试替身：旧版本，未运行宿主' });
async function fixture(t: TestContext, apiKey = '', settings = defaults) {
  const dataDir = await mkdtemp(join(tmpdir(), 'harderagent-test-'));
  const result = await createApp({ dataDir, apiKey, settings, edaProbe, modelTimeoutMs: 3000 });
  t.after(async () => { await result.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { ...result, dataDir };
}
async function modelServer(t: TestContext, handler: (body: any, authorization: string | undefined) => unknown | Promise<unknown>) {
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = JSON.parse(data); requests.push(body);
    const payload = await handler(body, request.headers.authorization);
    assert.equal(body.stream, true);
    if (!response.destroyed) sendModel(response, payload);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { url: `http://127.0.0.1:${port}/v1`, requests };
}
const chatResponse = (message: unknown) => ({ choices: [{ message }] });
async function eventually(fn: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) { if (Date.now() > deadline) throw new Error('Timed out waiting for state'); await new Promise(resolve => setTimeout(resolve, 15)); }
}

test('projects, messages, revisions, runs and exports persist; stale revisions and foreign artifacts are rejected', async t => {
  const { app, store, dataDir } = await fixture(t);
  const created = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: '温度采集板' } });
  assert.equal(created.statusCode, 201);
  const project = created.json();
  const submitted = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { content: '使用 3.3 V，指定 I²C 接口', baseRevision: 0 } });
  assert.equal(submitted.statusCode, 202);
  await eventually(() => store.run(submitted.json().runId).status === 'blocked');
  const detail = (await app.inject(`/api/projects/${project.id}`)).json();
  assert.equal(detail.project.revision, 0);
  assert.equal(detail.project.requirement, '');
  assert.equal(store.requirements.ledger(project.id).inputs[0].content, '使用 3.3 V，指定 I²C 接口');
  assert.equal(detail.revisions.length, 1);
  assert.equal(detail.messages.length, 1);
  assert.match(detail.runs[0].reason, /API Key/);
  setRequirement(store, project.id, '使用 3.3 V，指定 I²C 接口');
  assert.equal((await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { content: '旧修改', baseRevision: 0 } })).statusCode, 409);
  const exported = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/exports`, payload: {} });
  assert.equal(exported.statusCode, 201);
  const file = exported.json();
  const download = await app.inject(`/api/projects/${project.id}/artifacts/${file.id}`);
  assert.equal(download.statusCode, 200);
  assert.equal(download.json().project.revision, 1);
  assert.equal(download.json().integration.checks, 'not_executed');
  assert.match(download.headers['content-disposition']!, /project-r1.json/);
  const other = store.createProject('另一个工程');
  assert.equal((await app.inject(`/api/projects/${other.id}/artifacts/${file.id}`)).statusCode, 404);
  await app.close();
  const reloaded = new Store(dataDir, defaults);
  try { assert.equal(reloaded.detail(project.id).messages[0].content, '使用 3.3 V，指定 I²C 接口'); assert.equal(reloaded.artifacts(project.id)[0].id, file.id); }
  finally { reloaded.close(); }
});

test('loopback origin boundary, JSON validation, settings and missing model errors are explicit', async t => {
  const { app } = await fixture(t);
  assert.equal((await app.inject({ url: '/api/projects', headers: { host: 'evil.example:3001' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/projects', headers: { origin: 'https://evil.example' }, payload: { name: 'bad' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/projects', headers: { 'content-type': 'text/plain' }, payload: '{}' })).statusCode, 415);
  assert.equal((await app.inject({ method: 'POST', url: '/api/projects', payload: { name: ' ', apiKey: 'unexpected' } })).statusCode, 400);
  assert.equal((await app.inject('/api/projects/not-a-uuid')).statusCode, 400);
  assert.equal((await app.inject(`/api/projects/${randomUUID()}`)).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/model/check', payload: {} })).statusCode, 409);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...defaults, modelBaseUrl: 'https://user:password@example.com/v1' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...defaults, modelName: 'local-model' } })).statusCode, 200);
  const caps = (await app.inject('/api/capabilities')).json();
  assert.equal(caps.model.status, 'unconfigured'); assert.equal(caps.eda.status, 'blocked');
  assert.equal(caps.mode, 'local');
});

test('interrupted runs become blocked for explicit recovery; cancellation preserves saved requirements', async t => {
  const { app, store, dataDir } = await fixture(t);
  const project = store.createProject('重启测试');
  const run = store.submit(project.id, '保留指定 MCU', 0);
  store.setState(run.id, 'running');
  await app.close();
  const second = await createApp({ dataDir, settings: defaults, edaProbe });
  try {
    const recovered = second.store.run(run.id);
    assert.equal(recovered.status, 'blocked'); assert.equal(recovered.recoveryRequired, true);
    assert.equal(second.store.detail(project.id).messages.length, 1);
    assert.equal((await second.app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { content: '不能自动重跑', baseRevision: 0 } })).statusCode, 409);
    const cancelled = await second.app.inject({ method: 'POST', url: `/api/runs/${run.id}/cancel`, payload: {} });
    assert.equal(cancelled.json().status, 'cancelled');
    assert.equal(second.store.requirements.ledger(project.id).inputs[0].content, '保留指定 MCU');
    assert.equal(second.store.run(run.id).recoveryRequired, false);
  } finally { await second.app.close(); }
});

test('SSE replays persisted events after a cursor and sends newly persisted events exactly once', async t => {
  const { app, store } = await fixture(t);
  const project = store.createProject('SSE');
  const run = store.submit(project.id, '需求', 0);
  const first = store.runEvents(run.id)[0];
  const second = store.addEvent(run.id, 'notice', { text: 'replay' });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as { port: number }).port;
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/api/runs/${run.id}/events`, { headers: { 'Last-Event-ID': String(first.id) }, signal: controller.signal });
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = response.body!.getReader();
  let text = new TextDecoder().decode((await reader.read()).value);
  assert.ok(text.includes(`id: ${second.id}`)); assert.ok(!text.includes(`id: ${first.id}\n`));
  const third = store.addEvent(run.id, 'notice', { text: 'live' });
  text += new TextDecoder().decode((await reader.read()).value);
  assert.equal(text.split(`id: ${third.id}\n`).length - 1, 1);
  controller.abort(); await reader.cancel().catch(() => {});
});

test('model probe performs tool invocation and result roundtrip; malformed/unsupported calls fail', async t => {
  const model = await modelServer(t, body => {
    if (body.tool_choice === 'none') {
      assert.equal(body.messages.at(-1).role, 'tool'); assert.equal(JSON.parse(body.messages.at(-1).content).ok, true);
      return chatResponse({ content: '工具结果已收到' });
    }
    const nonce = body.messages[0].content.match(/nonce ([\w-]+)/)[1];
    return chatResponse({ content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'capability_echo', arguments: JSON.stringify({ nonce }) } }] });
  });
  await probeModel({ settings: { ...defaults, modelBaseUrl: model.url, modelName: 'test-model' }, apiKey: 'test-only-key' });
  assert.equal(model.requests.length, 2);
  const bad = await modelServer(t, () => chatResponse({ content: 'I cannot call tools' }));
  await assert.rejects(probeModel({ settings: { ...defaults, modelBaseUrl: bad.url, modelName: 'test-model' }, apiKey: 'test-only-key' }), /工具调用/);
});

test('unknown model tools cannot execute; key echoes are redacted in messages, events, responses and exports', async t => {
  const key = 'test-private-credential-123456';
  const model = await modelServer(t, (body, authorization) => {
    assert.equal(authorization, `Bearer ${key}`);
    if (body.messages.at(-1).role === 'tool') {
      assert.equal(JSON.parse(body.messages.at(-1).content).error, 'tool_not_allowed');
      return chatResponse({ content: `回答 ${key}` });
    }
    return chatResponse({ content: null, tool_calls: [{ id: 'bad-call', type: 'function', function: { name: 'drawing.execute', arguments: '{}' } }] });
  });
  const { app, store } = await fixture(t, key, { ...defaults, modelBaseUrl: model.url, modelName: 'test-model' });
  const project = store.createProject('密钥隔离');
  const result = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { content: `不会保存 ${key}`, baseRevision: 0 } });
  await eventually(() => store.run(result.json().runId).status === 'completed');
  const detail = await app.inject(`/api/projects/${project.id}`);
  assert.ok(!detail.body.includes(key)); assert.match(detail.body, /已隐藏密钥/);
  assert.equal(store.detail(project.id).messages.length, 2);
  assert.ok(!JSON.stringify(store.runEvents(result.json().runId)).includes(key));
  const exported = (await app.inject({ method: 'POST', url: `/api/projects/${project.id}/exports`, payload: {} })).json();
  assert.ok(!(await app.inject(`/api/projects/${project.id}/artifacts/${exported.id}`)).body.includes(key));
  assert.ok(!(await app.inject('/api/settings')).body.includes(key));
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...defaults, modelName: key } })).statusCode, 400);
});

test('cancelling an in-flight model request prevents an assistant message and preserves its requirement', async t => {
  let called = false;
  const model = await modelServer(t, async () => { called = true; await new Promise(resolve => setTimeout(resolve, 350)); return chatResponse({ content: 'late reply' }); });
  const { app, store } = await fixture(t, 'test-only-key', { ...defaults, modelBaseUrl: model.url, modelName: 'test-model' });
  const project = store.createProject('取消');
  const submitted = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { content: '保留 3.3 V', baseRevision: 0 } });
  const id = submitted.json().runId;
  await eventually(() => called);
  await app.inject({ method: 'POST', url: `/api/runs/${id}/cancel`, payload: {} });
  await eventually(() => store.run(id).status === 'cancelled');
  assert.equal(store.detail(project.id).messages.length, 1);
  assert.equal(store.requirements.ledger(project.id).inputs[0].content, '保留 3.3 V');
});

test('manual resume completes a recovered current revision and refuses an obsolete revision', async t => {
  const model = await modelServer(t, () => chatResponse({ content: '需求仍需研究' }));
  const { app, store } = await fixture(t, 'test-key', { ...defaults, modelBaseUrl: model.url, modelName: 'test-model' });
  const project = store.createProject('恢复');
  const run = store.submit(project.id, '需求 A', 0);
  store.setState(run.id, 'blocked', '中断', true);
  assert.equal((await app.inject({ method: 'POST', url: `/api/runs/${run.id}/resume`, payload: {} })).statusCode, 200);
  await eventually(() => store.run(run.id).status === 'completed');
  setRequirement(store, project.id, '需求 A');
  store.setState(run.id, 'blocked', '旧运行');
  store.submit(project.id, '需求 B', 1);
  assert.equal((await app.inject({ method: 'POST', url: `/api/runs/${run.id}/resume`, payload: {} })).statusCode, 409);
});

test('model tool loops have a finite budget and EDA version checks do not imply an integration pass', async t => {
  const model = await modelServer(t, () => chatResponse({ content: null, tool_calls: [{ id: randomUUID(), type: 'function', function: { name: 'read_project', arguments: '{}' } }] }));
  const { store } = await fixture(t);
  const project = store.createProject('预算');
  store.submit(project.id, '需求', 0);
  let toolCalls = 0;
  await assert.rejects(converse({ settings: { ...defaults, modelBaseUrl: model.url, modelName: 'test-model' }, apiKey: 'test-only-key' }, store.detail(project.id), () => toolCalls++), /预算/);
  assert.equal(toolCalls, 4); assert.equal(model.requests.length, 4);
  assert.equal(meetsMinimum('3.2.149'), false); assert.equal(meetsMinimum('4.1.60'), false); assert.equal(meetsMinimum('4.1.70'), true); assert.equal(meetsMinimum('4.1.69'), false);
});
