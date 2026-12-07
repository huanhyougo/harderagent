import { z } from 'zod';

/**
 * Harder 电力树契约。
 * 领域约定：原始 EDA 证据、用户编辑、模板假设、分析估计和测量值必须分开保存；
 * 分析结果不得把估计值标成仿真或实测。
 */

const Id = z.uuid();
const Revision = z.number().int().nonnegative();
const Finite = z.number().finite();
const Positive = Finite.positive();
const NonNegative = Finite.nonnegative();
const Label = z.string().trim().min(1).max(200);
const ShortText = z.string().trim().max(500);
const LongText = z.string().trim().min(1).max(8000);
const HostObjectId = z.string().trim().min(1).max(300);
const Refdes = z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_#-]{0,79}$/, '位号格式无效');
const Hash = z.string().regex(/^[a-f0-9]{64}$/i, '哈希必须是 SHA-256');
const IsoTime = z.string().datetime({ offset: true });
const Tag = z.string().trim().min(1).max(100);

export const PowerPartKindSchema = z.enum([
  'external_source', 'buck', 'ldo', 'load_switch', 'inductor', 'capacitor', 'resistor',
  'load', 'connector', 'test_point', 'other', 'unknown',
]);
export type PowerPartKind = z.infer<typeof PowerPartKindSchema>;

export const PowerPinRoleSchema = z.enum([
  'vin', 'vout', 'en', 'pgood', 'fb', 'sw', 'gnd', 'boot', 'comp', 'ilim', 'ss', 'adj',
  'input', 'output', 'passive', 'unknown',
]);
export type PowerPinRole = z.infer<typeof PowerPinRoleSchema>;

export const RoleSourceSchema = z.enum(['library_map', 'template_map', 'user_edit', 'unresolved']);
export const PartSourceSchema = z.enum(['eda', 'import', 'template', 'manual']);
export const VerificationLevelSchema = z.enum(['analytical_estimate', 'simulation', 'measurement', 'unverified']);
export type VerificationLevel = z.infer<typeof VerificationLevelSchema>;

export const PowerPinSchema = z.object({
  number: z.string().trim().min(1).max(40),
  name: ShortText,
  net: z.string().trim().max(200).nullable(),
  role: PowerPinRoleSchema,
  roleSource: RoleSourceSchema,
  evidence: ShortText,
}).strict().superRefine((pin, ctx) => {
  if (pin.role !== 'unknown' && pin.roleSource === 'unresolved') ctx.addIssue({ code: 'custom', path: ['roleSource'], message: '已识别引脚角色必须有库/模板或用户来源' });
  if (pin.role === 'unknown' && pin.roleSource !== 'unresolved') ctx.addIssue({ code: 'custom', path: ['roleSource'], message: '未知引脚不能声称已有角色映射' });
});
export type PowerPin = z.infer<typeof PowerPinSchema>;

export const PartModelSchema = z.object({
  vinMinV: Positive.nullable().default(null),
  vinMaxV: Positive.nullable().default(null),
  voutMinV: Positive.nullable().default(null),
  voutMaxV: Positive.nullable().default(null),
  voutTypicalV: Positive.nullable().default(null),
  ioutMaxA: Positive.nullable().default(null),
  iinMaxA: Positive.nullable().default(null),
  quiescentCurrentA: NonNegative.nullable().default(null),
  efficiency: Finite.gt(0).max(1).nullable().default(null),
  idleLossW: NonNegative.nullable().default(null),
  uvloV: NonNegative.nullable().default(null),
  dropoutV: NonNegative.nullable().default(null),
  switchingFrequencyHz: Positive.nullable().default(null),
  softStartMs: NonNegative.nullable().default(null),
  thetaJaCPerW: Positive.nullable().default(null),
  tjMaxC: Positive.nullable().default(null),
  powerLossW: NonNegative.nullable().default(null),
  inductanceH: Positive.nullable().default(null),
  saturationCurrentA: Positive.nullable().default(null),
  rmsCurrentA: Positive.nullable().default(null),
  dcrOhm: NonNegative.nullable().default(null),
  capacitanceF: Positive.nullable().default(null),
  ratedVoltageV: Positive.nullable().default(null),
  esrOhm: NonNegative.nullable().default(null),
  eslH: NonNegative.nullable().default(null),
  tolerancePct: NonNegative.max(100).nullable().default(null),
  tempDeratingPct: NonNegative.max(100).nullable().default(null),
  biasDeratingPct: NonNegative.max(100).nullable().default(null),
  resistanceOhm: NonNegative.nullable().default(null),
  controllerResponseTimeS: Positive.nullable().default(null),
  controllerResponseSource: z.enum(['datasheet', 'measured', 'user', 'unknown']).default('unknown'),
  conditions: ShortText.default(''),
  modelSource: z.enum(['datasheet', 'library', 'template', 'user', 'measured', 'unknown']).default('unknown'),
  modelReference: ShortText.default(''),
}).strict().superRefine((model, ctx) => {
  const ranges: Array<[string, number | null, number | null]> = [
    ['vinMinV', model.vinMinV, model.vinMaxV], ['voutMinV', model.voutMinV, model.voutMaxV],
  ];
  for (const [label, min, max] of ranges) if (min != null && max != null && min > max) ctx.addIssue({ code: 'custom', path: [label.replace('MinV', 'MinV')], message: `${label} 最小值不能大于最大值` });
  if (model.voutMinV != null && model.voutTypicalV != null && model.voutMinV > model.voutTypicalV) ctx.addIssue({ code: 'custom', path: ['voutMinV'], message: '输出最小电压不能高于典型电压' });
  if (model.voutMaxV != null && model.voutTypicalV != null && model.voutMaxV < model.voutTypicalV) ctx.addIssue({ code: 'custom', path: ['voutMaxV'], message: '输出最大电压不能低于典型电压' });
  if (model.controllerResponseTimeS != null && model.controllerResponseSource === 'unknown') ctx.addIssue({ code: 'custom', path: ['controllerResponseSource'], message: '响应时间必须声明来源，不能把未知来源当事实' });
});
export type PartModel = z.infer<typeof PartModelSchema>;

export const LoopResponsePointSchema = z.object({
  frequencyHz: Positive,
  gainDb: Finite,
  phaseDeg: Finite,
}).strict();
export const LoopResponseSchema = z.object({
  points: z.array(LoopResponsePointSchema).min(2).max(2000),
  source: z.enum(['imported', 'datasheet', 'measured']),
  reference: LongText,
  conditions: ShortText,
  applicableToStage: z.literal(true),
}).strict().superRefine((loop, ctx) => {
  for (let i = 1; i < loop.points.length; i++) {
    if (loop.points[i].frequencyHz <= loop.points[i - 1].frequencyHz) {
      ctx.addIssue({ code: 'custom', path: ['points', i, 'frequencyHz'], message: '环路响应频率必须严格递增' });
      break;
    }
  }
});
export type LoopResponse = z.infer<typeof LoopResponseSchema>;

export const PartRecordSchema = z.object({
  id: HostObjectId,
  refdes: Refdes,
  name: ShortText,
  mpn: z.string().trim().max(200).nullable(),
  kind: PowerPartKindSchema,
  kindSource: z.enum(['eda_library', 'template', 'user_edit', 'unresolved']),
  library: z.object({
    libraryUuid: z.string().trim().max(100).nullable().default(null),
    deviceUuid: z.string().trim().max(100).nullable().default(null),
    symbolUuid: z.string().trim().max(100).nullable().default(null),
    footprintUuid: z.string().trim().max(100).nullable().default(null),
    mapping: z.enum(['unverified', 'verified']).default('unverified'),
  }).strict(),
  hostIds: z.object({
    componentId: HostObjectId,
    rawPrimitiveId: z.string().trim().max(300).nullable().default(null),
    pageUuid: z.string().trim().max(100).nullable().default(null),
    schematicUuid: z.string().trim().max(100).nullable().default(null),
  }).strict(),
  pins: z.array(PowerPinSchema).max(400),
  properties: z.record(z.string(), z.union([z.string(), z.number().finite(), z.boolean()])),
  model: PartModelSchema,
  locked: z.boolean().default(false),
  sourceHash: Hash,
}).strict().superRefine((part, ctx) => {
  if (new Set(part.pins.map(pin => pin.number)).size !== part.pins.length) ctx.addIssue({ code: 'custom', path: ['pins'], message: '同一器件的引脚编号不能重复' });
  if (part.kind === 'unknown' && part.kindSource !== 'unresolved') ctx.addIssue({ code: 'custom', path: ['kindSource'], message: '未知器件类型不能声称来自库模板' });
});
export type PartRecord = z.infer<typeof PartRecordSchema>;

export const RailSchema = z.object({
  id: HostObjectId,
  name: Label,
  net: z.string().trim().min(1).max(200),
  kind: z.enum(['source', 'converted', 'load', 'ground', 'switch_node', 'feedback', 'unknown']),
  voltageTypicalV: Positive.nullable(),
  voltageMinV: Positive.nullable(),
  voltageMaxV: Positive.nullable(),
  currentMaxA: Positive.nullable(),
  sourcePinRefs: z.array(z.object({ partId: HostObjectId, pin: z.string().max(40), role: PowerPinRoleSchema }).strict()).max(100),
  provenance: z.enum(['source_pin', 'stage_output', 'switch_pin', 'feedback_pin', 'load_pin', 'imported', 'unknown']),
  locked: z.boolean().default(false),
}).strict().superRefine((rail, ctx) => {
  if (rail.voltageMinV != null && rail.voltageTypicalV != null && rail.voltageMinV > rail.voltageTypicalV) ctx.addIssue({ code: 'custom', path: ['voltageMinV'], message: '轨最小电压不能高于典型电压' });
  if (rail.voltageMaxV != null && rail.voltageTypicalV != null && rail.voltageMaxV < rail.voltageTypicalV) ctx.addIssue({ code: 'custom', path: ['voltageMaxV'], message: '轨最大电压不能低于典型电压' });
  if (rail.voltageMinV != null && rail.voltageMaxV != null && rail.voltageMinV > rail.voltageMaxV) ctx.addIssue({ code: 'custom', path: ['voltageMinV'], message: '轨最小电压不能高于最大电压' });
});
export type Rail = z.infer<typeof RailSchema>;

export const StageConstraintsSchema = z.object({
  voutMinV: Positive.nullable().default(null),
  voutMaxV: Positive.nullable().default(null),
  droopMaxV: NonNegative.nullable().default(null),
  rippleMaxV: NonNegative.nullable().default(null),
  overshootMaxV: NonNegative.nullable().default(null),
  recoveryMaxMs: NonNegative.nullable().default(null),
  maxInputCurrentA: Positive.nullable().default(null),
  maxInrushA: Positive.nullable().default(null),
  maxStartupMs: NonNegative.nullable().default(null),
  minPhaseMarginDeg: NonNegative.max(180).nullable().default(null),
  minGainMarginDb: NonNegative.nullable().default(null),
  maxJunctionC: Positive.nullable().default(null),
}).strict().superRefine((constraints, ctx) => {
  if (constraints.voutMinV != null && constraints.voutMaxV != null && constraints.voutMinV > constraints.voutMaxV) ctx.addIssue({ code: 'custom', path: ['voutMinV'], message: '输出下限不能大于上限' });
});
export type StageConstraints = z.infer<typeof StageConstraintsSchema>;

export const ConversionStageSchema = z.object({
  id: HostObjectId,
  partId: HostObjectId,
  refdes: Refdes,
  kind: z.enum(['buck', 'ldo', 'load_switch', 'external_input']),
  inputRailId: HostObjectId.nullable(),
  outputRailId: HostObjectId.nullable(),
  switchRailId: HostObjectId.nullable().default(null),
  feedbackRailId: HostObjectId.nullable().default(null),
  pinNets: z.object({
    vin: z.string().max(200).nullable(), vout: z.string().max(200).nullable(), en: z.string().max(200).nullable(),
    pgood: z.string().max(200).nullable(), fb: z.string().max(200).nullable(), sw: z.string().max(200).nullable(),
    gnd: z.string().max(200).nullable(),
  }).strict(),
  pinRolesResolved: z.boolean(),
  model: PartModelSchema,
  constraints: StageConstraintsSchema,
  loopResponse: LoopResponseSchema.nullable().default(null),
  inductorPartId: HostObjectId.nullable().default(null),
  inputCapacitorPartIds: z.array(HostObjectId).max(100).default([]),
  outputCapacitorPartIds: z.array(HostObjectId).max(100).default([]),
  powerGoodDelayMs: NonNegative.nullable().default(null),
  enableDelayMs: NonNegative.nullable().default(null),
  riseTimeMs: NonNegative.nullable().default(null),
  fallTimeMs: NonNegative.nullable().default(null),
  locked: z.boolean().default(false),
  unknownFields: z.array(Tag).max(50).default([]),
}).strict();
export type ConversionStage = z.infer<typeof ConversionStageSchema>;

export const LoadSchema = z.object({
  id: HostObjectId,
  name: Label,
  railId: HostObjectId,
  partId: HostObjectId.nullable().default(null),
  profileIds: z.array(Id).max(50).default([]),
  currentA: NonNegative.nullable().default(null),
  powerW: NonNegative.nullable().default(null),
  unknownReason: ShortText.nullable().default(null),
  locked: z.boolean().default(false),
}).strict().superRefine((load, ctx) => {
  if (load.currentA == null && load.powerW == null && !load.unknownReason) ctx.addIssue({ code: 'custom', path: ['unknownReason'], message: '未知负载必须记录未知原因' });
  if ((load.currentA != null || load.powerW != null) && load.unknownReason) ctx.addIssue({ code: 'custom', path: ['unknownReason'], message: '已给出数值时不应同时标记为整负载未知' });
});
export type Load = z.infer<typeof LoadSchema>;

export const DecouplingSchema = z.object({
  id: HostObjectId,
  partId: HostObjectId,
  refdes: Refdes,
  railId: HostObjectId,
  returnRailId: HostObjectId.nullable().default(null),
  nominalF: Positive,
  quantity: z.number().int().positive().max(1000).default(1),
  tolerancePct: NonNegative.max(100).nullable().default(null),
  tempDeratingPct: NonNegative.max(100).nullable().default(null),
  biasDeratingPct: NonNegative.max(100).nullable().default(null),
  esrOhm: NonNegative.nullable().default(null),
  eslH: NonNegative.nullable().default(null),
  ratedVoltageV: Positive.nullable().default(null),
  manufacturerConditions: ShortText.default(''),
  unlocked: z.boolean().default(false),
  locked: z.boolean().default(false),
}).strict().superRefine((cap, ctx) => {
  if (cap.locked && cap.unlocked) ctx.addIssue({ code: 'custom', path: ['unlocked'], message: '同一电容不能同时锁定和开放调优' });
});
export type Decoupling = z.infer<typeof DecouplingSchema>;

export const SupplyPathSchema = z.object({
  id: HostObjectId,
  fromRailId: HostObjectId,
  toRailId: HostObjectId,
  resistanceOhm: NonNegative.nullable().default(null),
  inductanceH: NonNegative.nullable().default(null),
  measurementPoint: z.object({
    railId: HostObjectId,
    location: Label,
    method: z.enum(['remote_sense', 'local_probe', 'connector_pin', 'unknown']),
  }).strict().nullable().default(null),
  locked: z.boolean().default(false),
}).strict();
export type SupplyPath = z.infer<typeof SupplyPathSchema>;

export const UnknownSchema = z.object({
  id: HostObjectId,
  nodeId: HostObjectId,
  field: Tag,
  reason: ShortText,
  blocking: z.boolean(),
  source: z.enum(['import', 'analysis', 'user_edit']),
}).strict();
export type UnknownField = z.infer<typeof UnknownSchema>;

export const PowerGraphSchema = z.object({
  format: z.literal('harderagent-power-graph-v1'),
  template: z.enum(['analog-power-ic', 'mcu-digital-control']),
  source: z.object({
    kind: PartSourceSchema,
    projectId: Id,
    projectRevision: Revision,
    sourceHash: Hash,
    capturedAt: IsoTime,
    originLabel: Label,
    host: z.object({
      sessionId: z.uuid().nullable().default(null),
      hostProjectUuid: z.string().max(100).nullable().default(null),
      hostProjectName: z.string().max(200).nullable().default(null),
      pages: z.array(z.object({ uuid: z.string().max(100), name: z.string().max(200) }).strict()).max(100).default([]),
    }).strict(),
    netlistFormat: z.enum(['JLCEDA', 'Protel2', 'harderagent-import-v1']).nullable().default(null),
  }).strict(),
  parts: z.array(PartRecordSchema).max(5000),
  rails: z.array(RailSchema).max(5000),
  stages: z.array(ConversionStageSchema).max(300),
  loads: z.array(LoadSchema).max(2000),
  decoupling: z.array(DecouplingSchema).max(3000),
  supplyPaths: z.array(SupplyPathSchema).max(3000),
  unknowns: z.array(UnknownSchema).max(1000),
  notes: z.array(ShortText).max(200).default([]),
}).strict().superRefine((graph, ctx) => {
  const partIds = new Set(graph.parts.map(p => p.id));
  const railIds = new Set(graph.rails.map(r => r.id));
  const unique = (values: string[], path: (string | number)[], label: string) => {
    if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', path, message: `${label} ID 不能重复` });
  };
  unique(graph.parts.map(p => p.id), ['parts'], '器件');
  unique(graph.rails.map(r => r.id), ['rails'], '电源轨');
  unique(graph.stages.map(s => s.id), ['stages'], '变换级');
  unique(graph.loads.map(l => l.id), ['loads'], '负载');
  unique(graph.decoupling.map(c => c.id), ['decoupling'], '去耦电容');
  unique(graph.supplyPaths.map(p => p.id), ['supplyPaths'], '供电路径');
  unique(graph.unknowns.map(u => u.id), ['unknowns'], '未知项');
  unique(graph.rails.flatMap(r => r.sourcePinRefs.map(ref => `${ref.partId}:${ref.pin}`)), ['rails'], '同一电源引脚引用');
  for (const [index, stage] of graph.stages.entries()) {
    if (!partIds.has(stage.partId)) ctx.addIssue({ code: 'custom', path: ['stages', index, 'partId'], message: `变换级 ${stage.refdes} 引用了不存在的器件` });
    for (const [key, railId] of [['inputRailId', stage.inputRailId], ['outputRailId', stage.outputRailId], ['switchRailId', stage.switchRailId], ['feedbackRailId', stage.feedbackRailId]] as const) {
      if (railId && !railIds.has(railId)) ctx.addIssue({ code: 'custom', path: ['stages', index, key], message: `变换级 ${stage.refdes} 引用了不存在的电源轨` });
    }
    if (stage.inductorPartId && !partIds.has(stage.inductorPartId)) ctx.addIssue({ code: 'custom', path: ['stages', index, 'inductorPartId'], message: '电感引用不存在' });
    for (const [key, ids] of [['inputCapacitorPartIds', stage.inputCapacitorPartIds], ['outputCapacitorPartIds', stage.outputCapacitorPartIds]] as const) {
      for (const id of ids) if (!partIds.has(id)) ctx.addIssue({ code: 'custom', path: ['stages', index, key], message: `${stage.refdes} 的电容器件引用不存在` });
    }
  }
  for (const [index, rail] of graph.rails.entries()) {
    for (const ref of rail.sourcePinRefs) {
      if (!partIds.has(ref.partId)) ctx.addIssue({ code: 'custom', path: ['rails', index, 'sourcePinRefs'], message: `电源轨 ${rail.name} 引用了不存在的器件` });
    }
  }
  for (const [index, load] of graph.loads.entries()) {
    if (!railIds.has(load.railId)) ctx.addIssue({ code: 'custom', path: ['loads', index, 'railId'], message: `负载 ${load.name} 引用了不存在的电源轨` });
    if (load.partId && !partIds.has(load.partId)) ctx.addIssue({ code: 'custom', path: ['loads', index, 'partId'], message: '负载器件引用不存在' });
  }
  for (const [index, cap] of graph.decoupling.entries()) {
    if (!partIds.has(cap.partId) || !railIds.has(cap.railId)) ctx.addIssue({ code: 'custom', path: ['decoupling', index], message: `电容 ${cap.refdes} 引用了不存在的器件或电源轨` });
    if (cap.returnRailId == null) ctx.addIssue({ code: 'custom', path: ['decoupling', index, 'returnRailId'], message: `电容 ${cap.refdes} 必须绑定实际回流轨，不能按未知回流计入去耦` });
    else if (!railIds.has(cap.returnRailId)) ctx.addIssue({ code: 'custom', path: ['decoupling', index, 'returnRailId'], message: `电容 ${cap.refdes} 的回流轨不存在` });
  }
  for (const [index, path] of graph.supplyPaths.entries()) {
    if (!railIds.has(path.fromRailId) || !railIds.has(path.toRailId)) ctx.addIssue({ code: 'custom', path: ['supplyPaths', index], message: '供电路径引用了不存在的电源轨' });
  }
  const nodeIds = new Set<string>([
    ...graph.parts.map(item => item.id), ...graph.rails.map(item => item.id),
    ...graph.stages.map(item => item.id), ...graph.loads.map(item => item.id),
    ...graph.decoupling.map(item => item.id), ...graph.supplyPaths.map(item => item.id),
  ]);
  for (const [index, unknown] of graph.unknowns.entries()) {
    if (!nodeIds.has(unknown.nodeId)) ctx.addIssue({ code: 'custom', path: ['unknowns', index, 'nodeId'], message: '未知项引用了不存在的节点' });
  }
});
export type PowerGraph = z.infer<typeof PowerGraphSchema>;

export const SequenceNodeSchema = z.object({
  id: HostObjectId,
  kind: z.enum(['stage', 'rail', 'pin']),
  label: Label,
  stageId: HostObjectId.nullable().default(null),
  railId: HostObjectId.nullable().default(null),
  refdes: Refdes.nullable().default(null),
  pin: PowerPinRoleSchema.nullable().default(null),
  thresholdV: Positive.nullable().default(null),
  actualDelayMs: NonNegative.nullable().default(null),
  riseTimeMs: NonNegative.nullable().default(null),
  fallTimeMs: NonNegative.nullable().default(null),
}).strict();
export type SequenceNode = z.infer<typeof SequenceNodeSchema>;

export const SequenceEdgeSchema = z.object({
  id: HostObjectId,
  from: HostObjectId,
  to: HostObjectId,
  kind: z.enum(['enable', 'pgood', 'power', 'dependency', 'feedback']),
  minDelayMs: NonNegative.nullable().default(null),
  maxDelayMs: NonNegative.nullable().default(null),
  locked: z.boolean().default(false),
  evidence: ShortText.default(''),
}).strict().superRefine((edge, ctx) => {
  if (edge.minDelayMs != null && edge.maxDelayMs != null && edge.minDelayMs > edge.maxDelayMs) ctx.addIssue({ code: 'custom', path: ['minDelayMs'], message: '最小延时不能大于最大延时' });
});
export type SequenceEdge = z.infer<typeof SequenceEdgeSchema>;

export const SequenceGraphSchema = z.object({
  format: z.literal('harderagent-sequence-graph-v1'),
  nodes: z.array(SequenceNodeSchema).max(2000),
  edges: z.array(SequenceEdgeSchema).max(4000),
  requirements: z.array(z.object({
    id: HostObjectId,
    upstreamNodeId: HostObjectId,
    downstreamNodeId: HostObjectId,
    relation: z.enum(['pgood_before_enable', 'power_before_enable', 'enable_after_power', 'delay']),
    minDelayMs: NonNegative.nullable().default(null),
    maxDelayMs: NonNegative.nullable().default(null),
    locked: z.boolean().default(false),
    evidence: ShortText.default(''),
  }).strict()).max(1000).default([]),
}).strict().superRefine((graph, ctx) => {
  const nodeIds = new Set(graph.nodes.map(n => n.id));
  if (nodeIds.size !== graph.nodes.length) ctx.addIssue({ code: 'custom', path: ['nodes'], message: '序列节点 ID 不能重复' });
  for (const [index, edge] of graph.edges.entries()) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) ctx.addIssue({ code: 'custom', path: ['edges', index], message: '序列边引用了不存在的节点' });
  }
  for (const [index, rule] of graph.requirements.entries()) {
    if (!nodeIds.has(rule.upstreamNodeId) || !nodeIds.has(rule.downstreamNodeId)) ctx.addIssue({ code: 'custom', path: ['requirements', index], message: '序列要求引用了不存在的节点' });
  }
});
export type SequenceGraph = z.infer<typeof SequenceGraphSchema>;
export type SequenceRequirement = SequenceGraph['requirements'][number];

export const LoadStateSchema = z.object({
  id: Tag,
  label: Label,
  currentA: NonNegative.nullable().default(null),
  powerW: NonNegative.nullable().default(null),
  durationS: NonNegative.nullable().default(null),
  note: ShortText.default(''),
}).strict().superRefine((state, ctx) => {
  if (state.currentA == null && state.powerW == null) ctx.addIssue({ code: 'custom', message: '工作状态必须给出电流或功率' });
});
export type LoadState = z.infer<typeof LoadStateSchema>;
export const LoadPulseSchema = z.object({
  id: Tag,
  startS: NonNegative,
  endS: Positive,
  startCurrentA: NonNegative,
  endCurrentA: NonNegative,
  slewAps: Positive,
  triggerProfileId: z.string().max(200).nullable().default(null),
  note: ShortText.default(''),
}).strict().superRefine((pulse, ctx) => {
  if (pulse.endS <= pulse.startS) ctx.addIssue({ code: 'custom', path: ['endS'], message: '脉冲结束时间必须大于开始时间' });
  if (pulse.triggerProfileId === pulse.id) ctx.addIssue({ code: 'custom', path: ['triggerProfileId'], message: '脉冲不能触发自身' });
});
export type LoadPulse = z.infer<typeof LoadPulseSchema>;
export const LoadSampleSchema = z.object({
  timeS: NonNegative,
  currentA: NonNegative.nullable().default(null),
  powerW: NonNegative.nullable().default(null),
  value: NonNegative.nullable().default(null),
  unit: z.enum(['A', 'mA', 'W', 'mW']).nullable().default(null),
  source: z.object({
    kind: z.enum(['measurement', 'instrument', 'datasheet', 'imported_waveform']),
    name: Label,
    testPoint: ShortText.nullable().default(null),
    bandwidthHz: Positive.nullable().default(null),
    probe: ShortText.nullable().default(null),
  }).strict(),
}).strict().superRefine((sample, ctx) => {
  if (sample.currentA == null && sample.powerW == null) ctx.addIssue({ code: 'custom', message: '采样点必须给出电流或功率' });
  if (sample.unit == null && sample.value != null) ctx.addIssue({ code: 'custom', path: ['unit'], message: '测量值必须声明单位' });
});
export type LoadSample = z.infer<typeof LoadSampleSchema>;

export const LoadProfileSchema = z.object({
  id: Id,
  name: Label,
  railId: HostObjectId,
  loadId: HostObjectId.nullable().default(null),
  kind: z.enum(['operating_states', 'pulses', 'measured_samples']),
  states: z.array(LoadStateSchema).max(200).default([]),
  pulses: z.array(LoadPulseSchema).max(500).default([]),
  samples: z.array(LoadSampleSchema).max(20000).default([]),
  origin: z.enum(['user', 'template', 'measurement_import']),
  holdPolicy: z.enum(['last', 'zero']).default('last'),
  sourceNote: ShortText.default(''),
  createdAt: IsoTime,
  updatedAt: IsoTime,
}).strict().superRefine((profile, ctx) => {
  if (profile.kind === 'operating_states' && profile.states.length === 0) ctx.addIssue({ code: 'custom', path: ['states'], message: '工作状态型负载至少需要一个状态' });
  if (profile.kind === 'pulses' && profile.pulses.length === 0) ctx.addIssue({ code: 'custom', path: ['pulses'], message: '脉冲型负载至少需要一个脉冲' });
  if (profile.kind === 'measured_samples' && profile.samples.length < 2) ctx.addIssue({ code: 'custom', path: ['samples'], message: '测量负载至少需要两个采样点' });
  for (let i = 1; i < profile.samples.length; i++) {
    if (profile.samples[i].timeS <= profile.samples[i - 1].timeS) {
      ctx.addIssue({ code: 'custom', path: ['samples', i, 'timeS'], message: '测量采样时间必须严格递增' });
      break;
    }
  }
  const stateIds = new Set(profile.states.map(s => s.id));
  if (stateIds.size !== profile.states.length) ctx.addIssue({ code: 'custom', path: ['states'], message: '工作状态 ID 不能重复' });
  const pulseIds = new Set(profile.pulses.map(p => p.id));
  if (pulseIds.size !== profile.pulses.length) ctx.addIssue({ code: 'custom', path: ['pulses'], message: '脉冲 ID 不能重复' });
  const orderedPulses = [...profile.pulses].sort((a, b) => a.startS - b.startS);
  for (let i = 1; i < orderedPulses.length; i++) {
    if (orderedPulses[i].startS < orderedPulses[i - 1].endS) ctx.addIssue({ code: 'custom', path: ['pulses', i], message: '当前波形语义为顺序脉冲，重叠脉冲会制造不明确的相加峰值；请拆分为独立负载或顺序时段' });
  }
  for (const [index, pulse] of profile.pulses.entries()) {
    if (pulse.triggerProfileId && !pulseIds.has(pulse.triggerProfileId)) ctx.addIssue({ code: 'custom', path: ['pulses', index, 'triggerProfileId'], message: '触发引用了本配置中不存在的脉冲' });
    const deltaCurrent = Math.abs(pulse.endCurrentA - pulse.startCurrentA);
    const transition = deltaCurrent / pulse.slewAps;
    if (transition > pulse.endS - pulse.startS + 1e-12) ctx.addIssue({ code: 'custom', path: ['pulses', index, 'slewAps'], message: '有限斜率在脉冲窗口内无法完成该电流跃迁' });
  }
});
export type LoadProfile = z.infer<typeof LoadProfileSchema>;

export const ScenarioBindingSchema = z.object({
  profileId: Id,
  railId: HostObjectId,
  startOffsetS: NonNegative.default(0),
  durationS: Positive,
  enabled: z.boolean().default(true),
}).strict();
export const OperatingScenarioSchema = z.object({
  id: Id,
  name: Label,
  mode: z.enum(['independent', 'simultaneous', 'staggered']),
  bindings: z.array(ScenarioBindingSchema).max(200),
  triggers: z.array(z.object({
    profileId: Id,
    afterProfileId: Id,
    delayS: NonNegative,
  }).strict()).max(200).default([]),
  durationS: Positive,
  environment: z.object({
    ambientC: Finite.nullable().default(null),
    inputVoltageV: Positive.nullable().default(null),
    airflow: z.enum(['still', 'low', 'forced', 'unknown']).default('unknown'),
    testPointNote: ShortText.default(''),
  }).strict(),
  thresholds: z.object({
    measurementBandwidthHz: Positive.nullable().default(null),
    measurementWindowStartS: NonNegative.nullable().default(null),
    measurementWindowEndS: Positive.nullable().default(null),
    measurementPoint: ShortText.default(''),
  }).strict(),
  source: z.enum(['user', 'generated', 'test']).default('user'),
  createdAt: IsoTime,
  updatedAt: IsoTime,
}).strict().superRefine((scenario, ctx) => {
  const profileIds = scenario.bindings.map(b => b.profileId);
  if (new Set(profileIds).size !== profileIds.length) ctx.addIssue({ code: 'custom', path: ['bindings'], message: '同一场景不能重复绑定同一负载配置' });
  if (scenario.bindings.length === 0) ctx.addIssue({ code: 'custom', path: ['bindings'], message: '场景至少绑定一个负载配置' });
  if (scenario.thresholds.measurementWindowStartS != null && scenario.thresholds.measurementWindowEndS != null && scenario.thresholds.measurementWindowEndS <= scenario.thresholds.measurementWindowStartS) {
    ctx.addIssue({ code: 'custom', path: ['thresholds', 'measurementWindowEndS'], message: '测量窗口结束必须大于开始' });
  }
  const ids = new Set(profileIds);
  for (const [index, trigger] of scenario.triggers.entries()) {
    if (!ids.has(trigger.profileId) || !ids.has(trigger.afterProfileId)) ctx.addIssue({ code: 'custom', path: ['triggers', index], message: '场景触发引用了未绑定配置' });
    if (trigger.profileId === trigger.afterProfileId) ctx.addIssue({ code: 'custom', path: ['triggers', index], message: '配置不能触发自身' });
  }
});
export type OperatingScenario = z.infer<typeof OperatingScenarioSchema>;

export const EngineKindSchema = z.enum(['ngspice', 'matlab']);
export type EngineKind = z.infer<typeof EngineKindSchema>;
export const EngineAvailabilitySchema = z.object({
  engine: EngineKindSchema,
  available: z.boolean(),
  capability: z.enum(['unsupported_v1', 'experimental_single_stage', 'verified_multirail_analog_digital']),
  version: z.string().max(200).nullable(),
  reason: LongText,
  checkedAt: IsoTime,
  products: z.array(z.string().max(200)).max(200).default([]),
  fidelity: LongText,
});
export type EngineAvailability = z.infer<typeof EngineAvailabilitySchema>;

export const AnalysisDomainSchema = z.object({
  status: z.enum(['pass', 'fail', 'unknown', 'not_applicable']),
  level: VerificationLevelSchema,
  summary: ShortText,
  evidence: z.array(ShortText).max(100).default([]),
});
export type AnalysisDomain = z.infer<typeof AnalysisDomainSchema>;

export const RailBudgetSchema = z.object({
  railId: HostObjectId,
  name: Label,
  kind: z.enum(['source', 'converted', 'load', 'ground', 'switch_node', 'feedback', 'unknown']),
  voltageV: Positive.nullable(),
  knownCurrentA: NonNegative.nullable(),
  knownPowerW: NonNegative.nullable(),
  unknownLoads: z.number().int().nonnegative(),
  inputCurrentA: NonNegative.nullable(),
  limitA: Positive.nullable(),
  status: z.enum(['pass', 'fail', 'unknown', 'not_applicable']),
  lowerBoundOnly: z.boolean(),
  evidence: z.array(ShortText).max(100),
});
export type RailBudget = z.infer<typeof RailBudgetSchema>;
export const NodeDiagnosisSchema = z.object({
  id: HostObjectId,
  kind: z.enum(['rail', 'stage', 'inductor', 'capacitor', 'thermal', 'loop', 'sequence', 'waveform']),
  refdes: Refdes.nullable().default(null),
  status: z.enum(['pass', 'fail', 'unknown', 'not_applicable']),
  metric: ShortText,
  measuredOrEstimated: Finite.nullable(),
  limit: Finite.nullable(),
  unit: z.string().max(30).nullable(),
  evidence: z.array(ShortText).max(100),
  estimate: z.boolean().default(false),
});
export type NodeDiagnosis = z.infer<typeof NodeDiagnosisSchema>;

export const WaveformMetricSchema = z.object({
  railId: HostObjectId,
  metric: z.enum(['droop', 'ripple', 'overshoot', 'recovery']),
  value: Finite.nullable(),
  unit: z.string().max(20),
  limit: Finite.nullable(),
  status: z.enum(['pass', 'fail', 'unknown', 'not_applicable']),
  kind: z.literal('analytical_bound'),
  windowStartS: NonNegative.nullable(),
  windowEndS: Positive.nullable(),
  bandwidthHz: Positive.nullable(),
  point: ShortText,
  evidence: z.array(ShortText).max(50),
}).strict();
export type WaveformMetric = z.infer<typeof WaveformMetricSchema>;

export const LoopMetricSchema = z.object({
  stageId: HostObjectId,
  status: z.enum(['pass', 'fail', 'unknown', 'not_applicable', 'unstable']),
  phaseMarginDeg: Finite.nullable(),
  gainMarginDb: Finite.nullable(),
  crossings: z.number().int().nonnegative(),
  phaseCrossings: z.number().int().nonnegative(),
  conservative: z.literal(true),
  source: z.enum(['imported', 'datasheet', 'measured', 'none']),
  evidence: z.array(ShortText).max(50),
}).strict();
export type LoopMetric = z.infer<typeof LoopMetricSchema>;

export const EngineRunResultSchema = z.object({
  id: Id,
  engine: EngineKindSchema,
  template: z.enum(['analog-power-ic', 'mcu-digital-control']),
  status: z.enum(['completed', 'failed', 'unavailable', 'cancelled', 'timeout']),
  available: z.boolean(),
  fidelity: LongText,
  version: z.string().max(200).nullable(),
  artifactNames: z.array(z.string().max(300)).max(20),
  metrics: z.record(z.string(), Finite).default({}),
  error: LongText.nullable(),
  startedAt: IsoTime,
  finishedAt: IsoTime,
}).strict();
export type EngineRunResult = z.infer<typeof EngineRunResultSchema>;

export const FrozenBaselineSchema = z.object({
  requirementRevision: Revision,
  designRevision: Revision,
  designId: Id,
  graphHash: Hash,
  sequenceHash: Hash,
  scenarioHash: Hash,
  modelVersion: z.string().max(100),
  engineVersions: z.record(z.string(), z.string().max(200)),
  thresholdsHash: Hash,
  frozenAt: IsoTime,
}).strict();
export type FrozenBaseline = z.infer<typeof FrozenBaselineSchema>;

export const AnalysisResultSchema = z.object({
  format: z.literal('harderagent-power-analysis-v1'),
  status: z.enum(['pass', 'fail', 'unknown']),
  verificationLevel: z.literal('analytical_estimate'),
  verified: z.boolean(),
  scenarioHash: Hash,
  evaluatedGraphHash: Hash,
  evaluatedSequenceHash: Hash,
  baseline: FrozenBaselineSchema,
  domains: z.object({
    power: AnalysisDomainSchema, regulators: AnalysisDomainSchema, inductors: AnalysisDomainSchema,
    capacitors: AnalysisDomainSchema, waveform: AnalysisDomainSchema, sequence: AnalysisDomainSchema,
    loop: AnalysisDomainSchema, thermal: AnalysisDomainSchema, startup: AnalysisDomainSchema,
  }).strict(),
  railBudgets: z.array(RailBudgetSchema).max(200),
  nodes: z.array(NodeDiagnosisSchema).max(2000),
  waveformMetrics: z.array(WaveformMetricSchema).max(1000),
  loopMetrics: z.array(LoopMetricSchema).max(300),
  engineRuns: z.array(EngineRunResultSchema).max(20),
  blockingUnknowns: z.array(ShortText).max(1000),
  notes: z.array(ShortText).max(200),
}).strict();
export type AnalysisResult = z.infer<typeof AnalysisResultSchema>;

export const ClosedLoopEngineSchema = z.enum(['ngspice', 'matlab']);
export const ClosedLoopModeSchema = z.enum(['analog', 'digital']);
export const ClosedLoopArtifactSchema = z.object({ name: z.string().max(300), path: z.string().max(1000), bytes: z.number().int().nonnegative() }).strict();
export const ClosedLoopLimitsSchema = z.object({
  rails: z.array(z.object({
    railId: HostObjectId,
    droopMaxV: Positive.nullable().default(null),
    overshootMaxV: Positive.nullable().default(null),
    recoveryMaxMs: Positive.nullable().default(null),
    minVoltageV: Positive.nullable().default(null),
  }).strict()).max(200).default([]),
  source: z.object({
    minVoltageV: Positive.nullable().default(null),
    maxStartupCurrentA: Positive.nullable().default(null),
    maxSteadyCurrentA: Positive.nullable().default(null),
  }).strict().default({ minVoltageV: null, maxStartupCurrentA: null, maxSteadyCurrentA: null }),
}).strict();
export type ClosedLoopLimits = z.infer<typeof ClosedLoopLimitsSchema>;
/** Opaque but validated template payload; worker owns exact physical fields. No electrical defaults are filled here. */
export const ClosedLoopTemplatePayloadSchema = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  if (value.template !== 'average-multirail-v1') ctx.addIssue({ code: 'custom', path: ['template'], message: '不支持的闭环模板版本' });
  if (!value.source || typeof value.source !== 'object') ctx.addIssue({ code: 'custom', path: ['source'], message: '必须显式提供源参数' });
  if (!value.simulation || typeof value.simulation !== 'object') ctx.addIssue({ code: 'custom', path: ['simulation'], message: '必须显式提供仿真参数' });
  if (!Array.isArray(value.stagePaths)) ctx.addIssue({ code: 'custom', path: ['stagePaths'], message: '必须显式提供级路径参数' });
});
export const ClosedLoopConfigSchema = z.object({
  engine: ClosedLoopEngineSchema,
  mode: ClosedLoopModeSchema,
  template: ClosedLoopTemplatePayloadSchema,
  limits: ClosedLoopLimitsSchema,
  templateName: z.string().trim().min(1).max(200).nullable().default(null),
}).strict();
export type ClosedLoopConfig = z.infer<typeof ClosedLoopConfigSchema>;
export const ClosedLoopEvidenceSchema = z.object({
  id: Id,
  engine: ClosedLoopEngineSchema,
  mode: ClosedLoopModeSchema,
  status: z.enum(['completed', 'failed', 'unsupported', 'cancelled', 'timeout', 'queued', 'running', 'interrupted']),
  fidelity: LongText,
  version: z.string().max(300).nullable(),
  startedAt: IsoTime.nullable(),
  finishedAt: IsoTime.nullable(),
  durationMs: NonNegative.nullable(),
  artifacts: z.array(ClosedLoopArtifactSchema).max(200).default([]),
  tracePath: z.string().max(1000).nullable().default(null),
  metrics: z.record(z.string(), z.unknown()).nullable().default(null),
  assumptions: z.array(ShortText).max(100).default([]),
  warnings: z.array(ShortText).max(200).default([]),
  scope: z.string().max(200).nullable().default(null),
  inputHashes: z.record(z.string(), z.string().max(200)).default({}),
  unsupportedReason: LongText.nullable().default(null),
  error: LongText.nullable().default(null),
  raw: z.record(z.string(), z.unknown()).nullable().default(null),
}).strict();
export type ClosedLoopEvidence = z.infer<typeof ClosedLoopEvidenceSchema>;
export const ClosedLoopTemplateRecordSchema = z.object({
  id: Id, projectId: Id, name: Label, engine: ClosedLoopEngineSchema, mode: ClosedLoopModeSchema,
  template: ClosedLoopTemplatePayloadSchema, limits: ClosedLoopLimitsSchema, hash: Hash, createdAt: IsoTime, updatedAt: IsoTime,
}).strict();
export type ClosedLoopTemplateRecord = z.infer<typeof ClosedLoopTemplateRecordSchema>;
export const ClosedLoopComparisonSchema = z.object({
  baselineRunId: Id.nullable(), candidateRunId: Id.nullable(),
  baselineStatus: ClosedLoopEvidenceSchema.shape.status, candidateStatus: ClosedLoopEvidenceSchema.shape.status,
  absolute: z.record(z.string(), Finite).default({}),
  relative: z.record(z.string(), Finite).nullable().default(null),
  hardLimitViolations: z.array(ShortText).max(100).default([]),
  coverageNotes: z.array(ShortText).max(100).default([]),
  averagedTransientPass: z.boolean().default(false),
}).strict();
export type ClosedLoopComparison = z.infer<typeof ClosedLoopComparisonSchema>;

export const AnalysisRunSchema = z.object({
  id: Id,
  projectId: Id,
  designId: Id,
  scenarioId: Id.nullable(),
  scenarioHash: Hash,
  status: z.enum(['queued', 'running', 'cancelling', 'cancelled', 'completed', 'failed', 'interrupted']),
  request: z.record(z.string(), z.unknown()),
  result: AnalysisResultSchema.nullable(),
  closedLoop: ClosedLoopEvidenceSchema.nullable().default(null),
  closedLoopConfig: ClosedLoopConfigSchema.nullable().default(null),
  error: LongText.nullable(),
  recoveryRequired: z.boolean().default(false),
  createdAt: IsoTime,
  updatedAt: IsoTime,
});
export type AnalysisRun = z.infer<typeof AnalysisRunSchema>;

export const ParallelDeviceSpecSchema = z.object({
  libraryUuid: z.string().trim().min(1).max(200),
  deviceUuid: z.string().trim().min(1).max(200),
  symbolUuid: z.string().trim().min(1).max(200).nullable().default(null),
  footprintUuid: z.string().trim().min(1).max(200).nullable().default(null),
  name: z.string().trim().min(1).max(200),
  mpn: z.string().trim().min(1).max(200),
  manufacturer: z.string().trim().max(200).nullable().default(null),
  supplierPart: z.string().trim().min(1).max(200),
  supplierFootprint: z.string().trim().min(1).max(200),
  refdes: Refdes.optional(),
}).strict();

export const CapacitorCandidateSchema = z.object({
  id: Tag,
  capacitorId: HostObjectId,
  actionKind: z.enum(['change_value', 'add_parallel_capacitor']).default('change_value'),
  mpn: z.string().trim().min(1).max(200),
  capacitanceF: Positive,
  esrOhm: NonNegative,
  eslH: NonNegative,
  ratedVoltageV: Positive,
  tolerancePct: NonNegative.max(100),
  tempDeratingPct: NonNegative.max(100),
  biasDeratingPct: NonNegative.max(100),
  conditions: ShortText,
  evidence: ShortText,
  parallelDevice: ParallelDeviceSpecSchema.nullable().default(null),
}).strict().superRefine((value, ctx) => {
  if (value.actionKind === 'add_parallel_capacitor' && !value.parallelDevice) {
    ctx.addIssue({ code: 'custom', path: ['parallelDevice'], message: '并联电容动作必须提供真实库器件 parallelDevice（libraryUuid/deviceUuid/Supplier Part/Supplier Footprint）' });
  }
});
export type CapacitorCandidate = z.infer<typeof CapacitorCandidateSchema>;

export const OptimizationConstraintSchema = z.object({
  unlockedCapacitorIds: z.array(HostObjectId).max(500).default([]),
  candidateCapacitors: z.array(CapacitorCandidateSchema).max(30).default([]),
  candidateCapacitanceF: z.array(Positive).max(20).default([]),
  candidateVoltageRatingV: z.array(Positive).max(20).default([]),
  allowPinChangeSubstitution: z.boolean().default(false),
  maxRounds: z.number().int().min(1).max(3).default(3),
  maxDurationMs: z.number().int().min(1000).max(600000).default(300000),
  requireStableBeforeApply: z.boolean().default(true),
}).strict().superRefine((value, ctx) => {
  if (!value.candidateCapacitors.length && !value.candidateCapacitanceF.length) ctx.addIssue({ code: 'custom', path: ['candidateCapacitors'], message: '至少需要一个有物料的候选电容或明确的数值扫描' });
  if (value.candidateCapacitors.some(candidate => !value.unlockedCapacitorIds.includes(candidate.capacitorId))) ctx.addIssue({ code: 'custom', path: ['candidateCapacitors'], message: '每个候选电容都必须属于显式解锁集合' });
});
export type OptimizationConstraint = z.infer<typeof OptimizationConstraintSchema>;

export const OptimizationEditSchema = z.object({
  kind: z.enum(['change_capacitance', 'change_esr', 'change_esl', 'change_voltage_rating', 'change_compensation', 'change_feedback', 'change_digital_gain', 'change_feedback_divider', 'add_parallel_capacitor', 'part_substitution']),
  partId: HostObjectId,
  refdes: Refdes,
  field: ShortText,
  before: z.union([Finite, z.string().max(200)]),
  after: z.union([Finite, z.string().max(200)]),
  preservesVout: z.boolean(),
  pinChange: z.boolean().default(false),
  requiresReview: z.boolean().default(false),
  physicalCandidate: z.boolean().default(false),
  mpnBefore: z.string().max(200).nullable().default(null),
  mpnAfter: z.string().max(200).nullable().default(null),
  conditionsAfter: ShortText.default(''),
  candidateData: CapacitorCandidateSchema.nullable().default(null),
}).strict();

export const OptimizationProposalSchema = z.object({
  id: Id,
  rank: z.number().int().min(1).max(3),
  name: Label,
  status: z.enum(['applicable', 'rejected', 'unverified']),
  summary: LongText,
  edits: z.array(OptimizationEditSchema).min(1).max(50),
  analysis: AnalysisResultSchema,
  improvement: z.object({
    worstDroopBeforeV: Finite.nullable(),
    worstDroopAfterV: Finite.nullable(),
    upstreamCurrentBeforeA: Finite.nullable(),
    upstreamCurrentAfterA: Finite.nullable(),
    costDelta: Finite.nullable(),
    changeCount: z.number().int().nonnegative(),
  }).strict(),
  hardLimitViolations: z.array(ShortText).max(100),
  tradeoffs: z.array(ShortText).max(200),
  verifiedOptimization: z.boolean(),
  rejectionReasons: z.array(ShortText).max(100),
  closedLoopBaseline: ClosedLoopEvidenceSchema.nullable().default(null),
  closedLoopCandidate: ClosedLoopEvidenceSchema.nullable().default(null),
  closedLoopComparison: ClosedLoopComparisonSchema.nullable().default(null),
  verificationScope: z.enum(['analytical_only', 'averaged_transient', 'full_v1']).default('analytical_only'),
  missingCoverage: z.array(ShortText).max(100).default([]),
}).strict();
export type OptimizationProposal = z.infer<typeof OptimizationProposalSchema>;

export const OptimizationRunSchema = z.object({
  id: Id,
  projectId: Id,
  designId: Id,
  baselineAnalysisId: Id,
  constraints: OptimizationConstraintSchema,
  status: z.enum(['queued', 'running', 'cancelling', 'completed', 'unknown', 'failed', 'cancelled', 'interrupted']),
  proposals: z.array(OptimizationProposalSchema).max(3),
  termination: z.object({
    rounds: z.number().int().nonnegative(),
    stopReason: z.enum(['max_rounds', 'improvement_plateau', 'budget_exhausted', 'no_candidate', 'cancelled', 'interrupted', 'unsupported']),
    detail: ShortText,
  }).strict(),
  verified: z.boolean(),
  createdAt: IsoTime,
  updatedAt: IsoTime.optional(),
  closedLoopConfig: ClosedLoopConfigSchema.nullable().default(null),
  closedLoopBaseline: ClosedLoopEvidenceSchema.nullable().default(null),
  frozenHashes: z.record(z.string(), z.string().max(200)).default({}),
  missingCoverage: z.array(ShortText).max(100).default([]),
  progress: z.object({ phase: ShortText, completed: z.number().int().nonnegative(), total: z.number().int().nonnegative(), message: ShortText }).strict().nullable().default(null),
  error: LongText.nullable().default(null),
  recoveryRequired: z.boolean().default(false),
}).strict();
export type OptimizationRun = z.infer<typeof OptimizationRunSchema>;

export const MeasurementConditionsSchema = z.object({
  testPoint: Label,
  probe: ShortText,
  bandwidthHz: Positive.nullable(),
  voltageRangeV: Positive.nullable(),
  currentRangeA: Positive.nullable(),
  ambientC: Finite.nullable(),
  loadDescription: ShortText,
  environment: ShortText,
  timeAlignmentS: NonNegative,
  designRevision: Revision,
  scenarioHash: Hash.nullable(),
  inputVoltageV: Positive.nullable(),
  notes: ShortText,
}).strict();
export type MeasurementConditions = z.infer<typeof MeasurementConditionsSchema>;

export const MeasurementImportSchema = z.object({
  fileName: z.string().trim().min(1).max(300),
  csvText: z.string().min(1).max(5_000_000),
  conditions: MeasurementConditionsSchema,
}).strict();

export const MeasurementRecordSchema = z.object({
  id: Id,
  projectId: Id,
  designId: Id,
  conditions: MeasurementConditionsSchema,
  axis: z.enum(['time', 'frequency']),
  columns: z.array(z.object({ name: z.string().max(100), unit: z.string().max(30), rawUnit: z.string().max(30), kind: z.enum(['time', 'voltage', 'current', 'temperature', 'frequency', 'other']) }).strict()).min(1).max(20),
  rows: z.number().int().positive(),
  series: z.array(z.object({ column: z.string().max(100), unit: z.string().max(30), rawUnit: z.string().max(30), min: Finite, max: Finite, values: z.array(Finite).max(100000) }).strict()).max(20),
  rawCsvText: z.string().min(1).max(5_000_000),
  sourceHash: Hash,
  importedAt: IsoTime,
  comparison: z.object({
    match: z.enum(['matched', 'mismatch', 'no_baseline']),
    reasons: z.array(ShortText).max(50),
    absolute: z.record(z.string(), Finite).default({}),
    absoluteUnits: z.record(z.string(), z.string().max(30)).default({}),
    relative: z.record(z.string(), Finite).nullable().default(null),
    relativeUnit: z.literal('percent').default('percent'),
    zeroBaseline: z.boolean().default(false),
    sideBySideOnly: z.boolean().default(false),
  }).strict(),
}).strict();
export type MeasurementRecord = z.infer<typeof MeasurementRecordSchema>;

export const PowerEdaWriteTargetSchema = z.object({
  sessionId: Id,
  hostProjectUuid: z.string().min(1).max(100),
  hostProjectPath: z.string().min(1).max(2000),
  pageUuids: z.array(HostObjectId).max(100).min(1),
  expectedSourceHash: Hash,
}).strict();
export type PowerEdaWriteTarget = z.infer<typeof PowerEdaWriteTargetSchema>;
export const PowerEdaWritebackBaselineSchema = z.object({
  designId: Id, readSourceHash: Hash, writebackHash: Hash,
  sessionId: Id, hostProjectUuid: z.string().min(1).max(100), hostProjectPath: z.string().min(1).max(2000),
  pageUuids: z.array(HostObjectId).max(100), capturedAt: IsoTime,
}).strict();
export type PowerEdaWritebackBaseline = z.infer<typeof PowerEdaWritebackBaselineSchema>;

export const EdaChangeSchema = z.object({
  id: Id,
  projectId: Id,
  baseDesignId: Id,
  resultingDesignId: Id,
  proposalId: Id.nullable(),
  status: z.enum(['applied', 'undone', 'conflict', 'unavailable', 'rolled_back']),
  edits: z.array(OptimizationEditSchema).max(100),
  beforeGraphHash: Hash,
  afterGraphHash: Hash,
  edaWrite: z.enum(['not_requested', 'unavailable', 'verified', 'failed']),
  edaDetail: ShortText,
  requestId: Id,
  createdAt: IsoTime,
  undoneAt: IsoTime.nullable(),
  hostTarget: PowerEdaWriteTargetSchema.nullable().default(null),
  hostChangeToken: z.string().max(4000).nullable().default(null),
  hostSourceHashBefore: z.string().max(200).nullable().default(null),
  hostSourceHashAfter: z.string().max(200).nullable().default(null),
  hostVerified: z.boolean().default(false),
  hostRecovery: z.string().max(2000).nullable().default(null),
}).strict();
export type EdaChangeRecord = z.infer<typeof EdaChangeSchema>;

export const EdaConnectivityPinSchema = z.object({
  number: z.string().trim().min(1).max(40),
  name: ShortText,
  net: z.string().trim().max(200).nullable(),
  noConnect: z.boolean().default(false),
}).strict();
export const EdaConnectivityComponentSchema = z.object({
  hostId: HostObjectId,
  rawPrimitiveId: z.string().trim().min(1).max(300).nullable().optional(),
  refdes: Refdes,
  name: ShortText,
  mpn: z.string().trim().max(200).nullable(),
  kind: PowerPartKindSchema,
  kindSource: z.enum(['eda_library', 'template', 'user_edit', 'unresolved']),
  pins: z.array(EdaConnectivityPinSchema).max(400),
  properties: z.record(z.string(), z.union([z.string(), z.number().finite(), z.boolean()])),
  pageUuid: z.string().max(100).nullable().default(null),
  schematicUuid: z.string().max(100).nullable().default(null),
  library: z.object({
    libraryUuid: z.string().max(100).nullable().default(null),
    deviceUuid: z.string().max(100).nullable().default(null),
    symbolUuid: z.string().max(100).nullable().default(null),
    footprintUuid: z.string().max(100).nullable().default(null),
  }).strict().default({ libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null }),
  sourceHash: Hash,
}).strict().superRefine((component, ctx) => {
  if (new Set(component.pins.map(p => p.number)).size !== component.pins.length) ctx.addIssue({ code: 'custom', path: ['pins'], message: 'EDA 器件引脚编号重复' });
});
export type EdaConnectivityComponent = z.infer<typeof EdaConnectivityComponentSchema>;

export const EdaConnectivitySnapshotSchema = z.object({
  format: z.literal('harderagent-eda-connectivity-v1'),
  source: z.enum(['eda_live', 'json_import']),
  capturedAt: IsoTime,
  originLabel: Label,
  netlistFormat: z.enum(['JLCEDA', 'Protel2', 'harderagent-import-v1']),
  sourceHash: Hash,
  host: z.object({
    sessionId: z.uuid().nullable().default(null),
    hostProjectUuid: z.string().max(100).nullable().default(null),
    hostProjectName: z.string().max(200).nullable().default(null),
    pages: z.array(z.object({ uuid: z.string().max(100), name: z.string().max(200) }).strict()).max(100).default([]),
  }).strict(),
  components: z.array(EdaConnectivityComponentSchema).max(5000),
  warnings: z.array(ShortText).max(500).default([]),
}).strict();
export type EdaConnectivitySnapshot = z.infer<typeof EdaConnectivitySnapshotSchema>;

export const ImportPowerGraphSchema = z.object({
  baseRevision: Revision,
  template: z.enum(['analog-power-ic', 'mcu-digital-control']),
  snapshot: EdaConnectivitySnapshotSchema,
  mergeIntoExisting: z.boolean().default(false),
}).strict();
export const ImportEdaPowerSchema = z.object({
  baseRevision: Revision,
  template: z.enum(['analog-power-ic', 'mcu-digital-control']),
  sessionId: Id,
  hostProjectUuid: z.string().min(1).max(100),
  hostProjectPath: z.string().min(1).max(2000),
  pageUuids: z.array(HostObjectId).max(100).default([]),
}).strict();
export const ImportArchivePowerSchema = z.object({
  baseRevision: Revision,
  template: z.enum(['analog-power-ic', 'mcu-digital-control']),
  filePath: z.string().trim().min(1).max(2000),
  mergeIntoExisting: z.boolean().default(false),
}).strict();
export const LocalEdaProjectItemSchema = z.object({
  name: z.string().min(1).max(300),
  path: z.string().min(1).max(2000),
  format: z.enum(['eprj3', 'eprj2', 'eprj']),
  sizeBytes: z.number().int().nonnegative(),
  updatedAt: IsoTime,
}).strict();
export const LiveEdaSessionItemSchema = z.object({
  sessionId: z.string().min(1).max(200),
  status: z.string().min(1).max(60),
  origin: z.string().max(60).optional(),
  path: z.string().max(2000).nullable().optional(),
  title: z.string().max(500).nullable().optional(),
  headless: z.boolean().optional(),
}).strict();
export const LocalEdaDiscoverySchema = z.object({
  projects: z.array(LocalEdaProjectItemSchema).max(200),
  sessions: z.array(LiveEdaSessionItemSchema).max(50),
}).strict();
export type LocalEdaDiscovery = z.infer<typeof LocalEdaDiscoverySchema>;
export const UpdatePowerGraphSchema = z.object({
  baseDesignRevision: Revision,
  baseGraphHash: Hash,
  graph: PowerGraphSchema,
  requestId: Id,
}).strict();
export const SaveSequenceSchema = z.object({
  baseDesignRevision: Revision,
  baseSequenceHash: Hash,
  sequence: SequenceGraphSchema,
  requestId: Id,
}).strict();
export const SaveScenariosSchema = z.object({
  baseDesignRevision: Revision,
  profiles: z.array(LoadProfileSchema).max(200),
  scenarios: z.array(OperatingScenarioSchema).max(200),
  requestId: Id,
}).strict();
export const StartPowerAnalysisSchema = z.object({
  baseDesignRevision: Revision,
  scenarioId: Id.nullable(),
  engines: z.array(EngineKindSchema).max(2).default([]),
  thresholdProfile: z.enum(['strict', 'typical']).default('strict'),
  closedLoop: ClosedLoopConfigSchema.nullable().default(null),
  requestId: Id,
}).strict();
export const StartOptimizationSchema = z.object({
  baseDesignRevision: Revision,
  baselineAnalysisId: Id,
  constraints: OptimizationConstraintSchema,
  closedLoop: ClosedLoopConfigSchema.nullable().default(null),
  requestId: Id,
}).strict();
export const SaveClosedLoopTemplateSchema = z.object({
  id: Id.nullable().default(null),
  name: Label,
  engine: ClosedLoopEngineSchema,
  mode: ClosedLoopModeSchema,
  template: ClosedLoopTemplatePayloadSchema,
  limits: ClosedLoopLimitsSchema,
}).strict();
export const PreviewEdaProposalSchema = z.object({
  baseDesignRevision: Revision,
  baseDesignId: Id,
  baseGraphHash: Hash,
  proposalId: Id,
  edaTarget: PowerEdaWriteTargetSchema,
}).strict();
export const ApplyProposalSchema = z.object({
  baseDesignRevision: Revision,
  baseDesignId: Id,
  baseGraphHash: Hash,
  proposalId: Id,
  requestId: Id,
  allowEdaWrite: z.boolean().default(false),
  edaTarget: PowerEdaWriteTargetSchema.nullable().default(null),
  edaPreviewId: z.string().max(200).nullable().default(null),
}).strict();
export const UndoChangeSchema = z.object({
  baseDesignRevision: Revision,
  expectedAfterGraphHash: Hash,
  requestId: Id,
}).strict();
export const ExportPowerSchema = z.object({
  designId: Id.optional(),
  requestId: Id.optional(),
}).strict();

export const PowerDesignSchema = z.object({
  id: Id,
  projectId: Id,
  revision: Revision,
  parentId: Id.nullable(),
  template: z.enum(['analog-power-ic', 'mcu-digital-control']),
  graph: PowerGraphSchema,
  sequence: SequenceGraphSchema,
  profiles: z.array(LoadProfileSchema).max(200),
  scenarios: z.array(OperatingScenarioSchema).max(200),
  graphHash: Hash,
  sequenceHash: Hash,
  scenarioHash: Hash,
  createdAt: IsoTime,
  note: ShortText,
  verificationLevel: VerificationLevelSchema,
});
export type PowerDesign = z.infer<typeof PowerDesignSchema>;

export const PowerWorkspaceSchema = z.object({
  projectId: Id,
  projectRevision: Revision,
  designStale: z.boolean().default(false),
  design: PowerDesignSchema.nullable(),
  history: z.array(z.object({
    id: Id, revision: Revision, template: z.enum(['analog-power-ic', 'mcu-digital-control']),
    createdAt: IsoTime, note: ShortText, parentId: Id.nullable(),
  }).strict()).max(500),
  analyses: z.array(AnalysisRunSchema).max(100),
  optimizationRuns: z.array(OptimizationRunSchema).max(50),
  closedLoopTemplates: z.array(ClosedLoopTemplateRecordSchema).max(50).default([]),
  writebackBaseline: PowerEdaWritebackBaselineSchema.nullable().default(null),
  measurements: z.array(MeasurementRecordSchema).max(100),
  changes: z.array(EdaChangeSchema).max(100),
  engines: z.array(EngineAvailabilitySchema).max(4),
  closedLoopCapabilities: z.array(z.object({
    engine: ClosedLoopEngineSchema, mode: ClosedLoopModeSchema,
    status: z.enum(['supported', 'supported_approximate', 'unsupported']), reason: ShortText,
  }).strict()).max(8).default([]),
  eda: z.object({
    status: z.enum(['available', 'unavailable', 'unverified']),
    reason: ShortText,
    bridge: z.literal('read-only'),
    apiReferences: z.array(ShortText).max(20),
  }).strict(),
}).strict();
export type PowerWorkspace = z.infer<typeof PowerWorkspaceSchema>;

export const ApplyProposalResponseSchema = z.object({
  design: PowerDesignSchema,
  change: EdaChangeSchema,
  analysis: AnalysisResultSchema.nullable(),
  verificationRunId: Id.nullable().default(null),
}).strict();
export const UndoChangeResponseSchema = z.object({ design: PowerDesignSchema, change: EdaChangeSchema }).strict();
export const MeasurementImportResponseSchema = MeasurementRecordSchema;
export const PowerExportResponseSchema = z.object({
  artifacts: z.array(z.object({ id: Id, name: z.string().max(300), mediaType: z.string().max(200) }).strict()).min(1),
  exportedAt: IsoTime,
}).strict();

export const PowerModuleErrorCode = z.enum([
  'power_design_missing', 'power_design_stale', 'power_graph_stale', 'power_scenario_invalid',
  'power_analysis_stale', 'power_proposal_missing', 'power_apply_conflict', 'power_undo_conflict',
  'power_eda_unavailable', 'power_measurement_mismatch', 'power_engine_unavailable',
]);
