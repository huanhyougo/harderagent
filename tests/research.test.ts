import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createApp } from '../apps/server/src/app.ts';
import { randomUUID } from 'node:crypto';
import { ResearchPlanSchema, type Evidence } from '@harderagent/contracts';
import { assertPublicUrl, isPrivateAddress } from '../apps/server/src/sources.ts';
import { samplePlan, testParts, modelReply, call } from './research-fixtures.ts';

async function setup(t: TestContext, handler: (body: any) => unknown = modelReply, key = 'test-only-key', readSource?: (url: string, signal?: AbortSignal) => Promise<Evidence>) {
  let inFlight = 0, maxInFlight = 0;
  const requests: any[] = [];
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push(body); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 30));
    const payload = await handler(body); inFlight--;
    if (!res.destroyed) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); }
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const port = (model.address() as { port: number }).port;
  const dataDir = await mkdtemp(join(tmpdir(), 'harderagent-research-'));
  const options = { dataDir, apiKey: key, settings: { modelBaseUrl: `http://127.0.0.1:${port}/v1`, modelName: 'test-research', cliPath: '' }, partsProvider: testParts, researchSource: 'test' as const, modelTimeoutMs: 3000, readSource };
  const context = await createApp(options);
  const cleanupApps = [context.app];
  t.after(async () => { for (const app of [...cleanupApps].reverse()) await app.close(); model.closeAllConnections(); await new Promise<void>(r => model.close(() => r())); await rm(dataDir, { recursive: true, force: true }); });
  const project = context.store.createProject('子代理验证');
  const requirement = context.store.submit(project.id, '用户指定 STM32G474RET6，3.3 V，I²C 温度采集，UART 输出。', 0);
  context.store.setState(requirement.id, 'cancelled');
  return { ...context, project, requests, options, cleanupApps, max: () => maxInFlight };
}
async function wait(fn: () => boolean) {
  const deadline = Date.now() + 7000;
  while (!fn()) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 10)); }
}

test('real independent model conversations distribute five tasks with global concurrency <=3 and persist proposals', async t => {
  const { research, store, project, max, requests } = await setup(t);
  const state = research.start(project.id, 1);
  await wait(() => ['completed', 'failed'].includes(store.run(state.runId).status));
  const final = research.state(project.id)!;
  assert.equal(final.tasks.length, 5); assert.equal(final.tasks.filter(t => t.proposal).length, 5);
  assert.ok(max() <= 3 && max() >= 2, `concurrency=${max()}`);
  const inputs = requests.filter(r => r.tools.some((t: any) => t.function.name === 'parts_search')).map(r => JSON.parse(r.messages[1].content));
  assert.equal(new Set(inputs.map(i => i.taskId)).size, 5);
  assert.ok(final.tasks.every(t => t.rounds === 2)); assert.ok(final.tasks.every(t => !t.proposal!.confirmed));
  assert.ok(final.candidates.every(c => c.library.mapping === 'unverified' && c.price == null && c.stock == null));
  assert.equal(store.research(project.id)!.batchId, final.batchId);
});

test('one failed module preserves other proposals; research tools do not include host writes or decisions', async t => {
  const handler = (body: any) => {
    const input = body.messages[1]?.content;
    if (body.tools.some((t: any) => t.function.name === 'parts_search')) {
      assert.ok(body.tools.every((t: any) => !/drawing|execute_shell|confirm|decision/.test(t.function.name)));
      if (JSON.parse(input).module.key === 'uart') return { choices: [{ message: { content: 'no proposal' } }] };
    }
    return modelReply(body);
  };
  const { research, store, project } = await setup(t, handler);
  const state = research.start(project.id, 1, samplePlan);
  await wait(() => store.run(state.runId).status === 'completed');
  const final = research.state(project.id)!;
  assert.equal(final.tasks.filter(t => t.proposal).length, 4);
  assert.equal(final.tasks.find(t => t.module.key === 'uart')!.status, 'failed');
  assert.throws(() => research.confirm(project.id, { batchId: final.batchId, revision: 1, choices: [], answers: [] }), /全部模块/);
});

test('forged candidates and unauthorized tools are refused; loops stop at persisted 12-round budget', async t => {
  let denied = 0, forged = 0;
  const handler = (body: any) => {
    const input = JSON.parse(body.messages[1].content);
    const last = body.messages.at(-1);
    if (last.role !== 'tool') return call('drawing.execute', {});
    const result = JSON.parse(last.content);
    if (result.error === 'tool_not_allowed') { denied++; return call('proposal_submit', { taskId: input.taskId, revision: 1, summary: 'forged', candidateIds: ['invented:C123'], recommendedId: 'invented:C123', reasons: [], risks: [], pending: [], citations: [], electrical: { supplyMin: null, supplyMax: null, logicVoltage: null, demandMa: null, capacityMa: null } }); }
    forged++; return call('drawing.execute', {});
  };
  const { research, store, project } = await setup(t, handler);
  const plan = { ...samplePlan, modules: [{ ...samplePlan.modules[0], dependencies: [] }], interfaces: [], questions: [] };
  const state = research.start(project.id, 1, plan);
  await wait(() => store.run(state.runId).status === 'failed');
  const task = research.state(project.id)!.tasks[0];
  assert.equal(task.rounds, 12); assert.equal(task.proposal, null); assert.ok(denied > 0 && forged > 0);
});

test('old decisions are rejected, locked MPN cannot be replaced; confirmation does not imply drawing readiness', async t => {
  const { app, research, store, project } = await setup(t);
  const state = research.start(project.id, 1, samplePlan);
  await wait(() => store.run(state.runId).status === 'completed');
  let final = research.state(project.id)!;
  const mcu = final.tasks.find(t => t.module.key === 'mcu')!;
  const alternative = final.candidates.find(c => c.mpn === 'STM32G474RBT6')!;
  assert.throws(() => research.select(project.id, { batchId: final.batchId, revision: 1, taskId: mcu.id, proposalId: mcu.proposal!.id, candidateId: alternative.id }), /锁定型号/);
  for (const task of final.tasks) research.select(project.id, { batchId: final.batchId, revision: 1, taskId: task.id, proposalId: task.proposal!.id, candidateId: task.proposal!.candidateIds[0] });
  final = research.state(project.id)!;
  const confirmation = { batchId: final.batchId, revision: 1, choices: final.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.selectedId! })), answers: [{ question: samplePlan.questions[0].question, answer: '用户测试答案：5 V输入，0–50℃' }] };
  assert.equal((await app.inject({ method: 'POST', url: `/api/projects/${project.id}/decisions`, payload: confirmation })).statusCode, 200);
  assert.ok(research.state(project.id)!.tasks.every(t => t.proposal?.confirmed));
  assert.ok(research.state(project.id)!.candidates.every(c => c.library.mapping === 'unverified'));
  store.submit(project.id, '供电改为不同范围', 1);
  assert.equal(research.state(project.id)!.stale, true);
  assert.equal((await app.inject({ method: 'POST', url: `/api/projects/${project.id}/decisions`, payload: confirmation })).statusCode, 409);
});

test('a revision changed during research rejects late proposals without replacing current requirements', async t => {
  const { research, store, project } = await setup(t);
  const state = research.start(project.id, 1, samplePlan);
  await wait(() => research.state(project.id)!.tasks.some(t => t.status === 'running'));
  store.db.prepare('UPDATE projects SET revision=2, requirement=? WHERE id=?').run('新用户需求', project.id);
  await wait(() => store.run(state.runId).status === 'failed');
  assert.equal(research.state(project.id)!.tasks.filter(t => t.proposal).length, 0);
  assert.equal(store.project(project.id).requirement, '新用户需求');
});

test('cross-module voltage conflicts, dependency cycles and missing model configuration stay explicit', async t => {
  assert.equal(ResearchPlanSchema.safeParse({ ...samplePlan, modules: [{ ...samplePlan.modules[0], dependencies: ['mcu'] }], interfaces: [] }).success, false);
  const handler = (body: any) => {
    const reply = modelReply(body);
    const call = reply.choices[0].message.tool_calls[0];
    if (call.function.name === 'proposal_submit') {
      const args = JSON.parse(call.function.arguments);
      if (JSON.parse(body.messages[1].content).module.key === 'sensor') args.electrical.supplyMin = 5;
      call.function.arguments = JSON.stringify(args);
    }
    return reply;
  };
  const { research, store, project } = await setup(t, handler);
  const state = research.start(project.id, 1, samplePlan);
  await wait(() => store.run(state.runId).status === 'completed');
  assert.ok(research.state(project.id)!.tasks.find(t => t.module.key === 'sensor')!.proposal!.conflicts.length > 0);
  const missing = await setup(t, modelReply, '');
  const blocked = missing.research.start(missing.project.id, 1, samplePlan);
  await wait(() => missing.store.run(blocked.runId).status === 'blocked');
  assert.ok(missing.research.state(missing.project.id)!.tasks.every(t => t.status === 'blocked' && !t.proposal));
  await assert.rejects(assertPublicUrl('http://127.0.0.1/private'), /本机/);
  await assert.rejects(assertPublicUrl('https://user:password@example.com/'), /公共/);
  assert.equal(isPrivateAddress('222.73.0.1'), false);
  assert.equal(isPrivateAddress('224.0.0.1'), true);
  assert.equal(isPrivateAddress('10.0.0.1'), true);
  assert.equal(isPrivateAddress('fe80::1'), true);
});

test('datasheet citations require this task\'s extracted page, quote and literal value', async t => {
  const evidence: Evidence = { id: randomUUID(), url: 'https://example.com/fixture.pdf', title: 'Test fixture', sha256: 'fixture-only', fetchedAt: new Date().toISOString(), kind: 'pdf', pages: [{ page: 3, text: 'STM32G474RET6 operating voltage: 1.7–3.6 V. Fixture only, not manufacturer data.' }] };
  let attempts = 0;
  const handler = (body: any) => {
    const last = body.messages.at(-1);
    if (last.role !== 'tool') return modelReply(body);
    const result = JSON.parse(last.content);
    if (Array.isArray(result)) return call('datasheets_read', { url: evidence.url });
    const proposal = JSON.parse(modelReply(body).choices[0].message.tool_calls[0].function.arguments);
    attempts++;
    proposal.citations = [{ candidateId: proposal.candidateIds[0], name: 'Operating voltage', value: attempts === 2 ? '5 V' : '1.7–3.6 V', evidenceId: evidence.id, page: attempts === 1 ? 1 : 3, quote: evidence.pages[0].text }];
    return call('proposal_submit', proposal);
  };
  const { research, store, project, requests } = await setup(t, handler, 'test-only-key', async () => evidence);
  const plan = { ...samplePlan, modules: [{ ...samplePlan.modules[0], dependencies: [] }], interfaces: [], questions: [] };
  const state = research.start(project.id, 1, plan);
  await wait(() => store.run(state.runId).status === 'completed');
  const final = research.state(project.id)!;
  assert.equal(attempts, 3);
  assert.equal(final.tasks[0].proposal!.citations[0].page, 3);
  assert.equal(final.tasks[0].proposal!.citations[0].value, '1.7–3.6 V');
  assert.equal(final.evidence[0].sha256, 'fixture-only');
  const errors = requests.flatMap(r => r.messages.filter((m: any) => m.role === 'tool').map((m: any) => JSON.parse(m.content))).filter(r => r.error);
  assert.ok(errors.some(r => /页号/.test(r.reason)));
  assert.ok(errors.some(r => /参数值/.test(r.reason)));
});

test('immediate cancellation cannot become blocked and active cancellation stops queued module calls', async t => {
  const missing = await setup(t, modelReply, '');
  const queued = missing.research.start(missing.project.id, 1, samplePlan);
  missing.research.cancel(queued.runId);
  await wait(() => !missing.research.busy);
  assert.equal(missing.store.run(queued.runId).status, 'cancelled');
  assert.ok(missing.research.state(missing.project.id)!.tasks.every(t => t.status === 'cancelled'));
  assert.equal(missing.requests.length, 0);

  const context = await setup(t, async body => { await new Promise(r => setTimeout(r, 80)); return modelReply(body); });
  const state = context.research.start(context.project.id, 1, samplePlan);
  await wait(() => context.requests.length === 3);
  assert.throws(() => context.research.confirm(context.project.id, { batchId: state.batchId, revision: 1, choices: [], answers: [] }), /研究停止/);
  const response = await context.app.inject({ method: 'POST', url: `/api/runs/${state.runId}/cancel`, payload: {} });
  assert.equal(response.statusCode, 200);
  await wait(() => !context.research.busy);
  assert.equal(context.store.run(state.runId).status, 'cancelled');
  const final = context.research.state(context.project.id)!;
  assert.ok(final.tasks.every(t => t.status === 'cancelled' && !t.proposal));
  assert.ok(final.tasks.filter(t => t.rounds === 0).length >= 2);
  assert.equal(context.requests.length, 3);
});

test('restart preserves completed proposals and consumes remaining rounds instead of resetting budget', async t => {
  const handler = (body: any) => {
    const input = JSON.parse(body.messages[1].content);
    return input.module.key === 'sensor' ? call('parts_search', { query: 'TMP117' }) : modelReply(body);
  };
  const context = await setup(t, handler);
  const plan = { ...samplePlan, modules: samplePlan.modules.slice(0, 2).map(m => ({ ...m, dependencies: [] })), interfaces: [], questions: [] };
  const state = context.research.start(context.project.id, 1, plan);
  await wait(() => !!context.research.state(context.project.id)!.tasks[0].proposal && context.research.state(context.project.id)!.tasks[1].rounds >= 4);
  await context.app.close();
  const reopened = await createApp(context.options);
  context.cleanupApps.push(reopened.app);
  const persisted = reopened.research.state(context.project.id)!;
  const before = persisted.tasks[1].rounds;
  assert.equal(reopened.store.run(state.runId).status, 'blocked');
  assert.equal(persisted.tasks[1].status, 'blocked');
  assert.ok(before >= 4 && before < 12);
  assert.ok(persisted.tasks[0].proposal);
  assert.equal(reopened.research.busy, false);
  reopened.research.resume(state.runId);
  await wait(() => !reopened.research.busy);
  const final = reopened.research.state(context.project.id)!;
  assert.equal(final.tasks[0].proposal!.id, persisted.tasks[0].proposal!.id);
  assert.equal(final.tasks[1].rounds, 12);
  assert.equal(final.tasks[1].status, 'failed');
  const resumedRequests = context.requests.filter(r => JSON.parse(r.messages[1].content).remainingRounds === 12 - before);
  assert.equal(resumedRequests.length, 12 - before);
});

test('known downstream power demand exceeding source capacity prevents consolidated confirmation', async t => {
  const handler = (body: any) => {
    const reply = modelReply(body), call = reply.choices[0].message.tool_calls[0];
    if (call.function.name === 'proposal_submit') {
      const args = JSON.parse(call.function.arguments), key = JSON.parse(body.messages[1].content).module.key;
      if (key === 'power') args.electrical.capacityMa = 100;
      if (['mcu', 'sensor'].includes(key)) args.electrical.demandMa = 60;
      call.function.arguments = JSON.stringify(args);
    }
    return reply;
  };
  const { research, store, project } = await setup(t, handler);
  const state = research.start(project.id, 1, samplePlan);
  await wait(() => store.run(state.runId).status === 'completed');
  const final = research.state(project.id)!;
  assert.ok(final.tasks.find(t => t.module.key === 'power')!.proposal!.conflicts.some(c => c.includes('120 mA') && c.includes('100 mA')));
  for (const task of final.tasks) research.select(project.id, { batchId: final.batchId, revision: 1, taskId: task.id, proposalId: task.proposal!.id, candidateId: task.proposal!.candidateIds[0] });
  assert.throws(() => research.confirm(project.id, { batchId: final.batchId, revision: 1, choices: final.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.candidateIds[0] })), answers: [{ question: samplePlan.questions[0].question, answer: 'Fixture only' }] }), /冲突/);
});
