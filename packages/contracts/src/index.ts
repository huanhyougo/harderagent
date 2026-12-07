import { z } from 'zod';

export const Id = z.uuid();
export const Stage = z.enum(['requirements', 'research', 'confirmation', 'drawing', 'delivery']);
export const RunStatus = z.enum(['queued', 'running', 'waiting_user', 'blocked', 'cancelling', 'cancelled', 'failed', 'completed']);
export const ProjectSchema = z.object({
  id: Id, name: z.string(), revision: z.number().int().nonnegative(), stage: Stage,
  requirement: z.string(), createdAt: z.string(), updatedAt: z.string(),
});
export const RevisionSchema = z.object({ number: z.number().int(), requirement: z.string(), createdAt: z.string() });
export const MessageSchema = z.object({
  id: Id, projectId: Id, revision: z.number().int(), role: z.enum(['user', 'assistant', 'system']),
  content: z.string(), runId: Id.nullable(), createdAt: z.string(),
});
export const RunSchema = z.object({
  id: Id, projectId: Id, revision: z.number().int(), kind: z.enum(['conversation', 'research']), status: RunStatus,
  reason: z.string().nullable(), recoveryRequired: z.boolean(), createdAt: z.string(), updatedAt: z.string(),
  promptVersion: z.string().nullable().optional(), constraintSnapshotId: Id.nullable().optional(),
});
export const RunEventSchema = z.object({
  id: z.number().int().positive(), runId: Id, kind: z.enum(['state', 'message', 'tool', 'notice', 'assistant_delta']),
  payload: z.record(z.string(), z.unknown()), createdAt: z.string(),
});
export const ArtifactSchema = z.object({
  id: Id, projectId: Id, revision: z.number().int(), kind: z.enum(['project-json', 'schematic-svg', 'pcb-svg', 'bom-csv', 'cpl-csv', 'design-json', 'design-markdown', 'power-json', 'power-markdown', 'power-comparison-json']),
  name: z.string(), mediaType: z.string(), size: z.number().int(), source: z.enum(['local', 'eda']), createdAt: z.string(),
});
export const ProjectDetailSchema = z.object({
  project: ProjectSchema, revisions: z.array(RevisionSchema), messages: z.array(MessageSchema),
  runs: z.array(RunSchema), artifacts: z.array(ArtifactSchema),
});
const Endpoint = z.string().trim().max(500).refine(value => {
  try {
    const u = new URL(value);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash;
  } catch { return false; }
}, '请输入不包含凭据或查询参数的 HTTP(S) API 地址');
export const ModelProtocolSchema = z.enum(['openai', 'anthropic']);
export const looksLikeApiKey = (value: string) => /^sk-[\w-]{12,}$/i.test(value.trim());
const ModelName = z.string().trim().max(200).refine(v => !looksLikeApiKey(v), '请将 API Key 填入独立的密钥栏');
export const ModelConnectionSchema = z.object({
  modelProtocol: ModelProtocolSchema.default('openai'),
  modelBaseUrl: Endpoint,
});
export const MODEL_TOKEN_LIMITS = {
  context: { min: 4096, max: 2_000_000, default: 128_000 },
  output: { min: 256, max: 131_072, default: 4096 },
} as const;
export const SettingsSchema = ModelConnectionSchema.extend({
  modelName: ModelName,
  modelContextTokens: z.number().int('上下文长度必须是整数').min(MODEL_TOKEN_LIMITS.context.min, '上下文长度至少为 4096 tokens').max(MODEL_TOKEN_LIMITS.context.max, '上下文长度不能超过 2000000 tokens').optional(),
  modelMaxOutputTokens: z.number().int('输出上限必须是整数').min(MODEL_TOKEN_LIMITS.output.min, '输出上限至少为 256 tokens').max(MODEL_TOKEN_LIMITS.output.max, '输出上限不能超过 131072 tokens').optional(),
  cliPath: z.string().trim().max(1000).refine(v => !/[\x00-\x1f]/.test(v), '路径含无效字符'),
}).strict().superRefine((settings, ctx) => {
  if ((settings.modelMaxOutputTokens ?? MODEL_TOKEN_LIMITS.output.default) >= (settings.modelContextTokens ?? MODEL_TOKEN_LIMITS.context.default)) {
    ctx.addIssue({ code: 'custom', path: ['modelMaxOutputTokens'], message: '输出 token 上限必须小于上下文长度，需为输入保留空间' });
  }
});
const ApiKey = z.string().trim().max(4000).refine(v => !/[\x00-\x20\x7f]/.test(v), '密钥不能包含空白或控制字符');
export const SettingsUpdateSchema = SettingsSchema.safeExtend({ apiKey: ApiKey.optional(), clearApiKey: z.boolean().optional() }).strict()
  .refine(v => !(v.apiKey && v.clearApiKey), '不能同时替换和清除密钥');
export const ModelListRequestSchema = ModelConnectionSchema.extend({ apiKey: ApiKey.optional(), clearApiKey: z.boolean().optional() }).strict();
export const ModelListSchema = z.object({ models: z.array(z.object({ id: ModelName.min(1), name: z.string().max(200) })).max(2000), truncated: z.boolean() });
export const ModelCapabilitySchema = z.object({
  status: z.enum(['unconfigured', 'unverified', 'verified', 'failed']),
  keyConfigured: z.boolean(), baseUrl: z.string(), model: z.string(), reason: z.string(), checkedAt: z.string().nullable(),
});
export const EdaCapabilitySchema = z.object({
  status: z.enum(['missing', 'blocked', 'unverified']), installed: z.boolean(), version: z.string().nullable(),
  minimumVersion: z.string(), cliPath: z.string(), reason: z.string(), checkedAt: z.string(),
});
export const CapabilitiesSchema = z.object({
  mode: z.literal('local'), phase: z.enum(['P1', 'P2']), model: ModelCapabilitySchema, eda: EdaCapabilitySchema,
});
export const CreateProjectSchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();
export const SubmitMessageSchema = z.object({ content: z.string().trim().min(1).max(12000), baseRevision: z.number().int().nonnegative(), requestId: Id.optional() }).strict();
export const ErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
export const stages = [
  { id: 'requirements', label: '需求' }, { id: 'research', label: '研究与选型' },
  { id: 'confirmation', label: '方案确认' }, { id: 'drawing', label: '原理图' }, { id: 'delivery', label: '检查交付' },
] as const;
export const statusLabels: Record<z.infer<typeof RunStatus>, string> = {
  queued: '排队中', running: '进行中', waiting_user: '等待确认', blocked: '已阻塞',
  cancelling: '正在取消', cancelled: '已取消', failed: '失败', completed: '已完成',
};
export type Project = z.infer<typeof ProjectSchema>;
export type ProjectDetail = z.infer<typeof ProjectDetailSchema>;
export type Message = z.infer<typeof MessageSchema>;
export type Run = z.infer<typeof RunSchema>;
export type RunEvent = z.infer<typeof RunEventSchema>;
export type Artifact = z.infer<typeof ArtifactSchema>;
export type Settings = z.infer<typeof SettingsSchema>;
export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;
export type EdaCapability = z.infer<typeof EdaCapabilitySchema>;
export type Capabilities = z.infer<typeof CapabilitiesSchema>;
export * from './research.js';
export * from './schematic.js';
export * from './requirements.js';
export * from './power.js';
export * from './pcb.js';
