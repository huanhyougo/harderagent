import { z } from 'zod';
import { HostId, SchematicSnapshotSchema } from './schematic.js';

const RefdesSchema = z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/, '位号需以字母开头且仅含字母数字下划线');
const HexUuidSchema = z.string().trim().regex(/^[a-f\d]{16,64}$/i);

export const SchematicComponentSpecSchema = z.object({
  refdes: RefdesSchema,
  query: z.string().trim().min(1).max(200),
  lcsc: z.string().trim().regex(/^C\d+$/i).optional(),
  libraryUuid: HexUuidSchema.optional(),
  deviceUuid: HexUuidSchema.optional(),
  value: z.string().trim().max(120).optional(),
  partKind: z.enum(['external_source', 'buck', 'ldo', 'load_switch', 'inductor', 'capacitor', 'resistor', 'load', 'connector', 'test_point', 'other']).optional(),
  x: z.number().min(-10000).max(20000).optional(),
  y: z.number().min(-10000).max(20000).optional(),
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  pinNets: z.record(z.string().trim().min(1).max(60), z.string().trim().min(1).max(80)),
}).strict();

export const GenerateSchematicRequestSchema = z.object({
  baseRevision: z.number().int().nonnegative(),
  boardTitle: z.string().trim().min(1).max(80).optional(),
  components: z.array(SchematicComponentSpecSchema).min(1).max(80),
  syncToPower: z.boolean().default(true),
  powerTemplate: z.enum(['analog-power-ic', 'mcu-digital-control']).default('analog-power-ic'),
}).strict();

export const PlacedSchematicPinSchema = z.object({
  pinNumber: z.string(),
  pinName: z.string(),
  x: z.number(),
  y: z.number(),
  net: z.string().nullable(),
});

export const PlacedSchematicComponentSchema = z.object({
  refdes: z.string(),
  mpn: z.string(),
  lcsc: z.string().nullable(),
  packageName: z.string(),
  libraryUuid: z.string(),
  deviceUuid: z.string(),
  x: z.number(),
  y: z.number(),
  rotation: z.number(),
  pins: z.array(PlacedSchematicPinSchema),
});

export const SchematicGenerationReportSchema = z.object({
  snapshot: SchematicSnapshotSchema,
  eprj3Path: z.string(),
  hostProjectUuid: HostId,
  schematicUuid: HostId,
  pageUuid: HostId,
  pcbUuid: HostId,
  placedComponents: z.array(PlacedSchematicComponentSchema),
  netSummary: z.array(z.object({
    net: z.string(),
    pinCount: z.number().int().nonnegative(),
    members: z.array(z.string()),
  })),
  unmatchedRequestedPins: z.array(z.string()),
  drcViolationCount: z.number().int().nonnegative(),
  netlistVerified: z.boolean(),
  powerDesignId: z.uuid().nullable(),
});

export const PcbPlacementSpecSchema = z.object({
  refdes: RefdesSchema,
  xMm: z.number().min(1).max(500),
  yMm: z.number().min(1).max(500),
  rotation: z.number().min(0).max(360).default(0),
  layer: z.enum(['top', 'bottom']).default('top'),
}).strict();

export const GeneratePcbLayoutRequestSchema = z.object({
  baseRevision: z.number().int().nonnegative(),
  boardWidthMm: z.number().min(15).max(400).default(50),
  boardHeightMm: z.number().min(15).max(400).default(40),
  placements: z.array(PcbPlacementSpecSchema).max(200).optional(),
  autoLayout: z.boolean().default(false),
  autoRoute: z.boolean().default(true),
  powerNets: z.array(z.string().trim().min(1).max(80)).max(40).optional(),
  powerTrackWidthMil: z.number().min(6).max(100).default(16),
  copperPour: z.boolean().default(true),
  pourNet: z.string().trim().min(1).max(60).default('GND'),
  pourInsetMm: z.number().min(0.2).max(5).default(0.4),
}).strict();

export const PcbComponentItemSchema = z.object({
  refdes: z.string(),
  name: z.string(),
  packageName: z.string(),
  xMm: z.number(),
  yMm: z.number(),
  rotation: z.number(),
  layer: z.enum(['top', 'bottom']),
  padCount: z.number().int().nonnegative(),
});

export const PcbPadItemSchema = z.object({
  refdes: z.string().optional(),
  padNumber: z.string(),
  net: z.string(),
  xMm: z.number(),
  yMm: z.number(),
  widthMm: z.number().positive(),
  heightMm: z.number().positive(),
  rotation: z.number(),
  layer: z.enum(['top', 'bottom', 'multi']),
  shape: z.string(),
  isThroughHole: z.boolean(),
});

export const PcbTrackItemSchema = z.object({
  net: z.string(),
  layer: z.enum(['top', 'bottom', 'other']),
  x1Mm: z.number(),
  y1Mm: z.number(),
  x2Mm: z.number(),
  y2Mm: z.number(),
  widthMm: z.number().positive(),
});

export const PcbViaItemSchema = z.object({
  net: z.string(),
  xMm: z.number(),
  yMm: z.number(),
  outerDiameterMm: z.number().positive(),
  holeDiameterMm: z.number().positive(),
});

export const PcbRatlineItemSchema = z.object({
  net: z.string(),
  x1Mm: z.number(),
  y1Mm: z.number(),
  x2Mm: z.number(),
  y2Mm: z.number(),
});

export const PcbCopperPourItemSchema = z.object({
  layer: z.enum(['top', 'bottom']),
  net: z.string(),
  insetMm: z.number().positive(),
  status: z.enum(['rebuilt', 'border_only']),
  fillCount: z.number().int().nonnegative(),
});

export const PcbSnapshotSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  revision: z.number().int().nonnegative(),
  eprj3Path: z.string(),
  hostProjectUuid: HostId,
  schematicUuid: HostId,
  pcbUuid: HostId,
  capturedAt: z.string(),
  svgArtifactId: z.uuid(),
  boardWidthMm: z.number().positive(),
  boardHeightMm: z.number().positive(),
  importedFromSchematic: z.boolean(),
  autoRouted: z.boolean(),
  routeState: z.string(),
  components: z.array(PcbComponentItemSchema).max(2000),
  pads: z.array(PcbPadItemSchema).max(10000),
  tracks: z.array(PcbTrackItemSchema).max(20000),
  vias: z.array(PcbViaItemSchema).max(5000),
  ratlines: z.array(PcbRatlineItemSchema).max(5000),
  pours: z.array(PcbCopperPourItemSchema).max(20).default([]),
  ratlineCount: z.number().int().nonnegative(),
  trackCount: z.number().int().nonnegative(),
  drc: z.object({
    passed: z.boolean(),
    categoryCount: z.number().int().nonnegative(),
    items: z.array(z.string()).max(100),
  }),
});

export const BomRowSchema = z.object({
  comment: z.string(),
  designators: z.array(z.string()),
  footprint: z.string(),
  lcsc: z.string().nullable(),
  quantity: z.number().int().positive(),
});

export const CplRowSchema = z.object({
  designator: z.string(),
  midXMm: z.number(),
  midYMm: z.number(),
  layer: z.enum(['Top', 'Bottom']),
  rotation: z.number(),
  packageName: z.string(),
});

export const ManufacturingReportSchema = z.object({
  projectId: z.uuid(),
  revision: z.number().int().nonnegative(),
  ready: z.boolean(),
  hasSchematic: z.boolean(),
  hasPcb: z.boolean(),
  bomRows: z.array(BomRowSchema),
  cplRows: z.array(CplRowSchema),
  missingLcscRefdes: z.array(z.string()),
  dfmWarnings: z.array(z.string()),
  bomArtifactId: z.uuid().nullable(),
  cplArtifactId: z.uuid().nullable(),
});

export type SchematicComponentSpec = z.infer<typeof SchematicComponentSpecSchema>;
export type GenerateSchematicRequest = z.infer<typeof GenerateSchematicRequestSchema>;
export type PlacedSchematicComponent = z.infer<typeof PlacedSchematicComponentSchema>;
export type SchematicGenerationReport = z.infer<typeof SchematicGenerationReportSchema>;
export type PcbPlacementSpec = z.infer<typeof PcbPlacementSpecSchema>;
export type GeneratePcbLayoutRequest = z.infer<typeof GeneratePcbLayoutRequestSchema>;
export type PcbCopperPourItem = z.infer<typeof PcbCopperPourItemSchema>;
export type PcbSnapshot = z.infer<typeof PcbSnapshotSchema>;
export type BomRow = z.infer<typeof BomRowSchema>;
export type CplRow = z.infer<typeof CplRowSchema>;
export type ManufacturingReport = z.infer<typeof ManufacturingReportSchema>;
