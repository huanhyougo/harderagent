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
import { samplePlan, sampleAnswers, testParts, modelReply, call } from './research-fixtures.ts';
import { setRequirement } from './requirement-fixtures.ts';
import { sendModel } from './model-stream-fixtures.ts';

async function setup(t: TestContext, handler: (body: any) => unknown = modelReply, key = 'test-only-key', readSource?: (url: string, signal?: AbortSignal) => Promise<Evidence>) {
  let inFlight = 0, maxInFlight = 0;
  const requests: any[] = [];
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push(body); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 30));
    const payload = await handler(body); inFlight--;
    assert.equal(body.stream, true);
    if (!res.destroyed) sendModel(res, payload);
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const port = (model.address() as { port: number }).port;
  const dataDir = await mkdtemp(join(tmpdir(), 'harderagent-research-'));
  const options = { dataDir, apiKey: key, settings: { modelBaseUrl: `http://127.0.0.1:${port}/v1`, modelName: 'test-research', cliPath: '' }, partsProvider: testParts, researchSource: 'test' as const, modelTimeoutMs: 3000, readSource };
  const context = await createApp(options);
  const cleanupApps = [context.app];
  t.after(async () => { for (const app of [...cleanupApps].reverse()) await app.close(); model.closeAllConnections(); await new Promise<void>(r => model.close(() => r())); await rm(dataDir, { recursive: true, force: true }); });
  const project = context.store.createProject('子代理验证');
  setRequirement(context.store, project.id, '用户指定 STM32G474RET6，3.3 V，I²C 温度采集，UART 输出。');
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
  const confirmation = { batchId: final.batchId, revision: 1, choices: final.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.selectedId! })), answers: sampleAnswers };
  assert.equal((await app.inject({ method: 'POST', url: `/api/projects/${project.id}/decisions`, payload: confirmation })).statusCode, 200);
  assert.ok(research.state(project.id)!.tasks.every(t => t.proposal?.confirmed));
  assert.ok(research.state(project.id)!.candidates.every(c => c.library.mapping === 'unverified'));
  setRequirement(store, project.id, '供电改为不同范围');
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
      if (JSON.parse(body.messages[1].content).module.key === 'sensor') for (const profile of args.candidateElectrical) profile.electrical.supplyMin = 5;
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
  await wait(() => context.requests.length === 2);
  assert.throws(() => context.research.confirm(context.project.id, { batchId: state.batchId, revision: 1, choices: [], answers: [] }), /研究停止/);
  const response = await context.app.inject({ method: 'POST', url: `/api/runs/${state.runId}/cancel`, payload: {} });
  assert.equal(response.statusCode, 200);
  await wait(() => !context.research.busy);
  assert.equal(context.store.run(state.runId).status, 'cancelled');
  const final = context.research.state(context.project.id)!;
  assert.ok(final.tasks.every(t => t.status === 'cancelled' && !t.proposal));
  assert.ok(final.tasks.filter(t => t.rounds === 0).length >= 2);
  assert.equal(context.requests.length, 2);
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
      for (const profile of args.candidateElectrical) {
        if (key === 'power') profile.electrical.capacityMa = 100;
        if (['mcu', 'sensor'].includes(key)) profile.electrical.demandMa = 60;
      }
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
  assert.throws(() => research.confirm(project.id, { batchId: final.batchId, revision: 1, choices: final.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.candidateIds[0] })), answers: sampleAnswers }), /冲突/);
});

test('alternative candidate and 12 V answer are revalidated instead of using recommended 1.7–3.6 V limits', async t => {
  const { app, research, store, project } = await setup(t);
  const plan = structuredClone(samplePlan);
  plan.interfaces = plan.interfaces.filter(e => e.to !== 'sensor'); // Isolate candidate input from the 3.3 V bus.
  plan.questions.push({ question: '传感器供电是多少？', recommendation: '按候选输入范围确定。', basis: '测试替身范围，非实际电路证据。', validation: { kind: 'supply_voltage', moduleKey: 'sensor' } });
  const batch = research.start(project.id, 1, plan);
  await wait(() => !research.busy);
  for (const task of research.state(project.id)!.tasks) research.select(project.id, { batchId: batch.batchId, revision: 1, taskId: task.id, proposalId: task.proposal!.id, candidateId: task.proposal!.recommendedId! });
  const state = research.state(project.id)!;
  const sensor = state.tasks.find(t => t.module.key === 'sensor')!;
  const choices = () => research.state(project.id)!.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.selectedId! }));
  const confirm = (value: string) => app.inject({ method: 'POST', url: `/api/projects/${project.id}/decisions`, payload: { batchId: state.batchId, revision: 1, choices: choices(), answers: [...sampleAnswers, { question: plan.questions.at(-1)!.question, answer: value }] } });
  assert.equal((await confirm('3.3 V')).statusCode, 200);
  const alternative = state.candidates.find(c => c.mpn === 'TMP112')!;
  const selected = research.select(project.id, { batchId: state.batchId, revision: 1, taskId: sensor.id, proposalId: sensor.proposal!.id, candidateId: alternative.id });
  assert.equal(selected.tasks.find(t => t.id === sensor.id)!.proposal!.electrical.supplyMin, 5);
  assert.equal(selected.decisions.length, 0);
  assert.ok(selected.tasks.every(t => !t.proposal!.confirmed));
  const bad = await confirm('12 V');
  assert.equal(bad.statusCode, 409);
  assert.match(bad.json().error.message, /12 V.*5–5.5 V/);
  const rejected = research.state(project.id)!;
  assert.equal(rejected.decisions.length, 0);
  assert.ok(rejected.tasks.every(t => !t.proposal!.confirmed));
  assert.ok(rejected.tasks.find(t => t.id === sensor.id)!.proposal!.conflicts.some(c => c.includes('12 V')));
  assert.equal((await confirm('5.25 V')).statusCode, 200); // Corrected answer clears old conflicts.
  assert.equal((await confirm('12 V，温度 25℃')).statusCode, 409);
  assert.equal(research.state(project.id)!.decisions.length, 0);
  assert.ok(research.state(project.id)!.tasks.every(t => !t.proposal!.confirmed));
});

test('legacy candidate profiles and untyped questions cannot silently reuse old confirmation baselines', async t => {
  const { research, store, project } = await setup(t);
  const batch = research.start(project.id, 1, samplePlan);
  await wait(() => !research.busy);
  for (const task of research.state(project.id)!.tasks) research.select(project.id, { batchId: batch.batchId, revision: 1, taskId: task.id, proposalId: task.proposal!.id, candidateId: task.proposal!.recommendedId! });
  const state = research.state(project.id)!;
  const input = { batchId: batch.batchId, revision: 1, choices: state.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.selectedId! })), answers: sampleAnswers };
  state.tasks[0].proposal!.candidateElectrical = [];
  state.tasks[0].proposal!.conflicts = [];
  store.saveResearch(state);
  assert.throws(() => research.confirm(project.id, input), /独立电气参数/);
  assert.equal(research.state(project.id)!.tasks[0].proposal!.electrical.supplyMax, null);
  state.plan!.questions[0].validation = null;
  store.saveResearch(state);
  assert.throws(() => research.confirm(project.id, input), /缺少校验类型/);
  assert.throws(() => research.confirm(project.id, { ...input, answers: [...sampleAnswers, sampleAnswers[0]] }), /不得重复/);
});

test('chat hands off exactly one research batch and actually dispatches independent module sessions', async t => {
  const handler = (body: any) => {
    const reply = modelReply(body);
    if (reply.choices[0].message.tool_calls?.[0]?.function.name === 'request_research') {
      reply.choices[0].message.tool_calls.push({ ...reply.choices[0].message.tool_calls[0], id: randomUUID() });
    }
    return reply;
  };
  const { app, store, research, project, requests, max } = await setup(t, handler);
  const response = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { baseRevision: 1, content: '开始按模块研究器件选型。' } });
  const conversationId = response.json().runId;
  await wait(() => !!research.state(project.id) && !research.busy);
  assert.equal(store.run(conversationId).status, 'completed');
  const runs = store.detail(project.id).runs.filter(r => r.revision === 1);
  assert.equal(runs.filter(r => r.kind === 'research').length, 1);
  assert.equal(runs[0].kind, 'research');
  const state = research.state(project.id)!;
  assert.equal(state.revision, 1); assert.equal(state.tasks.length, 5);
  assert.ok(state.tasks.every(t => t.proposal && !t.proposal.confirmed));
  assert.ok(max() <= 3);
  const taskIds = requests.filter(r => r.tools.some((t: any) => t.function.name === 'parts_search')).map(r => JSON.parse(r.messages[1].content).taskId);
  assert.equal(new Set(taskIds).size, 5);
  assert.equal(store.runEvents(conversationId).filter(e => e.kind === 'tool' && e.payload.name === 'request_research').length, 1);
  assert.ok(store.runEvents(conversationId).some(e => e.payload.researchRunId === state.runId));
});

test('cancelling a staged chat research request prevents dispatch and late assistant writes', async t => {
  let finalRequested = false;
  const { app, store, research, project } = await setup(t, async body => {
    const result = modelReply(body);
    if (body.tools.some((tool: any) => tool.function.name === 'request_research') && result.choices[0].message.content) {
      finalRequested = true; await new Promise(r => setTimeout(r, 200));
    }
    return result;
  });
  const response = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { baseRevision: 1, content: '研究供电与传感器选型。' } });
  const id = response.json().runId;
  await wait(() => finalRequested);
  await app.inject({ method: 'POST', url: `/api/runs/${id}/cancel`, payload: {} });
  await wait(() => store.run(id).status === 'cancelled');
  assert.equal(research.state(project.id), null);
  assert.equal(store.detail(project.id).runs.filter(r => r.kind === 'research').length, 0);
  assert.ok(store.detail(project.id).messages.every(m => m.role === 'user'));
});

test('failed atomic handoff rolls back conversation completion, reply and research run', async t => {
  const { store, project } = await setup(t);
  const run = store.submit(project.id, '研究供电', 1);
  store.setState(run.id, 'running');
  assert.throws(() => store.createResearchRun(project.id, 1, () => { throw new Error('storage fixture failure'); }, { runId: run.id, answer: '即将研究' }), /storage fixture/);
  assert.equal(store.run(run.id).status, 'running');
  assert.equal(store.detail(project.id).runs.filter(r => r.kind === 'research').length, 0);
  assert.ok(store.detail(project.id).messages.every(m => m.role === 'user'));
  assert.equal(store.research(project.id), null);
});

test('restart preserves a staged chat dispatch without automatically running it; manual resume hands off once', async t => {
  let staging = false, resumed = false;
  const context = await setup(t, async body => {
    if (body.tools.some((tool: any) => tool.function.name === 'request_research')) {
      if (resumed) return { choices: [{ message: { content: '恢复完成，开始已登记的研究。' } }] };
      const reply = modelReply(body);
      if (reply.choices[0].message.content) { staging = true; await new Promise(r => setTimeout(r, 200)); }
      return reply;
    }
    return modelReply(body);
  });
  const sent = await context.app.inject({ method: 'POST', url: `/api/projects/${context.project.id}/messages`, payload: { baseRevision: 1, content: '开始研究选型。' } });
  const id = sent.json().runId;
  await wait(() => staging);
  await context.app.close();
  const reopened = await createApp(context.options);
  context.cleanupApps.push(reopened.app);
  assert.equal(reopened.store.run(id).status, 'blocked');
  assert.equal(reopened.store.run(id).recoveryRequired, true);
  assert.equal(reopened.research.state(context.project.id), null);
  resumed = true;
  await reopened.app.inject({ method: 'POST', url: `/api/runs/${id}/resume`, payload: {} });
  await wait(() => !!reopened.research.state(context.project.id) && !reopened.research.busy);
  assert.equal(reopened.store.run(id).status, 'completed');
  assert.equal(reopened.store.detail(context.project.id).runs.filter(r => r.kind === 'research').length, 1);
  assert.equal(reopened.research.state(context.project.id)!.tasks.length, 5);
});

test('stale chat dispatch arguments cannot start research', async t => {
  const { app, store, research, project } = await setup(t, body => {
    if (!body.tools.some((tool: any) => tool.function.name === 'request_research')) return modelReply(body);
    if (body.messages.at(-1).role !== 'tool') return call('request_research', { revision: 0 });
    assert.equal(JSON.parse(body.messages.at(-1).content).error, 'invalid_arguments');
    return { choices: [{ message: { content: '请使用当前修订重新研究。' } }] };
  });
  const sent = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/messages`, payload: { baseRevision: 1, content: '研究选型' } });
  await wait(() => store.run(sent.json().runId).status === 'completed');
  assert.equal(research.state(project.id), null);
  assert.equal(store.detail(project.id).runs.filter(r => r.kind === 'research').length, 0);
});

test('structured load answers and selecting a different upstream voltage recheck all dependent modules', async t => {
  const { research, store, project } = await setup(t);
  const plan = structuredClone(samplePlan);
  plan.questions.push({ question: '主控负载电流？', recommendation: '40 mA（测试用）', basis: '仅用于行为测试', validation: { kind: 'demand_ma', moduleKey: 'mcu' } });
  const batch = research.start(project.id, 1, plan);
  await wait(() => !research.busy);
  let state = research.state(project.id)!;
  const power = state.tasks.find(t => t.module.key === 'power')!;
  power.proposal!.candidateElectrical[0].electrical.capacityMa = 100;
  power.proposal!.candidateElectrical[0].electrical.logicVoltage = 5;
  store.saveResearch(state);
  const selected = research.select(project.id, { batchId: batch.batchId, revision: 1, taskId: power.id, proposalId: power.proposal!.id, candidateId: power.proposal!.recommendedId! });
  assert.ok(selected.tasks.find(t => t.module.key === 'mcu')!.proposal!.conflicts.some(c => c.includes('5 V')));
  power.proposal!.candidateElectrical[0].electrical.logicVoltage = 3.3;
  store.saveResearch(state);
  for (const task of state.tasks) research.select(project.id, { batchId: batch.batchId, revision: 1, taskId: task.id, proposalId: task.proposal!.id, candidateId: task.proposal!.recommendedId! });
  state = research.state(project.id)!;
  const input = { batchId: batch.batchId, revision: 1, choices: state.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.selectedId! })), answers: [...sampleAnswers, { question: plan.questions.at(-1)!.question, answer: '120 mA' }] };
  assert.throws(() => research.confirm(project.id, input), /120 mA.*100 mA/);
  input.answers.at(-1)!.answer = '40 mA';
  assert.ok(research.confirm(project.id, input).tasks.every(t => t.proposal!.confirmed));
});

test('startup retains current typed confirmations and revokes legacy confirmations that cannot be revalidated', async t => {
  const context = await setup(t);
  const batch = context.research.start(context.project.id, 1, samplePlan);
  await wait(() => !context.research.busy);
  for (const task of context.research.state(context.project.id)!.tasks) context.research.select(context.project.id, { batchId: batch.batchId, revision: 1, taskId: task.id, proposalId: task.proposal!.id, candidateId: task.proposal!.recommendedId! });
  const state = context.research.state(context.project.id)!;
  context.research.confirm(context.project.id, { batchId: batch.batchId, revision: 1, choices: state.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.selectedId! })), answers: sampleAnswers });
  await context.app.close();
  const current = await createApp(context.options);
  context.cleanupApps.push(current.app);
  assert.ok(current.research.state(context.project.id)!.tasks.every(t => t.proposal!.confirmed));
  const legacy = current.research.state(context.project.id)!;
  legacy.tasks[0].proposal!.candidateElectrical = [];
  legacy.plan!.questions[0].validation = null;
  current.store.saveResearch(legacy);
  await current.app.close();
  const reopened = await createApp(context.options);
  context.cleanupApps.push(reopened.app);
  const rejected = reopened.research.state(context.project.id)!;
  assert.equal(rejected.decisions.length, 0);
  assert.ok(rejected.tasks.every(t => !t.proposal!.confirmed));
  assert.equal(rejected.tasks[0].proposal!.electrical.supplyMin, null);
});
