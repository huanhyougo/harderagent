import { z } from 'zod';

const Id = z.uuid();
const Revision = z.number().int().nonnegative();
const Text = z.string().trim().min(1).max(4000);
const Key = z.string().trim().min(1).max(100);
export const RequirementValueSchema = z.union([
  z.number().finite(), Text,
  z.object({ min: z.number().finite(), max: z.number().finite() }).strict().refine(v => v.min <= v.max),
]).nullable();
export const RequirementSourceSchema = z.object({
  kind: z.enum(['user_message', 'user_edit', 'user_rule', 'datasheet', 'calculation', 'research']),
  referenceId: Key, quote: Text, page: z.number().int().positive().nullable().default(null),
  formula: Text.nullable().default(null), inputItemIds: z.array(Id).max(100).default([]),
}).strict();
export const RequirementDefinitionSchema = z.object({
  key: Key, name: z.string().trim().min(1).max(200), moduleKey: Key.nullable(),
  category: z.enum(['electrical', 'part', 'package', 'size', 'cost', 'interface', 'scope', 'other']),
  value: RequirementValueSchema, unit: z.string().trim().max(40).nullable(),
  originalText: Text, conditions: z.string().trim().max(4000), source: RequirementSourceSchema,
  locked: z.boolean(), acceptance: z.enum(['specified', 'proposed', 'accepted']),
  verification: z.enum(['unverified', 'verified', 'conflict', 'not_applicable']),
  verificationMethod: z.enum(['datasheet', 'calculation', 'netlist', 'host', 'manual', 'unspecified']),
}).strict().superRefine((v, ctx) => {
  if (v.value === null && (v.verification === 'verified' || v.acceptance !== 'proposed')) ctx.addIssue({ code: 'custom', message: '未知值只能作为待处理建议' });
  if (v.source.kind === 'calculation' && (!v.source.formula || !v.source.inputItemIds.length)) ctx.addIssue({ code: 'custom', message: '计算必须有公式和输入需求项' });
  if (['datasheet', 'calculation', 'research'].includes(v.source.kind) && v.acceptance === 'specified') ctx.addIssue({ code: 'custom', message: '资料和研究不能冒充用户指定' });
  if (v.locked && !['user_message', 'user_edit', 'user_rule'].includes(v.source.kind)) ctx.addIssue({ code: 'custom', message: '仅用户明确输入可以锁定' });
});
export const RequirementItemSchema = RequirementDefinitionSchema.extend({
  id: Id, projectId: Id, effectiveRevision: Revision, removedRevision: Revision.nullable(),
  createdAt: z.string(), updatedAt: z.string(),
});
export const RequirementInputSchema = z.object({
  id: Id, projectId: Id, messageId: Id.nullable(), runId: Id.nullable(), kind: z.enum(['message', 'legacy_text', 'user_edit']),
  content: z.string().min(1), receivedRevision: Revision, processedRevision: Revision.nullable(),
  status: z.enum(['pending', 'processed', 'needs_clarification']),
  classification: z.enum(['unclassified', 'question', 'continue', 'requirement_change', 'answer']), createdAt: z.string(),
});
export const UserDesignConstraintSchema = z.object({
  id: Id, text: z.string().trim().min(1).max(2000), enabled: z.boolean(), strength: z.enum(['preference', 'required']),
}).strict();
const Rules = z.array(UserDesignConstraintSchema).max(100).refine(v => new Set(v.map(r => r.id)).size === v.length, '规则 ID 不能重复');
export const DesignSettingsSchema = z.object({ revision: Revision, constraints: Rules, updatedAt: z.string() }).strict();
export const UpdateDesignSettingsSchema = z.object({ requestId: Id, baseRevision: Revision, constraints: Rules }).strict();
export const ApplyDesignConstraintsSchema = z.object({ requestId: Id, baseRevision: Revision, settingsRevision: Revision }).strict();
export const DesignConstraintSnapshotSchema = z.object({
  id: Id, projectId: Id, settingsRevision: Revision.nullable(), constraints: Rules, createdAt: z.string(),
});
export const RUNTIME_PROMPT_VERSION = 'p2.2.0';
export const AgentRunContextSchema = z.object({
  runId: Id, revision: Revision, promptVersion: z.string().min(1), requirementSnapshotId: Id,
  constraintSnapshot: DesignConstraintSnapshotSchema, requirementText: z.string(),
  requirementItemIds: z.array(Id), messageIds: z.array(Id), createdAt: z.string(),
  analysisInputId: Id.optional(),
});
export type AgentRunContext = z.infer<typeof AgentRunContextSchema>;
export const RequirementQuestionSchema = z.object({
  id: Id, itemIds: z.array(Id), question: Text, recommendation: Text.nullable(), basis: Text,
  blocking: z.boolean(), answer: Text.nullable(), answeredAt: z.string().nullable(),
});
export const RequirementImpactSchema = z.object({
  changedItemIds: z.array(Id), affectedModuleKeys: z.array(Key), invalidatedResearchBatchId: Id.nullable(),
  strategy: z.enum(['none', 'conservative_all']), reason: Text,
});
export const RequirementBaselineSchema = z.object({
  id: Id, projectId: Id, revision: Revision, snapshotId: Id, decisionIds: z.array(Id).min(1), createdAt: z.string(),
});
export const RequirementSnapshotSchema = z.object({
  id: Id, projectId: Id, revision: Revision, items: z.array(RequirementItemSchema),
  constraintSnapshotId: Id, questions: z.array(RequirementQuestionSchema), impact: RequirementImpactSchema,
  status: z.enum(['pending_analysis', 'draft', 'confirmed']), createdAt: z.string(),
});
export const RequirementHistorySchema = z.object({
  itemId: Id, revision: Revision, operation: z.enum(['create', 'update', 'remove']),
  before: RequirementItemSchema.nullable(), after: RequirementItemSchema,
  inputId: Id, requestId: Id, createdAt: z.string(),
});
const Upsert = z.object({ operation: z.literal('upsert'), itemId: Id.optional(), item: RequirementDefinitionSchema }).strict();
const Remove = z.object({ operation: z.literal('remove'), itemId: Id, reason: Text }).strict();
export const PatchRequirementsSchema = z.object({
  requestId: Id, baseRevision: Revision, inputId: Id.optional(),
  changes: z.array(z.discriminatedUnion('operation', [Upsert, Remove])).min(1).max(100),
}).strict();
export const ClassifyRequirementInputSchema = z.object({
  requestId: Id, baseRevision: Revision, inputId: Id,
  classification: z.enum(['question', 'continue', 'answer', 'needs_clarification']),
}).strict();
export const AnalyzeRequirementsSchema = z.object({ requestId: Id, baseRevision: Revision, inputId: Id }).strict();
export const RequirementAnalysisProposalSchema = z.object({
  inputId: Id, baseRevision: Revision,
  classification: z.enum(['question', 'continue', 'requirement_change', 'answer', 'needs_clarification']),
  changes: z.array(z.discriminatedUnion('operation', [Upsert, Remove])).max(100),
}).strict().superRefine((v, ctx) => {
  if ((v.classification === 'requirement_change') !== (v.changes.length > 0)) ctx.addIssue({ code: 'custom', message: '仅明确的需求变更可以提交修改，且必须有实际内容' });
});
export const RequirementLedgerSchema = z.object({
  projectId: Id, revision: Revision, inputs: z.array(RequirementInputSchema),
  items: z.array(RequirementItemSchema), history: z.array(RequirementHistorySchema),
  snapshot: RequirementSnapshotSchema, baseline: RequirementBaselineSchema.nullable(),
  constraintSnapshot: DesignConstraintSnapshotSchema,
});
export const DrawingPreflightCheckSchema = z.object({
  id: Key, status: z.enum(['passed', 'failed', 'unverified', 'not_applicable']), reason: Text,
  evidenceIds: z.array(Key), requirementItemIds: z.array(Id), moduleKeys: z.array(Key), nextStep: Text.nullable(),
});
export const DrawingPreflightReportSchema = z.object({
  projectId: Id, revision: Revision, requirementSnapshotId: Id,
  requirementsConfirmed: z.boolean(), selectionConfirmed: z.boolean(), drawingReady: z.boolean(),
  checks: z.array(DrawingPreflightCheckSchema), createdAt: z.string(),
});

export type RequirementItem = z.infer<typeof RequirementItemSchema>;
export type RequirementDefinition = z.infer<typeof RequirementDefinitionSchema>;
export type RequirementInput = z.infer<typeof RequirementInputSchema>;
export type RequirementSnapshot = z.infer<typeof RequirementSnapshotSchema>;
export type RequirementLedger = z.infer<typeof RequirementLedgerSchema>;
export type RequirementHistory = z.infer<typeof RequirementHistorySchema>;
export type PatchRequirements = z.infer<typeof PatchRequirementsSchema>;
export type DesignSettings = z.infer<typeof DesignSettingsSchema>;
export type DesignConstraintSnapshot = z.infer<typeof DesignConstraintSnapshotSchema>;
export type UpdateDesignSettings = z.infer<typeof UpdateDesignSettingsSchema>;
export type RequirementAnalysisProposal = z.infer<typeof RequirementAnalysisProposalSchema>;
export type ApplyDesignConstraints = z.infer<typeof ApplyDesignConstraintsSchema>;

// User values stay in their original units. A model may not invent a number and attach an unrelated quote.
export function requirementValueMatchesQuote(item: RequirementDefinition): boolean {
  if (item.value === null) return true;
  if (typeof item.value === 'string') return item.category !== 'part' || item.source.quote.includes(item.value);
  const normalize = (text: string) => text.replaceAll('−', '-').replaceAll('℃', '°C').replaceAll('μ', 'µ');
  const quote = normalize(item.source.quote), unit = normalize(item.unit?.trim() ?? '');
  // Explicit Chinese quantities are user values too. Only normalize counts with
  // a classifier; do not reinterpret Chinese prose as electrical measurements.
  const countCategory = ['scope', 'interface', 'other'].includes(item.category);
  const countUnit = /^(?:个|颗|只|路|枚|组|块|片|根|套|盏|台|串|脚)$/u;
  if (countCategory && (!unit || countUnit.test(unit)) && typeof item.value === 'number' && Number.isInteger(item.value)) {
    const digits = '零一二三四五六七八九';
    const digit = (v: string) => v === '两' ? 2 : v === '〇' ? 0 : digits.indexOf(v);
    const quantities = [...quote.matchAll(/(?<![零〇一二两三四五六七八九十百千万\d])([零〇一二两三四五六七八九]|[一二两三四五六七八九]?十[一二三四五六七八九]?)\s*(个|颗|只|路|枚|组|块|片|根|套|盏|台|串|脚)/gu)];
    if (quantities.some(([, value, classifier]) => {
      const [tens, ones] = value.split('十');
      const count = value.includes('十') ? (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0) : digit(value);
      return (!unit || unit === classifier) && count === item.value;
    })) return true;
  }
  const number = '[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
  let numbers: number[];
  if (unit) {
    const literalUnit = unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?<![A-Za-z\\d_.])(${number})(?:\\s*${literalUnit})?(?:\\s*(?:~|～|–|—|至|到|-)\\s*(${number}))?\\s*${literalUnit}(?![A-Za-zµΩ])`, 'gu');
    numbers = [...quote.matchAll(pattern)].flatMap(match => [Number(match[1]), ...(match[2] === undefined ? [] : [Number(match[2])])]);
  } else {
    numbers = (quote.match(new RegExp(`(?<![A-Za-z\\d_.])${number}`, 'g')) ?? []).map(Number);
  }
  return typeof item.value === 'number' ? numbers.includes(item.value) : numbers.includes(item.value.min) && numbers.includes(item.value.max);
}
