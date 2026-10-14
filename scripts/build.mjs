import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';

await build({
  entryPoints: ['apps/server/src/index.ts'], outdir: 'apps/server/dist',
  bundle: true, platform: 'node', target: 'node24', format: 'esm', packages: 'external', sourcemap: true,
  alias: Object.fromEntries(['contracts', 'agent', 'eda-adapter'].map(name => [`@harderagent/${name}`, resolve(`packages/${name}/src/index.ts`)])),
});
await copyFile('packages/eda-adapter/src/inspect-version.ps1', 'apps/server/dist/inspect-version.ps1');
await copyFile('packages/eda-adapter/src/library-read.js', 'apps/server/dist/library-read.js');
await copyFile('packages/eda-adapter/src/schematic-read.js', 'apps/server/dist/schematic-read.js');
