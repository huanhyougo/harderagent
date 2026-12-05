import { z } from 'zod';
const Text = z.string().trim().min(1).max(2000);
const Key = z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/);
const Url = z.string().url().max(1000).refine(v => { const u = new URL(v); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password; });
export const CandidateSchema = z.object({
  id: z.string().min(1).max(150), mpn: Text, manufacturer: z.string().max(500), description: z.string().max(3000),
  lcsc: z.string().nullable(), packageName: z.string(),
  library: z.object({ libraryUuid: z.string(), deviceUuid: z.string(), symbolUuid: z.string().nullable(), footprintUuid: z.string().nullable(), mapping: z.literal('unverified') }),
  parameters: z.array(z.object({ name: Text, value: Text, source: z.enum(['library', 'datasheet', 'calculated', 'proposed']), evidenceId: z.string().optional() })).max(100),
  datasheetUrl: Url.nullable(), stock: z.number().nonnegative().nullable(), price: z.number().nonnegative().nullable(), fetchedAt: z.string(), source: z.enum(['eda', 'test']),
});
export const ModuleSpecSchema = z.object({ key: Key, title: Text, objective: Text, queries: z.array(Text).max(5), lockedMpns: z.array(Text).max(5), dependencies: z.array(Key).max(10), requirementItemIds: z.array(z.uuid()).max(100).optional() }).strict();
const Voltage = z.number().finite().nullable().optional();
export const ElectricalSchema = z.object({ supplyMin: z.number().finite().nonnegative().nullable(), supplyMax: z.number().finite().nonnegative().nullable(), logicVoltage: z.number().finite().nonnegative().nullable(), demandMa: z.number().finite().nonnegative().nullable(), capacityMa: z.number().finite().nonnegative().nullable(),
  outputHighMin: Voltage, outputLowMax: Voltage, inputHighMin: Voltage, inputLowMax: Voltage,
  analogOutputMin: Voltage, analogOutputMax: Voltage, analogInputMin: Voltage, analogInputMax: Voltage,
  referenceDomain: z.string().min(1).max(100).nullable().optional(),
}).strict();
export const ElectricalFieldSchema = z.enum(['supplyMin', 'supplyMax', 'logicVoltage', 'demandMa', 'capacityMa', 'outputHighMin', 'outputLowMax', 'inputHighMin', 'inputLowMax', 'analogOutputMin', 'analogOutputMax', 'analogInputMin', 'analogInputMax']);
const FieldEvidenceSchema = z.discriminatedUnion('source', [
  z.object({ field: ElectricalFieldSchema, source: z.literal('datasheet'), citationIndex: z.number().int().nonnegative() }).strict(),
  z.object({ field: ElectricalFieldSchema, source: z.literal('calculated'), calculationId: z.uuid() }).strict(),
]);
const QuestionValidationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text') }).strict(),
  z.object({ kind: z.enum(['supply_voltage', 'logic_voltage', 'demand_ma']), moduleKey: Key }).strict(),
]);
export const ResearchPlanSchema = z.object({
  summary: Text, modules: z.array(ModuleSpecSchema).min(1).max(12),
  interfaces: z.array(z.object({ from: Key, to: Key, label: Text, voltage: z.number().positive().nullable(), source: z.enum(['user', 'proposed']), type: z.enum(['power', 'digital', 'analog', 'ground', 'unclassified']).optional(), direction: z.enum(['forward', 'bidirectional']).optional() }).strict()).max(30),
  questions: z.array(z.object({ id: z.uuid().optional(), question: Text, recommendation: Text, basis: Text, validation: QuestionValidationSchema.nullable().default(null) }).strict()).max(15),
}).strict().superRefine((plan, ctx) => {
  const keys = new Set(plan.modules.map(m => m.key));
  if (keys.size !== plan.modules.length) ctx.addIssue({ code: 'custom', message: '模块标识重复' });
  for (const m of plan.modules) if (m.dependencies.some(key => !keys.has(key) || key === m.key)) ctx.addIssue({ code: 'custom', message: '模块依赖无效' });
  for (const edge of plan.interfaces) if (!keys.has(edge.from) || !keys.has(edge.to) || edge.from === edge.to) ctx.addIssue({ code: 'custom', message: '模块接口无效' });
  if (new Set(plan.questions.map(q => q.question)).size !== plan.questions.length) ctx.addIssue({ code: 'custom', message: '关键问题重复' });
  const questionIds = plan.questions.map(q => q.id).filter(Boolean);
  if (new Set(questionIds).size !== questionIds.length) ctx.addIssue({ code: 'custom', message: '关键问题 ID 重复' });
  const targets = new Set<string>();
  for (const q of plan.questions) if (q.validation && q.validation.kind !== 'text') {
    if (!keys.has(q.validation.moduleKey)) ctx.addIssue({ code: 'custom', message: '关键问题的作用模块无效' });
    const target = `${q.validation.moduleKey}:${q.validation.kind}`;
    if (targets.has(target)) ctx.addIssue({ code: 'custom', message: '关键问题的电气指标重复' });
    targets.add(target);
  }
  function hasCycle(key: string, ancestors: Set<string>): boolean {
    if (ancestors.has(key)) return true;
    const next = new Set([...ancestors, key]);
    return (plan.modules.find(m => m.key === key)?.dependencies ?? []).some(dep => hasCycle(dep, next));
  }
  if (plan.modules.some(m => hasCycle(m.key, new Set()))) ctx.addIssue({ code: 'custom', message: '模块依赖存在循环' });
});
export const ProposalInputSchema = z.object({
  taskId: z.uuid(), revision: z.number().int(), summary: Text,
  candidateIds: z.array(z.string().min(1).max(150)).max(5), recommendedId: z.string().nullable(),
  reasons: z.array(Text).max(10), risks: z.array(Text).max(15), pending: z.array(Text).max(15),
  citations: z.array(z.object({ candidateId: z.string(), name: Text, value: Text, evidenceId: z.string(), page: z.number().int().positive(), quote: Text }).strict()).max(20),
  electrical: ElectricalSchema,
  candidateElectrical: z.array(z.object({ candidateId: z.string().min(1).max(150), electrical: ElectricalSchema, fieldEvidence: z.array(FieldEvidenceSchema).max(20).optional() }).strict()).max(5).default([]),
}).strict();
export const ProposalSchema = ProposalInputSchema.extend({ id: z.uuid(), createdAt: z.string(), conflicts: z.array(z.string()), unverified: z.array(z.string()).optional(), selectedId: z.string().nullable(), confirmed: z.boolean() });
export const ResearchTaskSchema = z.object({
  id: z.uuid(), module: ModuleSpecSchema, status: z.enum(['queued', 'running', 'completed', 'failed', 'blocked', 'cancelled', 'stale']),
  rounds: z.number().int().nonnegative(), reason: z.string().nullable(), proposal: ProposalSchema.nullable(), startedAt: z.string().nullable(), updatedAt: z.string(),
  proposalHistory: z.array(ProposalSchema).max(3).optional(), followupQuestions: z.array(Text).max(20).optional(),
});
export const EvidenceSchema = z.object({ id: z.uuid(), taskId: z.uuid().optional(), url: Url, title: z.string(), sha256: z.string(), fetchedAt: z.string(), pages: z.array(z.object({ page: z.number().int().positive(), text: z.string() })).max(100), kind: z.enum(['pdf', 'html']) });
export const DecisionSchema = z.object({ id: z.uuid(), batchId: z.uuid(), revision: z.number().int(), choices: z.array(z.object({ taskId: z.uuid(), proposalId: z.uuid(), candidateId: z.string() })), answers: z.array(z.object({ questionId: z.uuid().optional(), question: Text, answer: Text })), createdAt: z.string() });
export const ResearchStateSchema = z.object({
  batchId: z.uuid(), runId: z.uuid(), projectId: z.uuid(), revision: z.number().int(), plan: ResearchPlanSchema.nullable(),
  plannerRounds: z.number().int(), tasks: z.array(ResearchTaskSchema), candidates: z.array(CandidateSchema), evidence: z.array(EvidenceSchema),
  decisions: z.array(DecisionSchema), source: z.enum(['live', 'test']), stale: z.boolean(), createdAt: z.string(), updatedAt: z.string(),
});
export const StartResearchSchema = z.object({ baseRevision: z.number().int().nonnegative(), plan: ResearchPlanSchema.optional() }).strict();
export const SelectCandidateSchema = z.object({ batchId: z.uuid(), revision: z.number().int(), taskId: z.uuid(), proposalId: z.uuid(), candidateId: z.string() }).strict();
export const ConfirmSelectionSchema = z.object({ requestId: z.uuid().optional(), batchId: z.uuid(), revision: z.number().int(), choices: DecisionSchema.shape.choices.min(1), answers: DecisionSchema.shape.answers }).strict();
export const SearchPartsSchema = z.object({ query: z.string().trim().min(1).max(120) }).strict();
export type Candidate = z.infer<typeof CandidateSchema>;
export type ResearchPlan = z.infer<typeof ResearchPlanSchema>;
export type ModuleSpec = z.infer<typeof ModuleSpecSchema>;
export type ResearchTask = z.infer<typeof ResearchTaskSchema>;
export type ResearchState = z.infer<typeof ResearchStateSchema>;
export type ProposalInput = z.infer<typeof ProposalInputSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
