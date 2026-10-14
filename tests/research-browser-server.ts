// Isolated test-only entry point; never imported by the production server.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createApp } from '../apps/server/src/app.ts';
import { testParts, modelReply } from './research-fixtures.ts';

const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw);
  await new Promise(resolve => setTimeout(resolve, 90));
  const payload = body.tools.some((t: any) => t.function.name === 'read_project')
    ? { choices: [{ message: { content: '自动化测试替身：已整理用户需求，尚未完成选型或绘图。' } }] }
    : modelReply(body);
  response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(payload));
});
model.listen(0, '127.0.0.1'); await once(model, 'listening');
const modelPort = (model.address() as { port: number }).port;
const { app } = await createApp({ dataDir: process.env.DATA_DIR!, apiKey: 'test-fixture-only-key', settings: { modelBaseUrl: `http://127.0.0.1:${modelPort}/v1`, modelName: 'test-fixture-research-model', cliPath: '' },
  partsProvider: testParts, researchSource: 'test', webRoot: resolve('apps/web/dist'),
});
await app.listen({ port: Number(process.env.PORT), host: '127.0.0.1' });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, async () => { await app.close(); model.closeAllConnections(); model.close(); });
