import { z } from 'zod';

export const HostId = z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/);
export const HostPageSchema = z.object({ uuid: HostId, name: z.string(), schematicUuid: HostId, schematicName: z.string() });
export const EdaContextSchema = z.object({
  sessionId: z.uuid(), hostProjectUuid: HostId, hostProjectName: z.string(),
  currentDocument: z.object({ uuid: HostId, documentType: z.number().int() }).nullable(),
  pages: z.array(HostPageSchema).max(100),
});
export const CaptureSchematicSchema = z.object({
  baseRevision: z.number().int().nonnegative(), sessionId: z.uuid(), hostProjectUuid: HostId, pageUuid: HostId,
}).strict();
export const SchematicSnapshotSchema = z.object({
  id: z.uuid(), projectId: z.uuid(), revision: z.number().int().nonnegative(),
  sessionId: z.uuid(), hostProjectUuid: HostId, hostProjectName: z.string(), requestedPageUuid: HostId,
  capturedAt: z.string(), source: z.literal('eda'), checks: z.literal('not_executed'), focusRestored: z.boolean().nullable(),
  pages: z.array(z.object({
    artifactId: z.uuid(), name: z.string(), hostPageUuid: HostId.nullable(), fileName: z.string(), width: z.number().positive(), height: z.number().positive(),
  })).min(1).max(100),
});
export type EdaContext = z.infer<typeof EdaContextSchema>;
export type CaptureSchematic = z.infer<typeof CaptureSchematicSchema>;
export type SchematicSnapshot = z.infer<typeof SchematicSnapshotSchema>;
