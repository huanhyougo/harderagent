import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/server/src/app.ts';
import { Store } from '../apps/server/src/store.ts';
import { completion, probeModel, listModels } from '@harderagent/agent';
import { SettingsSchema, MODEL_TOKEN_LIMITS, type Settings } from '@harderagent/contracts';
import { modelReply, samplePlan, testParts, call } from './research-fixtures.ts';
import { sendModel } from './model-stream-fixtures.ts';

const defaults: Settings = { modelProtocol: 'openai', modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: '' };
const fakeKey = 'test-settings-key-only';
const cleanup = new Map<string, { close(): Promise<void> }[]>();
async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'harderagent-model-settings-'));
  cleanup.set(dir, []);
  t.after(async () => { for (const app of cleanup.get(dir)!.reverse()) await app.close(); cleanup.delete(dir); await rm(dir, { recursive: true, force: true }); }); return dir;
}
async function upstream(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse, body: any) => void | Promise<void>) {
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try { let raw = ''; for await (const chunk of req) raw += chunk; const body = raw ? JSON.parse(raw) : undefined; if (req.method === 'POST') assert.equal(body.stream, true); await handler(req, res, body); }
    catch (error) { errors.push(error); if (!res.destroyed) { res.statusCode = 500; res.end('{}'); } }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); assert.deepEqual(errors, []); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
function send(res: ServerResponse, value: any) {
  if (value?.choices || Array.isArray(value?.content)) return sendModel(res, value);
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value));
}
async function appFixture(t: TestContext, dataDir: string, settings = defaults, apiKey?: string) {
  const context = await createApp({ dataDir, settings, apiKey, modelTimeoutMs: 3000 });
  cleanup.get(dataDir)!.push(context.app); return context;
}
async function wait(fn: () => boolean) {
  const deadline = Date.now() + 10000;
  while (!fn()) { if (Date.now() > deadline) throw new Error('Timed out waiting for model flow'); await new Promise(r => setTimeout(r, 10)); }
}

test('draft model lists use each protocol, paginate Anthropic and do not save credentials or settings', async t => {
  let gets = 0;
  const url = await upstream(t, (req, res) => {
    gets++; assert.equal(req.method, 'GET');
    if (req.headers.authorization) {
      assert.equal(req.headers.authorization, `Bearer ${fakeKey}`); assert.equal(req.url, '/v1/models');
      send(res, { data: [{ id: 'test-openai' }, { id: 'test-openai' }] });
    } else {
      assert.equal(req.headers['x-api-key'], fakeKey); assert.equal(req.headers['anthropic-version'], '2023-06-01');
      assert.equal(req.url, gets === 2 ? '/v1/models?limit=100' : '/v1/models?limit=100&after_id=claude-a');
      send(res, gets === 2 ? { data: [{ id: 'claude-a', display_name: 'Claude test A' }], has_more: true, last_id: 'claude-a' } : { data: [{ id: 'claude-b' }], has_more: false });
    }
  });
  const { app, store } = await appFixture(t, await directory(t));
  for (const modelProtocol of ['openai', 'anthropic']) {
    const response = await app.inject({ method: 'POST', url: '/api/model/models', payload: { modelProtocol, modelBaseUrl: url, apiKey: fakeKey } });
    assert.equal(response.statusCode, 200); assert.equal(response.json().models.length, modelProtocol === 'openai' ? 1 : 2);
    assert.ok(!response.body.includes(fakeKey));
  }
  assert.equal(gets, 3); assert.deepEqual(store.settings(), defaults);
  assert.equal((await app.inject('/api/settings')).json().keyConfigured, false);
  assert.equal((await app.inject('/api/capabilities')).json().model.status, 'unconfigured');
});

test('Anthropic converts system, parallel tool uses/results, tool schemas and forced/none choices', async t => {
  let calls = 0;
  const url = await upstream(t, (req, res, body) => {
    assert.equal(req.url, '/v1/messages'); assert.equal(req.headers['x-api-key'], fakeKey); assert.equal(req.headers.authorization, undefined);
    assert.equal(body.system, 'first\n\nsecond'); assert.equal(body.max_tokens, 4096);
    assert.deepEqual(body.tools[0], { name: 'read', description: 'read test', input_schema: { type: 'object' } });
    assert.equal(body.messages.length, 3); assert.equal(body.messages[1].content[0].type, 'text');
    assert.deepEqual(body.messages[1].content.slice(1).map((c: any) => c.input), [{ a: 1 }, { b: 2 }]);
    assert.deepEqual(body.messages[2].content.map((c: any) => [c.type, c.tool_use_id, c.content]), [['tool_result', 'one', 'result 1'], ['tool_result', 'two', 'result 2']]);
    assert.deepEqual(body.tool_choice, calls++ === 0 ? { type: 'tool', name: 'read' } : { type: 'none' });
    send(res, { content: [{ type: 'text', text: 'mapped' }, { type: 'tool_use', id: 'three', name: 'read', input: { ok: true } }], stop_reason: 'tool_use' });
  });
  const options = { settings: { ...defaults, modelProtocol: 'anthropic' as const, modelBaseUrl: url, modelName: 'claude-test' }, apiKey: fakeKey };
  const messages = [
    { role: 'system', content: 'first' }, { role: 'system', content: 'second' }, { role: 'user', content: 'request' },
    { role: 'assistant', content: 'parallel', tool_calls: [{ id: 'one', type: 'function' as const, function: { name: 'read', arguments: '{"a":1}' } }, { id: 'two', type: 'function' as const, function: { name: 'read', arguments: '{"b":2}' } }] },
    { role: 'tool', tool_call_id: 'one', content: 'result 1' }, { role: 'tool', tool_call_id: 'two', content: 'result 2' },
  ];
  const tools = [{ type: 'function', function: { name: 'read', description: 'read test', parameters: { type: 'object' } } }];
  for (const choice of [{ type: 'function', function: { name: 'read' } }, 'none']) {
    const result = await completion(options, messages, tools, choice);
    assert.equal(result.content, 'mapped'); assert.equal(result.tool_calls![0].function.arguments, '{"ok":true}');
  }
});

test('Anthropic probe verifies an actual tool result and cancellation is preserved', async t => {
  let nonce = '', rounds = 0;
  const url = await upstream(t, (_req, res, body) => {
    rounds++;
    if (body.tool_choice.type === 'tool') {
      nonce = body.messages[0].content[0].text.match(/nonce ([\w-]+)/)[1];
      send(res, { content: [{ type: 'tool_use', id: 'echo', name: 'capability_echo', input: { nonce } }] });
    } else {
      assert.equal(body.tool_choice.type, 'none'); assert.deepEqual(JSON.parse(body.messages.at(-1).content[0].content), { ok: true, nonce });
      send(res, { content: [{ type: 'text', text: `Acknowledged ${nonce}` }] });
    }
  });
  const settings = { ...defaults, modelProtocol: 'anthropic' as const, modelBaseUrl: url, modelName: 'claude-test' };
  await probeModel({ settings, apiKey: fakeKey }); assert.equal(rounds, 2);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(completion({ settings, apiKey: fakeKey, signal: controller.signal }, [{ role: 'user', content: 'x' }], []), { code: 'cancelled' });
});

test('saved UI key reaches model calls, survives restart encrypted, supports replacement, address binding and clear', async t => {
  let expectedKey = fakeKey, requests = 0;
  const url = await upstream(t, (req, res, body) => {
    requests++; assert.equal(req.headers.authorization, `Bearer ${expectedKey}`);
    if (req.method === 'GET') return send(res, { data: [{ id: 'test-model' }] });
    if (body.tool_choice?.type === 'function') return send(res, call('capability_echo', { nonce: body.messages[0].content.match(/nonce ([\w-]+)/)[1] }));
    send(res, { choices: [{ message: { content: `test reply ${expectedKey}` } }] });
  });
  const dir = await directory(t); let { app, store } = await appFixture(t, dir);
  const settings = { ...defaults, modelBaseUrl: url, modelName: 'test-model' };
  let response = await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...settings, apiKey: fakeKey } });
  assert.equal(response.statusCode, 200); assert.equal(response.json().keyConfigured, true); assert.ok(!response.body.includes(fakeKey));
  assert.ok(!JSON.stringify(store.settings()).includes(fakeKey));
  assert.ok(!(await readFile(join(dir, 'credentials.enc.json'), 'utf8')).includes(fakeKey));
  assert.equal((await app.inject({ method: 'POST', url: '/api/model/check', payload: {} })).json().status, 'verified');
  const project = store.createProject('UI key test');
  const submitted = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { content: `hello ${fakeKey}`, baseRevision: 0 } });
  await wait(() => store.run(submitted.json().runId).status === 'completed');
  assert.ok(!JSON.stringify(store.detail(project.id)).includes(fakeKey));
  assert.ok(!JSON.stringify(store.runEvents(submitted.json().runId)).includes(fakeKey));
  const exported = (await app.inject({ method: 'POST', url: `/api/projects/${project.id}/exports`, payload: {} })).json();
  assert.ok(!(await app.inject(`/api/projects/${project.id}/artifacts/${exported.id}`)).body.includes(fakeKey));
  await app.close(); ({ app, store } = await appFixture(t, dir));
  assert.equal((await app.inject('/api/settings')).json().keyConfigured, true);
  assert.equal((await app.inject({ method: 'POST', url: '/api/model/models', payload: settings })).statusCode, 400); // strict draft contract
  assert.equal((await app.inject({ method: 'POST', url: '/api/model/models', payload: { modelProtocol: 'openai', modelBaseUrl: url } })).statusCode, 200);
  expectedKey = 'test-replacement-key-only';
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...settings, apiKey: expectedKey } });
  assert.equal((await app.inject('/api/capabilities')).json().model.status, 'unverified');
  assert.equal((await app.inject({ method: 'POST', url: '/api/model/check', payload: {} })).json().status, 'verified');
  const beforeSwitch = requests;
  for (const patch of [{ modelBaseUrl: `${url}/other` }, { modelProtocol: 'anthropic' }]) {
    response = await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...settings, ...patch } });
    assert.equal(response.json().keyConfigured, false);
    assert.equal((await app.inject({ method: 'POST', url: '/api/model/models', payload: { modelProtocol: patch.modelProtocol ?? 'openai', modelBaseUrl: patch.modelBaseUrl ?? url } })).statusCode, 409);
  }
  assert.equal(requests, beforeSwitch);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: settings })).json().keyConfigured, true);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...settings, clearApiKey: true } })).json().keyConfigured, false);
  await app.close(); ({ app } = await appFixture(t, dir));
  assert.equal((await app.inject('/api/settings')).json().keyConfigured, false);
});

test('environment fallback binds to startup address and explicit clear persists as a tombstone', async t => {
  const dir = await directory(t); let { app } = await appFixture(t, dir, defaults, fakeKey);
  assert.equal((await app.inject('/api/settings')).json().keyConfigured, true);
  const other = { ...defaults, modelBaseUrl: 'https://example.com/custom' };
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: other })).json().keyConfigured, false);
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...defaults, clearApiKey: true } });
  await app.close(); ({ app } = await appFixture(t, dir, defaults, fakeKey));
  assert.equal((await app.inject('/api/settings')).json().keyConfigured, false);
});

test('concurrent credential saves are serialized and never overwrite an in-flight save', async t => {
  const { app } = await appFixture(t, await directory(t));
  const requests = [fakeKey, 'test-concurrent-second-key'].map(apiKey => app.inject({ method: 'PUT', url: '/api/settings', payload: { ...defaults, apiKey } }));
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [200, 409]);
  assert.equal((await app.inject('/api/settings')).json().keyConfigured, true);
});

test('old protocol-free settings migrate; secret-shaped model IDs are cleared and new ones rejected', async t => {
  const dir = await directory(t); const store = new Store(dir, defaults);
  store.db.prepare('UPDATE settings SET value=? WHERE id=1').run(JSON.stringify({ modelBaseUrl: defaults.modelBaseUrl, modelName: 'sk-test-legacy-misplaced-key', cliPath: '' })); store.close();
  const { app } = await appFixture(t, dir);
  const result = (await app.inject('/api/settings')).json();
  assert.equal(result.settings.modelProtocol, 'openai'); assert.equal(result.settings.modelName, ''); assert.equal(result.keyConfigured, false);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...defaults, modelName: 'sk-test-new-misplaced-key' } })).statusCode, 400);
});

test('model list upstream errors and malformed pagination never expose keys or raw error bodies', async t => {
  let mode = 'http';
  const url = await upstream(t, (_req, res) => {
    if (mode === 'http') { res.statusCode = 401; send(res, { error: fakeKey }); }
    else if (mode === 'json') { res.end(`invalid ${fakeKey}`); }
    else send(res, { data: [{ id: 'a' }], has_more: true });
  });
  for (mode of ['http', 'json', 'pagination']) {
    await assert.rejects(listModels({ settings: { modelProtocol: 'anthropic', modelBaseUrl: url }, apiKey: fakeKey }), error => error instanceof Error && !error.message.includes(fakeKey));
  }
});

test('newly saved Anthropic configuration drives chat dispatch, planning and all module research sessions', async t => {
  const requests: any[] = [];
  const url = await upstream(t, (req, res, body) => {
    assert.equal(req.url, '/v1/messages'); assert.equal(req.headers['x-api-key'], fakeKey); requests.push(body);
    // Test-only bridge reuses the existing research fixture, while exercising real native HTTP messages.
    const messages: any[] = [{ role: 'system', content: body.system }];
    for (const message of body.messages) {
      const calls = message.content.filter((c: any) => c.type === 'tool_use');
      const text = message.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
      if (text || calls.length) messages.push({ role: message.role, content: text || null, tool_calls: calls.map((c: any) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) });
      for (const c of message.content.filter((c: any) => c.type === 'tool_result')) messages.push({ role: 'tool', tool_call_id: c.tool_use_id, content: c.content });
    }
    const response = modelReply({ messages, tools: body.tools.map((tool: any) => ({ function: { name: tool.name } })) }).choices[0].message;
    send(res, { content: [ ...(response.content ? [{ type: 'text', text: response.content }] : []), ...(response.tool_calls ?? []).map((c: any) => ({ type: 'tool_use', id: c.id, name: c.function.name, input: JSON.parse(c.function.arguments) })) ] });
  });
  const dir = await directory(t);
  const { app, store, research } = await createApp({ dataDir: dir, settings: defaults, partsProvider: testParts, researchSource: 'test', modelTimeoutMs: 3000 });
  cleanup.get(dir)!.push(app);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...defaults, modelProtocol: 'anthropic', modelBaseUrl: url, modelName: 'claude-fixture', modelContextTokens: 65536, modelMaxOutputTokens: 2048, apiKey: fakeKey } })).statusCode, 200);
  const project = store.createProject('Anthropic research test');
  const submitted = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { content: '研究指定 STM32G474RET6、供电及温度采集', baseRevision: 0 } });
  await wait(() => store.run(submitted.json().runId).status === 'completed');
  await wait(() => !!research.state(project.id)?.runId && ['completed', 'failed'].includes(store.run(research.state(project.id)!.runId).status));
  assert.equal(store.run(research.state(project.id)!.runId).status, 'completed', store.run(research.state(project.id)!.runId).reason ?? '');
  assert.equal(research.state(project.id)!.tasks.filter(task => task.proposal).length, samplePlan.modules.length, JSON.stringify(research.state(project.id)!.tasks.map(task => ({ status: task.status, reason: task.reason }))));
  assert.ok(requests.some(r => r.tools.some((tool: any) => tool.name === 'submit_plan')));
  assert.ok(requests.filter(r => r.tools.some((tool: any) => tool.name === 'parts_search')).length >= 10);
  assert.ok(requests.every(r => r.model === 'claude-fixture'));
  assert.ok(requests.every(r => r.max_tokens === 2048), 'chat, planning and module research use the saved output limit');
});

test('token settings validate their ranges and input reserve, persist across restart and keep legacy settings usable', async t => {
  const dir = await directory(t); let { app, store } = await appFixture(t, dir, defaults, fakeKey);
  assert.deepEqual(store.settings(), defaults, 'old settings remain valid and use runtime defaults');
  assert.equal(MODEL_TOKEN_LIMITS.context.default, 128000); assert.equal(MODEL_TOKEN_LIMITS.output.default, 4096);
  const configured = { ...defaults, modelContextTokens: 65536, modelMaxOutputTokens: 8192 };
  const saved = await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...configured, apiKey: fakeKey } });
  assert.equal(saved.statusCode, 200); assert.deepEqual(saved.json().settings, configured);
  for (const patch of [
    { modelContextTokens: 4095 }, { modelContextTokens: 2000001 }, { modelContextTokens: 65536.5 },
    { modelMaxOutputTokens: 255 }, { modelMaxOutputTokens: 131073 }, { modelMaxOutputTokens: 1024.5 },
    { modelContextTokens: 8192, modelMaxOutputTokens: 8192 }, { modelContextTokens: 8192, modelMaxOutputTokens: 16384 },
    { modelContextTokens: '65536' }, { modelMaxOutputTokens: null },
  ]) {
    const response = await app.inject({ method: 'PUT', url: '/api/settings', payload: { ...configured, ...patch } });
    assert.equal(response.statusCode, 400); assert.deepEqual(store.settings(), configured);
  }
  await app.close(); ({ app, store } = await appFixture(t, dir));
  const result = (await app.inject('/api/settings')).json();
  assert.deepEqual(result.settings, configured); assert.equal(result.keyConfigured, true);
  assert.ok(!JSON.stringify(result).includes(fakeKey));
});

test('both streaming protocols send the configured output limit and trim whole older turns while retaining current tool pairs', async t => {
  const requests: any[] = [], rules = '必须保留当前工程规则', current = '当前需求不能被截断';
  const url = await upstream(t, (req, res, body) => {
    requests.push(body); assert.equal(body.max_tokens, 1024);
    assert.equal(body.modelContextTokens, undefined); assert.equal(body.modelMaxOutputTokens, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(body), 'utf8') + 1024 + body.max_tokens <= 8192);
    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes('旧历史')); assert.ok(!serialized.includes('旧回复'));
    assert.ok(serialized.includes(rules)); assert.ok(serialized.includes(current));
    assert.ok(serialized.includes('current-call')); assert.ok(serialized.includes('current-tool-result'));
    assert.ok(serialized.includes('current-tool-schema'));
    send(res, req.url === '/v1/messages' ? { content: [{ type: 'text', text: '完成' }] } : { choices: [{ message: { content: '完成' } }] });
  });
  const messages = [{ role: 'system', content: rules }, { role: 'user', content: '旧历史'.repeat(3000) }, { role: 'assistant', content: '旧回复' },
    { role: 'user', content: current }, { role: 'assistant', content: null, tool_calls: [{ id: 'current-call', type: 'function' as const, function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'current-call', content: 'current-tool-result' }];
  const tools = [{ type: 'function', function: { name: 'read', description: 'current-tool-schema', parameters: { type: 'object' } } }];
  for (const modelProtocol of ['openai', 'anthropic'] as const) {
    const response = await completion({ settings: { ...defaults, modelProtocol, modelBaseUrl: url, modelName: 'test', modelContextTokens: 8192, modelMaxOutputTokens: 1024 }, apiKey: fakeKey }, messages, tools);
    assert.equal(response.content, '完成');
  }
  assert.equal(requests.length, 2); assert.equal(messages.length, 6, 'budgeting does not mutate the source transcript');
});

test('context budgeting includes mandatory system data, tool results and schemas and rejects overflow before sending', async t => {
  let requests = 0;
  const url = await upstream(t, (_req, res) => { requests++; send(res, { choices: [{ message: { content: 'must not run' } }] }); });
  const options = { settings: { ...defaults, modelBaseUrl: url, modelContextTokens: 8192, modelMaxOutputTokens: 1024 }, apiKey: fakeKey };
  const large = '必要信息'.repeat(3000);
  const cases = [
    { messages: [{ role: 'system', content: large }, { role: 'user', content: '当前需求' }], tools: [] },
    { messages: [{ role: 'user', content: large }], tools: [] },
    { messages: [{ role: 'user', content: '当前需求' }, { role: 'tool', tool_call_id: 'current', content: large }], tools: [] },
    { messages: [{ role: 'user', content: '当前需求' }], tools: [{ type: 'function', function: { name: 'read', description: large, parameters: { type: 'object' } } }] },
  ];
  for (const fixture of cases) await assert.rejects(completion(options, fixture.messages, fixture.tools), { code: 'model_context_limit' });
  assert.equal(requests, 0);
});
