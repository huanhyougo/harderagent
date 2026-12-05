import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Store } from '../apps/server/src/store.ts';
import { createApp } from '../apps/server/src/app.ts';
import { RequirementDefinitionSchema, RequirementLedgerSchema, requirementValueMatchesQuote, type Settings } from '@harderagent/contracts';
import { definition, setRequirement } from './requirement-fixtures.ts';
import { samplePlan, call } from './research-fixtures.ts';
import { sendModel } from './model-stream-fixtures.ts';
import { converse, type ConversationToolIssue } from '@harderagent/agent';

const settings: Settings = { modelProtocol: 'openai', modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: '' };
async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'harderagent-requirements-'));
  const store = new Store(dataDir, settings), project = store.createProject('需求账本验收');
  t.after(async () => { try { store.close(); } catch { /* Some tests reopen the database. */ } await rm(dataDir, { recursive: true, force: true }); });
  return { store, project, dataDir };
}

test('chat inputs have their own IDs; continue and explanations preserve revision, stage and research', async t => {
  const { store, project } = await fixture(t);
  setRequirement(store, project.id, 3.3, 'power.input');
  const state = store.createResearchRun(project.id, 1, run => ({ batchId: randomUUID(), runId: run.id, projectId: project.id, revision: 1,
    plan: samplePlan, plannerRounds: 1, tasks: [], candidates: [], evidence: [], decisions: [], source: 'test', stale: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  store.setState(state.runId, 'completed');
  for (const text of ['继续', '解释一下', '这个器件为什么这样选？', '继续，但输入电压改为 5 V']) {
    const run = store.submit(project.id, text, 1); store.setState(run.id, 'completed');
    assert.equal(run.revision, 1); assert.equal(store.project(project.id).revision, 1);
    assert.equal(store.project(project.id).stage, 'research');
    assert.equal(store.research(project.id)!.stale, false);
  }
  const ledger = store.requirements.ledger(project.id);
  assert.equal(ledger.inputs.filter(i => i.kind === 'message').length, 4);
  assert.equal(ledger.inputs.find(i => i.content === '继续')!.classification, 'continue');
  assert.equal(ledger.inputs.at(-1)!.status, 'pending');
  assert.equal(ledger.items[0].value, 3.3); assert.equal(ledger.baseline, null);
  assert.equal(ledger.snapshot.status, 'pending_analysis');
  assert.equal(store.detail(project.id).revisions.length, 2);
});

test('raw input is durable without a model; structured edits retain stable IDs and full update/remove history', async t => {
  const { store, project } = await fixture(t);
  const run = store.submit(project.id, '输入电压为 3.3 V', 0);
  assert.equal(store.project(project.id).requirement, ''); assert.equal(store.project(project.id).revision, 0);
  store.setState(run.id, 'cancelled');
  const source = store.requirements.ledger(project.id).inputs[0], requestId = randomUUID();
  const item = { ...definition(requestId), originalText: source.content, source: { ...definition(requestId).source, kind: 'user_message' as const, referenceId: source.id, quote: source.content } };
  const first = store.requirements.patch(project.id, { requestId, baseRevision: 0, inputId: source.id, changes: [{ operation: 'upsert', item }] });
  const id = first.items[0].id;
  const second = setRequirement(store, project.id, 5, 'power.input');
  assert.equal(second.items[0].id, id); assert.equal(second.items[0].value, 5);
  assert.equal(second.history.length, 2); assert.equal(second.history[1].before!.value, 3.3);
  assert.equal(second.history[0].inputId, source.id); assert.equal(second.inputs[0].processedRevision, 1);
  const removed = store.requirements.patch(project.id, { requestId: randomUUID(), baseRevision: 2, changes: [{ operation: 'remove', itemId: id, reason: '用户撤销输入指标' }] });
  assert.equal(removed.revision, 3); assert.equal(removed.snapshot.items.length, 0);
  assert.equal(removed.items[0].removedRevision, 3); assert.equal(removed.history.at(-1)!.operation, 'remove');
  const restored = setRequirement(store, project.id, 12, 'power.input');
  assert.equal(restored.items[0].id, id); assert.equal(restored.items[0].removedRevision, null);
  assert.equal(restored.snapshot.status, 'draft'); assert.equal(restored.baseline, null);
});

test('effective no-ops and identical retries do not add a revision; changed retry payload and stale base conflict', async t => {
  const { store, project } = await fixture(t), requestId = randomUUID();
  const payload = { requestId, baseRevision: 0, changes: [{ operation: 'upsert' as const, item: definition(requestId) }] };
  const first = store.requirements.patch(project.id, payload);
  assert.deepEqual(store.requirements.patch(project.id, payload), first);
  const noOp = setRequirement(store, project.id, 3.3, 'power.input');
  assert.equal(noOp.revision, 1); assert.equal(noOp.history.length, 1);
  assert.throws(() => store.requirements.patch(project.id, { ...payload, changes: [{ operation: 'upsert', item: definition(requestId, 5) }] }), /请求 ID/);
  assert.throws(() => store.requirements.patch(project.id, { ...payload, requestId: randomUUID() }), /修订/);
  assert.equal(store.project(project.id).revision, 1);
});

test('message retries return the same run even when active or completed, and survive restart', async t => {
  const { store, project, dataDir } = await fixture(t), requestId = randomUUID();
  const first = store.submit(project.id, '解释一下', 0, requestId);
  assert.equal(store.submit(project.id, '解释一下', 0, requestId).id, first.id);
  assert.throws(() => store.submit(project.id, '不同内容', 0, requestId), /请求 ID/);
  store.setState(first.id, 'completed'); store.close();
  const second = new Store(dataDir, settings);
  try {
    assert.equal(second.submit(project.id, '解释一下', 0, requestId).id, first.id);
    assert.equal(second.detail(project.id).messages.length, 1);
    assert.equal(second.requirements.ledger(project.id).inputs.length, 1);
  } finally { second.close(); }
});

test('mixed invalid edits roll back inputs, revisions, history, request receipts and research invalidation', async t => {
  const { store, project } = await fixture(t); setRequirement(store, project.id, 3.3, 'power.input');
  const before = store.requirements.ledger(project.id), requestId = randomUUID();
  assert.throws(() => store.requirements.patch(project.id, { requestId, baseRevision: 1, changes: [
    { operation: 'upsert', item: definition(requestId, 5) }, { operation: 'remove', itemId: randomUUID(), reason: '不存在的项' },
  ] }), /未找到/);
  assert.deepEqual(store.requirements.ledger(project.id), before);
  // A failure after SQL writes also rolls back, rather than leaving a processed input or a consumed request ID.
  store.db.exec("CREATE TRIGGER fail_requirement_revision BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT, 'injected revision failure'); END;");
  assert.throws(() => setRequirement(store, project.id, 5, 'power.input'), /injected revision failure/);
  assert.deepEqual(store.requirements.ledger(project.id), before);
  store.db.exec('DROP TRIGGER fail_requirement_revision');
  assert.equal(setRequirement(store, project.id, 5, 'power.input').revision, 2);
});

test('project isolation, real source quotes and verification trust boundaries are enforced', async t => {
  const { store, project } = await fixture(t), other = store.createProject('其他工程');
  const run = store.submit(other.id, '5 V', 0); store.setState(run.id, 'cancelled');
  const source = store.requirements.ledger(other.id).inputs[0], requestId = randomUUID(), item = definition(requestId);
  assert.throws(() => store.requirements.patch(project.id, { requestId, baseRevision: 0, inputId: source.id, changes: [{ operation: 'upsert', item }] }), /输入/);
  for (const verification of ['verified', 'not_applicable'] as const) assert.throws(() => store.requirements.patch(project.id, { requestId, baseRevision: 0, changes: [{ operation: 'upsert', item: { ...item, verification } }] }), /核验状态/);
  assert.throws(() => store.requirements.patch(other.id, { requestId, baseRevision: 0, inputId: source.id, changes: [{ operation: 'upsert', item: { ...item, source: { ...item.source, kind: 'user_message', referenceId: source.id, quote: '不存在的原文' } } }] }), /实际表述/);
  assert.equal(store.project(project.id).revision, 0);
  assert.equal(RequirementDefinitionSchema.safeParse({ ...item, value: null }).success, false);
  assert.equal(RequirementDefinitionSchema.safeParse({ ...item, value: null, locked: false, acceptance: 'proposed' }).success, true);
});

test('active and recovery-required runs block effective edits; a valid edit invalidates current research conservatively', async t => {
  const { store, project } = await fixture(t); setRequirement(store, project.id, 3.3, 'power.input');
  const state = store.createResearchRun(project.id, 1, run => ({ batchId: randomUUID(), runId: run.id, projectId: project.id, revision: 1,
    plan: samplePlan, plannerRounds: 1, tasks: [], candidates: [], evidence: [], decisions: [], source: 'test', stale: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  assert.throws(() => setRequirement(store, project.id, 5, 'power.input'), /运行/);
  store.setState(state.runId, 'blocked', '待恢复', true);
  assert.throws(() => setRequirement(store, project.id, 5, 'power.input'), /运行/);
  store.setState(state.runId, 'cancelled');
  const ledger = setRequirement(store, project.id, 5, 'power.input');
  assert.equal(store.research(project.id)!.stale, true);
  assert.equal(ledger.snapshot.impact.invalidatedResearchBatchId, state.batchId);
  assert.equal(ledger.snapshot.impact.strategy, 'conservative_all');
});

test('design settings have independent revisions; projects freeze enabled rules and keep snapshots after restart', async t => {
  const { store, project, dataDir } = await fixture(t), requestId = randomUUID();
  const rules = [{ id: randomUUID(), text: '阻容优先 0603', enabled: true, strength: 'preference' as const }, { id: randomUUID(), text: '板宽不超过 30 mm', enabled: false, strength: 'required' as const }];
  const payload = { requestId, baseRevision: 0, constraints: rules };
  const saved = store.requirements.saveSettings(payload);
  assert.equal(saved.revision, 1); assert.deepEqual(store.requirements.saveSettings(payload), saved);
  assert.throws(() => store.requirements.saveSettings({ ...payload, requestId: randomUUID() }), /规则已更新/);
  assert.throws(() => store.requirements.saveSettings({ ...payload, constraints: [] }), /请求 ID/);
  const newer = store.createProject('带默认规则');
  assert.equal(store.requirements.ledger(project.id).constraintSnapshot.constraints.length, 0);
  assert.equal(store.requirements.ledger(newer.id).constraintSnapshot.constraints.length, 1);
  store.requirements.saveSettings({ requestId: randomUUID(), baseRevision: 1, constraints: [] });
  assert.deepEqual(store.settings(), settings);
  store.close();
  const second = new Store(dataDir, settings);
  try {
    assert.equal(second.requirements.settings().revision, 2);
    assert.equal(second.requirements.ledger(newer.id).constraintSnapshot.constraints[0].text, rules[0].text);
  } finally { second.close(); }
});

test('incremental migration preserves old messages/revisions/artifacts and leaves legacy requirements pending without a baseline', async t => {
  const { store, project, dataDir } = await fixture(t);
  const run = store.submit(project.id, '旧版用户输入', 0); store.setState(run.id, 'completed');
  store.db.prepare('UPDATE projects SET requirement=? WHERE id=?').run('旧文本指标', project.id);
  const artifactId = randomUUID();
  store.addArtifact({ id: artifactId, projectId: project.id, revision: 0, kind: 'project-json', name: 'legacy.json', mediaType: 'application/json', size: 2, source: 'local', createdAt: new Date().toISOString() }, `${artifactId}.json`);
  // Recreate the exact absence of P2.1 tables in an isolated database.
  store.db.exec('DROP TABLE requirement_history; DROP TABLE requirement_items; DROP TABLE requirement_inputs; DROP TABLE requirement_snapshots; DROP TABLE design_constraint_snapshots; DROP TABLE design_settings; DROP TABLE write_requests; PRAGMA user_version = 1;');
  store.close();
  const second = new Store(dataDir, settings);
  try {
    const ledger = second.requirements.ledger(project.id);
    assert.equal(ledger.snapshot.status, 'pending_analysis'); assert.equal(ledger.items.length, 0); assert.equal(ledger.baseline, null);
    assert.equal(ledger.inputs.find(i => i.kind === 'legacy_text')!.content, '旧文本指标');
    assert.equal(ledger.constraintSnapshot.settingsRevision, null);
    assert.equal(second.detail(project.id).messages[0].content, '旧版用户输入');
    assert.equal(second.artifacts(project.id)[0].id, artifactId);
    assert.equal(second.db.prepare('PRAGMA user_version').get()!.user_version, 4);
  } finally { second.close(); }
  const third = new Store(dataDir, settings);
  try { assert.equal(third.requirements.ledger(project.id).inputs.length, 2); } finally { third.close(); }
});

test('requirements/design HTTP endpoints validate payloads and export a readable ledger without touching model settings', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'harderagent-requirements-http-'));
  const { app, store } = await createApp({ dataDir, settings, apiKey: 'test-private-design-key', edaProbe: async cliPath => ({ cliPath, installed: false, version: null, minimumVersion: '4.1.60', status: 'missing', checkedAt: new Date().toISOString(), reason: '测试替身' }) });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const project = store.createProject('API 验收');
  assert.equal((await app.inject('/api/settings/design')).json().revision, 0);
  const requestId = randomUUID(), payload = { requestId, baseRevision: 0, changes: [{ operation: 'upsert', item: definition(requestId) }] };
  const response = await app.inject({ method: 'PATCH', url: `/api/projects/${project.id}/requirements`, payload });
  assert.equal(response.statusCode, 200); assert.equal(RequirementLedgerSchema.parse(response.json()).revision, 1);
  assert.equal((await app.inject(`/api/projects/${project.id}/requirements`)).json().history.length, 1);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/projects/${project.id}/requirements`, payload })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/design', payload: { requestId: randomUUID(), baseRevision: 0, constraints: [{ id: randomUUID(), text: ' ', enabled: true, strength: 'required' }] } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/design', payload: { requestId: randomUUID(), baseRevision: 0, constraints: [{ id: randomUUID(), text: 'test-private-design-key', enabled: true, strength: 'required' }] } })).statusCode, 400);
  const before = (await app.inject('/api/settings')).body;
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/design', payload: { requestId: randomUUID(), baseRevision: 0, constraints: [{ id: randomUUID(), text: '阻容优先 0603', enabled: true, strength: 'preference' }] } })).statusCode, 200);
  assert.equal((await app.inject('/api/settings')).body, before);
  const artifact = (await app.inject({ method: 'POST', url: `/api/projects/${project.id}/exports`, payload: {} })).json();
  const exported = (await app.inject(`/api/projects/${project.id}/artifacts/${artifact.id}`)).json();
  assert.equal(exported.requirements.items[0].value, 3.3); assert.equal(exported.requirements.baseline, null);
});

async function modelFixture(t: TestContext, handler: (body: any) => unknown | Promise<unknown>) {
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const result = await handler(JSON.parse(raw));
    assert.equal(JSON.parse(raw).stream, true);
    if (!res.destroyed) sendModel(res, result);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const dataDir = await mkdtemp(join(tmpdir(), 'harderagent-analysis-'));
  const context = await createApp({ dataDir, apiKey: 'test-analysis-key', settings: { ...settings, modelBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, modelName: 'test-analysis' }, modelTimeoutMs: 3000 });
  t.after(async () => { await context.app.close(); await rm(dataDir, { recursive: true, force: true }); });
  return context;
}
async function waitFor(fn: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!fn()) { if (Date.now() > deadline) throw new Error('analysis test timed out'); await new Promise(r => setTimeout(r, 10)); }
}
function analysisReply(body: any) {
  if (!body.tools.some((t: any) => t.function.name === 'propose_requirements')) return { choices: [{ message: { content: '普通问答回复（测试替身）' } }] };
  const last = body.messages.at(-1);
  if (last.role !== 'tool') return call('read_project', {});
  const result = JSON.parse(last.content);
  if (!result.project) return { choices: [{ message: { content: '输入已整理（测试替身，技术参数未核验）' } }] };
  const input = result.requirements.pendingInput, question = input.content.includes('为什么');
  const value = input.content.includes('5 V') ? 5 : 3.3;
  const item = { ...definition(input.runId, value), originalText: input.content,
    source: { ...definition(input.runId, value).source, kind: 'user_message', referenceId: input.id, quote: input.content } };
  return call('propose_requirements', { inputId: input.id, baseRevision: result.project.revision,
    classification: question ? 'question' : 'requirement_change',
    changes: question ? [] : [{ operation: 'upsert', ...(result.requirements.items[0] ? { itemId: result.requirements.items[0].id } : {}), item }] });
}

test('chat model proposals update a parameter under one ID while questions/continue retain the effective revision', async t => {
  const { store, app } = await modelFixture(t, analysisReply), project = store.createProject('模型分析验收');
  let stableId: string | undefined;
  for (const [content, expectedRevision] of [['输入为 3.3 V', 1], ['为什么选择这个电压？', 1], ['继续', 1], ['输入改为 5 V', 2]] as const) {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { requestId: randomUUID(), content, baseRevision: store.project(project.id).revision } });
    assert.equal(response.statusCode, 202);
    const runId = response.json().runId;
    await waitFor(() => ['completed', 'failed'].includes(store.run(runId).status));
    assert.equal(store.run(runId).status, 'completed', store.run(runId).reason!);
    const ledger = store.requirements.ledger(project.id);
    assert.equal(ledger.revision, expectedRevision); assert.equal(ledger.items.length, 1);
    if (!stableId) stableId = ledger.items[0].id;
    assert.equal(ledger.items[0].id, stableId); assert.equal(ledger.baseline, null);
  }
  const ledger = store.requirements.ledger(project.id);
  assert.equal(ledger.items[0].value, 5); assert.equal(ledger.history.length, 2);
  assert.equal(ledger.inputs.filter(i => i.status === 'processed').length, 4);
  assert.equal(ledger.items[0].verification, 'unverified');
  assert.equal(store.detail(project.id).messages.length, 8);
});

test('a staged model requirement proposal is discarded if its final reply fails or the user cancels', async t => {
  let afterProposal = false, mode: 'fail' | 'cancel' = 'fail';
  const { store, app } = await modelFixture(t, async body => {
    const reply = analysisReply(body);
    if (body.messages.at(-1).role === 'tool' && JSON.parse(body.messages.at(-1).content).classification) {
      afterProposal = true;
      if (mode === 'fail') return { choices: [] };
      await new Promise(r => setTimeout(r, 250));
    }
    return reply;
  });
  const project = store.createProject('暂存提案');
  const first = store.submit(project.id, '输入为 3.3 V', 0);
  // Start through the existing resume route to cover recovery of a saved raw input as well.
  store.setState(first.id, 'blocked', '测试中断');
  await app.inject({ method: 'POST', url: `/api/runs/${first.id}/resume`, payload: {} });
  await waitFor(() => store.run(first.id).status === 'failed');
  assert.equal(afterProposal, true); assert.equal(store.project(project.id).revision, 0);
  assert.equal(store.requirements.ledger(project.id).items.length, 0);
  afterProposal = false; mode = 'cancel';
  const sent = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { content: '输入为 5 V', baseRevision: 0 } });
  await waitFor(() => afterProposal);
  await app.inject({ method: 'POST', url: `/api/runs/${sent.json().runId}/cancel`, payload: {} });
  await waitFor(() => store.run(sent.json().runId).status === 'cancelled');
  const ledger = store.requirements.ledger(project.id);
  assert.equal(ledger.revision, 0); assert.equal(ledger.items.length, 0); assert.equal(ledger.history.length, 0);
  assert.equal(ledger.inputs.filter(i => i.status === 'pending').length, 2);
  assert.equal(store.detail(project.id).messages.length, 2);
});

test('model proposals cannot attach an invented electrical number to an unrelated user quote', async t => {
  const { store, project } = await fixture(t), run = store.submit(project.id, '输入为 3.3 V', 0);
  store.setState(run.id, 'running');
  const input = store.requirements.ledger(project.id).inputs[0];
  const item = { ...definition(run.id, 48), originalText: input.content,
    source: { ...definition(run.id, 48).source, kind: 'user_message' as const, referenceId: input.id, quote: input.content } };
  assert.throws(() => store.requirements.applyAnalysis(project.id, run.id, { inputId: input.id, baseRevision: 0, classification: 'requirement_change', changes: [{ operation: 'upsert', item }] }), /参数值或完整型号/);
  assert.equal(store.requirements.ledger(project.id).items.length, 0);
  assert.equal(store.run(run.id).revision, 0);
});

test('numeric user requirements bind their unit to the quoted value, including explicit ranges', () => {
  const item = definition(randomUUID(), 3.3);
  const quoted = (quote: string, unit = 'V') => ({ ...item, unit, source: { ...item.source, quote } });
  assert.equal(requirementValueMatchesQuote(quoted('输入3.3 V，负载5 mA')), true);
  assert.equal(requirementValueMatchesQuote(quoted('输入3.3 mV，另一支路5 V')), false);
  assert.equal(requirementValueMatchesQuote(quoted('输入3.3 V，负载5 mA', 'A')), false);
  assert.equal(requirementValueMatchesQuote(quoted('输入3.3 V，器件编号33')), true);
  assert.equal(requirementValueMatchesQuote({ ...quoted('输入3.0–3.6 V'), value: { min: 3, max: 3.6 } }), true);
  assert.equal(requirementValueMatchesQuote({ ...quoted('温度-40至85℃', '°C'), value: { min: -40, max: 85 } }), true);
});

test('explicit Chinese counts preserve one LED and one button without inventing electrical values', () => {
  const item = { ...definition(randomUUID(), 1), category: 'other' as const, unit: '个', source: { ...definition(randomUUID()).source, quote: '一个 LED 和一个按键' } };
  assert.equal(requirementValueMatchesQuote(item), true);
  assert.equal(requirementValueMatchesQuote({ ...item, value: 2 }), false);
  assert.equal(requirementValueMatchesQuote({ ...item, value: 2, unit: '路', source: { ...item.source, quote: '两路接口' } }), true);
  assert.equal(requirementValueMatchesQuote({ ...item, value: 21, source: { ...item.source, quote: '二十一个 LED' } }), true);
  assert.equal(requirementValueMatchesQuote({ ...item, source: { ...item.source, quote: '二十一个 LED' } }), false);
  assert.equal(requirementValueMatchesQuote({ ...item, source: { ...item.source, quote: '一百个 LED' } }), false);
  assert.equal(requirementValueMatchesQuote({ ...item, unit: '颗' }), false);
  assert.equal(requirementValueMatchesQuote({ ...item, category: 'electrical', unit: 'V', source: { ...item.source, quote: '3.3 V 供电，一个 LED' } }), false);
});

test('the MCU request recovers field errors and completes analysis, research registration and a streamed final reply beyond four rounds', async t => {
  const content = '我想做一块 3.3 V 供电的 MCU 最小系统板，保留 SWD 调试接口、一个 LED 和一个按键。请先帮我整理需要明确的需求。';
  let rounds = 0, proposal: any;
  const { store } = await modelFixture(t, body => {
    rounds++;
    const last = body.messages.at(-1), feedback = last.role === 'tool' ? JSON.parse(last.content) : null;
    if (rounds === 1) return call('read_project', {});
    if (rounds === 2) {
      const input = feedback.requirements.pendingInput;
      proposal = { inputId: input.id, baseRevision: feedback.project.revision, classification: 'requirement_change', changes: [
        { operation: 'upsert', item: { ...definition(input.id), originalText: '3.3 V', source: { kind: 'user_message', referenceId: input.id, quote: '3.3 V' } } },
        ...[['design.scope', 'MCU 最小系统板', 'scope', 'MCU 最小系统板', null], ['debug.interface', 'SWD', 'interface', 'SWD 调试接口', null],
          ['led.count', 1, 'other', '一个 LED', '个'], ['button.count', 1, 'other', '一个按键', '个']].map(([key, value, category, quote, unit]) => ({
            operation: 'upsert', item: { ...definition(input.id, String(value), String(key)), category, value, unit, originalText: quote,
              source: { kind: 'user_message', referenceId: input.id, quote } },
          })),
      ] };
      const invalid = structuredClone(proposal); invalid.changes[0].itemId = null;
      return call('propose_requirements', invalid);
    }
    if (rounds === 3) {
      assert.equal(feedback.error, 'invalid_arguments'); assert.equal(feedback.issues[0].path, 'changes.0.itemId');
      const invalid = structuredClone(proposal); invalid.changes[0].item.originalText = '3.3V';
      return call('propose_requirements', invalid);
    }
    if (rounds === 4) {
      assert.equal(feedback.issues[0].path, 'changes.0.item.originalText');
      return call('propose_requirements', proposal);
    }
    if (rounds === 5) { assert.equal(feedback.accepted, true); return call('request_research', { revision: 1 }); }
    if (rounds === 6) {
      assert.equal(feedback.issues[0].path, 'revision');
      return call('request_research', { revision: 0 });
    }
    assert.equal(rounds, 7); assert.equal(body.tool_choice, 'none');
    return { choices: [{ message: { content: '已记录 3.3 V、SWD、一个 LED 和一个按键，将研究未明确指标的建议。' } }] };
  });
  const project = store.createProject('MCU 中文数量回归'), run = store.submit(project.id, content, 0);
  store.setState(run.id, 'running');
  const tools: string[] = [], issues: ConversationToolIssue[] = [];
  const answer = await converse({ settings: store.settings(), apiKey: 'test-analysis-key', runtime: store.requirements.context(run.id), onToolIssue: issue => issues.push(issue) },
    store.detail(project.id), name => tools.push(name), false, store.requirements.ledger(project.id));
  assert.equal(answer.researchRequested, true); assert.equal(rounds, 7);
  assert.deepEqual(tools, ['read_project', 'propose_requirements', 'request_research']); assert.equal(issues.length, 3);
  assert.equal(store.requirements.ledger(project.id).items.length, 0, 'proposal stays staged until completion');
  store.requirements.applyAnalysis(project.id, run.id, answer.analysis!);
  const ledger = store.requirements.ledger(project.id);
  assert.equal(ledger.revision, 1); assert.equal(ledger.items.length, 5);
  assert.equal(ledger.items.find(i => i.key === 'led.count')?.value, 1);
  assert.equal(ledger.items.find(i => i.key === 'button.count')?.value, 1);
  assert.ok(ledger.items.every(i => i.locked && i.verification === 'unverified'));
});

for (const mode of ['repeated_invalid', 'premature_final'] as const) test(`rejected proposals remain unapplied with safe diagnostics: ${mode}`, async t => {
  let rounds = 0;
  const { store, app } = await modelFixture(t, body => {
    rounds++;
    if (mode === 'premature_final' && rounds === 2) return { choices: [{ message: { content: '不能把校验失败当成已完成' } }] };
    const input = store.requirements.ledger(project.id).inputs[0];
    return call('propose_requirements', { inputId: input.id, baseRevision: 0, classification: 'requirement_change', changes: [{ operation: 'upsert', item: {
      ...definition(input.id), source: { kind: 'user_message', referenceId: input.id, quote: input.content }, originalText: input.content,
      'test-analysis-key': 'tool arguments must not be persisted',
    } }] });
  });
  const project = store.createProject('拒绝提案回归');
  const sent = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { baseRevision: 0, content: '输入为 3.3 V' } });
  const runId = sent.json().runId;
  await waitFor(() => store.run(runId).status === 'failed');
  assert.equal(rounds, mode === 'repeated_invalid' ? 3 : 2);
  const events = store.runEvents(runId), notices = events.filter(e => e.kind === 'notice' && e.payload.code === 'conversation_tool_rejected');
  assert.equal(notices.length, mode === 'repeated_invalid' ? 3 : 1);
  assert.equal(notices[0].payload.name, 'propose_requirements');
  assert.ok(!JSON.stringify(notices).includes('test-analysis-key'));
  assert.ok(!JSON.stringify(notices).includes('tool arguments must not be persisted'));
  assert.equal(store.requirements.ledger(project.id).inputs[0].status, 'pending');
  assert.equal(store.requirements.ledger(project.id).items.length, 0);
  assert.equal(store.detail(project.id).messages.length, 1);
  assert.ok(!store.run(runId).reason!.includes('缩小问题范围'));
});

test('an old pending input can be analyzed explicitly without rewriting its original message/run identity', async t => {
  const { store, app } = await modelFixture(t, analysisReply), project = store.createProject('重新分析');
  const original = store.submit(project.id, '输入为 3.3 V', 0); store.setState(original.id, 'failed', '测试中的原模型中断');
  const input = store.requirements.ledger(project.id).inputs[0];
  const payload = { requestId: randomUUID(), baseRevision: 0, inputId: input.id };
  const first = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/requirements/analyze`, payload });
  assert.equal(first.statusCode, 202); const runId = first.json().runId;
  await waitFor(() => ['completed', 'failed'].includes(store.run(runId).status));
  assert.equal(store.run(runId).status, 'completed', store.run(runId).reason!);
  const ledger = store.requirements.ledger(project.id);
  assert.equal(ledger.revision, 1); assert.equal(ledger.inputs[0].runId, original.id);
  assert.equal(ledger.inputs[0].status, 'processed'); assert.equal(ledger.history[0].inputId, input.id);
  const replay = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/requirements/analyze`, payload });
  assert.equal(replay.json().runId, runId);
  assert.equal(store.detail(project.id).messages.filter(m => m.role === 'user').length, 1);
});
