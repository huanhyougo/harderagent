import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { completion } from '@harderagent/agent';
import { streamedMessage } from '../packages/agent/src/stream.ts';
import { createApp } from '../apps/server/src/app.ts';
import { sse, modelFrames } from './model-stream-fixtures.ts';

const settings = { modelProtocol: 'openai' as const, modelBaseUrl: '', modelName: 'stream-test', cliPath: '' };
const chunk = (content: string) => sse({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const stop = () => sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + sse('[DONE]');
async function fixture(t: TestContext, handler: (res: ServerResponse, body: any) => Promise<void> | void) {
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = ''; for await (const part of req) raw += part;
      const body = JSON.parse(raw); assert.equal(body.stream, true); assert.equal(req.headers.accept, 'text/event-stream');
      await handler(res, body);
    } catch (error) { errors.push(error); res.destroy(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); assert.deepEqual(errors, []); });
  return { settings: { ...settings, modelBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` }, apiKey: 'stream-test-key', timeoutMs: 3000 };
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() > deadline) throw new Error('Streaming assertion timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test('OpenAI streams text before completion and reconstructs interleaved tool argument fragments', async t => {
  let release!: () => void, done = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const options = await fixture(t, async res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(chunk('第一段'));
    await gate;
    const delta = (tool_calls: unknown[]) => sse({ choices: [{ index: 0, delta: { tool_calls }, finish_reason: null }] });
    res.write(delta([{ index: 1, id: 'b', type: 'function', function: { name: 'second', arguments: '{"b":' } }, { index: 0, id: 'a', type: 'function', function: { name: 'first', arguments: '{"a":' } }]));
    res.write(delta([{ index: 0, function: { arguments: '1}' } }, { index: 1, function: { arguments: '2}' } }]));
    res.end(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + sse('[DONE]'));
  });
  const texts: string[] = [];
  const result = completion({ ...options, onText: text => texts.push(text) }, [{ role: 'user', content: 'hello' }], []).then(result => { done = true; return result; });
  await until(() => texts.length === 1); assert.equal(done, false); assert.equal(texts[0], '第一段'); release();
  const reply = await result;
  assert.deepEqual(reply.tool_calls?.map(c => [c.id, c.function.name, c.function.arguments]), [['a', 'first', '{"a":1}'], ['b', 'second', '{"b":2}']]);
});

test('SSE handles split UTF-8, CRLF, comments and multiline data without splitting Chinese text', async () => {
  const payload = Buffer.from(': keepalive\r\ndata: {"choices":\r\ndata: [{"index":0,"delta":{"content":"中文🙂"},"finish_reason":null}]}\r\n\r\n' + stop());
  const body = new ReadableStream<Uint8Array>({ start(controller) { for (const byte of payload) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
  const pieces: string[] = [];
  const reply = await streamedMessage(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }), false, text => pieces.push(text));
  assert.equal(reply.content, '中文🙂'); assert.deepEqual(pieces, ['中文🙂']);
});

test('Anthropic streams text and partial JSON until complete block/message stop events', async t => {
  const frames = modelFrames({ content: [{ type: 'text', text: '中文回复' }, { type: 'tool_use', id: 'tool-a', name: 'read_project', input: { query: '资料' } }] });
  const options = await fixture(t, res => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); for (const frame of frames) res.write(frame); res.end(); });
  const text: string[] = [];
  const reply = await completion({ ...options, settings: { ...options.settings, modelProtocol: 'anthropic' }, onText: value => text.push(value) }, [{ role: 'user', content: 'hello' }], []);
  assert.ok(text.length > 1); assert.equal(text.join(''), '中文回复'); assert.equal(reply.tool_calls![0].function.arguments, '{"query":"资料"}');
});

test('nonstream JSON is rejected without retrying or falling back', async t => {
  let requests = 0;
  const options = await fixture(t, res => { requests++; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"choices":[{"message":{"content":"not a stream"}}]}'); });
  await assert.rejects(completion(options, [{ role: 'user', content: 'x' }], []), { code: 'model_stream_required' }); assert.equal(requests, 1);
});

test('truncated, oversized and provider error streams cannot produce a successful reply or tool call', async () => {
  const response = (value: string) => new Response(value, { headers: { 'Content-Type': 'text/event-stream' } });
  await assert.rejects(streamedMessage(response(chunk('partial')), false), { code: 'model_invalid_stream' });
  await assert.rejects(streamedMessage(response(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })), false), { code: 'model_truncated' });
  await assert.rejects(streamedMessage(response(sse({ type: 'error', error: { message: 'private upstream body' } }, 'error')), true), error => error instanceof Error && !error.message.includes('private upstream body'));
  await assert.rejects(streamedMessage(response('data: ' + 'x'.repeat(1_000_001)), false), { code: 'model_invalid_stream' });
  await assert.rejects(streamedMessage(response(modelFrames({ content: [{ type: 'text', text: 'partial' }] }).slice(0, -1).join('')), true), { code: 'model_invalid_stream' });
});

test('cancelling an open model stream aborts after the first delta', async t => {
  const options = await fixture(t, res => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(chunk('first')); });
  const controller = new AbortController(), texts: string[] = [];
  const reply = completion({ ...options, signal: controller.signal, onText: value => { texts.push(value); controller.abort(); } }, [{ role: 'user', content: 'x' }], []);
  await assert.rejects(reply, { code: 'cancelled' }); assert.deepEqual(texts, ['first']);
});

test('chat persists and publishes safe deltas before final commit; credentials split across chunks never leak', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const secret = 'stream-test-key';
  const options = await fixture(t, async res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(chunk('可见文字 ' + secret.slice(0, 9)));
    await gate; res.end(chunk(secret.slice(9) + ' 结束。') + stop());
  });
  const dataDir = await mkdtemp(join(tmpdir(), 'harderagent-stream-'));
  const { app, store } = await createApp({ dataDir, ...options });
  t.after(async () => { release(); await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const project = store.createProject('流式事件测试');
  const sent = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { requestId: randomUUID(), content: '解释一下', baseRevision: 0 } });
  const id = sent.json().runId;
  await until(() => store.runEvents(id).some(e => e.kind === 'assistant_delta' && e.payload.text === '可见文字 '));
  assert.equal(store.run(id).status, 'running'); assert.equal(store.detail(project.id).messages.length, 1);
  assert.ok(!JSON.stringify(store.runEvents(id)).includes(secret.slice(0, 9)));
  release(); await until(() => store.run(id).status === 'completed');
  const text = store.runEvents(id).filter(e => e.kind === 'assistant_delta').map(e => e.payload.text).join('');
  assert.equal(text, '可见文字 [已隐藏密钥] 结束。');
  assert.ok(!JSON.stringify(store.detail(project.id)).includes(secret));
  const cursor = store.runEvents(id).find(e => e.kind === 'assistant_delta' && e.payload.text)!.id;
  assert.ok(store.runEvents(id, cursor).some(e => e.kind === 'assistant_delta' && e.payload.text === '[已隐藏密钥] 结束。'));
});
