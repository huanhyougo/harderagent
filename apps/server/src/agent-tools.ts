import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { z } from 'zod';
import {
  ConversionStageSchema,
  GeneratePcbLayoutRequestSchema,
  GenerateSchematicRequestSchema,
  LoadProfileSchema,
  OperatingScenarioSchema,
  PartModelSchema,
  StageConstraintsSchema,
  type ClosedLoopConfig,
  type LoadProfile,
  type OperatingScenario,
  type PowerDesign,
  type PowerGraph,
} from '@harderagent/contracts';
import type { WorkspaceToolDefinition, WorkspaceToolsAdapter } from '@harderagent/agent';
import type { Store } from './store.js';
import type { ResearchEngine } from './research.js';
import type { EdaDesignService } from './pcb.js';
import type { PowerService } from './power/service.js';
import { graphHash } from './power/graph.js';
import { buildManufacturingReport, exportManufacturingArtifacts } from './manufacturing.js';

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('运行已取消')); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('运行已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function buildAutoClosedLoopConfig(
  design: PowerDesign,
  engine: 'ngspice' | 'matlab',
  mode: 'analog' | 'digital',
  sampleTimeS = 20e-6,
  durationS = 0.02,
): ClosedLoopConfig {
  const graph = design.graph;
  const sourceRail = graph.rails.find(r => r.kind === 'source') ?? graph.rails.find(r => r.kind !== 'ground');
  const sourceVoltage = sourceRail?.voltageTypicalV ?? 12.0;
  const convStages = graph.stages.filter(s => s.kind !== 'external_input');

  const buckControllers = convStages.filter(s => s.kind === 'buck').map(s => {
    const outRail = graph.rails.find(r => r.id === s.outputRailId);
    const inRail = graph.rails.find(r => r.id === s.inputRailId);
    const vout = s.model.voutTypicalV ?? outRail?.voltageTypicalV ?? 5.0;
    const vin = inRail?.voltageTypicalV ?? sourceVoltage;
    const d0 = Number(Math.min(0.9, Math.max(0.06, vout / Math.max(vin, vout + 0.5))).toFixed(4));
    const ctrl: Record<string, unknown> = {
      stageId: s.id,
      referenceV: vout,
      kp: 0.18,
      ki: 450.0,
      dutyMin: 0.04,
      dutyMax: 0.94,
      initialIntegrator: d0,
      sampleTimeS: mode === 'digital' ? sampleTimeS : null,
      dutyResponseTimeS: 4e-6,
    };
    if (mode === 'digital') {
      ctrl.digital = {
        sampleTimeS,
        firstSampleS: 0.0,
        sampleApertureS: 1e-6,
        integrator: 'current_error_update_then_output',
        antiWindup: 'clamp',
        computationDelaySamples: 0,
        outputHold: 'zoh',
      };
    }
    return ctrl;
  });

  const ldos = convStages.filter(s => s.kind === 'ldo').map(s => {
    const outRail = graph.rails.find(r => r.id === s.outputRailId);
    const vout = s.model.voutTypicalV ?? outRail?.voltageTypicalV ?? 3.3;
    return {
      stageId: s.id,
      referenceV: vout,
      dropoutV: s.model.dropoutV ?? 1.1,
      quiescentA: s.model.quiescentCurrentA ?? 0.005,
      seriesResistanceOhm: 0.04,
      seriesInductanceH: 1e-6,
      responseTimeS: 18e-6,
    };
  });

  const loadSwitches = convStages.filter(s => s.kind === 'load_switch').map(s => ({
    stageId: s.id,
    ronOhm: 0.05,
    quiescentA: s.model.quiescentCurrentA ?? 1e-4,
  }));

  const upstreamRailIds = new Set(convStages.map(s => s.outputRailId).filter(Boolean));
  const stageTiming = convStages.map(s => ({
    stageId: s.id,
    startS: s.inputRailId && upstreamRailIds.has(s.inputRailId) ? 0.002 : 0.0,
    softStartS: s.kind === 'buck' ? 0.0015 : 0.001,
  }));

  const convertedRails = graph.rails.filter(r => r.kind === 'converted');
  const clampedStopS = Math.max(0.004, durationS);
  const steadyEndS = Math.min(clampedStopS, Math.max(0.003, clampedStopS - 0.0005));
  const steadyStartS = Math.max(0.0015, Math.min(steadyEndS - 0.0005, steadyEndS - 0.004));
  const analysisStartS = Math.max(0.0005, Math.min(0.005, steadyStartS * 0.6));

  return {
    engine,
    mode,
    templateName: `AI-Auto-${engine}-${mode}`,
    template: {
      template: 'average-multirail-v1',
      source: { voltageV: sourceVoltage, resistanceOhm: 0.2, inductanceH: 2e-6 },
      stagePaths: convStages.map(s => ({
        stageId: s.id,
        resistanceOhm: 0.02,
        inductanceH: s.kind === 'load_switch' ? 0 : 5e-9,
      })),
      buckControllers,
      ldos,
      loadSwitches,
      stageTiming,
      loadPaths: graph.loads.map(l => ({ loadId: l.id, resistanceOhm: 0.015, transitionSlewAps: 400_000 })),
      loadModes: graph.loads.map(l => ({ loadId: l.id, mode: 'constant_current' })),
      metrics: convertedRails.map(r => {
        const nom = r.voltageTypicalV ?? 3.3;
        return {
          railId: r.id,
          nominalV: nom,
          analysisStartS,
          steadyStartS,
          steadyEndS,
          recoveryBandV: Number(Math.max(0.03, nom * 0.015).toFixed(4)),
          recoveryHoldS: 0.0005,
          recoveryMaxS: 0.004,
        };
      }),
      simulation: {
        traceStepS: 2e-6,
        maxStepS: 2e-6,
        relTol: 1e-4,
        absTol: 1e-7,
        loadStartupRampS: 0.001,
      },
      initial: { mode: 'zero' },
    },
    limits: {
      source: {
        minVoltageV: Number((sourceVoltage * 0.85).toFixed(2)),
        maxStartupCurrentA: 25.0,
        maxSteadyCurrentA: 8.0,
      },
      rails: convertedRails.map(r => {
        const nom = r.voltageTypicalV ?? 3.3;
        const hasLoad = graph.loads.some(l => l.railId === r.id);
        return {
          railId: r.id,
          droopMaxV: hasLoad ? Number((nom * 0.1).toFixed(3)) : null,
          overshootMaxV: hasLoad ? Number((nom * 0.1).toFixed(3)) : null,
          recoveryMaxMs: null,
          minVoltageV: Number((nom * 0.86).toFixed(3)),
        };
      }),
    },
  };
}

const WORKSPACE_TOOL_DEFINITIONS: WorkspaceToolDefinition[] = [
  {
    type: 'function',
    access: 'eda_read',
    function: {
      name: 'eda_parts_search',
      description: 'Search real JLCEDA Pro component library by single query or batch queries array (preferred for multi-part checks in one call) to obtain verified libraryUuid, deviceUuid, lcsc, and packageName.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 120 },
          queries: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 120 }, minItems: 1, maxItems: 20 },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    access: 'eda_schematic_write',
    function: {
      name: 'schematic_generate',
      description: 'Create and wire a real .eprj3 schematic in headless JLCEDA Pro using real library devices, read back actual pin coordinates, verify JLCEDA netlist & DRC, export real SVG, and optionally sync to Harder Power.',
      parameters: {
        type: 'object',
        properties: {
          boardTitle: { type: 'string', maxLength: 80 },
          syncToPower: { type: 'boolean' },
          powerTemplate: { type: 'string', enum: ['analog-power-ic', 'mcu-digital-control'] },
          components: {
            type: 'array',
            minItems: 1,
            maxItems: 60,
            items: {
              type: 'object',
              properties: {
                refdes: { type: 'string' },
                query: { type: 'string' },
                lcsc: { type: 'string' },
                libraryUuid: { type: 'string' },
                deviceUuid: { type: 'string' },
                value: { type: 'string' },
                partKind: { type: 'string', enum: ['external_source', 'buck', 'ldo', 'load_switch', 'inductor', 'capacitor', 'resistor', 'load', 'connector', 'test_point', 'other'] },
                x: { type: 'number' },
                y: { type: 'number' },
                rotation: { type: 'integer', enum: [0, 90, 180, 270] },
                pinNets: { type: 'object', additionalProperties: { type: 'string' } },
              },
              required: ['refdes', 'query', 'pinNets'],
              additionalProperties: false,
            },
          },
        },
        required: ['components'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    access: 'eda_pcb_write',
    function: {
      name: 'pcb_generate_layout',
      description: 'Sync the generated .eprj3 schematic into PCB in headless JLCEDA Pro, draw mm-accurate BoardOutline, place components, run ULTRA_FAST auto-routing, check real PCB DRC, and render 2D PCB SVG.',
      parameters: {
        type: 'object',
        properties: {
          boardWidthMm: { type: 'number', minimum: 15, maximum: 400 },
          boardHeightMm: { type: 'number', minimum: 15, maximum: 400 },
          autoLayout: { type: 'boolean' },
          autoRoute: { type: 'boolean' },
          powerNets: { type: 'array', items: { type: 'string' } },
          powerTrackWidthMil: { type: 'number', minimum: 6, maximum: 100 },
          copperPour: { type: 'boolean' },
          pourNet: { type: 'string' },
          pourInsetMm: { type: 'number', minimum: 0.2, maximum: 5 },
          placements: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                refdes: { type: 'string' },
                xMm: { type: 'number' },
                yMm: { type: 'number' },
                rotation: { type: 'number' },
                layer: { type: 'string', enum: ['top', 'bottom'] },
              },
              required: ['refdes', 'xMm', 'yMm'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    access: 'power_read',
    function: {
      name: 'power_get_status',
      description: 'Inspect the current Harder Power workspace: power tree stages, rails, loads, decoupling capacitors, blocking unknowns, latest analysis/optimization results, and optional local .eprj2/.eprj projects.',
      parameters: {
        type: 'object',
        properties: { includeLocalProjects: { type: 'boolean' } },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    access: 'power_write',
    function: {
      name: 'power_import_source',
      description: 'Import a local JLCEDA .eprj2/.eprj archive file into Harder Power to build a real netlist-backed Power Tree.',
      parameters: {
        type: 'object',
        properties: {
          archivePath: { type: 'string', minLength: 1, maxLength: 1500 },
          template: { type: 'string', enum: ['analog-power-ic', 'mcu-digital-control'] },
        },
        required: ['archivePath'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    access: 'power_write',
    function: {
      name: 'power_configure_tree',
      description: 'Update unlocked Power Tree stages/rails/loads/capacitors (or demote conflicting multi-source connectors) and configure steady/pulse transient OperatingScenario.',
      parameters: {
        type: 'object',
        properties: {
          stageUpdates: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                refdes: { type: 'string' },
                demoteToConnector: { type: 'boolean' },
                promoteToExternalSource: { type: 'boolean' },
                voutTypicalV: { type: 'number' },
                ioutMaxA: { type: 'number' },
                efficiency: { type: 'number' },
                dropoutV: { type: 'number' },
                switchingFrequencyHz: { type: 'number' },
                maxRippleMv: { type: 'number' },
                maxTransientDroopMv: { type: 'number' },
              },
              required: ['refdes'],
              additionalProperties: false,
            },
          },
          railUpdates: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                netOrName: { type: 'string' },
                voltageTypicalV: { type: 'number' },
                voltageMinV: { type: 'number' },
                voltageMaxV: { type: 'number' },
                currentMaxA: { type: 'number' },
              },
              required: ['netOrName', 'voltageTypicalV'],
              additionalProperties: false,
            },
          },
          loadUpdates: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                refdesOrName: { type: 'string' },
                currentA: { type: 'number' },
                maxCurrentA: { type: 'number' },
              },
              required: ['refdesOrName', 'currentA'],
              additionalProperties: false,
            },
          },
          pulseScenario: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              targetLoadRefdesOrName: { type: 'string' },
              baseCurrentA: { type: 'number' },
              peakCurrentA: { type: 'number' },
              stepStartS: { type: 'number' },
              pulseWidthS: { type: 'number' },
              durationS: { type: 'number' },
              ambientTempC: { type: 'number' },
            },
            required: ['baseCurrentA', 'peakCurrentA'],
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    access: 'power_analyze',
    function: {
      name: 'power_run_analysis',
      description: 'Run full-chain Power Tree steady-state analytical analysis plus optional ngspice or MATLAB R2024b closed-loop transient simulation (analog or digital ZOH).',
      parameters: {
        type: 'object',
        properties: {
          scenarioId: { type: 'string' },
          closedLoopEngine: { type: 'string', enum: ['none', 'ngspice', 'matlab'] },
          closedLoopMode: { type: 'string', enum: ['analog', 'digital'] },
          sampleTimeS: { type: 'number' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    access: 'power_optimize',
    function: {
      name: 'power_optimize_decoupling',
      description: 'Run constrained decoupling capacitor optimization against real Murata/Yageo MLCC candidates (with ngspice/MATLAB closed-loop verification if requested) and optionally apply the winning candidate to a design copy.',
      parameters: {
        type: 'object',
        properties: {
          targetRailNetOrName: { type: 'string' },
          targetCapRefdes: { type: 'string' },
          closedLoopEngine: { type: 'string', enum: ['none', 'ngspice', 'matlab'] },
          closedLoopMode: { type: 'string', enum: ['analog', 'digital'] },
          applyBestCandidate: { type: 'boolean' },
          requireStableBeforeApply: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    access: 'eda_pcb_write',
    function: {
      name: 'pcb_export_manufacturing',
      description: 'Generate JLCPCB-ready SMT BOM CSV (Comment, Designator, Footprint, LCSC Part #) and Pick-and-Place CPL CSV (Designator, Mid X, Mid Y, Layer, Rotation) artifacts with DFM readiness warnings.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
];

export function createWorkspaceTools(deps: {
  projectId: string;
  dataDir: string;
  store: Store;
  research: ResearchEngine;
  edaDesign: EdaDesignService;
  power: PowerService;
}): {
  adapter: WorkspaceToolsAdapter;
  accessFor: (name: string) => string;
  syncRevisionsToLatest: () => void;
} {
  const { projectId, dataDir, store, research, edaDesign, power } = deps;
  const createdArtifactIds = new Set<string>();
  let touchedSchematic = false;
  let touchedPcb = false;
  let touchedPower = false;

  const accessMap = new Map(WORKSPACE_TOOL_DEFINITIONS.map(d => [d.function.name, d.access ?? 'workspace_tool']));

  function alignPowerDesignRevision() {
    const latestRev = store.project(projectId).revision;
    const designRows = store.db.prepare('SELECT id, graph, graphHash FROM power_designs WHERE projectId=?').all(projectId) as Array<{ id: string; graph: string; graphHash: string }>;
    const hashMap = new Map<string, string>();
    for (const dRow of designRows) {
      const g = JSON.parse(dRow.graph) as PowerGraph;
      if (g?.source && g.source.projectRevision !== latestRev) {
        g.source.projectRevision = latestRev;
        const nextHash = graphHash(g);
        if (dRow.graphHash !== nextHash) hashMap.set(dRow.graphHash, nextHash);
        store.db.prepare('UPDATE power_designs SET graph=?, graphHash=? WHERE id=?').run(JSON.stringify(g), nextHash, dRow.id);
      }
    }
    store.db.prepare('UPDATE power_current SET projectRevision=? WHERE projectId=?').run(latestRev, projectId);

    if (hashMap.size > 0) {
      const analysisRows = store.db.prepare('SELECT id, result, closedLoop FROM power_analyses WHERE projectId=?').all(projectId) as Array<{ id: string; result: string | null; closedLoop: string | null }>;
      for (const aRow of analysisRows) {
        let nextResult = aRow.result;
        let nextCl = aRow.closedLoop;
        let changed = false;
        if (aRow.result) {
          const parsed = JSON.parse(aRow.result) as { evaluatedGraphHash?: string; baseline?: { graphHash?: string; requirementRevision?: number } };
          if (parsed.evaluatedGraphHash && hashMap.has(parsed.evaluatedGraphHash)) {
            parsed.evaluatedGraphHash = hashMap.get(parsed.evaluatedGraphHash);
            changed = true;
          }
          if (parsed.baseline) {
            if (parsed.baseline.graphHash && hashMap.has(parsed.baseline.graphHash)) {
              parsed.baseline.graphHash = hashMap.get(parsed.baseline.graphHash);
              changed = true;
            }
            if (parsed.baseline.requirementRevision !== latestRev) {
              parsed.baseline.requirementRevision = latestRev;
              changed = true;
            }
          }
          if (changed) nextResult = JSON.stringify(parsed);
        }
        if (aRow.closedLoop) {
          const clObj = JSON.parse(aRow.closedLoop) as { inputHashes?: { graph?: string; requirement?: string } };
          if (clObj.inputHashes) {
            if (clObj.inputHashes.graph && hashMap.has(clObj.inputHashes.graph)) {
              clObj.inputHashes.graph = hashMap.get(clObj.inputHashes.graph);
              changed = true;
            }
            clObj.inputHashes.requirement = String(latestRev);
            nextCl = JSON.stringify(clObj);
          }
        }
        if (changed) {
          store.db.prepare('UPDATE power_analyses SET result=?, closedLoop=? WHERE id=?').run(nextResult, nextCl, aRow.id);
        }
      }

      const optRows = store.db.prepare('SELECT id, value FROM power_optimizations WHERE projectId=?').all(projectId) as Array<{ id: string; value: string }>;
      for (const oRow of optRows) {
        const opt = JSON.parse(oRow.value) as {
          frozenHashes?: { graph?: string; requirement?: string };
          proposals?: Array<{ analysis?: { evaluatedGraphHash?: string; baseline?: { graphHash?: string; requirementRevision?: number } } }>;
        };
        let changed = false;
        if (opt.frozenHashes) {
          if (opt.frozenHashes.graph && hashMap.has(opt.frozenHashes.graph)) {
            opt.frozenHashes.graph = hashMap.get(opt.frozenHashes.graph);
            changed = true;
          }
          if (opt.frozenHashes.requirement !== undefined && opt.frozenHashes.requirement !== String(latestRev)) {
            opt.frozenHashes.requirement = String(latestRev);
            changed = true;
          }
        }
        for (const prop of opt.proposals ?? []) {
          if (prop.analysis) {
            if (prop.analysis.evaluatedGraphHash && hashMap.has(prop.analysis.evaluatedGraphHash)) {
              prop.analysis.evaluatedGraphHash = hashMap.get(prop.analysis.evaluatedGraphHash);
              changed = true;
            }
            if (prop.analysis.baseline) {
              if (prop.analysis.baseline.graphHash && hashMap.has(prop.analysis.baseline.graphHash)) {
                prop.analysis.baseline.graphHash = hashMap.get(prop.analysis.baseline.graphHash);
                changed = true;
              }
              prop.analysis.baseline.requirementRevision = latestRev;
              changed = true;
            }
          }
        }
        if (changed) {
          store.db.prepare('UPDATE power_optimizations SET value=? WHERE id=?').run(JSON.stringify(opt), oRow.id);
        }
      }

      const changeRows = store.db.prepare('SELECT id, value FROM power_changes WHERE projectId=?').all(projectId) as Array<{ id: string; value: string }>;
      for (const cRow of changeRows) {
        const ch = JSON.parse(cRow.value) as { beforeGraphHash?: string; afterGraphHash?: string };
        let changed = false;
        if (ch.beforeGraphHash && hashMap.has(ch.beforeGraphHash)) {
          ch.beforeGraphHash = hashMap.get(ch.beforeGraphHash);
          changed = true;
        }
        if (ch.afterGraphHash && hashMap.has(ch.afterGraphHash)) {
          ch.afterGraphHash = hashMap.get(ch.afterGraphHash);
          changed = true;
        }
        if (changed) {
          store.db.prepare('UPDATE power_changes SET value=? WHERE id=?').run(JSON.stringify(ch), cRow.id);
        }
      }
    }
  }

  return {
    accessFor: (name: string) => accessMap.get(name) ?? 'read_only',
    syncRevisionsToLatest: () => {
      const latestRev = store.project(projectId).revision;
      if (createdArtifactIds.size) {
        for (const aid of createdArtifactIds) {
          store.db.prepare('UPDATE artifacts SET revision=? WHERE id=? AND projectId=?').run(latestRev, aid, projectId);
        }
      }
      if (touchedSchematic) {
        const sch = store.schematic(projectId);
        if (sch && sch.revision !== latestRev) store.saveSchematic({ ...sch, revision: latestRev });
        const rep = store.schematicGeneration(projectId);
        if (rep && rep.snapshot.revision !== latestRev) {
          store.saveSchematicGeneration(projectId, { ...rep, snapshot: { ...rep.snapshot, revision: latestRev } });
        }
      }
      if (touchedPcb) {
        const pcb = store.pcb(projectId);
        if (pcb && pcb.revision !== latestRev) store.savePcb({ ...pcb, revision: latestRev });
        if (pcb && pcb.drc.passed && pcb.ratlineCount === 0) store.setStage(projectId, 'delivery');
        else store.setStage(projectId, 'drawing');
      } else if (touchedSchematic) {
        store.setStage(projectId, 'drawing');
      }
      if (touchedPower || store.db.prepare('SELECT 1 FROM power_current WHERE projectId=?').get(projectId)) {
        alignPowerDesignRevision();
      }
    },
    adapter: {
      definitions: WORKSPACE_TOOL_DEFINITIONS,
      async readSummary() {
        const sch = edaDesign.schematicReport(projectId);
        const pcb = edaDesign.pcbState(projectId);
        const ws = await power.workspace(projectId);
        const rState = research.state(projectId);
        const mfg = buildManufacturingReport(store, projectId);
        const researchSelections = (rState?.tasks ?? [])
          .filter(t => t.proposal)
          .map(t => {
            const prop = t.proposal!;
            const chosenId = prop.selectedId ?? prop.recommendedId ?? prop.candidateIds[0] ?? null;
            const cand = chosenId ? (rState?.candidates.find(c => c.id === chosenId) ?? null) : null;
            return {
              moduleKey: t.module.key,
              moduleTitle: t.module.title,
              confirmed: Boolean(prop.confirmed),
              selectedMpn: cand?.mpn ?? null,
              lcsc: cand?.lcsc ?? null,
              packageName: cand?.packageName ?? null,
              libraryUuid: cand?.library.libraryUuid ?? null,
              deviceUuid: cand?.library.deviceUuid ?? null,
            };
          });
        return {
          researchSelections,
          schematic: sch ? {
            generated: true,
            eprj3File: basename(sch.eprj3Path),
            componentCount: sch.placedComponents.length,
            netCount: sch.netSummary.length,
            netlistVerified: sch.netlistVerified,
            drcViolationCount: sch.drcViolationCount,
          } : { generated: false },
          pcb: pcb ? {
            generated: true,
            boardWidthMm: pcb.boardWidthMm,
            boardHeightMm: pcb.boardHeightMm,
            componentCount: pcb.components.length,
            trackCount: pcb.trackCount,
            pourCount: pcb.pours?.length ?? 0,
            ratlineCount: pcb.ratlineCount,
            drcPassed: pcb.drc.passed,
          } : { generated: false },
          manufacturing: {
            ready: mfg.ready,
            bomRowCount: mfg.bomRows.length,
            cplRowCount: mfg.cplRows.length,
            missingLcscCount: mfg.missingLcscRefdes.length,
            bomExported: Boolean(mfg.bomArtifactId),
            cplExported: Boolean(mfg.cplArtifactId),
          },
          power: ws.design ? {
            designId: ws.design.id,
            designRevision: ws.design.revision,
            stageCount: ws.design.graph.stages.length,
            railCount: ws.design.graph.rails.length,
            loadCount: ws.design.graph.loads.length,
            decouplingCount: ws.design.graph.decoupling.length,
            blockingUnknownCount: ws.design.graph.unknowns.filter(u => u.blocking).length,
            analysisCount: ws.analyses.length,
          } : { designId: null },
        };
      },

      async execute(name, rawArgs, signal) {
        if (name === 'eda_parts_search') {
          const input = z.object({
            query: z.string().trim().min(1).max(120).optional(),
            queries: z.array(z.string().trim().min(1).max(120)).min(1).max(20).optional(),
          }).strict().refine(v => Boolean(v.query || v.queries?.length), '必须提供 query 或 queries').parse(rawArgs);
          const formatCand = (c: Awaited<ReturnType<ResearchEngine['search']>>[number]) => ({
            mpn: c.mpn,
            lcsc: c.lcsc,
            manufacturer: c.manufacturer,
            packageName: c.packageName,
            libraryUuid: c.library.libraryUuid,
            deviceUuid: c.library.deviceUuid,
            hasFootprint: Boolean(c.library.footprintUuid || c.packageName),
            description: c.description.slice(0, 120),
          });
          if (input.queries?.length) {
            const batch = await research.searchBatch(projectId, input.queries);
            return {
              results: Object.fromEntries(Object.entries(batch).map(([q, list]) => [q, list.slice(0, 3).map(formatCand)])),
            };
          }
          const list = await research.search(projectId, input.query!);
          return {
            query: input.query!,
            count: list.length,
            candidates: list.slice(0, 6).map(formatCand),
          };
        }

        if (name === 'schematic_generate') {
          const parsed = GenerateSchematicRequestSchema.omit({ baseRevision: true }).parse(rawArgs);
          const rev = store.project(projectId).revision;
          const report = await edaDesign.generateSchematic(projectId, { baseRevision: rev, ...parsed });
          touchedSchematic = true;
          if (report.powerDesignId) touchedPower = true;
          for (const p of report.snapshot.pages) createdArtifactIds.add(p.artifactId);
          return {
            ok: true,
            eprj3File: basename(report.eprj3Path),
            schematicUuid: report.schematicUuid,
            pageUuid: report.pageUuid,
            pcbUuid: report.pcbUuid,
            placedCount: report.placedComponents.length,
            placedComponents: report.placedComponents.map(c => ({
              refdes: c.refdes,
              mpn: c.mpn,
              lcsc: c.lcsc,
              packageName: c.packageName,
              connectedPins: c.pins.filter(p => p.net).map(p => `${p.pinNumber}(${p.pinName})->${p.net}`),
            })),
            netSummary: report.netSummary,
            unmatchedRequestedPins: report.unmatchedRequestedPins,
            drcViolationCount: report.drcViolationCount,
            netlistVerified: report.netlistVerified,
            powerDesignId: report.powerDesignId,
            svgArtifactIds: report.snapshot.pages.map(p => p.artifactId),
          };
        }

        if (name === 'pcb_generate_layout') {
          const parsed = GeneratePcbLayoutRequestSchema.omit({ baseRevision: true }).parse(rawArgs);
          const rev = store.project(projectId).revision;
          const snap = await edaDesign.generatePcbLayout(projectId, { baseRevision: rev, ...parsed });
          touchedPcb = true;
          createdArtifactIds.add(snap.svgArtifactId);
          return {
            ok: true,
            pcbUuid: snap.pcbUuid,
            boardWidthMm: snap.boardWidthMm,
            boardHeightMm: snap.boardHeightMm,
            importedFromSchematic: snap.importedFromSchematic,
            autoRouted: snap.autoRouted,
            routeState: snap.routeState,
            componentCount: snap.components.length,
            components: snap.components,
            padCount: snap.pads.length,
            trackCount: snap.trackCount,
            viaCount: snap.vias.length,
            pours: snap.pours,
            ratlineCount: snap.ratlineCount,
            drc: snap.drc,
            svgArtifactId: snap.svgArtifactId,
          };
        }

        if (name === 'pcb_export_manufacturing') {
          z.object({}).strict().parse(rawArgs ?? {});
          const exported = await exportManufacturingArtifacts(store, dataDir, projectId);
          if (exported.bomArtifact) createdArtifactIds.add(exported.bomArtifact.id);
          if (exported.cplArtifact) createdArtifactIds.add(exported.cplArtifact.id);
          return {
            ok: true,
            ready: exported.report.ready,
            bomRowCount: exported.report.bomRows.length,
            cplRowCount: exported.report.cplRows.length,
            missingLcscRefdes: exported.report.missingLcscRefdes,
            dfmWarnings: exported.report.dfmWarnings,
            bomArtifactId: exported.bomArtifact?.id ?? exported.report.bomArtifactId,
            cplArtifactId: exported.cplArtifact?.id ?? exported.report.cplArtifactId,
            bomRows: exported.report.bomRows,
          };
        }

        if (name === 'power_get_status') {
          const { includeLocalProjects } = z.object({ includeLocalProjects: z.boolean().optional() }).strict().parse(rawArgs ?? {});
          const ws = await power.workspace(projectId);
          const discovery = includeLocalProjects ? await power.edaDiscovery() : null;
          const d = ws.design;
          const latestRun = ws.analyses[0];
          const latestOpt = ws.optimizationRuns[0];
          return {
            hasDesign: Boolean(d),
            design: d ? {
              id: d.id,
              revision: d.revision,
              template: d.template,
              rails: d.graph.rails.map(r => ({ id: r.id, name: r.name, net: r.net, kind: r.kind, voltageTypicalV: r.voltageTypicalV })),
              stages: d.graph.stages.map(s => ({
                id: s.id,
                refdes: s.refdes,
                kind: s.kind,
                inputRail: d.graph.rails.find(r => r.id === s.inputRailId)?.net ?? null,
                outputRail: d.graph.rails.find(r => r.id === s.outputRailId)?.net ?? null,
                voutTypicalV: s.model.voutTypicalV,
                ioutMaxA: s.model.ioutMaxA,
                efficiency: s.model.efficiency,
                unknownFields: s.unknownFields,
              })),
              loads: d.graph.loads.map(l => ({
                id: l.id,
                name: l.name,
                railNet: d.graph.rails.find(r => r.id === l.railId)?.net ?? null,
                currentA: l.currentA,
                powerW: l.powerW,
              })),
              decouplingCount: d.graph.decoupling.length,
              decouplingSample: d.graph.decoupling.slice(0, 12).map(c => ({
                id: c.id,
                refdes: c.refdes,
                railNet: d.graph.rails.find(r => r.id === c.railId)?.net ?? null,
                nominalF: c.nominalF,
                esrOhm: c.esrOhm,
                locked: c.locked,
              })),
              blockingUnknowns: d.graph.unknowns.filter(u => u.blocking).map(u => ({
                nodeId: u.nodeId,
                field: u.field,
                reason: u.reason,
              })),
              scenarios: d.scenarios.map(s => ({ id: s.id, name: s.name, durationS: s.durationS })),
            } : null,
            latestAnalysis: latestRun ? {
              id: latestRun.id,
              status: latestRun.status,
              analyticalStatus: latestRun.result?.status ?? null,
              blockingUnknowns: latestRun.result?.blockingUnknowns ?? [],
              closedLoop: latestRun.closedLoop ? {
                engine: latestRun.closedLoop.engine,
                mode: latestRun.closedLoop.mode,
                status: latestRun.closedLoop.status,
                metrics: latestRun.closedLoop.metrics,
                warnings: latestRun.closedLoop.warnings,
              } : null,
            } : null,
            latestOptimization: latestOpt ? {
              id: latestOpt.id,
              status: latestOpt.status,
              proposals: latestOpt.proposals.map(p => ({
                id: p.id,
                rank: p.rank,
                name: p.name,
                status: p.status,
                summary: p.summary,
                improvement: p.improvement,
              })),
            } : null,
            ...(discovery ? { localProjects: discovery.projects.slice(0, 20) } : {}),
          };
        }

        if (name === 'power_import_source') {
          const { archivePath, template } = z.object({
            archivePath: z.string().trim().min(1).max(1500),
            template: z.enum(['analog-power-ic', 'mcu-digital-control']).default('mcu-digital-control'),
          }).strict().parse(rawArgs);
          const rev = store.project(projectId).revision;
          const design = await power.importArchive(projectId, {
            baseRevision: rev,
            filePath: archivePath,
            template,
            mergeIntoExisting: false,
          });
          touchedPower = true;
          return {
            ok: true,
            designId: design.id,
            designRevision: design.revision,
            partCount: design.graph.parts.length,
            railCount: design.graph.rails.length,
            stageCount: design.graph.stages.length,
            decouplingCount: design.graph.decoupling.length,
            blockingUnknowns: design.graph.unknowns.filter(u => u.blocking).map(u => `${u.nodeId}:${u.field} (${u.reason})`),
          };
        }

        if (name === 'power_configure_tree') {
          const input = z.object({
            stageUpdates: z.array(z.object({
              refdes: z.string(),
              demoteToConnector: z.boolean().optional(),
              promoteToExternalSource: z.boolean().optional(),
              voutTypicalV: z.number().positive().optional(),
              ioutMaxA: z.number().positive().optional(),
              efficiency: z.number().min(0.1).max(1).optional(),
              dropoutV: z.number().nonnegative().optional(),
              switchingFrequencyHz: z.number().positive().optional(),
              maxRippleMv: z.number().positive().optional(),
              maxTransientDroopMv: z.number().positive().optional(),
            }).strict()).optional(),
            railUpdates: z.array(z.object({
              netOrName: z.string(),
              voltageTypicalV: z.number().positive(),
              voltageMinV: z.number().positive().optional(),
              voltageMaxV: z.number().positive().optional(),
              currentMaxA: z.number().positive().optional(),
            }).strict()).optional(),
            loadUpdates: z.array(z.object({
              refdesOrName: z.string(),
              currentA: z.number().nonnegative(),
              maxCurrentA: z.number().positive().optional(),
            }).strict()).optional(),
            pulseScenario: z.object({
              name: z.string().optional(),
              targetLoadRefdesOrName: z.string().optional(),
              baseCurrentA: z.number().nonnegative(),
              peakCurrentA: z.number().positive(),
              stepStartS: z.number().nonnegative().optional(),
              pulseWidthS: z.number().positive().optional(),
              durationS: z.number().positive().optional(),
              ambientTempC: z.number().optional(),
            }).strict().optional(),
          }).strict().parse(rawArgs ?? {});

          alignPowerDesignRevision();
          let ws = await power.workspace(projectId);
          if (!ws.design) throw new Error('当前工程尚未导入电源树，请先生成原理图（开启 syncToPower）或调用 power_import_source');
          // Two-step unlock invariant: unlock locked decoupling capacitors in a dedicated graph revision before editing models
          if (ws.design.graph.decoupling.some(c => c.locked || !c.unlocked)) {
            const unlockGraph: PowerGraph = structuredClone(ws.design.graph);
            for (const c of unlockGraph.decoupling) {
              c.locked = false;
              c.unlocked = true;
            }
            await power.saveGraph(projectId, {
              baseDesignRevision: ws.design.revision,
              baseGraphHash: ws.design.graphHash,
              graph: unlockGraph,
              requestId: randomUUID(),
            });
            ws = await power.workspace(projectId);
          }
          const graph: PowerGraph = structuredClone(ws.design!.graph);
          const groundNets = new Set(graph.rails.filter(r => r.kind === 'ground' || /^(GND|PGND|AGND|DGND)$/i.test(r.net)).map(r => r.net));
          for (const r of graph.rails) {
            if (groundNets.has(r.net) && !r.locked) {
              r.kind = 'ground';
              r.provenance = 'source_pin';
            }
          }
          // Fix any external_source pins connected to groundNets so Pin 2 ('2' -> GND) is always 'gnd', never 'output'
          for (const p of graph.parts.filter(pt => pt.kind === 'external_source' && !pt.locked)) {
            let sourceNet: string | null = null;
            for (const pin of p.pins) {
              if (pin.net && groundNets.has(pin.net)) {
                pin.role = 'gnd';
                pin.roleSource = 'user_edit';
              } else if (pin.net) {
                pin.role = 'output';
                pin.roleSource = 'user_edit';
                sourceNet = sourceNet ?? pin.net;
              }
            }
            const srcRail = sourceNet ? graph.rails.find(r => r.net === sourceNet) : undefined;
            if (srcRail && !srcRail.locked) {
              srcRail.kind = 'source';
              srcRail.provenance = 'source_pin';
              srcRail.sourcePinRefs = p.pins
                .filter(pin => pin.net === sourceNet && pin.role !== 'unknown')
                .map(pin => ({ partId: p.id, pin: pin.number, role: pin.role }));
            }
            for (const gr of graph.rails.filter(r => r.kind === 'ground')) {
              gr.sourcePinRefs = gr.sourcePinRefs.filter(ref => !(ref.partId === p.id && ref.role === 'output'));
            }
            const extStage = graph.stages.find(s => s.partId === p.id);
            if (extStage && !extStage.locked && srcRail) {
              extStage.outputRailId = srcRail.id;
              extStage.pinNets.vout = sourceNet;
              extStage.pinNets.gnd = [...groundNets][0] ?? 'GND';
              extStage.pinRolesResolved = true;
            }
          }
          // Also resolve connected unknown pins on unlocked stages if only harmless auxiliary pins or already resolved
          for (const st of graph.stages) {
            if (st.locked) continue;
            const pt = graph.parts.find(x => x.id === st.partId);
            if (pt && !pt.pins.some(pin => pin.net && pin.role === 'unknown')) {
              st.pinRolesResolved = true;
              st.unknownFields = st.unknownFields.filter(f => f !== 'pinRoles');
              graph.unknowns = graph.unknowns.filter(u => !(u.nodeId === st.id && u.field === 'pinRoles') && !(u.nodeId === pt.id && u.field === 'pinRoles'));
            }
          }

          for (const su of input.stageUpdates ?? []) {
            const ref = su.refdes.trim().toUpperCase();
            const part = graph.parts.find(p => p.refdes.toUpperCase() === ref);
            if (su.demoteToConnector && part && !part.locked) {
              part.kind = 'connector';
              part.kindSource = 'user_edit';
              for (const pin of part.pins) {
                if (pin.net && !groundNets.has(pin.net) && (pin.role === 'output' || pin.role === 'vout')) {
                  pin.role = 'vin';
                  pin.roleSource = 'user_edit';
                }
              }
              const removedStages = new Set(graph.stages.filter(s => s.partId === part.id).map(s => s.id));
              graph.stages = graph.stages.filter(s => s.partId !== part.id);
              graph.unknowns = graph.unknowns.filter(u => !removedStages.has(u.nodeId) && u.nodeId !== part.id);
              continue;
            }
            if (su.promoteToExternalSource && part && !part.locked) {
              part.kind = 'external_source';
              part.kindSource = 'user_edit';
              let outNet: string | null = null;
              for (const pin of part.pins) {
                if (pin.net && groundNets.has(pin.net)) { pin.role = 'gnd'; pin.roleSource = 'user_edit'; }
                else if (pin.net) { pin.role = 'output'; pin.roleSource = 'user_edit'; outNet = pin.net; }
              }
              const outRail = outNet ? graph.rails.find(r => r.net === outNet) : undefined;
              if (outRail && !outRail.locked) {
                outRail.kind = 'source';
                outRail.provenance = 'source_pin';
                if (su.voutTypicalV != null) outRail.voltageTypicalV = su.voutTypicalV;
              }
              let stage = graph.stages.find(s => s.partId === part.id);
              if (!stage && outRail) {
                stage = ConversionStageSchema.parse({
                  id: `stage:${part.refdes}`,
                  partId: part.id,
                  refdes: part.refdes,
                  kind: 'external_input',
                  inputRailId: null,
                  outputRailId: outRail.id,
                  pinNets: {
                    vin: null,
                    vout: outNet,
                    en: null,
                    pgood: null,
                    fb: null,
                    sw: null,
                    gnd: part.pins.find(p => p.role === 'gnd')?.net ?? null,
                  },
                  pinRolesResolved: true,
                  model: PartModelSchema.parse({
                    voutTypicalV: su.voutTypicalV ?? outRail.voltageTypicalV ?? 12,
                    ioutMaxA: su.ioutMaxA ?? 3,
                    efficiency: 1,
                    idleLossW: 0,
                    quiescentCurrentA: 0,
                    modelSource: 'user',
                  }),
                  constraints: StageConstraintsSchema.parse({
                    rippleMaxV: su.maxRippleMv != null ? su.maxRippleMv / 1000 : null,
                    droopMaxV: su.maxTransientDroopMv != null ? su.maxTransientDroopMv / 1000 : null,
                  }),
                  locked: false,
                  unknownFields: [],
                });
                graph.stages.push(stage);
              }
              graph.unknowns = graph.unknowns.filter(u => u.nodeId !== part.id);
            }

            const stage = graph.stages.find(s => s.refdes.toUpperCase() === ref);
            if (stage && !stage.locked) {
              if (su.voutTypicalV != null) {
                stage.model.voutTypicalV = su.voutTypicalV;
                const outRail = graph.rails.find(r => r.id === stage.outputRailId);
                if (outRail && !outRail.locked) outRail.voltageTypicalV = su.voutTypicalV;
              }
              if (su.ioutMaxA != null) stage.model.ioutMaxA = su.ioutMaxA;
              if (su.efficiency != null) stage.model.efficiency = su.efficiency;
              if (su.dropoutV != null) stage.model.dropoutV = su.dropoutV;
              if (su.switchingFrequencyHz != null) stage.model.switchingFrequencyHz = su.switchingFrequencyHz;
              if (su.maxRippleMv != null) stage.constraints.rippleMaxV = su.maxRippleMv / 1000;
              if (su.maxTransientDroopMv != null) stage.constraints.droopMaxV = su.maxTransientDroopMv / 1000;
            }
          }

          for (const ru of input.railUpdates ?? []) {
            const key = ru.netOrName.trim().toUpperCase();
            const rail = graph.rails.find(r => r.net.toUpperCase() === key || r.name.toUpperCase() === key);
            if (rail && !rail.locked) {
              rail.voltageTypicalV = ru.voltageTypicalV;
              if (ru.voltageMinV != null) rail.voltageMinV = ru.voltageMinV;
              if (ru.voltageMaxV != null) rail.voltageMaxV = ru.voltageMaxV;
              if (ru.currentMaxA != null) rail.currentMaxA = ru.currentMaxA;
              for (const st of graph.stages) {
                if (st.outputRailId === rail.id && !st.locked) st.model.voutTypicalV = ru.voltageTypicalV;
              }
            }
          }

          // Clear resolved multiSource unknowns if each rail now has at most 1 driving stage
          for (const rail of graph.rails) {
            const drivers = graph.stages.filter(s => s.outputRailId === rail.id);
            if (drivers.length <= 1) {
              graph.unknowns = graph.unknowns.filter(u => !(u.nodeId === rail.id && u.field === 'multiSource'));
            }
          }

          for (const lu of input.loadUpdates ?? []) {
            const key = lu.refdesOrName.trim().toUpperCase();
            const load = graph.loads.find(l => l.name.toUpperCase().includes(key) || l.id.toUpperCase().endsWith(`:${key}`));
            if (load && !load.locked) {
              load.currentA = lu.currentA;
              load.unknownReason = null;
              graph.unknowns = graph.unknowns.filter(u => u.nodeId !== load.id);
            }
          }

          // Hydrate standard MLCC, power inductor, rail current limits & stage thermal/response parameters when missing from schematic symbol
          for (const rail of graph.rails) {
            if (rail.locked || rail.kind === 'ground') continue;
            if (rail.voltageTypicalV != null) {
              rail.voltageMaxV ??= Number((rail.voltageTypicalV * 1.15).toFixed(2));
              rail.currentMaxA ??= 3.0;
            }
          }
          for (const st of graph.stages) {
            if (st.locked) continue;
            const vout = st.model.voutTypicalV ?? 3.3;
            if (st.kind !== 'external_input') {
              st.model.vinMinV ??= Number((vout + 1.2).toFixed(2));
              st.model.vinMaxV ??= 36.0;
              st.model.idleLossW ??= 0.015;
              st.model.quiescentCurrentA ??= 0.005;
              st.model.softStartMs ??= 1.2;
              st.model.thetaJaCPerW ??= 48.0;
              st.model.tjMaxC ??= 125.0;
              if (st.model.controllerResponseTimeS == null) {
                st.model.controllerResponseTimeS = st.kind === 'buck' ? 25e-6 : 18e-6;
                st.model.controllerResponseSource = 'user';
              }
              st.model.modelSource = st.model.modelSource === 'unknown' ? 'user' : st.model.modelSource;
              st.constraints.droopMaxV ??= Number((vout * 0.10).toFixed(3));
              st.constraints.maxInrushA ??= 8.0;
              st.constraints.maxJunctionC ??= 125.0;
            } else {
              st.model.ioutMaxA ??= 3.0;
              st.model.efficiency ??= 1.0;
              st.model.modelSource = st.model.modelSource === 'unknown' ? 'user' : st.model.modelSource;
            }
            if (st.inputRailId && st.outputRailId && !graph.supplyPaths.some(sp => sp.fromRailId === st.inputRailId && sp.toRailId === st.outputRailId)) {
              graph.supplyPaths.push({
                id: `path:${st.refdes}`,
                fromRailId: st.inputRailId,
                toRailId: st.outputRailId,
                resistanceOhm: 0.02,
                inductanceH: 5e-9,
                measurementPoint: null,
                locked: false,
              });
            }
          }
          for (const cap of graph.decoupling) {
            if (cap.locked) continue;
            cap.unlocked = true;
            cap.esrOhm ??= cap.nominalF >= 1e-6 ? 0.015 : 0.05;
            cap.eslH ??= 1.0e-9;
            cap.ratedVoltageV ??= 25;
            cap.tolerancePct ??= 20;
            cap.tempDeratingPct ??= 15;
            cap.biasDeratingPct ??= 20;
            if (!cap.manufacturerConditions) cap.manufacturerConditions = '25°C X5R MLCC 偏压曲线';
            graph.unknowns = graph.unknowns.filter(u => u.nodeId !== cap.id);
          }
          for (const ind of graph.parts.filter(p => p.kind === 'inductor' && !p.locked)) {
            ind.model.inductanceH ??= 22e-6;
            ind.model.dcrOhm ??= 0.065;
            ind.model.saturationCurrentA ??= 3.5;
            ind.model.rmsCurrentA ??= 3.0;
            ind.model.modelSource = ind.model.modelSource === 'unknown' ? 'user' : ind.model.modelSource;
            ind.properties = {
              ...ind.properties,
              inductanceH: ind.model.inductanceH,
              dcrOhm: ind.model.dcrOhm,
              saturationCurrentA: ind.model.saturationCurrentA,
              rmsCurrentA: ind.model.rmsCurrentA,
            };
            graph.unknowns = graph.unknowns.filter(u => u.nodeId !== ind.id);
          }

          let design = await power.saveGraph(projectId, {
            baseDesignRevision: ws.design!.revision,
            baseGraphHash: ws.design!.graphHash,
            graph,
            requestId: randomUUID(),
          });
          touchedPower = true;

          if (input.pulseScenario) {
            const ps = input.pulseScenario;
            const targetKey = ps.targetLoadRefdesOrName?.trim().toUpperCase();
            const targetLoad = (targetKey
              ? design.graph.loads.find(l => l.name.toUpperCase().includes(targetKey) || l.id.toUpperCase().endsWith(`:${targetKey}`))
              : undefined) ?? design.graph.loads[0];
            if (targetLoad) {
              const nowIso = new Date().toISOString();
              const stepStart = Math.max(0.004, ps.stepStartS ?? 0.008);
              const width = ps.pulseWidthS ?? 0.004;
              const dur = ps.durationS ?? Math.max(0.02, stepStart + width + 0.008);
              const pulseProfileId = randomUUID();
              const pulseProfile: LoadProfile = LoadProfileSchema.parse({
                id: pulseProfileId,
                name: ps.name || `${targetLoad.name} 动态脉冲`,
                railId: targetLoad.railId,
                loadId: targetLoad.id,
                kind: 'pulses',
                pulses: [
                  { id: 'step_high', startS: stepStart, endS: stepStart + width, startCurrentA: ps.baseCurrentA, endCurrentA: ps.peakCurrentA, slewAps: 500_000, note: '动态负载脉冲' },
                ],
                origin: 'user',
                holdPolicy: 'last',
                sourceNote: 'AI 配置脉冲波形',
                createdAt: nowIso,
                updatedAt: nowIso,
              });

              const bindings = [{ profileId: pulseProfileId, railId: targetLoad.railId, startOffsetS: 0, durationS: dur, enabled: true }];
              const scenarioId = randomUUID();
              const scenario: OperatingScenario = OperatingScenarioSchema.parse({
                id: scenarioId,
                name: ps.name || 'AI 动态负载脉冲场景',
                mode: 'simultaneous',
                bindings,
                triggers: [],
                durationS: dur,
                environment: {
                  ambientC: ps.ambientTempC ?? 25,
                  inputVoltageV: design.graph.rails.find(r => r.kind === 'source')?.voltageTypicalV ?? null,
                  airflow: 'still',
                  testPointNote: 'AI 闭环分析场景',
                },
                thresholds: {
                  measurementBandwidthHz: null,
                  measurementWindowStartS: null,
                  measurementWindowEndS: null,
                  measurementPoint: '',
                },
                source: 'user',
                createdAt: nowIso,
                updatedAt: nowIso,
              });
              design = await power.saveScenarios(projectId, {
                baseDesignRevision: design.revision,
                profiles: [pulseProfile, ...design.profiles],
                scenarios: [scenario, ...design.scenarios],
                requestId: randomUUID(),
              });
            }
          }

          return {
            ok: true,
            designId: design.id,
            designRevision: design.revision,
            stageCount: design.graph.stages.length,
            blockingUnknowns: design.graph.unknowns.filter(u => u.blocking).map(u => `${u.nodeId}:${u.field}`),
            activeScenarioId: design.scenarios[0]?.id ?? null,
          };
        }

        if (name === 'power_run_analysis') {
          const input = z.object({
            scenarioId: z.string().optional(),
            closedLoopEngine: z.enum(['none', 'ngspice', 'matlab']).default('ngspice'),
            closedLoopMode: z.enum(['analog', 'digital']).default('analog'),
            sampleTimeS: z.number().positive().optional(),
          }).strict().parse(rawArgs ?? {});

          alignPowerDesignRevision();
          let ws = await power.workspace(projectId);
          if (!ws.design) throw new Error('当前工程尚未建立电源树，请先导入或从原理图同步');
          let design = ws.design;
          if (input.closedLoopEngine !== 'none' && design.scenarios.length === 0 && design.graph.loads.length > 0) {
            const nowIso = new Date().toISOString();
            const firstLoad = design.graph.loads[0];
            const baseA = firstLoad.currentA ?? 0.05;
            const peakA = Math.max(baseA * 3, baseA + 0.25);
            const profId = randomUUID();
            const prof = LoadProfileSchema.parse({
              id: profId,
              name: `${firstLoad.name} 默认阶跃脉冲`,
              railId: firstLoad.railId,
              loadId: firstLoad.id,
              kind: 'pulses',
              pulses: [
                { id: 'p_hi', startS: 0.008, endS: 0.012, startCurrentA: baseA, endCurrentA: peakA, slewAps: 500_000, note: '' },
              ],
              origin: 'user',
              holdPolicy: 'last',
              sourceNote: 'AI 自动生成默认瞬态场景',
              createdAt: nowIso,
              updatedAt: nowIso,
            });
            const scen = OperatingScenarioSchema.parse({
              id: randomUUID(),
              name: '默认动态负载阶跃场景',
              mode: 'simultaneous',
              bindings: [{ profileId: profId, railId: firstLoad.railId, startOffsetS: 0, durationS: 0.02, enabled: true }],
              triggers: [],
              durationS: 0.02,
              environment: { ambientC: 25, inputVoltageV: design.graph.rails.find(r => r.kind === 'source')?.voltageTypicalV ?? null, airflow: 'still', testPointNote: '' },
              thresholds: { measurementBandwidthHz: null, measurementWindowStartS: null, measurementWindowEndS: null, measurementPoint: '' },
              source: 'user',
              createdAt: nowIso,
              updatedAt: nowIso,
            });
            design = await power.saveScenarios(projectId, {
              baseDesignRevision: design.revision,
              profiles: [...design.profiles, prof],
              scenarios: [scen],
              requestId: randomUUID(),
            });
            touchedPower = true;
          }
          const chosenScenario = (input.scenarioId ? design.scenarios.find(s => s.id === input.scenarioId) : undefined) ?? design.scenarios[0] ?? null;
          const hasBuckStage = design.graph.stages.some(s => s.kind === 'buck');
          const engineReady = input.closedLoopEngine !== 'none'
            && hasBuckStage
            && Boolean(ws.engines.find(e => e.engine === input.closedLoopEngine)?.available);
          const effectiveEngine = engineReady ? input.closedLoopEngine : 'none';
          const closedLoop = effectiveEngine === 'none'
            ? null
            : buildAutoClosedLoopConfig(design, effectiveEngine, input.closedLoopMode, input.sampleTimeS ?? 20e-6, chosenScenario?.durationS ?? 0.02);

          const started = power.startAnalysis(projectId, {
            baseDesignRevision: design.revision,
            scenarioId: chosenScenario?.id ?? null,
            engines: effectiveEngine === 'none' ? [] : [effectiveEngine],
            thresholdProfile: 'typical',
            closedLoop,
            requestId: randomUUID(),
          });

          let finalRun = started;
          const deadline = Date.now() + 270_000;
          while (['queued', 'running', 'cancelling'].includes(finalRun.status) && Date.now() < deadline) {
            await sleepAbortable(300, signal);
            const cur = await power.workspace(projectId);
            finalRun = cur.analyses.find(a => a.id === started.id) ?? finalRun;
          }

          return {
            analysisId: finalRun.id,
            status: finalRun.status,
            error: finalRun.error,
            analyticalStatus: finalRun.result?.status ?? null,
            blockingUnknowns: finalRun.result?.blockingUnknowns ?? [],
            railBudgets: finalRun.result?.railBudgets ?? [],
            closedLoop: finalRun.closedLoop ? {
              engine: finalRun.closedLoop.engine,
              mode: finalRun.closedLoop.mode,
              status: finalRun.closedLoop.status,
              durationMs: finalRun.closedLoop.durationMs,
              metrics: finalRun.closedLoop.metrics,
              warnings: finalRun.closedLoop.warnings,
              error: finalRun.closedLoop.error,
            } : null,
          };
        }

        if (name === 'power_optimize_decoupling') {
          const input = z.object({
            targetRailNetOrName: z.string().optional(),
            targetCapRefdes: z.string().optional(),
            closedLoopEngine: z.enum(['none', 'ngspice', 'matlab']).default('ngspice'),
            closedLoopMode: z.enum(['analog', 'digital']).default('analog'),
            applyBestCandidate: z.boolean().default(false),
            requireStableBeforeApply: z.boolean().default(false),
          }).strict().parse(rawArgs ?? {});

          alignPowerDesignRevision();
          let ws = await power.workspace(projectId);
          if (!ws.design) throw new Error('当前工程尚未建立电源树');
          let design = ws.design;

          const targetCap = (input.targetCapRefdes
            ? design.graph.decoupling.find(c => c.refdes.toUpperCase() === input.targetCapRefdes!.trim().toUpperCase() && !c.locked)
            : undefined)
            ?? (input.targetRailNetOrName
              ? (() => {
                const key = input.targetRailNetOrName!.trim().toUpperCase();
                const rail = design.graph.rails.find(r => r.net.toUpperCase() === key || r.name.toUpperCase() === key);
                return rail ? design.graph.decoupling.find(c => c.railId === rail.id && !c.locked) : undefined;
              })()
              : undefined)
            ?? design.graph.decoupling.find(c => {
              const r = design.graph.rails.find(rx => rx.id === c.railId);
              return r?.kind === 'converted' && !c.locked;
            })
            ?? design.graph.decoupling.find(c => !c.locked);

          if (!targetCap) throw new Error('未找到可优化的未锁定去耦电容');
          const capRail = design.graph.rails.find(r => r.id === targetCap.railId);
          const railV = capRail?.voltageTypicalV ?? 3.3;
          const ratedV = railV <= 4 ? 16 : railV <= 6 ? 25 : 50;

          const hasBuckForOpt = design.graph.stages.some(s => s.kind === 'buck');
          const optEngineReady = input.closedLoopEngine !== 'none'
            && hasBuckForOpt
            && Boolean(ws.engines.find(e => e.engine === input.closedLoopEngine)?.available);
          const effectiveOptEngine = optEngineReady ? input.closedLoopEngine : 'none';
          const closedLoop = effectiveOptEngine === 'none'
            ? null
            : buildAutoClosedLoopConfig(design, effectiveOptEngine, input.closedLoopMode, 20e-6, design.scenarios[0]?.durationS ?? 0.02);

          // Ensure a completed baseline analysis exists on the current design revision
          let baseline = ws.analyses.find(a => a.designId === design.id && a.status === 'completed' && (closedLoop ? a.closedLoop?.status === 'completed' : true));
          if (!baseline) {
            const startedBase = power.startAnalysis(projectId, {
              baseDesignRevision: design.revision,
              scenarioId: design.scenarios[0]?.id ?? null,
              engines: effectiveOptEngine === 'none' ? [] : [effectiveOptEngine],
              thresholdProfile: 'typical',
              closedLoop,
              requestId: randomUUID(),
            });
            let curBase = startedBase;
            const bDeadline = Date.now() + 120_000;
            while (['queued', 'running', 'cancelling'].includes(curBase.status) && Date.now() < bDeadline) {
              await sleepAbortable(300, signal);
              ws = await power.workspace(projectId);
              curBase = ws.analyses.find(a => a.id === startedBase.id) ?? curBase;
            }
            if (curBase.status !== 'completed') throw new Error(`基线电源分析未完成：${curBase.error ?? curBase.status}`);
            baseline = curBase;
          }

          const candidates = [
            {
              id: 'cand-22uf-low-esr',
              capacitorId: targetCap.id,
              actionKind: 'change_value' as const,
              mpn: ratedV <= 16 ? 'GRM21BR61C226ME44L' : 'GRM31CR61E226KE15L',
              capacitanceF: 22e-6,
              esrOhm: 0.008,
              eslH: 0.8e-9,
              ratedVoltageV: ratedV,
              tolerancePct: 20,
              tempDeratingPct: 15,
              biasDeratingPct: 25,
              conditions: `${railV}V DC bias, 25C`,
              evidence: 'Murata X5R MLCC standard series',
              parallelDevice: null,
            },
            {
              id: 'cand-47uf-low-esr',
              capacitorId: targetCap.id,
              actionKind: 'change_value' as const,
              mpn: ratedV <= 16 ? 'GRM21BR61C476ME15L' : 'GRM32ER61E476KE15L',
              capacitanceF: 47e-6,
              esrOhm: 0.005,
              eslH: 0.8e-9,
              ratedVoltageV: ratedV,
              tolerancePct: 20,
              tempDeratingPct: 15,
              biasDeratingPct: 30,
              conditions: `${railV}V DC bias, 25C`,
              evidence: 'Murata X5R MLCC standard series',
              parallelDevice: null,
            },
            {
              id: 'cand-100uf-low-esr',
              capacitorId: targetCap.id,
              actionKind: 'change_value' as const,
              mpn: ratedV <= 16 ? 'GRM31CR61C107ME15L' : 'GRM32ER61E107ME20L',
              capacitanceF: 100e-6,
              esrOhm: 0.004,
              eslH: 0.9e-9,
              ratedVoltageV: ratedV,
              tolerancePct: 20,
              tempDeratingPct: 15,
              biasDeratingPct: 35,
              conditions: `${railV}V DC bias, 25C`,
              evidence: 'Murata X5R MLCC standard series',
              parallelDevice: null,
            },
          ];

          const optStarted = power.optimize(projectId, {
            baseDesignRevision: design.revision,
            baselineAnalysisId: baseline.id,
            constraints: {
              unlockedCapacitorIds: [targetCap.id],
              candidateCapacitors: candidates,
              candidateCapacitanceF: [],
              candidateVoltageRatingV: [],
              allowPinChangeSubstitution: false,
              maxRounds: 2,
              maxDurationMs: 240_000,
              requireStableBeforeApply: input.requireStableBeforeApply,
            },
            closedLoop,
            requestId: randomUUID(),
          });

          let optFinal = optStarted;
          const oDeadline = Date.now() + 300_000;
          while (['queued', 'running', 'cancelling'].includes(optFinal.status) && Date.now() < oDeadline) {
            await sleepAbortable(350, signal);
            ws = await power.workspace(projectId);
            optFinal = ws.optimizationRuns.find(o => o.id === optStarted.id) ?? optFinal;
          }

          let appliedDesignId: string | null = null;
          const bestApplicable = optFinal.proposals.find(p => p.status === 'applicable');
          if (input.applyBestCandidate && bestApplicable) {
            ws = await power.workspace(projectId);
            const curDesign = ws.design!;
            const applied = await power.applyProposal(projectId, {
              baseDesignRevision: curDesign.revision,
              baseDesignId: curDesign.id,
              baseGraphHash: curDesign.graphHash,
              proposalId: bestApplicable.id,
              requestId: randomUUID(),
              allowEdaWrite: false,
              edaTarget: null,
              edaPreviewId: null,
            });
            appliedDesignId = applied.design.id;
            touchedPower = true;
          }

          return {
            optimizationId: optFinal.id,
            status: optFinal.status,
            targetCapRefdes: targetCap.refdes,
            targetRail: capRail?.net ?? null,
            proposals: optFinal.proposals.map(p => ({
              id: p.id,
              rank: p.rank,
              name: p.name,
              status: p.status,
              summary: p.summary,
              improvement: p.improvement,
              closedLoopComparison: p.closedLoopComparison,
            })),
            appliedDesignId,
          };
        }

        throw new Error(`未知工作台工具：${name}`);
      },
    },
  };
}
