import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../apps/server/src/app.ts';
import { samplePlan, sampleAnswers, testParts, modelReply } from './research-fixtures.ts';
import { setRequirement } from './requirement-fixtures.ts';
import { sendModel } from './model-stream-fixtures.ts';
import { drawingPreflight } from '../apps/server/src/preflight.ts';
import { hasFieldEvidence, revalidateSelection, validateAnswers } from '../apps/server/src/selection.ts';

async function until(fn: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!fn()) { if (Date.now() > deadline) throw new Error('workflow timed out'); await new Promise(r => setTimeout(r, 10)); }
}
async function fixture(t: TestContext, handler: (body: any) => unknown = modelReply) {
  const requests: any[] = [];
  const upstream = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push(body);
    await new Promise(r => setTimeout(r, 15));
    assert.equal(body.stream, true);
    const reply = handler(body); if (!res.destroyed) sendModel(res, reply);
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const dataDir = await mkdtemp(join(tmpdir(), 'harderagent-design-workflow-'));
  const context = await createApp({ dataDir, apiKey: 'test-design-workflow-key', settings: { modelBaseUrl: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, modelName: 'test-design-model', cliPath: '' }, partsProvider: testParts, researchSource: 'test', modelTimeoutMs: 3000,
    edaProbe: async cliPath => ({ cliPath, installed: false, status: 'missing', version: null, minimumVersion: '4.1.60', reason: '测试替身：无宿主写入能力', checkedAt: new Date().toISOString() }) });
  t.after(async () => { await context.app.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); await rm(dataDir, { recursive: true, force: true }); });
  const project = context.store.createProject('完整设计流程测试替身');
  setRequirement(context.store, project.id, '用户指定 STM32G474RET6，3.3 V，I²C 温度采集与 UART。');
  async function research() { const state = context.research.start(project.id, 1, samplePlan); await until(() => !context.research.busy); return context.research.state(project.id)!; }
  function selectAll() {
    let state = context.research.state(project.id)!;
    for (const task of state.tasks) context.research.select(project.id, { batchId: state.batchId, revision: state.revision, taskId: task.id, proposalId: task.proposal!.id, candidateId: task.proposal!.recommendedId! });
    state = context.research.state(project.id)!;
    return { requestId: randomUUID(), batchId: state.batchId, revision: state.revision,
      choices: state.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.selectedId! })),
      answers: state.plan!.questions.map(q => ({ questionId: q.id, question: q.question, answer: sampleAnswers.find(a => a.question === q.question)!.answer })) };
  }
  return { ...context, project, requests, runResearch: research, selectAll };
}

test('dependent modules receive completed upstream proposals and the frozen rule snapshot; continue preserves finished results', async t => {
  const c = await fixture(t);
  c.store.requirements.saveSettings({ requestId: randomUUID(), baseRevision: 0, constraints: [{ id: randomUUID(), text: '优先 0603', enabled: true, strength: 'preference' }] });
  c.store.requirements.applyConstraints(c.project.id, { requestId: randomUUID(), baseRevision: 1, settingsRevision: 1 });
  const initial = c.research.start(c.project.id, 2, samplePlan);
  c.store.requirements.saveSettings({ requestId: randomUUID(), baseRevision: 1, constraints: [{ id: randomUUID(), text: '优先 0805', enabled: true, strength: 'preference' }] });
  await until(() => !c.research.busy);
  const state = c.research.state(c.project.id)!;
  assert.equal(state.tasks.filter(t => t.proposal).length, 5);
  const moduleCalls = c.requests.filter(r => r.tools.some((t: any) => t.function.name === 'parts_search'));
  assert.ok(moduleCalls.every(r => r.messages[0].content.includes('0603') && !r.messages[0].content.includes('0805')));
  for (const call of moduleCalls) {
    const input = JSON.parse(call.messages[1].content);
    assert.deepEqual(input.upstream.map((p: any) => p.moduleKey).sort(), input.module.dependencies.slice().sort());
    assert.ok(input.upstream.every((p: any) => p.revision === 2 && p.proposal));
  }
  const beforeCount = c.requests.length, requestId = randomUUID();
  for (let i = 0; i < 2; i++) assert.equal((await c.app.inject({ method: 'POST', url: `/api/projects/${c.project.id}/messages`, payload: { content: '继续', baseRevision: 2, requestId } })).statusCode, 202);
  assert.equal(c.research.state(c.project.id)!.batchId, initial.batchId); assert.equal(c.requests.length, beforeCount);
  assert.equal(c.store.detail(c.project.id).messages.filter(m => m.role === 'user').length, 1);
  assert.equal(c.store.requirements.context(initial.runId).constraintSnapshot.constraints[0].text, '优先 0603');
});

test('a failed upstream blocks its dependents; continuing retries remaining work without losing a completed independent module', async t => {
  let failPower = true;
  const c = await fixture(t, body => {
    if (body.tools.some((t: any) => t.function.name === 'parts_search') && JSON.parse(body.messages[1].content).module.key === 'power' && failPower) return { choices: [{ message: { content: '测试中断' } }] };
    return modelReply(body);
  });
  let state = await c.runResearch();
  assert.equal(state.tasks.find(t => t.module.key === 'power')!.status, 'failed');
  assert.ok(state.tasks.filter(t => ['mcu', 'sensor', 'uart'].includes(t.module.key)).every(t => t.status === 'blocked' && t.rounds === 0));
  const kept = state.tasks.find(t => t.module.key === 'connector')!.proposal!.id;
  failPower = false;
  const response = await c.app.inject({ method: 'POST', url: `/api/projects/${c.project.id}/messages`, payload: { content: '继续', baseRevision: 1, requestId: randomUUID() } });
  assert.equal(response.statusCode, 202); await until(() => !c.research.busy);
  state = c.research.state(c.project.id)!;
  assert.equal(state.tasks.filter(t => t.proposal).length, 5);
  assert.equal(state.tasks.find(t => t.module.key === 'connector')!.proposal!.id, kept);
  assert.equal(state.tasks.find(t => t.module.key === 'power')!.rounds, 3);
});

test('selection, baseline, receipt and event commit atomically; stable question IDs survive wording changes', async t => {
  const c = await fixture(t); await c.runResearch(); const input = c.selectAll();
  const before = c.research.state(c.project.id)!, count = c.store.runEvents(before.runId).length;
  c.store.db.exec("CREATE TRIGGER fail_baseline BEFORE INSERT ON requirement_baselines BEGIN SELECT RAISE(ABORT, 'injected baseline failure'); END;");
  assert.throws(() => c.research.confirm(c.project.id, input), /injected baseline failure/);
  assert.equal(c.store.requirements.ledger(c.project.id).baseline, null);
  assert.ok(c.research.state(c.project.id)!.tasks.every(t => !t.proposal?.confirmed));
  assert.equal(c.store.runEvents(before.runId).length, count);
  c.store.db.exec('DROP TRIGGER fail_baseline');
  const changed = c.research.state(c.project.id)!; changed.plan!.questions[0].question = '输入电压现在是多少？'; c.store.saveResearch(changed);
  assert.equal(validateAnswers(changed, input.answers).length, 1);
  const result = c.research.confirm(c.project.id, input);
  assert.deepEqual(c.research.confirm(c.project.id, input), result);
  const ledger = c.store.requirements.ledger(c.project.id), report = drawingPreflight(c.store, c.project.id);
  assert.ok(ledger.baseline); assert.equal(ledger.snapshot.questions[0].answer, '5 V');
  assert.equal(report.requirementsConfirmed, true); assert.equal(report.selectionConfirmed, true); assert.equal(report.drawingReady, false);
  assert.ok(report.checks.some(c => c.id === 'mapping' && c.status === 'unverified'));
  assert.throws(() => c.research.confirm(c.project.id, { ...input, answers: input.answers.map(a => ({ ...a, answer: '12 V' })) }), /请求 ID/);
  assert.equal(c.store.runEvents(before.runId).length, count + 1);
});

test('digital signals use logic thresholds; unknown supply load and unbound electrical values remain unverified', async t => {
  const c = await fixture(t); const state = await c.runResearch();
  state.plan!.interfaces = [{ from: 'mcu', to: 'uart', label: 'UART TX', type: 'digital', source: 'proposed', voltage: 3.3 }];
  const tx = state.tasks.find(t => t.module.key === 'mcu')!.proposal!, rx = state.tasks.find(t => t.module.key === 'uart')!.proposal!;
  const txProfile = tx.candidateElectrical.find(p => p.candidateId === tx.recommendedId)!, rxProfile = rx.candidateElectrical.find(p => p.candidateId === rx.recommendedId)!;
  Object.assign(rxProfile.electrical, { supplyMin: 4.5, supplyMax: 5.5, inputHighMin: 2, inputLowMax: .8, referenceDomain: 'GND' });
  Object.assign(txProfile.electrical, { outputHighMin: 2.9, outputLowMax: .4, referenceDomain: 'GND' });
  revalidateSelection(state);
  assert.equal(rx.conflicts.length, 0);
  txProfile.electrical.outputHighMin = 1.5; revalidateSelection(state);
  assert.ok(rx.conflicts.some(s => s.includes('数字逻辑阈值不兼容')));
  state.plan!.interfaces = structuredClone(samplePlan.interfaces); revalidateSelection(state);
  assert.ok(state.tasks.find(t => t.module.key === 'power')!.proposal!.unverified!.some(s => s.includes('未知负载')));
  assert.ok(rx.unverified!.some(s => s.includes('逐字段')));
});

test('field evidence binds the actual candidate, extracted task/page/quote and value/unit', async t => {
  const c = await fixture(t), state = await c.runResearch(), task = state.tasks.find(t => t.module.key === 'mcu')!, proposal = task.proposal!;
  const candidate = state.candidates.find(c => c.id === proposal.recommendedId)!, profile = proposal.candidateElectrical.find(p => p.candidateId === candidate.id)!;
  const quote = `${candidate.mpn} supply maximum: 3.6 V`;
  const evidenceId = randomUUID();
  state.evidence.push({ id: evidenceId, taskId: task.id, kind: 'html', url: 'https://example.com/test', title: 'test source', sha256: 'test-only', fetchedAt: new Date().toISOString(), pages: [{ page: 1, text: quote }] });
  proposal.citations = [{ candidateId: candidate.id, name: 'supplyMax', value: '3.6 V', evidenceId, page: 1, quote }];
  profile.fieldEvidence = [{ field: 'supplyMax', source: 'datasheet', citationIndex: 0 }];
  assert.equal(hasFieldEvidence(state, proposal, candidate.id, 'supplyMax'), true);
  profile.electrical.supplyMax = 5; assert.equal(hasFieldEvidence(state, proposal, candidate.id, 'supplyMax'), false);
  profile.electrical.supplyMax = 3.6; state.evidence[0].taskId = randomUUID();
  assert.equal(hasFieldEvidence(state, proposal, candidate.id, 'supplyMax'), false);
});

test('rule apply respects running/revision boundaries, stable rule IDs and historical withdrawal', async t => {
  const c = await fixture(t), ruleId = randomUUID();
  c.store.requirements.saveSettings({ requestId: randomUUID(), baseRevision: 0, constraints: [{ id: ruleId, text: '板宽不得超过 30 mm', enabled: true, strength: 'required' }] });
  const run = c.store.submit(c.project.id, '解释一下', 1);
  const payload = { requestId: randomUUID(), baseRevision: 1, settingsRevision: 1 };
  assert.throws(() => c.store.requirements.applyConstraints(c.project.id, payload), /运行中/);
  c.store.setState(run.id, 'cancelled');
  const first = c.store.requirements.applyConstraints(c.project.id, payload), rule = first.items.find(i => i.source.kind === 'user_rule')!;
  assert.deepEqual(c.store.requirements.applyConstraints(c.project.id, payload), first);
  c.store.requirements.saveSettings({ requestId: randomUUID(), baseRevision: 1, constraints: [{ id: ruleId, text: '板宽不得超过 25 mm', enabled: false, strength: 'required' }] });
  const second = c.store.requirements.applyConstraints(c.project.id, { requestId: randomUUID(), baseRevision: 2, settingsRevision: 2 });
  assert.equal(second.items.find(i => i.id === rule.id)!.removedRevision, 3);
  c.store.requirements.saveSettings({ requestId: randomUUID(), baseRevision: 2, constraints: [{ id: ruleId, text: '板宽不得超过 25 mm', enabled: true, strength: 'required' }] });
  const third = c.store.requirements.applyConstraints(c.project.id, { requestId: randomUUID(), baseRevision: 3, settingsRevision: 3 });
  assert.equal(third.items.find(i => i.id === rule.id)!.value, '板宽不得超过 25 mm');
  assert.equal(third.items.find(i => i.id === rule.id)!.removedRevision, null);
  assert.equal(third.history.filter(h => h.itemId === rule.id).length, 3);
});

test('design JSON and Markdown share one snapshot and retain real blockers without internal prompts', async t => {
  const c = await fixture(t); await c.runResearch(); c.research.confirm(c.project.id, c.selectAll());
  const response = await c.app.inject({ method: 'POST', url: `/api/projects/${c.project.id}/design-exports`, payload: {} });
  assert.equal(response.statusCode, 201);
  const { artifacts, exportSnapshotId } = response.json(); assert.equal(artifacts.length, 2);
  const json = (await c.app.inject(`/api/projects/${c.project.id}/artifacts/${artifacts[0].id}`)).json();
  const markdown = (await c.app.inject(`/api/projects/${c.project.id}/artifacts/${artifacts[1].id}`)).body;
  assert.equal(json.exportSnapshotId, exportSnapshotId); assert.ok(markdown.includes(exportSnapshotId));
  assert.equal(json.preflight.requirementsConfirmed, true); assert.equal(json.preflight.drawingReady, false);
  assert.ok(markdown.includes('绘图条件满足：否')); assert.ok(!JSON.stringify(json).includes('propose_requirements'));
  assert.ok(!JSON.stringify(json).includes('test-design-workflow-key'));
});

test('a failed paired export registers neither artifact when the second metadata insert fails', async t => {
  const c = await fixture(t);
  c.store.db.exec("CREATE TRIGGER reject_markdown BEFORE INSERT ON artifacts WHEN NEW.kind='design-markdown' BEGIN SELECT RAISE(ABORT, 'fixture export failure'); END");
  const response = await c.app.inject({ method: 'POST', url: `/api/projects/${c.project.id}/design-exports`, payload: {} });
  assert.equal(response.statusCode, 500);
  assert.equal(c.store.detail(c.project.id).artifacts.length, 0);
});
