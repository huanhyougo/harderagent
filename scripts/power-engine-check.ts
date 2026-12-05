import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/server/src/app.ts';
import { singleBuckSnapshot } from '../tests/power-fixtures.ts';

const dir = await mkdtemp(join(tmpdir(), 'harder-engine-check-'));
const { app } = await createApp({ dataDir: dir, settings: { modelProtocol: 'openai', modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: 'C:/test/client.exe' } });
const results: unknown[] = [];
try {
  const capabilities = await app.inject('/api/power/engines?force=1');
  for (const template of ['analog-power-ic', 'mcu-digital-control'] as const) {
    const projectResponse = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: `引擎检查-${template}` } });
    const project = projectResponse.json();
    const imported = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/import`, payload: { baseRevision: 0, template, snapshot: singleBuckSnapshot(project.id) } });
    if (imported.statusCode !== 201) throw new Error(imported.body);
    const design = imported.json();
    const started = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/power/analyses`, payload: { baseDesignRevision: design.revision, scenarioId: null, engines: ['ngspice', 'matlab'], thresholdProfile: 'strict', requestId: crypto.randomUUID() } });
    if (started.statusCode !== 202) throw new Error(started.body);
    const run = started.json();
    const deadline = Date.now() + 90_000;
    let current = run;
    while (!['completed', 'failed', 'cancelled', 'interrupted'].includes(current.status) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250));
      current = (await app.inject(`/api/projects/${project.id}/power/analyses/${run.id}`)).json();
    }
    results.push({
      template, analysisStatus: current.status, analyticalStatus: current.result?.status ?? null,
      engineRuns: (current.result?.engineRuns ?? []).map((engine: any) => ({ engine: engine.engine, status: engine.status, available: engine.available, version: engine.version, fidelity: engine.fidelity, error: engine.error, artifactNames: engine.artifactNames, metrics: engine.metrics })),
    });
  }
  const payload = { checkedAt: new Date().toISOString(), capabilities: capabilities.json(), templates: results, note: '只记录实际执行/不可用；单级开环实验模型不代表 V1 多轨模拟/数字闭环能力。' };
  await mkdir('docs/evidence', { recursive: true });
  await writeFile('docs/evidence/POWER_ENGINE_RUN_2026-12-05.json', JSON.stringify(payload, null, 2), 'utf8');
  console.log(JSON.stringify(payload, null, 2));
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
