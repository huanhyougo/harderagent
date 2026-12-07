import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { enqueueEda, LibraryError } from './parts.js';

const execute = promisify(execFile);

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export type PowerEdaWritebackTemplate = 'analog-power-ic' | 'mcu-digital-control';

export type PowerEdaWritebackTarget = {
  sessionId: string;
  hostProjectUuid: string;
  hostProjectPath: string;
  pageUuids: string[];
  template: PowerEdaWritebackTemplate;
};

export type PowerEdaSessionMeta = {
  sessionId: string;
  status: string;
  origin?: string;
  path?: string | null;
  headless?: boolean;
  title?: string | null;
};

export type PowerEdaWritebackTransport = {
  listSessions: () => Promise<PowerEdaSessionMeta[]>;
  invoke: (sessionId: string, args: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
};

export type PowerEdaWritebackOptions = {
  journalDir?: string;
  invocationTimeoutMs?: number;
  collectDiskEvidence?: boolean;
  transport?: Partial<PowerEdaWritebackTransport>;
};

export type PowerEdaHostBinding = {
  sessionId: string;
  sessionOrigin: 'cli';
  sessionPath: string;
  hostProjectUuid: string;
  hostProjectName: string;
  pages: Array<{ uuid: string; name: string; schematicUuid: string | null }>;
  clientVersion: string;
  boundAt: string;
};

export type PowerEdaComponentState = {
  hostId: string;
  rawPrimitiveId: string;
  refdes: string;
  name: string;
  mpn: string | null;
  properties: Record<string, string | number | boolean>;
  /** JLCEDA 网表里的 BOM/器件映射字段投影，用于回读核验与冲突检测 */
  bomProperties: Record<string, string | number | boolean>;
  library: {
    libraryUuid: string | null;
    deviceUuid: string | null;
    symbolUuid: string | null;
    footprintUuid: string | null;
  };
  pins: Array<{ number: string; name: string; net: string | null; noConnect: boolean }>;
  pageUuid: string;
  schematicUuid: string | null;
  sourceHash: string;
};

export type PowerEdaSnapshot = {
  format: 'harderagent-eda-writeback-snapshot-v1';
  source: 'eda_live';
  host: {
    sessionId: string;
    hostProjectUuid: string;
    hostProjectName: string;
    projectPath: string;
    pages: Array<{ uuid: string; name: string; schematicUuid: string | null }>;
  };
  sourceHash: string;
  capturedAt: string;
  components: PowerEdaComponentState[];
  warnings: string[];
  netlists: Record<string, string>;
};

export type PowerEdaReadbackInput = {
  target: PowerEdaWritebackTarget;
  expectedSourceHash?: string;
  componentRefs?: Array<{ hostId: string; rawPrimitiveId: string }>;
};

export type PowerEdaReadbackResult = {
  status: 'ok' | 'conflict' | 'unavailable';
  binding: PowerEdaHostBinding;
  snapshot: PowerEdaSnapshot | null;
  sourceHash: string | null;
  selected: PowerEdaComponentState[];
  error: string | null;
};

export type PowerEdaComponentRef = {
  hostId: string;
  rawPrimitiveId: string;
  pageUuid: string;
  refdes: string;
};

export type PowerEdaSetPropertyAction = {
  kind: 'set_property';
  actionId: string;
  component: PowerEdaComponentRef;
  property: string;
  before: string | number | boolean | null;
  after: string | number | boolean | null;
};

export type PowerEdaAddParallelCapacitorAction = {
  kind: 'add_parallel_capacitor';
  actionId: string;
  anchor: PowerEdaComponentRef;
  device: {
    libraryUuid: string;
    deviceUuid: string;
    symbolUuid: string | null;
    footprintUuid: string | null;
    name: string;
    mpn: string;
    manufacturer: string | null;
    supplierPart: string | null;
    properties: Record<string, string | number | boolean>;
  };
  refdes: string;
  nets: { pin1: string; pin2: string };
  nonPolarized: true;
  placement?: { x?: number; y?: number; rotation?: number; mirror?: boolean };
};

export type PowerEdaPartSubstitutionAction = {
  kind: 'part_substitution';
  actionId: string;
  component: PowerEdaComponentRef;
  mpnBefore: string | null;
  mpnAfter: string | null;
  library: {
    libraryUuid: string;
    deviceUuid: string;
    symbolUuid: string | null;
    footprintUuid: string | null;
  } | null;
};

export type PowerEdaWriteAction =
  | PowerEdaSetPropertyAction
  | PowerEdaAddParallelCapacitorAction
  | PowerEdaPartSubstitutionAction;

export type PowerEdaPreviewInput = {
  target: PowerEdaWritebackTarget;
  expectedSourceHash: string;
  actions: PowerEdaWriteAction[];
  proposalId?: string;
};

export type PowerEdaPreviewAction = {
  actionId: string;
  kind: PowerEdaWriteAction['kind'];
  supported: boolean;
  unsupportedReason: string | null;
  conflictReason: string | null;
  component: PowerEdaComponentRef;
  /** 完整受保护组件状态；apply/undo 原样传给宿主做执行前核对 */
  expectedBefore: PowerEdaComponentState;
  old: {
    properties: Record<string, string | number | boolean>;
    mpn: string | null;
    library: PowerEdaComponentState['library'];
    pins: PowerEdaComponentState['pins'];
  };
  new: {
    properties: Record<string, string | number | boolean>;
    mpn: string | null;
    library: PowerEdaComponentState['library'];
    pins: PowerEdaComponentState['pins'];
  };
  changes: Array<{ field: string; before: string | number | boolean | null; after: string | number | boolean | null }>;
  constraints: string[];
  requiresReview: boolean;
  request: PowerEdaWriteAction;
};

export type PowerEdaPreviewResult = {
  format: 'harderagent-eda-writeback-preview-v1';
  status: 'ready' | 'conflict' | 'unsupported' | 'invalid' | 'unavailable';
  previewId: string;
  requestHash: string;
  target: PowerEdaWritebackTarget;
  host: PowerEdaHostBinding;
  expectedSourceHash: string;
  sourceHash: string;
  actions: PowerEdaPreviewAction[];
  blockedReasons: string[];
  warnings: string[];
  createdAt: string;
};

export type PowerEdaVerification = {
  saved: boolean;
  reopened: boolean;
  closed: boolean;
  topologyMatch: boolean;
  propertiesMatch: boolean;
  netsMatch: boolean;
  bomMatch: boolean;
  details: string[];
};

export type PowerEdaDiskEvidence = {
  projectPath: string;
  files: Array<{ path: string; sha256: string; mtimeMs: number; size: number }>;
};

export type PowerEdaRecovery = {
  required: boolean;
  state: 'none' | 'partial' | 'unknown';
  instructions: string;
};

export type PowerEdaApplyInput = {
  target: PowerEdaWritebackTarget;
  preview: PowerEdaPreviewResult;
  requestId: string;
};

export type PowerEdaApplyResult = {
  format: 'harderagent-eda-writeback-apply-v1';
  status: 'applied' | 'idempotent' | 'conflict' | 'unsupported' | 'failed' | 'partial' | 'unknown';
  requestId: string;
  previewId: string;
  changeToken: string | null;
  appliedActionIds: string[];
  failedActionId: string | null;
  sourceHashBefore: string;
  sourceHashAfter: string | null;
  expectedAfterHash: string;
  host: PowerEdaHostBinding;
  readback: PowerEdaSnapshot | null;
  disk: PowerEdaDiskEvidence | null;
  verification: PowerEdaVerification;
  error: string | null;
  recovery: PowerEdaRecovery;
  idempotent: boolean;
  createdAt: string;
};

export type PowerEdaUndoInput = {
  target: PowerEdaWritebackTarget;
  changeToken: string;
  expectedAfterSourceHash: string;
  requestId: string;
};

export type PowerEdaUndoResult = {
  status: 'undone' | 'conflict' | 'failed' | 'partial' | 'unknown' | 'idempotent';
  requestId: string;
  changeToken: string;
  sourceHashBefore: string | null;
  sourceHashAfter: string | null;
  expectedRestoredHash: string | null;
  host: PowerEdaHostBinding;
  readback: PowerEdaSnapshot | null;
  verification: PowerEdaVerification;
  error: string | null;
  recovery: PowerEdaRecovery;
  idempotent: boolean;
  createdAt: string;
};

export type PowerEdaRecoveryResult = {
  status: 'none' | 'applied' | 'partial' | 'unknown' | 'not_found';
  journalId: string | null;
  requestId: string | null;
  recordedStatus: string | null;
  sourceHashBefore: string | null;
  sourceHashAfter: string | null;
  currentSourceHash: string | null;
  matches: 'before' | 'after' | 'neither' | 'unknown';
  instructions: string;
  snapshot: PowerEdaSnapshot | null;
};

export type PowerEdaWritebackProvider = {
  bind: (target?: PowerEdaWritebackTarget) => Promise<PowerEdaHostBinding>;
  readback: (input: PowerEdaReadbackInput) => Promise<PowerEdaReadbackResult>;
  preview: (input: PowerEdaPreviewInput) => Promise<PowerEdaPreviewResult>;
  apply: (input: PowerEdaApplyInput) => Promise<PowerEdaApplyResult>;
  undo: (input: PowerEdaUndoInput) => Promise<PowerEdaUndoResult>;
  recover: (changeToken: string) => Promise<PowerEdaRecoveryResult>;
};

/* ------------------------------------------------------------------ */
/* Runtime schemas                                                     */
/* ------------------------------------------------------------------ */

const PrimitiveValueSchema = z.union([z.string(), z.number().finite(), z.boolean()]);
const TargetSchema = z.object({
  sessionId: z.string().min(1).max(200),
  hostProjectUuid: z.string().min(1).max(300),
  hostProjectPath: z.string().min(1).max(2000),
  pageUuids: z.array(z.string().min(1).max(300)).min(1).max(100),
  template: z.enum(['analog-power-ic', 'mcu-digital-control']),
}).strict();
const ComponentRefSchema = z.object({
  hostId: z.string().min(1).max(500),
  rawPrimitiveId: z.string().min(1).max(300),
  pageUuid: z.string().min(1).max(300),
  refdes: z.string().min(1).max(100),
}).strict();
const SetPropertyActionSchema = z.object({
  kind: z.literal('set_property'),
  actionId: z.string().min(1).max(300),
  component: ComponentRefSchema,
  property: z.string().min(1).max(100),
  before: PrimitiveValueSchema.nullable(),
  after: PrimitiveValueSchema.nullable(),
}).strict();
const AddParallelActionSchema = z.object({
  kind: z.literal('add_parallel_capacitor'),
  actionId: z.string().min(1).max(300),
  anchor: ComponentRefSchema,
  device: z.object({
    libraryUuid: z.string().min(1).max(200),
    deviceUuid: z.string().min(1).max(200),
    symbolUuid: z.string().max(200).nullable(),
    footprintUuid: z.string().max(200).nullable(),
    name: z.string().min(1).max(300),
    mpn: z.string().min(1).max(300),
    manufacturer: z.string().max(300).nullable(),
    supplierPart: z.string().max(200).nullable(),
    properties: z.record(z.string(), PrimitiveValueSchema),
  }).strict(),
  refdes: z.string().min(1).max(100),
  nets: z.object({ pin1: z.string().min(1).max(300), pin2: z.string().min(1).max(300) }).strict(),
  nonPolarized: z.literal(true),
  placement: z.object({ x: z.number().finite().optional(), y: z.number().finite().optional(), rotation: z.number().finite().optional(), mirror: z.boolean().optional() }).strict().optional(),
}).strict();
const PartSubstitutionActionSchema = z.object({
  kind: z.literal('part_substitution'),
  actionId: z.string().min(1).max(300),
  component: ComponentRefSchema,
  mpnBefore: z.string().max(300).nullable(),
  mpnAfter: z.string().max(300).nullable(),
  library: z.object({
    libraryUuid: z.string().min(1).max(200),
    deviceUuid: z.string().min(1).max(200),
    symbolUuid: z.string().max(200).nullable(),
    footprintUuid: z.string().max(200).nullable(),
  }).strict().nullable(),
}).strict();
const WriteActionSchema = z.discriminatedUnion('kind', [SetPropertyActionSchema, AddParallelActionSchema, PartSubstitutionActionSchema]);
const DeleteComponentActionSchema = z.object({
  kind: z.literal('delete_component'),
  actionId: z.string().min(1).max(300),
  component: ComponentRefSchema,
  wirePrimitiveIds: z.array(z.string().min(1).max(300)).max(100).default([]),
  extraPrimitiveIds: z.array(z.string().min(1).max(300)).max(100).default([]),
}).strict();
const HostComponentSchema = z.object({
  rawPrimitiveId: z.string().min(1).max(300),
  refdes: z.string().max(100),
  name: z.string().max(300),
  mpn: z.string().max(300).nullable(),
  properties: z.record(z.string(), PrimitiveValueSchema).default({}),
  bomProperties: z.record(z.string(), PrimitiveValueSchema).default({}),
  netlistProperties: z.record(z.string(), PrimitiveValueSchema).default({}),
  library: z.object({
    libraryUuid: z.string().max(300).nullable(),
    deviceUuid: z.string().max(300).nullable(),
    symbolUuid: z.string().max(300).nullable(),
    footprintUuid: z.string().max(300).nullable(),
  }).strict(),
  pins: z.array(z.object({
    number: z.string().max(100),
    name: z.string().max(300),
    net: z.string().max(300).nullable(),
    noConnect: z.boolean().default(false),
    x: z.number().finite().nullable().optional(),
    y: z.number().finite().nullable().optional(),
    rotation: z.number().finite().nullable().optional(),
  }).strict()).default([]),
  pageUuid: z.string().max(300),
  schematicUuid: z.string().max(300).nullable().optional(),
}).strict();
const HostPageSchema = z.object({
  uuid: z.string().min(1).max(300),
  name: z.string().max(300),
  schematicUuid: z.string().max(300).nullable(),
  netlist: z.string().max(20_000_000).default(''),
  components: z.array(HostComponentSchema).max(20_000).default([]),
  warnings: z.array(z.string()).max(1000).default([]),
}).strict();
const HostContextSchema = z.object({
  hostProjectUuid: z.string().min(1).max(300),
  hostProjectName: z.string().max(300),
  currentDocument: z.object({ uuid: z.string().max(300), documentType: z.number().optional(), parentProjectUuid: z.string().max(300).optional() }).strict().nullable().optional(),
  pages: z.array(z.object({ uuid: z.string().max(300), name: z.string().max(300), schematicUuid: z.string().max(300).nullable(), schematicName: z.string().max(300).optional() }).strict()).max(1000),
}).strict();
const HostSnapshotSchema = z.object({
  context: HostContextSchema,
  pages: z.array(HostPageSchema).max(100),
  warnings: z.array(z.string()).max(2000).default([]),
  clientVersion: z.string().max(100).optional(),
}).strict();
const HostInspectSchema = z.object({
  context: HostContextSchema,
  clientVersion: z.string().max(100).optional(),
}).strict();
const HostApplySchema = z.object({
  status: z.enum(['applied', 'partial', 'failed']),
  phase: z.string().max(100).optional(),
  error: z.string().nullable().optional(),
  code: z.string().max(200).nullable().optional(),
  before: HostSnapshotSchema.optional(),
  after: HostSnapshotSchema.nullable().optional(),
  saved: z.boolean().optional(),
  reopened: z.boolean().optional(),
  closed: z.boolean().optional(),
  consistent: z.boolean().optional(),
  pages: z.array(z.object({ uuid: z.string(), saved: z.boolean(), closed: z.boolean(), reopened: z.boolean() }).strict()).max(100).optional(),
  failedActionId: z.string().max(300).nullable().optional(),
  failedPhase: z.string().max(100).nullable().optional(),
  verification: z.object({
    propertiesMatch: z.boolean(),
    netsMatch: z.boolean(),
    bomMatch: z.boolean(),
    details: z.array(z.string()).max(2000),
  }).strict().optional(),
  appliedActionIds: z.array(z.string()).max(200).default([]),
  added: z.array(z.object({ actionId: z.string(), primitiveId: z.string().optional(), wireIds: z.array(z.string()).max(100).default([]), portPrimitiveIds: z.array(z.string()).max(100).default([]) }).passthrough()).max(200).default([]),
  requestId: z.string().max(300).nullable().optional(),
}).strict();
const HostVerifyPersistedSchema = HostApplySchema;

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

export class PowerEdaWritebackError extends LibraryError {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PowerEdaWritebackError';
    this.code = code;
  }
}

class PowerEdaInvocationError extends LibraryError {
  readonly code: string;
  readonly timedOut: boolean;
  constructor(code: string, message: string, timedOut = false) {
    super(message);
    this.name = 'PowerEdaInvocationError';
    this.code = code;
    this.timedOut = timedOut;
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonical(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.entries(record).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
}

function normalizePath(value: string): string {
  const normalized = resolve(value).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function normalizeValue(value: unknown): string | number | boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return value as string | number | boolean;
}

function sameValue(left: unknown, right: unknown): boolean {
  const a = normalizeValue(left), b = normalizeValue(right);
  if (a === b) return true;
  if (a === null || b === null) return false;
  const an = typeof a === 'number' ? a : Number(a);
  const bn = typeof b === 'number' ? b : Number(b);
  if (Number.isFinite(an) && Number.isFinite(bn) && String(a).trim() !== '' && String(b).trim() !== '') {
    const tolerance = Math.max(1e-12, Math.abs(an) * 1e-9);
    return Math.abs(an - bn) <= tolerance;
  }
  return String(a) === String(b);
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function targetKey(target: PowerEdaWritebackTarget): string {
  return canonical({
    sessionId: target.sessionId,
    hostProjectUuid: target.hostProjectUuid,
    hostProjectPath: normalizePath(target.hostProjectPath),
    pageUuids: [...target.pageUuids].sort(),
    template: target.template,
  });
}

function canonicalTarget(target: PowerEdaWritebackTarget): PowerEdaWritebackTarget {
  return { ...target, hostProjectPath: normalizePath(target.hostProjectPath), pageUuids: [...target.pageUuids].sort() };
}

/* ------------------------------------------------------------------ */
/* Snapshot/hash helpers                                               */
/* ------------------------------------------------------------------ */

const BOM_PROPERTY_KEYS = [
  'Designator', 'Manufacturer Part', 'Supplier Part', 'Supplier Footprint', 'LCSC Part Name',
  'Add into BOM', 'Convert to PCB', 'DeviceName', 'FootprintName', 'Value', 'Tolerance', 'Voltage Rated',
  'Temperature Coefficient', 'JLCPCB Part Class',
] as const;

function projectBomProperties(value: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const key of BOM_PROPERTY_KEYS) if (value[key] !== undefined) out[key] = value[key];
  return out;
}

function componentHash(component: Omit<PowerEdaComponentState, 'sourceHash' | 'hostId' | 'bomProperties'> & { bomProperties?: Record<string, string | number | boolean> }): string {
  return sha256(canonical({
    rawPrimitiveId: component.rawPrimitiveId,
    refdes: component.refdes,
    name: component.name,
    mpn: component.mpn,
    properties: component.properties,
    bomProperties: component.bomProperties || {},
    library: component.library,
    pins: [...component.pins].sort((a, b) => a.number.localeCompare(b.number)).map(pin => ({ number: pin.number, name: pin.name, net: pin.net ?? null, noConnect: Boolean(pin.noConnect) })),
    pageUuid: component.pageUuid,
    schematicUuid: component.schematicUuid,
  }));
}

export function canonicalPowerEdaSnapshot(snapshot: Pick<PowerEdaSnapshot, 'host' | 'components'>) {
  const pages = [...snapshot.host.pages].map(page => ({ uuid: page.uuid, name: page.name, schematicUuid: page.schematicUuid ?? null })).sort((a, b) => a.uuid.localeCompare(b.uuid));
  const components = [...snapshot.components].map(component => ({
    rawPrimitiveId: component.rawPrimitiveId,
    refdes: component.refdes,
    name: component.name,
    mpn: component.mpn,
    properties: component.properties,
    bomProperties: component.bomProperties,
    library: component.library,
    pins: [...component.pins].sort((a, b) => a.number.localeCompare(b.number)).map(pin => ({ number: pin.number, name: pin.name, net: pin.net ?? null, noConnect: Boolean(pin.noConnect) })),
    pageUuid: component.pageUuid,
    schematicUuid: component.schematicUuid,
  })).sort((a, b) => `${a.pageUuid}:${a.rawPrimitiveId}`.localeCompare(`${b.pageUuid}:${b.rawPrimitiveId}`));
  return { hostProjectUuid: snapshot.host.hostProjectUuid, hostProjectName: snapshot.host.hostProjectName, pages, components };
}

export function powerEdaCanonicalString(snapshot: Pick<PowerEdaSnapshot, 'host' | 'components'>): string {
  return canonical(canonicalPowerEdaSnapshot(snapshot));
}

export function powerEdaSnapshotHash(snapshot: Pick<PowerEdaSnapshot, 'host' | 'components'>): string {
  return sha256(powerEdaCanonicalString(snapshot));
}

type TopologyComponent = {
  isNew: boolean;
  pageUuid: string;
  refdes: string;
  rawPrimitiveId?: string;
  name: string;
  mpn: string | null;
  properties: Record<string, string | number | boolean>;
  bomProperties: Record<string, string | number | boolean>;
  library: { libraryUuid: string | null; deviceUuid?: string | null; symbolUuid?: string | null; footprintUuid?: string | null };
  pins: Array<{ number: string; name: string; net: string | null; noConnect: boolean }>;
};

function fullTopologyComponent(component: PowerEdaComponentState): TopologyComponent {
  return {
    isNew: false, pageUuid: component.pageUuid, refdes: component.refdes, rawPrimitiveId: component.rawPrimitiveId,
    name: component.name, mpn: component.mpn, properties: { ...component.properties }, bomProperties: { ...component.bomProperties },
    library: { ...component.library },
    pins: [...component.pins].sort((a, b) => a.number.localeCompare(b.number)).map(pin => ({ number: pin.number, name: pin.name, net: pin.net ?? null, noConnect: Boolean(pin.noConnect) })),
  };
}

function normalizeExpectedProperty(value: string | number | boolean): string | number | boolean {
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
}

function normalizeExpectedProperties(properties: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(properties)) out[key] = normalizeExpectedProperty(value);
  return out;
}

function expectedNewTopology(request: PowerEdaAddParallelCapacitorAction): TopologyComponent {
  const bom: Record<string, string | number | boolean> = { 'Add into BOM': 'yes', 'Manufacturer Part': request.device.mpn, DeviceName: request.device.name };
  if (request.device.supplierPart) bom['Supplier Part'] = request.device.supplierPart;
  if (request.device.properties['Supplier Footprint'] !== undefined) bom['Supplier Footprint'] = normalizeExpectedProperty(request.device.properties['Supplier Footprint']);
  return {
    isNew: true, pageUuid: request.anchor.pageUuid, refdes: request.refdes, name: request.device.name, mpn: request.device.mpn,
    properties: normalizeExpectedProperties(request.device.properties), bomProperties: bom,
    // The placed part gets a project-library device UUID; source symbol/footprint UUIDs are
    // not exposed by the component readback. Verify the project library UUID, device UUID
    // presence, and the real BOM/MPN/footprint-name fields instead of inventing equality.
    library: { libraryUuid: request.device.libraryUuid },
    pins: [
      { number: '1', name: '1', net: request.nets.pin1, noConnect: false },
      { number: '2', name: '2', net: request.nets.pin2, noConnect: false },
    ],
  };
}

function actualNewTopology(component: PowerEdaComponentState, request: PowerEdaAddParallelCapacitorAction): TopologyComponent {
  const properties: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(request.device.properties)) if (component.properties[key] !== undefined) properties[key] = component.properties[key];
  const bomProperties: Record<string, string | number | boolean> = {};
  for (const key of ['Add into BOM', 'Manufacturer Part', 'Supplier Part', 'Supplier Footprint', 'DeviceName']) if (component.bomProperties[key] !== undefined) bomProperties[key] = component.bomProperties[key];
  return {
    isNew: true, pageUuid: component.pageUuid, refdes: component.refdes, name: request.device.name, mpn: component.mpn,
    properties, bomProperties, library: { libraryUuid: component.library.libraryUuid },
    pins: [...component.pins].sort((a, b) => a.number.localeCompare(b.number)).map(pin => ({ number: pin.number, name: pin.name, net: pin.net ?? null, noConnect: Boolean(pin.noConnect) })),
  };
}

function topologyArray(components: TopologyComponent[]): TopologyComponent[] {
  return [...components].sort((a, b) => `${a.pageUuid}:${a.refdes}`.localeCompare(`${b.pageUuid}:${b.refdes}`));
}

export function expectedTopologyHash(before: PowerEdaSnapshot, plans: PowerEdaPreviewAction[]): string {
  const map = new Map(before.components.map(component => [`${component.pageUuid}:${component.refdes}`, fullTopologyComponent(component)]));
  for (const plan of plans) {
    if (plan.request.kind === 'set_property') {
      const key = `${plan.component.pageUuid}:${plan.component.refdes}`;
      const current = map.get(key);
      if (!current) continue;
      const properties = { ...current.properties };
      const bomProperties = { ...current.bomProperties };
      if (plan.request.after === null || plan.request.after === '') {
        delete properties[plan.request.property];
        if (bomProperties[plan.request.property] !== undefined) delete bomProperties[plan.request.property];
      } else {
        properties[plan.request.property] = normalizeExpectedProperty(plan.request.after);
        if (bomProperties[plan.request.property] !== undefined) bomProperties[plan.request.property] = normalizeExpectedProperty(plan.request.after);
      }
      map.set(key, { ...current, properties, bomProperties });
    } else if (plan.request.kind === 'add_parallel_capacitor') {
      map.set(`${plan.request.anchor.pageUuid}:${plan.request.refdes}`, expectedNewTopology(plan.request));
    }
  }
  return sha256(canonical(topologyArray([...map.values()])));
}

export function actualTopologyHash(after: PowerEdaSnapshot, plans: PowerEdaPreviewAction[]): string {
  const newByRefdes = new Map<string, PowerEdaAddParallelCapacitorAction>();
  for (const plan of plans) if (plan.request.kind === 'add_parallel_capacitor') newByRefdes.set(`${plan.request.anchor.pageUuid}:${plan.request.refdes}`, plan.request);
  const components = after.components.map(component => {
    const newRequest = newByRefdes.get(`${component.pageUuid}:${component.refdes}`);
    return newRequest ? actualNewTopology(component, newRequest) : fullTopologyComponent(component);
  });
  return sha256(canonical(topologyArray(components)));
}

function snapshotFromHost(host: z.infer<typeof HostSnapshotSchema>, target: PowerEdaWritebackTarget, binding: PowerEdaHostBinding): PowerEdaSnapshot {
  const components: PowerEdaComponentState[] = [];
  const netlists: Record<string, string> = {};
  for (const page of host.pages) {
    netlists[page.uuid] = page.netlist;
    for (const component of page.components) {
      const base = {
        rawPrimitiveId: component.rawPrimitiveId,
        refdes: component.refdes,
        name: component.name,
        mpn: component.mpn || null,
        properties: component.properties,
        bomProperties: projectBomProperties(component.netlistProperties),
        library: component.library,
        pins: [...component.pins].sort((a, b) => a.number.localeCompare(b.number)).map(pin => ({ number: pin.number, name: pin.name, net: pin.net ?? null, noConnect: Boolean(pin.noConnect) })),
        pageUuid: page.uuid,
        schematicUuid: page.schematicUuid,
      };
      components.push({ ...base, hostId: `${page.uuid}:${component.rawPrimitiveId}`, sourceHash: componentHash(base) });
    }
  }
  components.sort((a, b) => a.hostId.localeCompare(b.hostId));
  const snapshot: PowerEdaSnapshot = {
    format: 'harderagent-eda-writeback-snapshot-v1',
    source: 'eda_live',
    host: {
      sessionId: target.sessionId,
      hostProjectUuid: host.context.hostProjectUuid,
      hostProjectName: host.context.hostProjectName,
      projectPath: normalizePath(target.hostProjectPath),
      pages: host.pages.map(page => ({ uuid: page.uuid, name: page.name, schematicUuid: page.schematicUuid })),
    },
    sourceHash: '',
    capturedAt: new Date().toISOString(),
    components,
    warnings: [...host.warnings, ...host.pages.flatMap(page => page.warnings)],
    netlists,
  };
  snapshot.sourceHash = powerEdaSnapshotHash(snapshot);
  return snapshot;
}

/* ------------------------------------------------------------------ */
/* CLI transport                                                       */
/* ------------------------------------------------------------------ */

function parseEnvelope(stdout: string): unknown {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout.trim()); }
  catch { throw new PowerEdaInvocationError('CLI_BAD_JSON', '嘉立创 CLI 返回的不是 JSON'); }
  const envelope = z.object({ ok: z.boolean(), value: z.unknown().optional(), error: z.unknown().optional() }).passthrough().parse(parsed);
  if (!envelope.ok) {
    const error = envelope.error && typeof envelope.error === 'object' ? envelope.error as Record<string, unknown> : {};
    const message = typeof error.message === 'string' ? error.message : '嘉立创 CLI 调用失败';
    throw new PowerEdaInvocationError(typeof error.code === 'string' ? error.code : 'CLI_ERROR', message);
  }
  return envelope.value;
}

async function runCli(executable: string, args: string[], timeoutMs: number): Promise<unknown> {
  return enqueueEda(async () => {
    try {
      const { stdout } = await execute(executable, args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      });
      return parseEnvelope(stdout);
    } catch (error) {
      if (error instanceof LibraryError) throw error;
      const candidate = error as { killed?: boolean; signal?: string; code?: string | number; stdout?: string; message?: string };
      if (candidate.killed || candidate.signal === 'SIGTERM' || candidate.code === 'ETIMEDOUT') {
        throw new PowerEdaInvocationError('CLI_TIMEOUT', `嘉立创 CLI 超时（${timeoutMs}ms）`, true);
      }
      const stdout = typeof candidate.stdout === 'string' ? candidate.stdout.trim() : '';
      if (stdout) {
        try { return parseEnvelope(stdout); } catch (nested) { if (nested instanceof LibraryError) throw nested; }
      }
      throw new PowerEdaInvocationError('CLI_FAILED', candidate.message || '嘉立创 CLI 调用失败');
    }
  });
}

function requireExecutable(getPath: () => string): string {
  const path = getPath();
  if (!path || !/\.exe$/i.test(path)) throw new PowerEdaWritebackError('EDA_PATH_MISSING', '请先配置嘉立创客户端路径');
  return path;
}

function defaultTransport(getPath: () => string): PowerEdaWritebackTransport {
  return {
    async listSessions() {
      const value = await runCli(requireExecutable(getPath), ['session', 'list'], 20_000);
      return z.array(z.object({
        sessionId: z.string(),
        status: z.string(),
        origin: z.string().optional(),
        path: z.string().nullable().optional(),
        headless: z.boolean().optional(),
        title: z.string().nullable().optional(),
      }).passthrough()).parse(value) as PowerEdaSessionMeta[];
    },
    async invoke(sessionId, args, timeoutMs) {
      const codeFile = fileURLToPath(new URL('./power-write.js', import.meta.url));
      return runCli(requireExecutable(getPath), [
        'invoke', '--session', sessionId, '--ext-uuid', 'eda', '--code-file', codeFile,
        '--args', JSON.stringify(args), '--timeout', String(Math.max(1000, Math.min(86_400_000, timeoutMs))),
      ], timeoutMs + 10_000);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Session binding                                                     */
/* ------------------------------------------------------------------ */

async function resolveSession(transport: PowerEdaWritebackTransport, target: PowerEdaWritebackTarget): Promise<PowerEdaSessionMeta> {
  const sessions = await transport.listSessions();
  const session = sessions.find(item => item.sessionId === target.sessionId);
  if (!session) throw new PowerEdaWritebackError('SESSION_NOT_FOUND', '目标嘉立创会话不存在；不会使用其它会话代替');
  if (session.status !== 'alive') throw new PowerEdaWritebackError('SESSION_NOT_ALIVE', '目标嘉立创会话已关闭');
  if (session.origin !== 'cli') throw new PowerEdaWritebackError('SESSION_NOT_WRITABLE', '只允许写入由 CLI 明确 --path 打开的会话；拒绝用户窗口');
  if (!session.path) throw new PowerEdaWritebackError('SESSION_PATH_MISSING', '目标会话没有可核对的工程 path；拒绝写入');
  if (normalizePath(session.path) !== normalizePath(target.hostProjectPath)) {
    throw new PowerEdaWritebackError('SESSION_PATH_MISMATCH', `会话 path 与显式绑定不一致：${session.path} != ${target.hostProjectPath}`);
  }
  return session;
}

async function inspectHost(transport: PowerEdaWritebackTransport, target: PowerEdaWritebackTarget): Promise<{ binding: PowerEdaHostBinding; inspect: z.infer<typeof HostInspectSchema> }> {
  const session = await resolveSession(transport, target);
  const raw = await transport.invoke(session.sessionId, { action: 'inspect', hostProjectUuid: target.hostProjectUuid }, 60_000);
  const inspect = HostInspectSchema.parse(raw);
  if (inspect.context.hostProjectUuid !== target.hostProjectUuid) {
    throw new PowerEdaWritebackError('PROJECT_MISMATCH', `当前工程 UUID ${inspect.context.hostProjectUuid} 与绑定 ${target.hostProjectUuid} 不一致`);
  }
  const pageUuidSet = new Set(inspect.context.pages.map(page => page.uuid));
  for (const pageUuid of target.pageUuids) if (!pageUuidSet.has(pageUuid)) throw new PowerEdaWritebackError('PAGE_NOT_IN_PROJECT', `绑定图页 ${pageUuid} 不属于当前工程`);
  const binding: PowerEdaHostBinding = {
    sessionId: session.sessionId,
    sessionOrigin: 'cli',
    sessionPath: normalizePath(session.path || target.hostProjectPath),
    hostProjectUuid: inspect.context.hostProjectUuid,
    hostProjectName: inspect.context.hostProjectName,
    pages: inspect.context.pages.map(page => ({ uuid: page.uuid, name: page.name, schematicUuid: page.schematicUuid ?? null })),
    clientVersion: inspect.clientVersion || 'unknown',
    boundAt: new Date().toISOString(),
  };
  return { binding, inspect };
}

export async function inspectPowerEdaHost(getPath: () => string, sessionId: string, expectedProjectPath: string): Promise<PowerEdaHostBinding> {
  const transport = defaultTransport(getPath);
  const target: PowerEdaWritebackTarget = {
    sessionId,
    hostProjectUuid: '__discover__',
    hostProjectPath: expectedProjectPath,
    pageUuids: ['__discover__'],
    template: 'analog-power-ic',
  };
  const session = await resolveSession(transport, target);
  const raw = await transport.invoke(session.sessionId, { action: 'inspect' }, 60_000);
  const inspect = HostInspectSchema.parse(raw);
  return {
    sessionId: session.sessionId,
    sessionOrigin: 'cli',
    sessionPath: normalizePath(session.path || expectedProjectPath),
    hostProjectUuid: inspect.context.hostProjectUuid,
    hostProjectName: inspect.context.hostProjectName,
    pages: inspect.context.pages.map(page => ({ uuid: page.uuid, name: page.name, schematicUuid: page.schematicUuid ?? null })),
    clientVersion: inspect.clientVersion || 'unknown',
    boundAt: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

const SAFE_PROPERTIES = new Set([
  'Value', 'Tolerance', 'Voltage Rated', 'Temperature Coefficient',
  'capacitanceF', 'nominalUF', 'capacitanceUF', 'uf', 'esrOhm', 'eslH', 'eslNH',
  'ratedVoltageV', 'voltageRatingV', 'resistanceOhm', 'tolerancePct',
  'tempDeratingPct', 'biasDeratingPct', 'conditions', 'modelSource', 'modelReference',
  'HarderPartKind', 'PartKind',
  'vinMinV', 'vinMaxV', 'voutMinV', 'voutMaxV', 'voutV', 'ioutMaxA', 'iinMaxA',
  'switchingFrequencyHz', 'inductanceH', 'saturationCurrentA', 'dcrOhm',
  'droopMaxV', 'rippleMaxV', 'overshootMaxV', 'recoveryMaxMs',
  'minPhaseMarginDeg', 'maxJunctionC',
]);

function emptyOldNew(): Pick<PowerEdaPreviewAction, 'old' | 'new'> {
  return {
    old: { properties: {}, mpn: null, library: { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null }, pins: [] },
    new: { properties: {}, mpn: null, library: { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null }, pins: [] },
  };
}

export function planPowerEdaActions(
  snapshot: PowerEdaSnapshot,
  target: PowerEdaWritebackTarget,
  actions: PowerEdaWriteAction[],
): { status: PowerEdaPreviewResult['status']; actions: PowerEdaPreviewAction[]; blockedReasons: string[] } {
  const local = new Map(snapshot.components.map(component => [component.hostId, cloneComponent(component)]));
  const usedRefdes = new Set(snapshot.components.map(component => component.refdes));
  const seen = new Set<string>();
  const plans: PowerEdaPreviewAction[] = [];
  const blocked: string[] = [];
  let invalid = false, conflict = false, unsupported = false;
  for (const action of actions) {
    if (seen.has(action.actionId)) {
      invalid = true;
      blocked.push(`重复 actionId：${action.actionId}`);
      continue;
    }
    seen.add(action.actionId);
    const actionRef = action.kind === 'add_parallel_capacitor' ? action.anchor : action.component;
    if (!target.pageUuids.includes(actionRef.pageUuid)) {
      invalid = true;
      blocked.push(`${action.actionId} 的图页 ${actionRef.pageUuid} 不在绑定集合`);
      continue;
    }
    const component = local.get(actionRef.hostId) || [...local.values()].find(item => item.pageUuid === actionRef.pageUuid && item.rawPrimitiveId === actionRef.rawPrimitiveId);
    if (!component) {
      invalid = true;
      blocked.push(`${action.actionId} 找不到 rawPrimitiveId=${actionRef.rawPrimitiveId}`);
      continue;
    }
    if (component.refdes !== actionRef.refdes) {
      invalid = true;
      blocked.push(`${action.actionId} 位号不一致：${component.refdes} != ${actionRef.refdes}`);
      continue;
    }
    if (action.kind === 'set_property') {
      const supported = SAFE_PROPERTIES.has(action.property);
      const current = normalizeValue(component.properties[action.property]);
      const conflictReason = sameValue(current, action.before) ? null : `属性 ${action.property} 已从 ${JSON.stringify(action.before)} 变为 ${JSON.stringify(current)}`;
      if (!supported) { unsupported = true; blocked.push(`${action.actionId} 属性 ${action.property} 不在安全白名单`); }
      if (conflictReason) { conflict = true; blocked.push(`${action.actionId} ${conflictReason}`); }
      const nextProperties = { ...component.properties };
      if (action.after === null || action.after === '') delete nextProperties[action.property];
      else nextProperties[action.property] = action.after;
      plans.push({
        actionId: action.actionId,
        kind: action.kind,
        supported,
        unsupportedReason: supported ? null : `属性 ${action.property} 不在安全白名单`,
        conflictReason,
        component: { hostId: component.hostId, rawPrimitiveId: component.rawPrimitiveId, pageUuid: component.pageUuid, refdes: component.refdes },
        expectedBefore: cloneComponent(component),
        old: { properties: { ...component.properties }, mpn: component.mpn, library: component.library, pins: component.pins.map(pin => ({ ...pin })) },
        new: { properties: nextProperties, mpn: component.mpn, library: component.library, pins: component.pins.map(pin => ({ ...pin })) },
        changes: [{ field: action.property, before: current, after: action.after }],
        constraints: ['只改同器件属性/模型元数据；不改变 libraryUuid/deviceUuid、MPN/LCSC、引脚映射。', '空值表示清空属性；回读按 null 归一。'],
        requiresReview: false,
        request: action,
      });
      updateLocalProperty(component, action.property, action.after ?? null);
    } else if (action.kind === 'add_parallel_capacitor') {
      const reasons: string[] = [];
      if (action.nonPolarized !== true) reasons.push('首版只允许非极性电容并联');
      if (!action.device.libraryUuid || !action.device.deviceUuid) reasons.push('缺少真实 libraryUuid/deviceUuid');
      if (!action.device.mpn) reasons.push('缺少 Manufacturer Part，无法核验 BOM');
      if (!action.device.supplierPart) reasons.push('缺少 Supplier Part，无法核验 BOM');
      if (action.device.properties['Supplier Footprint'] === undefined) reasons.push('缺少 Supplier Footprint，无法核验封装映射');
      if (component.pins.length !== 2) reasons.push(`锚点 ${component.refdes} 不是 2 pin 器件`);
      const anchorNets = uniqueStrings(component.pins.map(pin => pin.net).filter((net): net is string => Boolean(net)));
      if (anchorNets.length !== 2) reasons.push(`锚点 ${component.refdes} 没有两条已连接网络`);
      if (action.nets.pin1 === action.nets.pin2) reasons.push('并联两条网络不能相同');
      if (!anchorNets.includes(action.nets.pin1) || !anchorNets.includes(action.nets.pin2)) reasons.push(`请求网络 ${action.nets.pin1}/${action.nets.pin2} 与锚点 ${anchorNets.join('/')} 不匹配`);
      if (usedRefdes.has(action.refdes)) reasons.push(`位号 ${action.refdes} 已被占用`);
      const supported = reasons.length === 0;
      if (!supported) { unsupported = true; blocked.push(`${action.actionId} ${reasons.join('；')}`); }
      usedRefdes.add(action.refdes);
      const nextProperties = { ...action.device.properties };
      plans.push({
        actionId: action.actionId,
        kind: action.kind,
        supported,
        unsupportedReason: supported ? null : reasons.join('；'),
        conflictReason: null,
        component: { hostId: component.hostId, rawPrimitiveId: component.rawPrimitiveId, pageUuid: component.pageUuid, refdes: component.refdes },
        expectedBefore: cloneComponent(component),
        old: { properties: { ...component.properties }, mpn: component.mpn, library: component.library, pins: component.pins.map(pin => ({ ...pin })) },
        new: {
          properties: nextProperties,
          mpn: action.device.mpn,
          library: { libraryUuid: action.device.libraryUuid, deviceUuid: action.device.deviceUuid, symbolUuid: action.device.symbolUuid, footprintUuid: action.device.footprintUuid },
          pins: [{ number: '1', name: '1', net: action.nets.pin1, noConnect: false }, { number: '2', name: '2', net: action.nets.pin2, noConnect: false }],
        },
        changes: [
          { field: 'add_parallel_component', before: null, after: action.refdes },
          { field: 'pin1_net', before: null, after: action.nets.pin1 },
          { field: 'pin2_net', before: null, after: action.nets.pin2 },
        ],
        constraints: ['新增真实库器件并设置位号/属性；只并联到锚点两条已有网络；不改锚点。', '保存/重开/回读后核验器件 library.deviceUuid、pin 网络、BOM 映射。', '默认放在锚点同 rotation、x+300、同 y；特殊姿态需要人工复核布局。'],
        requiresReview: true,
        request: action,
      });
      const synthetic: PowerEdaComponentState = {
        hostId: `${action.anchor.pageUuid}:__planned__${action.refdes}`, rawPrimitiveId: `__planned__${action.refdes}`,
        refdes: action.refdes, name: action.device.name, mpn: action.device.mpn,
        properties: normalizeExpectedProperties(action.device.properties),
        bomProperties: { 'Add into BOM': 'yes', 'Manufacturer Part': action.device.mpn, DeviceName: action.device.name },
        library: { libraryUuid: action.device.libraryUuid, deviceUuid: action.device.deviceUuid, symbolUuid: action.device.symbolUuid, footprintUuid: action.device.footprintUuid },
        pins: [{ number: '1', name: '1', net: action.nets.pin1, noConnect: false }, { number: '2', name: '2', net: action.nets.pin2, noConnect: false }],
        pageUuid: action.anchor.pageUuid, schematicUuid: component.schematicUuid, sourceHash: '',
      };
      local.set(synthetic.hostId, synthetic);
    } else {
      unsupported = true;
      blocked.push(`${action.actionId} 型号/引脚替换首版不支持；即使提供 library 映射也不执行，需另立器件替换验证`);
      plans.push({
        actionId: action.actionId,
        kind: action.kind,
        supported: false,
        unsupportedReason: '首版不执行库器件替换；改 MPN 文本不等于替换器件',
        conflictReason: null,
        component: { hostId: component.hostId, rawPrimitiveId: component.rawPrimitiveId, pageUuid: component.pageUuid, refdes: component.refdes },
        expectedBefore: cloneComponent(component),
        old: { properties: { ...component.properties }, mpn: component.mpn, library: component.library, pins: component.pins.map(pin => ({ ...pin })) },
        new: { properties: { ...component.properties }, mpn: action.mpnAfter, library: component.library, pins: component.pins.map(pin => ({ ...pin })) },
        changes: [{ field: 'MPN', before: component.mpn, after: action.mpnAfter }],
        constraints: ['不修改 Manufacturer Part / Supplier Part 文本冒充换料。', '真实替换需要 libraryUuid/deviceUuid、symbol/footprint 和逐引脚网络验证，首版未开放。'],
        requiresReview: true,
        request: action,
      });
    }
  }
  const status: PowerEdaPreviewResult['status'] = invalid ? 'invalid' : conflict ? 'conflict' : unsupported ? 'unsupported' : 'ready';
  return { status, actions: plans, blockedReasons: uniqueStrings(blocked) };
}

/* ------------------------------------------------------------------ */
/* Journal / idempotency                                               */
/* ------------------------------------------------------------------ */

type JournalStatus = 'pending' | 'applied' | 'partial' | 'unknown' | 'failed' | 'undone' | 'undoing';

type HostAction = (PowerEdaWriteAction | z.infer<typeof DeleteComponentActionSchema>) & {
  expectedBefore?: PowerEdaComponentState;
  removeConnectedWires?: boolean;
};

type JournalRecord = {
  version: 1;
  journalId: string;
  requestId: string;
  previewId: string;
  target: PowerEdaWritebackTarget;
  actions: HostAction[];
  inverseActions: HostAction[];
  beforeHash: string;
  expectedAfterHash: string;
  afterHash: string | null;
  status: JournalStatus;
  appliedActionIds: string[];
  added: Array<{ actionId: string; primitiveId?: string; wireIds: string[]; portPrimitiveIds?: string[] }>;
  verification: PowerEdaVerification | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  undoRequestId?: string | null;
  undoIntentAt?: string | null;
};

type IdempotencyEntry = {
  requestId: string;
  payloadHash: string;
  journalId: string;
  status: JournalStatus;
  updatedAt: string;
};

type IdempotencyMap = Record<string, IdempotencyEntry>;

function defaultJournalDir(): string {
  return join(tmpdir(), 'harderagent-eda-writeback');
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; }
  catch { return fallback; }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temp, path);
}

async function ensureSecret(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, '.secret');
  try {
    const value = (await readFile(path, 'utf8')).trim();
    if (value.length >= 32) return value;
  } catch {}
  const secret = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
  await writeFile(path, secret, 'utf8');
  return secret;
}

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function fromBase64url(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf8');
}

function tokenPayload(journalId: string, requestId: string, beforeHash: string, afterHash: string | null) {
  return { v: 1 as const, journalId, requestId, beforeHash, afterHash };
}

function signToken(secret: string, journalId: string, requestId: string, beforeHash: string, afterHash: string | null): string {
  const payload = base64url(JSON.stringify(tokenPayload(journalId, requestId, beforeHash, afterHash)));
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `eda1.${payload}.${sig}`;
}

function verifyToken(secret: string, token: string): { journalId: string; requestId: string; beforeHash: string; afterHash: string | null } {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'eda1') throw new PowerEdaWritebackError('TOKEN_INVALID', '无效的 EDA 回写 token');
  const expected = createHmac('sha256', secret).update(parts[1]).digest('base64url');
  const got = Buffer.from(parts[2], 'utf8');
  const want = Buffer.from(expected, 'utf8');
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new PowerEdaWritebackError('TOKEN_INVALID', 'EDA 回写 token 签名不匹配');
  try {
    const payload = JSON.parse(fromBase64url(parts[1])) as { v?: number; journalId?: string; requestId?: string; beforeHash?: string; afterHash?: string | null };
    if (payload.v !== 1 || !payload.journalId || !payload.requestId || !payload.beforeHash) throw new Error('bad payload');
    return { journalId: payload.journalId, requestId: payload.requestId, beforeHash: payload.beforeHash, afterHash: payload.afterHash ?? null };
  } catch {
    throw new PowerEdaWritebackError('TOKEN_INVALID', 'EDA 回写 token 内容损坏');
  }
}

/* ------------------------------------------------------------------ */
/* Verification                                                        */
/* ------------------------------------------------------------------ */

function verifyPlans(plans: PowerEdaPreviewAction[], after: PowerEdaSnapshot): PowerEdaVerification {
  const byPrimitive = new Map(after.components.map(component => [`${component.pageUuid}:${component.rawPrimitiveId}`, component]));
  const byRefdes = new Map(after.components.map(component => [component.refdes, component]));
  const details: string[] = [];
  let propertiesMatch = true, netsMatch = true, bomMatch = true;
  const lastSet = new Map<string, string>();
  for (const plan of plans) if (plan.request.kind === 'set_property') lastSet.set(`${plan.component.pageUuid}:${plan.component.rawPrimitiveId}:${plan.request.property}`, plan.actionId);
  for (const plan of plans) {
    if (plan.kind === 'set_property' && plan.request.kind === 'set_property') {
      if (lastSet.get(`${plan.component.pageUuid}:${plan.component.rawPrimitiveId}:${plan.request.property}`) !== plan.actionId) continue;
      const component = byPrimitive.get(`${plan.component.pageUuid}:${plan.component.rawPrimitiveId}`);
      if (!component) { propertiesMatch = false; details.push(`${plan.actionId}: 写入后找不到 rawPrimitiveId=${plan.component.rawPrimitiveId}`); continue; }
      const value = normalizeValue(component.properties[plan.request.property]);
      if (!sameValue(value, plan.request.after ?? null)) { propertiesMatch = false; details.push(`${plan.actionId}: 属性 ${plan.request.property} 回读 ${JSON.stringify(value)} != ${JSON.stringify(plan.request.after)}`); }
      const beforeNets = new Map(plan.old.pins.map(pin => [pin.number, pin.net]));
      for (const pin of component.pins) if ((beforeNets.get(pin.number) ?? null) !== (pin.net ?? null)) { netsMatch = false; details.push(`${plan.actionId}: pin ${pin.number} 网络 ${beforeNets.get(pin.number)} -> ${pin.net}`); }
    } else if (plan.kind === 'add_parallel_capacitor' && plan.request.kind === 'add_parallel_capacitor') {
      const request = plan.request;
      const component = byRefdes.get(request.refdes);
      if (!component) { propertiesMatch = false; netsMatch = false; bomMatch = false; details.push(`${plan.actionId}: 新增器件 ${request.refdes} 缺失`); continue; }
      if (!component.library.deviceUuid) { propertiesMatch = false; details.push(`${plan.actionId}: 新器件没有 project library deviceUuid`); }
      if (component.library.libraryUuid !== request.device.libraryUuid) { propertiesMatch = false; details.push(`${plan.actionId}: libraryUuid ${component.library.libraryUuid} != ${request.device.libraryUuid}`); }
      for (const [key, value] of Object.entries(request.device.properties)) if (!sameValue(component.properties[key], value)) { propertiesMatch = false; details.push(`${plan.actionId}: 属性 ${key} = ${JSON.stringify(component.properties[key])}`); }
      const pinNets = new Map(component.pins.map(pin => [pin.number, pin.net]));
      if ((pinNets.get('1') ?? null) !== request.nets.pin1) { netsMatch = false; details.push(`${plan.actionId}: 新 pin1 网络 ${pinNets.get('1')}`); }
      if ((pinNets.get('2') ?? null) !== request.nets.pin2) { netsMatch = false; details.push(`${plan.actionId}: 新 pin2 网络 ${pinNets.get('2')}`); }
      const anchor = byPrimitive.get(`${plan.component.pageUuid}:${plan.component.rawPrimitiveId}`);
      if (anchor) {
        const beforeNets = new Map(plan.old.pins.map(pin => [pin.number, pin.net]));
        for (const pin of anchor.pins) if ((beforeNets.get(pin.number) ?? null) !== (pin.net ?? null)) { netsMatch = false; details.push(`${plan.actionId}: 锚点 pin ${pin.number} 网络变化`); }
      }
      const bomProps = component.bomProperties;
      const added = bomProps['Add into BOM'];
      if (!['yes', 'true', '1'].includes(String(added).toLowerCase())) { bomMatch = false; details.push(`${plan.actionId}: Add into BOM = ${String(added)}`); }
      const mpn = bomProps['Manufacturer Part'];
      if (mpn === undefined || String(mpn) !== request.device.mpn) { bomMatch = false; details.push(`${plan.actionId}: Manufacturer Part = ${String(mpn)}`); }
      const supplier = bomProps['Supplier Part'];
      if (!request.device.supplierPart || supplier === undefined || String(supplier) !== request.device.supplierPart) { bomMatch = false; details.push(`${plan.actionId}: Supplier Part = ${String(supplier)}`); }
      const footprint = bomProps['Supplier Footprint'];
      if (request.device.properties['Supplier Footprint'] === undefined || footprint === undefined || String(footprint) !== String(request.device.properties['Supplier Footprint'])) { bomMatch = false; details.push(`${plan.actionId}: Supplier Footprint = ${String(footprint)}`); }
      if (bomProps.DeviceName === undefined || String(bomProps.DeviceName) !== request.device.name) { bomMatch = false; details.push(`${plan.actionId}: DeviceName = ${String(bomProps.DeviceName)}`); }
    } else {
      propertiesMatch = false;
      netsMatch = false;
      bomMatch = false;
      details.push(`${plan.actionId}: part_substitution 未执行，不能按成功核验`);
    }
  }
  return { saved: false, reopened: false, closed: false, topologyMatch: false, propertiesMatch, netsMatch, bomMatch, details };
}

function verifyRestored(inverseActions: JournalRecord['inverseActions'], after: PowerEdaSnapshot, before: PowerEdaSnapshot): PowerEdaVerification {
  const byPrimitive = new Map(after.components.map(component => [`${component.pageUuid}:${component.rawPrimitiveId}`, component]));
  const beforePrimitive = new Map(before.components.map(component => [`${component.pageUuid}:${component.rawPrimitiveId}`, component]));
  const details: string[] = [];
  let propertiesMatch = true, netsMatch = true;
  for (const action of inverseActions) {
    if (action.kind === 'set_property') {
      const component = byPrimitive.get(`${action.component.pageUuid}:${action.component.rawPrimitiveId}`);
      if (!component) { propertiesMatch = false; details.push(`${action.actionId}: 恢复后找不到组件`); continue; }
      const value = normalizeValue(component.properties[action.property]);
      if (!sameValue(value, action.after ?? null)) { propertiesMatch = false; details.push(`${action.actionId}: 属性 ${action.property} 恢复为 ${JSON.stringify(value)}，期望 ${JSON.stringify(action.after)}`); }
      const original = beforePrimitive.get(`${action.component.pageUuid}:${action.component.rawPrimitiveId}`);
      if (original) {
        const nets = new Map(original.pins.map(pin => [pin.number, pin.net]));
        for (const pin of component.pins) if ((nets.get(pin.number) ?? null) !== (pin.net ?? null)) { netsMatch = false; details.push(`${action.actionId}: pin ${pin.number} 网络未恢复`); }
      }
    } else if (action.kind === 'delete_component') {
      if (byPrimitive.has(`${action.component.pageUuid}:${action.component.rawPrimitiveId}`)) { propertiesMatch = false; details.push(`${action.actionId}: 新增器件未删除`); }
    }
  }
  return { saved: false, reopened: false, closed: false, topologyMatch: false, propertiesMatch, netsMatch, bomMatch: true, details };
}

function cloneComponent(component: PowerEdaComponentState): PowerEdaComponentState {
  return {
    ...component, properties: { ...component.properties }, bomProperties: { ...component.bomProperties },
    library: { ...component.library }, pins: component.pins.map(pin => ({ ...pin })),
  };
}

function updateLocalProperty(component: PowerEdaComponentState, property: string, value: string | number | boolean | null): void {
  if (value === null || value === '') delete component.properties[property];
  else component.properties[property] = value;
  if (component.bomProperties[property] !== undefined) {
    if (value === null || value === '') delete component.bomProperties[property];
    else component.bomProperties[property] = normalizeExpectedProperty(value);
  }
}

function sequentialHostActions(plans: PowerEdaPreviewAction[], before: PowerEdaSnapshot): HostAction[] {
  const map = new Map(before.components.map(component => [`${component.pageUuid}:${component.rawPrimitiveId}`, cloneComponent(component)]));
  const out: HostAction[] = [];
  for (const plan of plans) {
    const key = `${plan.component.pageUuid}:${plan.component.rawPrimitiveId}`;
    const current = map.get(key);
    const expectedBefore = current ? cloneComponent(current) : cloneComponent(plan.expectedBefore);
    out.push({ ...plan.request, expectedBefore });
    if (plan.request.kind === 'set_property' && current) {
      updateLocalProperty(current, plan.request.property, plan.request.after ?? null);
    } else if (plan.request.kind === 'add_parallel_capacitor') {
      const added: PowerEdaComponentState = {
        hostId: `${plan.request.anchor.pageUuid}:__planned__${plan.request.refdes}`, rawPrimitiveId: `__planned__${plan.request.refdes}`,
        refdes: plan.request.refdes, name: plan.request.device.name, mpn: plan.request.device.mpn,
        properties: normalizeExpectedProperties(plan.request.device.properties),
        bomProperties: { 'Add into BOM': 'yes', 'Manufacturer Part': plan.request.device.mpn, DeviceName: plan.request.device.name },
        library: { libraryUuid: plan.request.device.libraryUuid, deviceUuid: plan.request.device.deviceUuid, symbolUuid: plan.request.device.symbolUuid, footprintUuid: plan.request.device.footprintUuid },
        pins: [{ number: '1', name: '1', net: plan.request.nets.pin1, noConnect: false }, { number: '2', name: '2', net: plan.request.nets.pin2, noConnect: false }],
        pageUuid: plan.request.anchor.pageUuid, schematicUuid: plan.expectedBefore.schematicUuid, sourceHash: '',
      };
      map.set(`${added.pageUuid}:${added.rawPrimitiveId}`, added);
    }
  }
  return out;
}

function buildInverseActions(plans: PowerEdaPreviewAction[], after: PowerEdaSnapshot, added: Array<{ actionId: string; primitiveId?: string; wireIds: string[]; portPrimitiveIds?: string[] }>): HostAction[] {
  const map = new Map(after.components.map(component => [`${component.pageUuid}:${component.rawPrimitiveId}`, cloneComponent(component)]));
  const inverse: HostAction[] = [];
  // Reverse order: two edits on the same property must restore in stack order,
  // otherwise the second inverse would expect the first edit's after-value.
  for (const plan of [...plans].reverse()) {
    if (plan.request.kind === 'set_property') {
      const key = `${plan.component.pageUuid}:${plan.component.rawPrimitiveId}`;
      const current = map.get(key);
      if (!current) continue;
      inverse.push({
        kind: 'set_property', actionId: `undo:${plan.actionId}`, component: plan.component,
        property: plan.request.property, before: plan.request.after ?? null, after: plan.request.before ?? null,
        expectedBefore: cloneComponent(current),
      });
      updateLocalProperty(current, plan.request.property, plan.request.before ?? null);
    } else if (plan.request.kind === 'add_parallel_capacitor') {
      const key = `${plan.request.anchor.pageUuid}:${plan.request.refdes}`;
      const current = [...map.values()].find(component => `${component.pageUuid}:${component.refdes}` === key);
      if (!current) continue;
      const addedEntry = added.find(item => item.actionId === plan.actionId);
      inverse.push({
        kind: 'delete_component', actionId: `undo:${plan.actionId}`,
        component: { hostId: current.hostId, rawPrimitiveId: current.rawPrimitiveId, pageUuid: current.pageUuid, refdes: current.refdes },
        wirePrimitiveIds: addedEntry?.wireIds || [], extraPrimitiveIds: addedEntry?.portPrimitiveIds || [], removeConnectedWires: true, expectedBefore: cloneComponent(current),
      });
      map.delete(key);
    }
  }
  return inverse;
}

function inferAppliedActions(plans: PowerEdaPreviewAction[], after: PowerEdaSnapshot): { appliedActionIds: string[]; added: Array<{ actionId: string; primitiveId?: string; wireIds: string[] }> } {
  const appliedActionIds: string[] = [];
  const added: Array<{ actionId: string; primitiveId?: string; wireIds: string[] }> = [];
  const lastSet = new Map<string, string>();
  const idsBySet = new Map<string, string[]>();
  for (const plan of plans) {
    if (plan.request.kind !== 'set_property') continue;
    const key = `${plan.component.pageUuid}:${plan.component.rawPrimitiveId}:${plan.request.property}`;
    lastSet.set(key, plan.actionId);
    idsBySet.set(key, [...(idsBySet.get(key) || []), plan.actionId]);
  }
  for (const plan of plans) {
    if (plan.request.kind === 'set_property') {
      const key = `${plan.component.pageUuid}:${plan.component.rawPrimitiveId}:${plan.request.property}`;
      if (lastSet.get(key) !== plan.actionId) continue;
      const component = after.components.find(item => item.pageUuid === plan.component.pageUuid && item.rawPrimitiveId === plan.component.rawPrimitiveId);
      if (component && sameValue(component.properties[plan.request.property], plan.request.after ?? null)) appliedActionIds.push(...(idsBySet.get(key) || []));
    } else if (plan.request.kind === 'add_parallel_capacitor') {
      const request = plan.request;
      const component = after.components.find(item => item.pageUuid === request.anchor.pageUuid && item.refdes === request.refdes);
      if (component) { appliedActionIds.push(plan.actionId); added.push({ actionId: plan.actionId, primitiveId: component.rawPrimitiveId, wireIds: [] }); }
    }
  }
  return { appliedActionIds, added };
}

function verificationFromHost(host: z.infer<typeof HostApplySchema>, topologyMatch: boolean): PowerEdaVerification {
  return {
    saved: Boolean(host.saved), reopened: Boolean(host.reopened), closed: Boolean(host.closed), topologyMatch,
    propertiesMatch: Boolean(host.verification?.propertiesMatch), netsMatch: Boolean(host.verification?.netsMatch),
    bomMatch: Boolean(host.verification?.bomMatch), details: host.verification?.details || [],
  };
}

/* ------------------------------------------------------------------ */
/* Disk evidence                                                       */
/* ------------------------------------------------------------------ */

async function fileSha256(path: string): Promise<string> {
  const buffer = await readFile(path);
  return createHash('sha256').update(buffer).digest('hex');
}

async function collectDiskEvidence(projectPath: string): Promise<PowerEdaDiskEvidence | null> {
  try {
    const rootInput = normalizePath(projectPath);
    const info = await stat(rootInput);
    const root = info.isDirectory() ? rootInput : dirname(rootInput);
    const files: PowerEdaDiskEvidence['files'] = [];
    const visit = async (dir: string, depth: number) => {
      if (depth > 6 || files.length >= 100) return;
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (files.length >= 100) return;
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) { await visit(full, depth + 1); continue; }
        if (!/\.(eprj3|esch2|ecfg|evar|epcb2|epan2)$/i.test(entry.name)) continue;
        const fileInfo = await stat(full);
        files.push({ path: full.replace(/\\/g, '/'), sha256: await fileSha256(full), mtimeMs: fileInfo.mtimeMs, size: fileInfo.size });
      }
    };
    await visit(root, 0);
    return { projectPath: root.replace(/\\/g, '/'), files };
  } catch { return null; }
}

/* ------------------------------------------------------------------ */
/* Provider                                                            */
/* ------------------------------------------------------------------ */

const globalEdaQueue: { current: Promise<unknown> } = { current: Promise.resolve() };

function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = globalEdaQueue.current.catch(() => {}).then(task);
  globalEdaQueue.current = next;
  return next;
}

function emptyVerification(details: string[] = []): PowerEdaVerification {
  return { saved: false, reopened: false, closed: false, topologyMatch: false, propertiesMatch: false, netsMatch: false, bomMatch: false, details };
}

function recoveryFor(status: PowerEdaApplyResult['status'], error: string | null): PowerEdaRecovery {
  if (status === 'applied' || status === 'idempotent' || status === 'conflict' || status === 'unsupported' || status === 'failed') return { required: false, state: 'none', instructions: '无需恢复。' };
  if (status === 'partial') return { required: true, state: 'partial', instructions: `部分写入或无完整持久化回读：${error || '未知错误'}。不要整份覆盖旧快照；先 readback，再按 changeToken 执行 undo 或人工修复。` };
  return { required: true, state: 'unknown', instructions: `宿主状态未知：${error || 'CLI 超时/中断'}。先 readback，禁止盲目重试 create；按 changeToken 的 journal 与当前 hash 判断是否需要人工恢复。` };
}

export function createPowerEdaWritebackProvider(getPath: () => string, options: PowerEdaWritebackOptions = {}): PowerEdaWritebackProvider {
  const transport: PowerEdaWritebackTransport = { ...defaultTransport(getPath), ...(options.transport || {}) };
  const journalDir = options.journalDir || defaultJournalDir();
  const invocationTimeoutMs = Math.max(15_000, options.invocationTimeoutMs ?? 180_000);
  const collectEvidence = options.collectDiskEvidence !== false;
  let secretPromise: Promise<string> | null = null;
  const secret = () => (secretPromise ||= ensureSecret(journalDir));

  const journalPath = (journalId: string) => join(journalDir, `journal-${journalId}.json`);
  const idempotencyPath = () => join(journalDir, 'idempotency.json');
  const readIdempotency = async (): Promise<IdempotencyMap> => readJson<IdempotencyMap>(idempotencyPath(), {});
  const writeIdempotency = async (map: IdempotencyMap) => { await mkdir(journalDir, { recursive: true }); await writeJsonAtomic(idempotencyPath(), map); };
  const readJournal = async (journalId: string): Promise<JournalRecord | null> => readJson<JournalRecord | null>(journalPath(journalId), null);
  const writeJournal = async (record: JournalRecord) => { await mkdir(journalDir, { recursive: true }); await writeJsonAtomic(journalPath(record.journalId), record); };

  async function bindInternal(targetInput: PowerEdaWritebackTarget): Promise<PowerEdaHostBinding> {
    const target = TargetSchema.parse(targetInput) as PowerEdaWritebackTarget;
    const { binding } = await inspectHost(transport, target);
    return binding;
  }

  async function readbackInternal(input: PowerEdaReadbackInput): Promise<PowerEdaReadbackResult> {
    const target = TargetSchema.parse(input.target) as PowerEdaWritebackTarget;
    let binding: PowerEdaHostBinding;
    try { binding = await bindInternal(target); }
    catch (error) {
      return { status: 'unavailable', binding: { sessionId: target.sessionId, sessionOrigin: 'cli', sessionPath: normalizePath(target.hostProjectPath), hostProjectUuid: target.hostProjectUuid, hostProjectName: '', pages: [], clientVersion: 'unknown', boundAt: new Date().toISOString() }, snapshot: null, sourceHash: null, selected: [], error: error instanceof Error ? error.message : String(error) };
    }
    const raw = await transport.invoke(target.sessionId, { action: 'snapshot', hostProjectUuid: target.hostProjectUuid, pageUuids: target.pageUuids, restoreFocus: false }, 90_000);
    const host = HostSnapshotSchema.parse(raw);
    const snapshot = snapshotFromHost(host, target, binding);
    if (input.expectedSourceHash && input.expectedSourceHash !== snapshot.sourceHash) {
      return { status: 'conflict', binding, snapshot, sourceHash: snapshot.sourceHash, selected: [], error: `宿主 source hash ${snapshot.sourceHash} 与期望 ${input.expectedSourceHash} 不一致` };
    }
    const selected = input.componentRefs?.length
      ? snapshot.components.filter(component => input.componentRefs!.some(ref => ref.hostId === component.hostId || ref.rawPrimitiveId === component.rawPrimitiveId))
      : snapshot.components;
    return { status: 'ok', binding, snapshot, sourceHash: snapshot.sourceHash, selected, error: null };
  }

  async function previewInternal(input: PowerEdaPreviewInput): Promise<PowerEdaPreviewResult> {
    const target = TargetSchema.parse(input.target) as PowerEdaWritebackTarget;
    const actions = z.array(WriteActionSchema).min(1).max(100).parse(input.actions) as PowerEdaWriteAction[];
    let rb: PowerEdaReadbackResult;
    try { rb = await readbackInternal({ target, expectedSourceHash: input.expectedSourceHash }); }
    catch (error) {
      return {
        format: 'harderagent-eda-writeback-preview-v1', status: 'unavailable', previewId: '', requestHash: '',
        target, host: { sessionId: target.sessionId, sessionOrigin: 'cli', sessionPath: normalizePath(target.hostProjectPath), hostProjectUuid: target.hostProjectUuid, hostProjectName: '', pages: [], clientVersion: 'unknown', boundAt: new Date().toISOString() },
        expectedSourceHash: input.expectedSourceHash, sourceHash: '', actions: [], blockedReasons: [error instanceof Error ? error.message : String(error)], warnings: [], createdAt: new Date().toISOString(),
      };
    }
    if (!rb.snapshot) return { format: 'harderagent-eda-writeback-preview-v1', status: 'unavailable', previewId: '', requestHash: '', target, host: rb.binding, expectedSourceHash: input.expectedSourceHash, sourceHash: rb.sourceHash || '', actions: [], blockedReasons: [rb.error || '读取失败'], warnings: [], createdAt: new Date().toISOString() };
    const planned = planPowerEdaActions(rb.snapshot, target, actions);
    const status = rb.status === 'conflict' ? 'conflict' : planned.status;
    const blockedReasons = rb.status === 'conflict' ? [rb.error || 'source hash 冲突', ...planned.blockedReasons] : planned.blockedReasons;
    const previewId = sha256(canonical({ target: canonicalTarget(target), sourceHash: rb.snapshot.sourceHash, actions: planned.actions }));
    const requestHash = sha256(canonical({ target: canonicalTarget(target), expectedSourceHash: input.expectedSourceHash, actions }));
    return {
      format: 'harderagent-eda-writeback-preview-v1', status, previewId, requestHash, target,
      host: rb.binding, expectedSourceHash: input.expectedSourceHash, sourceHash: rb.snapshot.sourceHash,
      actions: planned.actions, blockedReasons: uniqueStrings(blockedReasons),
      warnings: [...rb.snapshot.warnings], createdAt: new Date().toISOString(),
    };
  }

  async function waitForStable(target: PowerEdaWritebackTarget, beforeHash: string): Promise<string | null> {
    let last: string | null = null;
    let stable = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const rb = await readbackInternal({ target }).catch(() => null);
      const hash = rb?.sourceHash || null;
      if (hash && hash !== beforeHash) {
        if (hash === last) stable++;
        else stable = 0;
        last = hash;
        if (stable >= 2) return hash;
      }
    }
    return last;
  }

  async function applyInternal(input: PowerEdaApplyInput): Promise<PowerEdaApplyResult> {
    const target = TargetSchema.parse(input.target) as PowerEdaWritebackTarget;
    const preview = input.preview;
    const base: PowerEdaApplyResult = {
      format: 'harderagent-eda-writeback-apply-v1', status: 'failed', requestId: input.requestId, previewId: preview.previewId,
      changeToken: null, appliedActionIds: [], failedActionId: null, sourceHashBefore: preview.sourceHash, sourceHashAfter: null,
      expectedAfterHash: '', host: preview.host, readback: null, disk: null, verification: emptyVerification(),
      error: null, recovery: { required: false, state: 'none', instructions: '' }, idempotent: false, createdAt: new Date().toISOString(),
    };
    if (!input.requestId || input.requestId.length > 300) return { ...base, status: 'conflict', error: 'requestId 必须非空且不超过 300 字符' };
    if (!preview || preview.format !== 'harderagent-eda-writeback-preview-v1') return { ...base, status: 'conflict', error: 'preview 格式无效' };
    if (preview.status !== 'ready') return { ...base, status: preview.status === 'unsupported' ? 'unsupported' : 'conflict', error: `preview 状态不是 ready：${preview.status}` };
    if (targetKey(preview.target) !== targetKey(target)) return { ...base, status: 'conflict', error: 'preview.target 与 apply.target 不一致' };
    const expectedPreviewId = sha256(canonical({ target: canonicalTarget(preview.target), sourceHash: preview.sourceHash, actions: preview.actions }));
    if (expectedPreviewId !== preview.previewId) return { ...base, status: 'conflict', error: 'previewId 校验失败；preview 已被篡改或过期' };
    const requests = preview.actions.map(action => action.request);
    if (!requests.length) return { ...base, status: 'conflict', error: 'preview 没有可执行 action' };
    const applyKey = `apply:${input.requestId}`;
    const payloadHash = sha256(canonical({ target: canonicalTarget(target), previewId: preview.previewId, actions: preview.actions }));
    const idem = await readIdempotency();
    if (idem[applyKey]) {
      const existing = idem[applyKey];
      if (existing.payloadHash !== payloadHash) return { ...base, status: 'conflict', error: '同一 requestId 收到了不同 payload；拒绝覆盖' };
      const journal = await readJournal(existing.journalId);
      if (!journal) return { ...base, status: 'unknown', error: '幂等记录存在但 journal 缺失；需要人工恢复' };
      const token = await secret().then(s => signToken(s, journal.journalId, journal.requestId, journal.beforeHash, journal.afterHash));
      if (journal.status === 'pending' || journal.status === 'undoing') return { ...base, status: 'unknown', changeToken: token, error: `同一 request 仍在 ${journal.status}；禁止重复写入，先 recover/readback` };
      if (journal.status === 'undone') return { ...base, status: 'conflict', error: '该 request 已经 undo；不能再次 apply' };
      const rb = await readbackInternal({ target });
      if (journal.status === 'applied' && rb.snapshot && rb.sourceHash === journal.afterHash) {
        return { ...base, status: 'idempotent', idempotent: true, changeToken: token, appliedActionIds: journal.appliedActionIds, sourceHashAfter: journal.afterHash, expectedAfterHash: journal.expectedAfterHash, host: rb.binding, readback: rb.snapshot, verification: journal.verification || emptyVerification(), error: null, recovery: { required: false, state: 'none', instructions: '已幂等返回。' } };
      }
      if (journal.status === 'partial' || journal.status === 'unknown' || journal.status === 'failed') {
        return { ...base, status: journal.status === 'partial' ? 'partial' : 'unknown', changeToken: token, appliedActionIds: journal.appliedActionIds, sourceHashAfter: rb.sourceHash, expectedAfterHash: journal.expectedAfterHash, host: rb.binding, readback: rb.snapshot, verification: journal.verification || emptyVerification(), error: `同一 request 记录为 ${journal.status}；不重写，先 recover/readback`, recovery: recoveryFor(journal.status === 'partial' ? 'partial' : 'unknown', journal.error) };
      }
      return { ...base, status: 'conflict', changeToken: token, error: '同一 request 已执行，但宿主后态已变化；拒绝重写' };
    }
    const rb = await readbackInternal({ target, expectedSourceHash: preview.sourceHash });
    if (rb.status !== 'ok' || !rb.snapshot) return { ...base, status: 'conflict', host: rb.binding, readback: rb.snapshot, sourceHashBefore: preview.sourceHash, sourceHashAfter: rb.sourceHash, error: rb.error || 'apply 前 source hash 冲突' };
    const replanned = planPowerEdaActions(rb.snapshot, target, requests);
    if (replanned.status !== 'ready') return { ...base, status: replanned.status === 'unsupported' ? 'unsupported' : 'conflict', host: rb.binding, readback: rb.snapshot, sourceHashBefore: rb.snapshot.sourceHash, error: replanned.blockedReasons.join('；') };
    const beforeSnapshot = rb.snapshot;
    const plans = replanned.actions;
    const hostActions = sequentialHostActions(plans, beforeSnapshot);
    const expectedCanonical = canonical(canonicalPowerEdaSnapshot(beforeSnapshot));
    const expectedAfterHash = expectedTopologyHash(beforeSnapshot, plans);
    const journalId = randomUUID();
    const createdAt = new Date().toISOString();
    const pending: JournalRecord = {
      version: 1, journalId, requestId: input.requestId, previewId: preview.previewId, target: canonicalTarget(target), actions: hostActions,
      inverseActions: [], beforeHash: beforeSnapshot.sourceHash, expectedAfterHash, afterHash: null, status: 'pending',
      appliedActionIds: [], added: [], verification: null, error: null, createdAt, updatedAt: createdAt,
    };
    await ensureSecret(journalDir);
    await writeJournal(pending);
    idem[applyKey] = { requestId: input.requestId, payloadHash, journalId, status: 'pending', updatedAt: createdAt };
    await writeIdempotency(idem);
    let hostResult: z.infer<typeof HostApplySchema> | null = null;
    let hostError: string | null = null;
    let timedOut = false;
    try {
      const raw = await transport.invoke(target.sessionId, {
        action: 'apply', hostProjectUuid: target.hostProjectUuid, requestId: input.requestId,
        pageUuids: target.pageUuids, expectedCanonical, actions: hostActions,
      }, invocationTimeoutMs);
      hostResult = HostApplySchema.parse(raw);
    } catch (error) {
      timedOut = error instanceof PowerEdaInvocationError && error.timedOut;
      hostError = error instanceof Error ? error.message : String(error);
    }
    if (!hostResult) {
      let persisted: z.infer<typeof HostVerifyPersistedSchema> | null = null;
      try {
        await waitForStable(target, beforeSnapshot.sourceHash);
        const raw = await transport.invoke(target.sessionId, {
          action: 'verify-persisted', hostProjectUuid: target.hostProjectUuid,
          pageUuids: target.pageUuids, actions: hostActions,
        }, Math.max(30_000, invocationTimeoutMs));
        persisted = HostVerifyPersistedSchema.parse(raw);
      } catch { /* keep unknown */ }
      if (persisted?.after) {
        const afterSnapshot = snapshotFromHost(persisted.after, target, rb.binding);
        const topologyMatch = actualTopologyHash(afterSnapshot, plans) === expectedAfterHash;
        const verification = verificationFromHost(persisted, topologyMatch);
        const inferred = inferAppliedActions(plans, afterSnapshot);
        const inverseActions = buildInverseActions(plans, afterSnapshot, inferred.added);
        const verified = persisted.status === 'applied' && verification.saved && verification.reopened && verification.closed && topologyMatch && verification.propertiesMatch && verification.netsMatch && verification.bomMatch;
        const status: PowerEdaApplyResult['status'] = verified ? 'applied' : inferred.appliedActionIds.length ? 'partial' : 'unknown';
        const record: JournalRecord = {
          ...pending, status, afterHash: afterSnapshot.sourceHash, inverseActions,
          appliedActionIds: inferred.appliedActionIds, added: inferred.added, verification,
          error: verified ? null : hostError || persisted.error || '异常后持久化验证未通过', updatedAt: new Date().toISOString(),
        };
        await writeJournal(record);
        idem[applyKey] = { requestId: input.requestId, payloadHash, journalId, status: record.status, updatedAt: record.updatedAt };
        await writeIdempotency(idem);
        const token = signToken(await secret(), journalId, input.requestId, pending.beforeHash, afterSnapshot.sourceHash);
        return {
          ...base, status, changeToken: token, appliedActionIds: record.appliedActionIds, failedActionId: verified ? null : (inferred.appliedActionIds.length ? null : requests[0]?.actionId || null),
          sourceHashBefore: beforeSnapshot.sourceHash, sourceHashAfter: afterSnapshot.sourceHash, expectedAfterHash, host: rb.binding,
          readback: afterSnapshot, disk: collectEvidence ? await collectDiskEvidence(target.hostProjectPath) : null,
          verification, error: record.error, recovery: recoveryFor(status, record.error), createdAt,
        };
      }
      const record: JournalRecord = { ...pending, status: 'unknown', error: hostError || '宿主调用异常且没有持久化验证结果', updatedAt: new Date().toISOString() };
      await writeJournal(record);
      idem[applyKey] = { requestId: input.requestId, payloadHash, journalId, status: 'unknown', updatedAt: record.updatedAt };
      await writeIdempotency(idem);
      const token = signToken(await secret(), journalId, input.requestId, pending.beforeHash, null);
      return {
        ...base, status: 'unknown', changeToken: token, sourceHashBefore: beforeSnapshot.sourceHash, expectedAfterHash,
        host: rb.binding, verification: emptyVerification([hostError || '没有回读证据']), error: hostError || (timedOut ? 'CLI 超时' : '宿主调用异常'),
        recovery: recoveryFor('unknown', hostError), createdAt,
      };
    }
    const afterSnapshot = hostResult.after ? snapshotFromHost(hostResult.after, target, rb.binding) : (await readbackInternal({ target })).snapshot;
    const topologyMatch = Boolean(afterSnapshot && actualTopologyHash(afterSnapshot, plans) === expectedAfterHash);
    const verification = verificationFromHost(hostResult, topologyMatch);
    if (afterSnapshot) {
      const local = verifyPlans(plans, afterSnapshot);
      verification.propertiesMatch = verification.propertiesMatch && local.propertiesMatch;
      verification.netsMatch = verification.netsMatch && local.netsMatch;
      verification.bomMatch = verification.bomMatch && local.bomMatch;
      verification.details.push(...local.details);
    }
    const verified = Boolean(afterSnapshot && hostResult.status === 'applied' && verification.saved && verification.reopened && verification.closed && topologyMatch && verification.propertiesMatch && verification.netsMatch && verification.bomMatch);
    const status: PowerEdaApplyResult['status'] = verified ? 'applied' : hostResult.status === 'partial' ? 'partial' : 'failed';
    const inferred = afterSnapshot ? inferAppliedActions(plans, afterSnapshot) : { appliedActionIds: hostResult.appliedActionIds, added: hostResult.added };
    const inverseActions = afterSnapshot ? buildInverseActions(plans, afterSnapshot, hostResult.added) : [];
    const record: JournalRecord = {
      ...pending, status, afterHash: afterSnapshot?.sourceHash || null, inverseActions,
      appliedActionIds: inferred.appliedActionIds, added: inferred.added, verification,
      error: verified ? null : hostResult.error || '写入后回读/核验未通过', updatedAt: new Date().toISOString(),
    };
    await writeJournal(record);
    idem[applyKey] = { requestId: input.requestId, payloadHash, journalId, status, updatedAt: record.updatedAt };
    await writeIdempotency(idem);
    const token = signToken(await secret(), journalId, input.requestId, pending.beforeHash, afterSnapshot?.sourceHash || null);
    return {
      ...base, status, changeToken: status === 'applied' || status === 'partial' ? token : null,
      appliedActionIds: record.appliedActionIds, failedActionId: verified ? null : hostResult.failedActionId || null,
      sourceHashBefore: beforeSnapshot.sourceHash, sourceHashAfter: afterSnapshot?.sourceHash || null, expectedAfterHash, host: rb.binding,
      readback: afterSnapshot, disk: collectEvidence ? await collectDiskEvidence(target.hostProjectPath) : null,
      verification, error: record.error, recovery: recoveryFor(status, record.error), idempotent: false, createdAt,
    };
  }

  async function undoInternal(input: PowerEdaUndoInput): Promise<PowerEdaUndoResult> {
    const target = TargetSchema.parse(input.target) as PowerEdaWritebackTarget;
    const base: PowerEdaUndoResult = {
      status: 'failed', requestId: input.requestId, changeToken: input.changeToken, sourceHashBefore: null, sourceHashAfter: null,
      expectedRestoredHash: null, host: { sessionId: target.sessionId, sessionOrigin: 'cli', sessionPath: normalizePath(target.hostProjectPath), hostProjectUuid: target.hostProjectUuid, hostProjectName: '', pages: [], clientVersion: 'unknown', boundAt: new Date().toISOString() },
      readback: null, verification: emptyVerification(), error: null, recovery: { required: false, state: 'none', instructions: '' }, idempotent: false, createdAt: new Date().toISOString(),
    };
    if (!input.requestId || input.requestId.length > 300) return { ...base, status: 'conflict', error: 'undo requestId 必须非空且不超过 300 字符' };
    let payload;
    try { payload = verifyToken(await secret(), input.changeToken); }
    catch (error) { return { ...base, status: 'conflict', error: error instanceof Error ? error.message : String(error) }; }
    const journal = await readJournal(payload.journalId);
    if (!journal) return { ...base, status: 'conflict', error: 'token 对应 journal 不存在；不能撤销未知写入' };
    if (journal.requestId !== payload.requestId) return { ...base, status: 'conflict', error: 'token requestId 与 journal 不一致' };
    if (targetKey(journal.target) !== targetKey(target)) return { ...base, status: 'conflict', error: 'undo.target 与写入时的 target 不一致' };
    if (journal.afterHash && input.expectedAfterSourceHash !== journal.afterHash) return { ...base, status: 'conflict', error: 'expectedAfterSourceHash 与 journal.afterHash 不一致' };
    const undoKey = `undo:${input.requestId}`;
    const payloadHash = sha256(canonical({ target: canonicalTarget(target), journalId: journal.journalId, expectedAfterSourceHash: input.expectedAfterSourceHash, token: input.changeToken }));
    const idem = await readIdempotency();
    if (idem[undoKey] && idem[undoKey].payloadHash !== payloadHash) return { ...base, status: 'conflict', error: '同一 undo requestId 收到了不同 payload；拒绝覆盖' };
    if (journal.status === 'undone') {
      if (journal.undoRequestId && journal.undoRequestId !== input.requestId) return { ...base, status: 'conflict', error: '该变更已经由另一个 undo request 撤销' };
      return { ...base, status: 'idempotent', idempotent: true, sourceHashBefore: journal.afterHash, sourceHashAfter: journal.beforeHash, expectedRestoredHash: journal.beforeHash, verification: journal.verification || emptyVerification(), error: null, recovery: { required: false, state: 'none', instructions: '该变更已撤销。' } };
    }
    if (journal.status === 'undoing') return { ...base, status: 'unknown', sourceHashBefore: journal.afterHash, error: '该变更已有 undo intent 且结果未知；禁止盲目重试，先 recover/readback', recovery: { required: true, state: 'unknown', instructions: '检查宿主当前 hash；不要重复执行 undo。' } };
    if (journal.status !== 'applied') return { ...base, status: 'conflict', error: `journal 状态 ${journal.status} 不允许 undo；partial/unknown 需人工恢复` };
    const rb = await readbackInternal({ target });
    if (!rb.snapshot) return { ...base, status: 'failed', host: rb.binding, error: rb.error || 'undo 前无法回读宿主' };
    if (rb.sourceHash !== journal.afterHash) return { ...base, status: 'conflict', host: rb.binding, readback: rb.snapshot, sourceHashBefore: journal.afterHash, sourceHashAfter: rb.sourceHash, error: `宿主后态 ${rb.sourceHash} 已不是本应用写入的 ${journal.afterHash}；拒绝覆盖手改` };
    if (!journal.inverseActions.length) return { ...base, status: 'conflict', host: rb.binding, readback: rb.snapshot, error: 'journal 没有可执行的 inverse action' };
    const undoing: JournalRecord = { ...journal, status: 'undoing', undoRequestId: input.requestId, undoIntentAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await writeJournal(undoing);
    idem[undoKey] = { requestId: input.requestId, payloadHash, journalId: journal.journalId, status: 'undoing', updatedAt: undoing.updatedAt };
    await writeIdempotency(idem);
    const expectedCanonical = canonical(canonicalPowerEdaSnapshot(rb.snapshot));
    let hostResult: z.infer<typeof HostApplySchema> | null = null;
    let undoError: string | null = null;
    try {
      const raw = await transport.invoke(target.sessionId, {
        action: 'undo', hostProjectUuid: target.hostProjectUuid, requestId: input.requestId,
        pageUuids: target.pageUuids, expectedCanonical, actions: journal.inverseActions,
      }, invocationTimeoutMs);
      hostResult = HostApplySchema.parse(raw);
    } catch (error) {
      undoError = error instanceof Error ? error.message : String(error);
    }
    if (!hostResult) {
      let persisted: z.infer<typeof HostVerifyPersistedSchema> | null = null;
      try {
        await waitForStable(target, journal.afterHash || rb.sourceHash || '');
        const raw = await transport.invoke(target.sessionId, {
          action: 'verify-persisted', hostProjectUuid: target.hostProjectUuid,
          pageUuids: target.pageUuids, actions: journal.inverseActions,
        }, Math.max(30_000, invocationTimeoutMs));
        persisted = HostVerifyPersistedSchema.parse(raw);
      } catch { /* keep unknown */ }
      if (persisted?.after) {
        const afterSnapshot = snapshotFromHost(persisted.after, target, rb.binding);
        const restored = Boolean(afterSnapshot.sourceHash === journal.beforeHash && persisted.saved && persisted.reopened && persisted.closed);
        const verification = verificationFromHost(persisted, restored);
        const status: PowerEdaUndoResult['status'] = restored ? 'undone' : 'unknown';
        const updated: JournalRecord = { ...undoing, status: restored ? 'undone' : 'unknown', verification, error: restored ? null : undoError || persisted.error || 'undo 异常后持久化验证未恢复到 beforeHash', updatedAt: new Date().toISOString() };
        await writeJournal(updated);
        idem[undoKey] = { requestId: input.requestId, payloadHash, journalId: journal.journalId, status: updated.status, updatedAt: updated.updatedAt };
        await writeIdempotency(idem);
        return {
          ...base, status, sourceHashBefore: journal.afterHash, sourceHashAfter: afterSnapshot.sourceHash, expectedRestoredHash: journal.beforeHash,
          host: rb.binding, readback: afterSnapshot, verification, error: updated.error,
          recovery: recoveryFor(status === 'undone' ? 'applied' : 'unknown', updated.error), idempotent: false,
        };
      }
      const updated: JournalRecord = { ...undoing, status: 'unknown', error: undoError || 'undo 异常且无持久化验证结果', updatedAt: new Date().toISOString() };
      await writeJournal(updated);
      idem[undoKey] = { requestId: input.requestId, payloadHash, journalId: journal.journalId, status: 'unknown', updatedAt: updated.updatedAt };
      await writeIdempotency(idem);
      return { ...base, status: 'unknown', sourceHashBefore: journal.afterHash, error: updated.error, recovery: recoveryFor('unknown', updated.error) };
    }
    const afterSnapshot = hostResult.after ? snapshotFromHost(hostResult.after, target, rb.binding) : (await readbackInternal({ target }).catch(() => null))?.snapshot || null;
    const afterHash = afterSnapshot?.sourceHash || null;
    const verification = verificationFromHost(hostResult, afterHash === journal.beforeHash);
    const restored = Boolean(afterSnapshot && afterHash === journal.beforeHash && hostResult.status === 'applied' && verification.saved && verification.reopened && verification.closed);
    const status: PowerEdaUndoResult['status'] = restored ? 'undone' : hostResult.status === 'partial' ? 'partial' : 'failed';
    const updated: JournalRecord = { ...undoing, status: restored ? 'undone' : 'partial', verification, error: restored ? null : undoError || hostResult.error || 'undo 回读未恢复到 beforeHash', updatedAt: new Date().toISOString() };
    await writeJournal(updated);
    idem[undoKey] = { requestId: input.requestId, payloadHash, journalId: journal.journalId, status: updated.status, updatedAt: updated.updatedAt };
    await writeIdempotency(idem);
    return {
      ...base, status, sourceHashBefore: journal.afterHash, sourceHashAfter: afterHash, expectedRestoredHash: journal.beforeHash,
      host: rb.binding, readback: afterSnapshot, verification, error: updated.error,
      recovery: recoveryFor(status === 'undone' ? 'applied' : status as PowerEdaApplyResult['status'], updated.error), idempotent: false,
    };
  }

  async function recoverInternal(changeToken: string): Promise<PowerEdaRecoveryResult> {
    const base: PowerEdaRecoveryResult = { status: 'not_found', journalId: null, requestId: null, recordedStatus: null, sourceHashBefore: null, sourceHashAfter: null, currentSourceHash: null, matches: 'unknown', instructions: 'token 无效或 journal 不存在', snapshot: null };
    let payload;
    try { payload = verifyToken(await secret(), changeToken); }
    catch (error) { return { ...base, instructions: error instanceof Error ? error.message : String(error) }; }
    const journal = await readJournal(payload.journalId);
    if (!journal) return { ...base, journalId: payload.journalId, requestId: payload.requestId, instructions: 'journal 不存在；只能人工核对宿主' };
    let snapshot: PowerEdaSnapshot | null = null;
    let currentHash: string | null = null;
    try { const rb = await readbackInternal({ target: journal.target }); snapshot = rb.snapshot; currentHash = rb.sourceHash; } catch {}
    const matches = currentHash === journal.beforeHash ? 'before' : journal.afterHash && currentHash === journal.afterHash ? 'after' : currentHash ? 'neither' : 'unknown';
    return {
      status: journal.status === 'applied' ? 'applied' : journal.status === 'partial' ? 'partial' : journal.status === 'pending' ? 'unknown' : journal.status === 'undone' ? 'none' : 'unknown',
      journalId: journal.journalId, requestId: journal.requestId, recordedStatus: journal.status,
      sourceHashBefore: journal.beforeHash, sourceHashAfter: journal.afterHash, currentSourceHash: currentHash, matches,
      instructions: matches === 'after' ? '宿主仍是写入后态；可 undo。' : matches === 'before' ? '宿主已回到写入前态。' : matches === 'neither' ? '宿主既非 before 也非 after；存在手改/部分写，需人工核对，禁止整份覆盖。' : '无法回读。',
      snapshot,
    };
  }

  return {
    async bind(target) {
      if (!target) throw new PowerEdaWritebackError('TARGET_REQUIRED', 'bind 需要显式 target；拒绝隐式绑定会话');
      return serial(() => bindInternal(target));
    },
    async readback(input) { return serial(() => readbackInternal(input)); },
    async preview(input) { return serial(() => previewInternal(input)); },
    async apply(input) { return serial(() => applyInternal(input)); },
    async undo(input) { return serial(() => undoInternal(input)); },
    async recover(token) { return serial(() => recoverInternal(token)); },
  };
}




