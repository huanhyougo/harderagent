import type { EdaConnectivityComponent, LoadProfile, OperatingScenario, PowerGraph, SequenceGraph } from '@harderagent/contracts';
import type { ClosedLoopRequest, ClosedLoopTemplateConfig } from '../apps/server/src/power/closed-loop/types.js';
import { H, powerSnapshot, sequenceFor } from './power-fixtures.js';
import { buildPowerGraph } from '../apps/server/src/power/graph.js';

export const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
export const PROFILE_ID = '22222222-2222-4222-8222-222222222222';
export const SCENARIO_ID = '33333333-3333-4333-8333-333333333333';

export type ClosedLoopFixture = {
  graph: PowerGraph;
  sequence: SequenceGraph;
  profiles: LoadProfile[];
  scenario: OperatingScenario;
  template: ClosedLoopTemplateConfig;
  sensorLoadId: string;
};

function stageId(graph: PowerGraph, refdes: string) {
  const stage = graph.stages.find(item => item.refdes === refdes);
  if (!stage) throw new Error(`missing stage ${refdes}`);
  return stage.id;
}

function railId(graph: PowerGraph, net: string) {
  const rail = graph.rails.find(item => item.net === net);
  if (!rail) throw new Error(`missing rail ${net}`);
  return rail.id;
}

export function makeClosedLoopFixture(mode: 'analog' | 'digital' = 'analog'): ClosedLoopFixture {
  const snapshot = powerSnapshot(PROJECT_ID);
  const { graph } = buildPowerGraph(snapshot, PROJECT_ID, 1, 'analog-power-ic');
  const sequence = sequenceFor(graph, 'valid');
  const sensor = graph.loads.find(item => item.name === 'LOAD-SENSOR');
  if (!sensor) throw new Error('sensor load missing');
  const profile: LoadProfile = {
    id: PROFILE_ID, name: 'sensor 0.2→0.7 A finite slew', railId: sensor.railId, loadId: sensor.id,
    kind: 'pulses', states: [],
    pulses: [{ id: 'p1', startS: 0.012, endS: 0.014, startCurrentA: 0.2, endCurrentA: 0.7, slewAps: 500_000, triggerProfileId: null, note: '' }],
    samples: [], origin: 'user', holdPolicy: 'last', sourceNote: 'bounded engine fixture, not measurement',
    createdAt: '2026-12-05T08:00:00.000Z', updatedAt: '2026-12-05T08:00:00.000Z',
  };
  const scenario: OperatingScenario = {
    id: SCENARIO_ID, name: 'closed loop bounded fixture', mode: 'simultaneous',
    bindings: [{ profileId: profile.id, railId: sensor.railId, startOffsetS: 0, durationS: 0.02, enabled: true }],
    triggers: [], durationS: 0.02,
    environment: { ambientC: 25, inputVoltageV: 12, airflow: 'still', testPointNote: '' },
    thresholds: { measurementBandwidthHz: null, measurementWindowStartS: 0.008, measurementWindowEndS: 0.011, measurementPoint: '' },
    source: 'test', createdAt: '2026-12-05T08:00:00.000Z', updatedAt: '2026-12-05T08:00:00.000Z',
  };
  const template: ClosedLoopTemplateConfig = {
    template: 'average-multirail-v1',
    source: { voltageV: 12, resistanceOhm: 0.02, inductanceH: 1e-6 },
    stagePaths: [
      { stageId: stageId(graph, 'U1'), resistanceOhm: 0.02, inductanceH: 0 },
      { stageId: stageId(graph, 'U2'), resistanceOhm: 0.02, inductanceH: 0 },
      { stageId: stageId(graph, 'U3'), resistanceOhm: 0.02, inductanceH: 0 },
    ],
    buckControllers: [{
      stageId: stageId(graph, 'U1'), referenceV: 5,
      kp: mode === 'digital' ? 0.05 : 0.5,
      ki: mode === 'digital' ? 5 : 500,
      dutyMin: 0.02, dutyMax: 0.9, initialIntegrator: 5 / 12,
      sampleTimeS: mode === 'digital' ? 2e-6 : null,
      digital: mode === 'digital' ? {
        sampleTimeS: 2e-6, firstSampleS: 0, sampleApertureS: 2e-7,
        integrator: 'current_error_update_then_output', antiWindup: 'clamp',
        computationDelaySamples: 0, outputHold: 'zoh',
      } : undefined,
    }],
    ldos: [{
      stageId: stageId(graph, 'U2'), referenceV: 3.3, dropoutV: 0.35, quiescentA: 0.0005,
      seriesResistanceOhm: 0.02, seriesInductanceH: 1e-6,
    }],
    loadSwitches: [{ stageId: stageId(graph, 'U3'), ronOhm: 0.05, quiescentA: 0.00002 }],
    stageTiming: [
      { stageId: stageId(graph, 'U1'), startS: 0, softStartS: 0.001 },
      { stageId: stageId(graph, 'U2'), startS: 0.001, softStartS: 0.001 },
      { stageId: stageId(graph, 'U3'), startS: 0.002, softStartS: 0.001 },
    ],
    loadPaths: graph.loads.map(load => ({ loadId: load.id, resistanceOhm: 0.01, transitionSlewAps: 500_000 })),
    loadModes: graph.loads.map(load => ({ loadId: load.id, mode: 'constant_current' as const })),
    metrics: [
      { railId: railId(graph, 'VOUT_5'), nominalV: 5, analysisStartS: 0.008, steadyStartS: 0.008, steadyEndS: 0.011, recoveryBandV: 0.05, recoveryHoldS: 0.0005, recoveryMaxS: 0.003 },
      { railId: railId(graph, 'VOUT_3V3'), nominalV: 3.3, analysisStartS: 0.008, steadyStartS: 0.008, steadyEndS: 0.011, recoveryBandV: 0.05, recoveryHoldS: 0.0005, recoveryMaxS: 0.003 },
      { railId: railId(graph, 'VOUT_3V3_SW'), nominalV: 3.3, analysisStartS: 0.008, steadyStartS: 0.008, steadyEndS: 0.011, recoveryBandV: 0.05, recoveryHoldS: 0.0005, recoveryMaxS: 0.003 },
    ],
    simulation: { traceStepS: 2e-6, maxStepS: 2e-6, relTol: 1e-4, absTol: 1e-7, loadStartupRampS: 0.001 },
    initial: { mode: 'zero' },
  };
  return { graph, sequence, profiles: [profile], scenario, template, sensorLoadId: sensor.id };
}

function branchComponent(hostId: string, refdes: string, name: string, kind: EdaConnectivityComponent['kind'], mpn: string, pins: Array<{ number: string; name: string; net: string | null }>, properties: Record<string, string | number | boolean>): EdaConnectivityComponent {
  return {
    hostId, refdes, name, mpn, kind, kindSource: 'template',
    pins: pins.map(pin => ({ ...pin, noConnect: false })),
    properties, pageUuid: 'page-main', schematicUuid: 'sch-main',
    library: { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null },
    sourceHash: H(hostId),
  };
}

/**
 * Adds a second child branch (U4 LDO + C5 + R5) under the same 3.3 V parent rail.
 * The base fixture's IDs are remapped by net so this remains a valid DAG.
 */
export function makeBranchFixture(mode: 'analog' | 'digital' = 'analog'): ClosedLoopFixture & { branchLoadId: string } {
  const base = makeClosedLoopFixture(mode);
  const snapshot = powerSnapshot(PROJECT_ID);
  snapshot.components.push(
    branchComponent('page-main:U4', 'U4', '1.8V LDO', 'ldo', 'TLV70018', [
      { number: '1', name: 'VIN', net: 'VOUT_3V3' }, { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'VOUT', net: 'VOUT_1V8' }, { number: '4', name: 'EN', net: 'PG_5' },
    ], { vinMinV: 2.2, vinMaxV: 5.5, voutV: 1.8, ioutMaxA: 0.5, dropoutV: 0.2, quiescentCurrentA: 0.0002, efficiency: 0.85, softStartMs: 0.5, thetaJaCPerW: 60, tjMaxC: 125, conditions: 'bounded branch fixture, not measurement' }),
    branchComponent('page-main:C5', 'C5', '22uF 1.8V', 'capacitor', 'GRM188R60J226M', [
      { number: '1', name: '1', net: 'VOUT_1V8' }, { number: '2', name: '2', net: 'GND' },
    ], { capacitanceF: 22e-6, ratedVoltageV: 6.3, esrOhm: 0.006, eslH: 1e-9, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 15, conditions: 'bounded branch fixture, not measurement' }),
    branchComponent('page-main:C6', 'C6', '4.7uF 5V low-ESR', 'capacitor', 'GRM188R61A475K', [
      { number: '1', name: '1', net: 'VOUT_5' }, { number: '2', name: '2', net: 'GND' },
    ], { capacitanceF: 4.7e-6, ratedVoltageV: 10, esrOhm: 0.05, eslH: 5e-9, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 15, conditions: 'second shunt branch, deliberately different ESR/ESL' }),
    branchComponent('page-main:R5', 'R5', 'LOAD-1V8', 'load', 'LOAD-1V8', [
      { number: '1', name: 'VIN', net: 'VOUT_1V8' }, { number: '2', name: 'GND', net: 'GND' },
    ], { currentA: 0.15, conditions: 'bounded branch fixture, not measurement' }),
  );
  const { graph } = buildPowerGraph(snapshot, PROJECT_ID, 1, 'analog-power-ic');
  const sequence = sequenceFor(graph, 'valid');
  const netOf = (oldGraph: PowerGraph, id: string) => oldGraph.rails.find(rail => rail.id === id)?.net ?? id;
  const branchRail = (oldRailId: string) => {
    const net = netOf(base.graph, oldRailId);
    const rail = graph.rails.find(item => item.net === net);
    if (!rail) throw new Error(`missing branch rail ${net}`);
    return rail.id;
  };
  const template = structuredClone(base.template);
  template.metrics = template.metrics.map(metric => ({ ...metric, railId: branchRail(metric.railId) }));
  template.metrics.push({ railId: railId(graph, 'VOUT_1V8'), nominalV: 1.8, analysisStartS: 0.008, steadyStartS: 0.008, steadyEndS: 0.011, recoveryBandV: 0.05, recoveryHoldS: 0.0005, recoveryMaxS: 0.003 });
  const u4 = stageId(graph, 'U4');
  template.stagePaths.push({ stageId: u4, resistanceOhm: 0.02, inductanceH: 0 });
  template.ldos.push({ stageId: u4, referenceV: 1.8, dropoutV: 0.2, quiescentA: 0.0002, seriesResistanceOhm: 0.02, seriesInductanceH: 1e-6 });
  template.stageTiming.push({ stageId: u4, startS: 0.0025, softStartS: 0.001 });
  const r5Part = graph.parts.find(part => part.refdes === 'R5');
  const r5 = r5Part ? graph.loads.find(load => load.partId === r5Part.id) : undefined;
  if (!r5) throw new Error('branch load R5 missing');
  const sensor = graph.loads.find(load => load.name === 'LOAD-SENSOR');
  if (!sensor) throw new Error('sensor load missing');
  template.loadPaths.push({ loadId: r5.id, resistanceOhm: 0.01, transitionSlewAps: 500_000 });
  template.loadModes.push({ loadId: r5.id, mode: 'constant_current' });
  const branchProfile: LoadProfile = {
    id: '44444444-4444-4444-8444-444444444444', name: 'branch 1.8V 0.15→0.45 A', railId: r5.railId, loadId: r5.id,
    kind: 'pulses', states: [], pulses: [{ id: 'p2', startS: 0.0125, endS: 0.0145, startCurrentA: 0.15, endCurrentA: 0.45, slewAps: 500_000, triggerProfileId: null, note: '' }],
    samples: [], origin: 'user', holdPolicy: 'last', sourceNote: 'bounded branch fixture, not measurement',
    createdAt: '2026-12-05T08:00:00.000Z', updatedAt: '2026-12-05T08:00:00.000Z',
  };
  const scenario = structuredClone(base.scenario);
  scenario.bindings = scenario.bindings.map(binding => ({ ...binding, railId: binding.profileId === PROFILE_ID ? sensor.railId : binding.railId }));
  scenario.bindings.push({ profileId: branchProfile.id, railId: r5.railId, startOffsetS: 0.0005, durationS: 0.0195, enabled: true });
  const remappedBaseProfile = { ...base.profiles[0], railId: sensor.railId };
  return { ...base, graph, sequence, profiles: [remappedBaseProfile, branchProfile], scenario, template, branchLoadId: r5.id };
}

export function requestFor(fixture: ClosedLoopFixture, engine: 'ngspice' | 'matlab', artifactsRoot: string, signal = new AbortController().signal): ClosedLoopRequest {
  return {
    graph: fixture.graph, sequence: fixture.sequence, profiles: fixture.profiles, scenario: fixture.scenario,
    engine, mode: fixture.template.buckControllers[0].sampleTimeS == null ? 'analog' : 'digital',
    template: fixture.template, artifactsRoot, signal,
    enginePaths: {
      ngspice: process.env.NGSPICE_PATH ?? 'C:/Users/ffggf/.codex/worktrees/harder-power-deepseek-0cc4c81d/.harder-validation/engine-environment/ngspice/ngspice-47_64/Spice64/bin/ngspice_con.exe',
      matlab: process.env.MATLAB_PATH ?? 'D:/MATLAB/R2024b/bin/matlab.exe',
    },
  };
}

/** Test-only graph mutation: changes one decoupling capacitor and its part model value. */
export function withOneCapacitorChanged(graph: PowerGraph, refdes: string, farads: number): PowerGraph {
  const copy = structuredClone(graph);
  const decoupling = copy.decoupling.find(item => item.refdes === refdes);
  if (!decoupling) throw new Error(`missing decoupling ${refdes}`);
  decoupling.nominalF = farads;
  const part = copy.parts.find(item => item.id === decoupling.partId);
  if (part) part.model.capacitanceF = farads;
  return copy;
}
