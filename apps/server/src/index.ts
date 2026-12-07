import 'dotenv/config';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.js';
import { ModelProtocolSchema } from '@harderagent/contracts';

const defaultPortableNgspice = resolve('.harder-validation/engine-environment/ngspice/ngspice-47_64/Spice64/bin/ngspice_con.exe');
if (!process.env.NGSPICE_PATH && existsSync(defaultPortableNgspice)) process.env.NGSPICE_PATH = defaultPortableNgspice;
if (!process.env.MATLAB_PATH && existsSync('D:/MATLAB/R2024b/bin/matlab.exe')) process.env.MATLAB_PATH = 'D:/MATLAB/R2024b/bin/matlab.exe';

const port = Number(process.env.PORT ?? 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
const modelProtocol = ModelProtocolSchema.parse(process.env.MODEL_PROTOCOL ?? 'openai');
const { app } = await createApp({
  dataDir: resolve(process.env.DATA_DIR ?? './data'), apiKey: modelProtocol === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY,
  settings: {
    modelProtocol,
    modelBaseUrl: modelProtocol === 'anthropic' ? process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1' : process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    modelName: (modelProtocol === 'anthropic' ? process.env.ANTHROPIC_MODEL : process.env.OPENAI_MODEL) ?? '', cliPath: process.env.LCEDA_PATH ?? 'D:/Program Files/lceda-pro/lceda-pro.exe',
  },
  webRoot: resolve('apps/web/dist'),
});
try {
  await app.listen({ port, host: '127.0.0.1' });
  console.log(`Harder local workbench: http://127.0.0.1:${port}`);
} catch { console.error('Cannot start the local server. Check the port and data directory.'); await app.close(); process.exitCode = 1; }
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, async () => { await app.close(); });
