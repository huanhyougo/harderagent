import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { EdaContextSchema, HostPageSchema, type EdaContext, type CaptureSchematic } from '@harderagent/contracts';
import { cli, LibraryError } from './parts.js';

const ExportSchema = z.object({ context: EdaContextSchema.omit({ sessionId: true }), fileName: z.string(), base64: z.string().max(24_000_000), exportedPages: z.array(HostPageSchema), focusRestored: z.boolean().nullable() });
export type SchematicExport = z.infer<typeof ExportSchema> & { sessionId: string };
export type SchematicProvider = { context: () => Promise<EdaContext>; capture: (target: CaptureSchematic) => Promise<SchematicExport> };

export function createSchematicProvider(getPath: () => string): SchematicProvider {
  async function sessions() {
    const path = getPath();
    if (!path || !/\.exe$/i.test(path)) throw new LibraryError('请先配置嘉立创客户端路径');
    return z.array(z.object({ sessionId: z.uuid(), status: z.string() })).parse(await cli(path, ['session', 'list'])).filter(s => s.status === 'alive');
  }
  async function invoke(sessionId: string, args: Record<string, string>) {
    return cli(getPath(), ['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--code-file', fileURLToPath(new URL('./schematic-read.js', import.meta.url)), '--args', JSON.stringify(args), '--timeout', '25000'], 26_000_000);
  }
  return {
    async context() {
      const list = await sessions();
      if (list.length !== 1) throw new LibraryError(list.length ? '存在多个会话，请保留一个要读取的嘉立创会话后重试' : '请先打开嘉立创工程');
      return EdaContextSchema.parse({ ...z.record(z.string(), z.unknown()).parse(await invoke(list[0].sessionId, { action: 'context' })), sessionId: list[0].sessionId });
    },
    async capture(target) {
      if (!(await sessions()).some(s => s.sessionId === target.sessionId)) throw new LibraryError('所选会话已经关闭，请重新读取工程列表');
      return { ...ExportSchema.parse(await invoke(target.sessionId, { action: 'export', hostProjectUuid: target.hostProjectUuid, pageUuid: target.pageUuid })), sessionId: target.sessionId };
    },
  };
}
