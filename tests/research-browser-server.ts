// Isolated test-only entry point; never imported by the production server.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createApp } from '../apps/server/src/app.ts';
import { testParts, modelReply } from './research-fixtures.ts';
import { sendModel, sse } from './model-stream-fixtures.ts';

const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw);
  if (body.messages?.at(-1)?.content?.includes('流式显示测试')) {
    if (body.stream !== true) throw new Error('Streaming display fixture requires stream=true');
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    response.write(sse({ choices: [{ index: 0, delta: { content: '第一段已经到达。' }, finish_reason: null }] }));
    await new Promise(resolve => setTimeout(resolve, 3000));
    if (!response.destroyed) {
      response.write(sse({ choices: [{ index: 0, delta: { content: '第二段完成了流式回复。' }, finish_reason: null }] }));
      response.end(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + sse('[DONE]'));
    }
    return;
  }
  await new Promise(resolve => setTimeout(resolve, 90));
  const payload = modelReply(body);
  if (body.stream !== true) throw new Error('Browser model fixture requires streaming');
  sendModel(response, payload);
});
model.listen(0, '127.0.0.1'); await once(model, 'listening');
const modelPort = (model.address() as { port: number }).port;
const { app } = await createApp({ dataDir: process.env.DATA_DIR!, apiKey: 'test-fixture-only-key', settings: { modelBaseUrl: `http://127.0.0.1:${modelPort}/v1`, modelName: 'test-fixture-research-model', cliPath: '' },
  partsProvider: testParts, researchSource: 'test', webRoot: resolve('apps/web/dist'),
});
await app.listen({ port: Number(process.env.PORT), host: '127.0.0.1' });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, async () => { await app.close(); model.closeAllConnections(); model.close(); });
