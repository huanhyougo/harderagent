import 'dotenv/config';
import { resolve } from 'node:path';
import { createApp } from './app.js';

const port = Number(process.env.PORT ?? 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
const { app } = await createApp({
  dataDir: resolve(process.env.DATA_DIR ?? './data'), apiKey: process.env.OPENAI_API_KEY,
  settings: {
    modelBaseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    modelName: process.env.OPENAI_MODEL ?? '', cliPath: process.env.LCEDA_PATH ?? 'D:/Program Files/lceda-pro/lceda-pro.exe',
  },
  webRoot: resolve('apps/web/dist'),
});
try {
  await app.listen({ port, host: '127.0.0.1' });
  console.log(`Harder local workbench: http://127.0.0.1:${port}`);
} catch { console.error('Cannot start the local server. Check the port and data directory.'); await app.close(); process.exitCode = 1; }
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, async () => { await app.close(); });
