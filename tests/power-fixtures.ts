import { createHash, randomUUID } from 'node:crypto';
import type { EdaConnectivitySnapshot, LoadProfile, OperatingScenario, PowerGraph, SequenceGraph } from '@harderagent/contracts';

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const H = (suffix: string) => hash(`power-fixture:${suffix}`);

type Pin = { number: string; name: string; net: string | null; noConnect?: boolean };
function component(hostId: string, refdes: string, name: string, kind: EdaConnectivitySnapshot['components'][number]['kind'], mpn: string, pins: Pin[], properties: Record<string, string | number | boolean>, page = 'page-main') {
  return {
    hostId, rawPrimitiveId: hostId.split(':').at(-1) ?? hostId, refdes, name, mpn, kind, kindSource: 'template' as const,
    pins: pins.map(pin => ({ ...pin, noConnect: pin.noConnect ?? false })),
    properties, pageUuid: page, schematicUuid: 'sch-main',
    library: { libraryUuid: null, deviceUuid: null, symbolUuid: null, footprintUuid: null },
    sourceHash: H(hostId),
  };
}

export function powerSnapshot(projectId: string): EdaConnectivitySnapshot {
  const components = [
    component('page-main:J1', 'J1', '12V 输入连接器', 'external_source', 'EXT-12V', [
      { number: '1', name: 'VOUT', net: 'VIN_12' }, { number: '2', name: 'GND', net: 'GND' },
    ], { outputVoltageV: 12, maxCurrentA: 3, conditions: '实验夹具，非实物测量' }),
    component('page-main:C3', 'C3', '10uF 25V', 'capacitor', 'GRM188R61E106K', [
      { number: '1', name: '1', net: 'VIN_12' }, { number: '2', name: '2', net: 'GND' },
    ], { capacitanceF: 10e-6, ratedVoltageV: 25, esrOhm: 0.01, eslH: 1e-9, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: '25V 10uF X5R' }),
    component('page-main:U1', 'U1', 'TPS54331 Buck', 'buck', 'TPS54331', [
      { number: '2', name: 'VIN', net: 'VIN_12' }, { number: '8', name: 'SW', net: 'SW_5' },
      { number: '5', name: 'FB', net: 'FB_5' }, { number: '3', name: 'EN', net: 'EN_5' },
      { number: '6', name: 'GND', net: 'GND' }, { number: '4', name: 'PGOOD', net: 'PG_5' },
    ], { vinMinV: 4.5, vinMaxV: 28, voutV: 5, ioutMaxA: 3, efficiency: 0.9, idleLossW: 0.1, fswHz: 570_000, uvloV: 4.2, softStartMs: 2, thetaJaCPerW: 40, tjMaxC: 125, powerGoodDelayMs: 5, enableDelayMs: 1, droopMaxV: 0.15, rippleMaxV: 0.05, overshootMaxV: 0.2, maxInrushA: 2, maxStartupMs: 5, maxJunctionC: 110, minPhaseMarginDeg: 45, minGainMarginDb: 8, controllerResponseTimeS: 0.00001, controllerResponseSource: 'user', conditions: '测试模板数据，非实测' }),
    component('page-main:L1', 'L1', '4.7uH 电感', 'inductor', 'XAL5030-472', [
      { number: '1', name: '1', net: 'SW_5' }, { number: '2', name: '2', net: 'VOUT_5' },
    ], { inductanceH: 4.7e-6, saturationCurrentA: 5, rmsCurrentA: 4.5, dcrOhm: 0.02, conditions: '25°C，饱和电流按 10% 电感下降' }),
    component('page-main:C1', 'C1', '100uF 10V', 'capacitor', 'GRM32ER61A107M', [
      { number: '1', name: '1', net: 'VOUT_5' }, { number: '2', name: '2', net: 'GND' },
    ], { capacitanceF: 100e-6, ratedVoltageV: 10, esrOhm: 0.003, eslH: 1e-9, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: '10V 100uF X5R' }),
    component('page-main:U2', 'U2', 'TLV1117 LDO', 'ldo', 'TLV1117-33', [
      { number: '3', name: 'VIN', net: 'VOUT_5' }, { number: '1', name: 'GND', net: 'GND' },
      { number: '2', name: 'VOUT', net: 'VOUT_3V3' }, { number: '4', name: 'EN', net: 'PG_5' },
    ], { vinMinV: 4.75, vinMaxV: 5.5, voutV: 3.3, ioutMaxA: 1, dropoutV: 0.35, quiescentCurrentA: 0.0005, softStartMs: 0.5, thetaJaCPerW: 50, tjMaxC: 125, droopMaxV: 0.1, maxInrushA: 1.5, maxJunctionC: 110, controllerResponseTimeS: 0.00001, controllerResponseSource: 'user', conditions: 'LDO 模板数据，非实测' }),
    component('page-main:C2', 'C2', '47uF 6.3V', 'capacitor', 'GRM31CR60J476M', [
      { number: '1', name: '1', net: 'VOUT_3V3' }, { number: '2', name: '2', net: 'GND' },
    ], { capacitanceF: 47e-6, ratedVoltageV: 6.3, esrOhm: 0.005, eslH: 1e-9, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 15, unlocked: true, conditions: '6.3V 47uF X5R' }),
    component('page-main:C4', 'C4', '10uF 6.3V 负载侧', 'capacitor', 'GRM188R60J106M', [
      { number: '1', name: '1', net: 'VOUT_3V3_SW' }, { number: '2', name: '2', net: 'GND' },
    ], { capacitanceF: 10e-6, ratedVoltageV: 6.3, esrOhm: 0.01, eslH: 1e-9, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 15, conditions: '6.3V 10uF X5R' }),
    component('page-main:U3', 'U3', 'TPS22918 负载开关', 'load_switch', 'TPS22918', [
      { number: '5', name: 'VIN', net: 'VOUT_3V3' }, { number: '1', name: 'VOUT', net: 'VOUT_3V3_SW' },
      { number: '3', name: 'ON', net: 'EN_SW' }, { number: '2', name: 'GND', net: 'GND' }, { number: '4', name: 'PGOOD', net: 'PG_SW' },
    ], { vinMinV: 1, vinMaxV: 5.5, voutV: 3.3, ioutMaxA: 2, quiescentCurrentA: 0.00002, softStartMs: 1, thetaJaCPerW: 100, tjMaxC: 125, conditions: '负载开关模板' }),
    component('page-main:R2', 'R2', 'MCU 负载', 'load', 'LOAD-MCU', [
      { number: '1', name: 'IN', net: 'VOUT_3V3' }, { number: '2', name: 'GND', net: 'GND' },
    ], { currentA: 0.1, conditions: '已知 MCU 平均负载' }),
    component('page-main:R3', 'R3', '传感器负载', 'load', 'LOAD-SENSOR', [
      { number: '1', name: 'IN', net: 'VOUT_3V3_SW' }, { number: '2', name: 'GND', net: 'GND' },
    ], { currentA: 0.2, conditions: '传感器峰值由场景配置' }),
    component('page-main:R4', 'R4', '5V 外设负载', 'load', 'LOAD-5V', [
      { number: '1', name: 'IN', net: 'VOUT_5' }, { number: '2', name: 'GND', net: 'GND' },
    ], { currentA: 0.2, conditions: '5V 外设已知负载' }),
    component('page-main:TP1', 'TP1', '5V 测量点', 'test_point', 'TP', [
      { number: '1', name: '1', net: 'VOUT_5' },
    ], { measurementBandwidthHz: 20e6, measurementPoint: 'C1 焊盘' }),
  ];
  return {
    format: 'harderagent-eda-connectivity-v1', source: 'json_import', capturedAt: '2026-12-05T08:00:00.000Z',
    originLabel: '验收夹具：多级 Buck/LDO/负载开关', netlistFormat: 'harderagent-import-v1', sourceHash: H(projectId),
    host: { sessionId: null, hostProjectUuid: null, hostProjectName: null, pages: [] }, components,
    warnings: ['显式 JSON 测试夹具；不是嘉立创实时读取'],
  };
}

export function integrationProfileScenario(graph: PowerGraph) {
  const sensor = graph.loads.find(item => item.name === 'LOAD-SENSOR')!;
  const profile: LoadProfile = {
    id: '22222222-2222-4222-8222-222222222222', name: 'sensor 0.2→0.7 A finite slew', railId: sensor.railId, loadId: sensor.id,
    kind: 'pulses', states: [], pulses: [{ id: 'p1', startS: 0.012, endS: 0.014, startCurrentA: 0.2, endCurrentA: 0.7, slewAps: 500_000, triggerProfileId: null, note: '' }],
    samples: [], origin: 'user', holdPolicy: 'last', sourceNote: 'bounded integration fixture, not measurement',
    createdAt: '2026-12-05T08:00:00.000Z', updatedAt: '2026-12-05T08:00:00.000Z',
  };
  const scenario: OperatingScenario = {
    id: '33333333-3333-4333-8333-333333333333', name: 'closed loop bounded integration', mode: 'simultaneous',
    bindings: [{ profileId: profile.id, railId: sensor.railId, startOffsetS: 0, durationS: 0.02, enabled: true }],
    triggers: [], durationS: 0.02,
    environment: { ambientC: 25, inputVoltageV: 12, airflow: 'still', testPointNote: '' },
    thresholds: { measurementBandwidthHz: null, measurementWindowStartS: 0.008, measurementWindowEndS: 0.011, measurementPoint: '' },
    source: 'test', createdAt: '2026-12-05T08:00:00.000Z', updatedAt: '2026-12-05T08:00:00.000Z',
  };
  return { profiles: [profile], scenario };
}

export function integrationClosedLoopTemplate(graph: PowerGraph) {
  const stage = (refdes: string) => graph.stages.find(item => item.refdes === refdes)!.id;
  const rail = (net: string) => graph.rails.find(item => item.net === net)!.id;
  return {
    template: 'average-multirail-v1',
    source: { voltageV: 12, resistanceOhm: 0.02, inductanceH: 1e-6 },
    stagePaths: [stage('U1'), stage('U2'), stage('U3')].map(stageId => ({ stageId, resistanceOhm: 0.02, inductanceH: 0 })),
    buckControllers: [{ stageId: stage('U1'), referenceV: 5, kp: 0.5, ki: 500, dutyMin: 0.02, dutyMax: 0.9, initialIntegrator: 5 / 12, sampleTimeS: null, dutyResponseTimeS: 2e-6 }],
    ldos: [{ stageId: stage('U2'), referenceV: 3.3, dropoutV: 0.35, quiescentA: 0.0005, seriesResistanceOhm: 0.02, seriesInductanceH: 1e-6, responseTimeS: 20e-6 }],
    loadSwitches: [{ stageId: stage('U3'), ronOhm: 0.05, quiescentA: 0.00002, responseTimeS: 10e-6 }],
    stageTiming: [
      { stageId: stage('U1'), startS: 0, softStartS: 0.001 },
      { stageId: stage('U2'), startS: 0.001, softStartS: 0.001 },
      { stageId: stage('U3'), startS: 0.002, softStartS: 0.001 },
    ],
    loadPaths: graph.loads.map(load => ({ loadId: load.id, resistanceOhm: 0.01, transitionSlewAps: 500_000 })),
    loadModes: graph.loads.map(load => ({ loadId: load.id, mode: 'constant_current' })),
    metrics: [
      { railId: rail('VOUT_5'), nominalV: 5, analysisStartS: 0.008, steadyStartS: 0.008, steadyEndS: 0.011, recoveryBandV: 0.05, recoveryHoldS: 0.0005, recoveryMaxS: 0.003 },
      { railId: rail('VOUT_3V3'), nominalV: 3.3, analysisStartS: 0.008, steadyStartS: 0.008, steadyEndS: 0.011, recoveryBandV: 0.05, recoveryHoldS: 0.0005, recoveryMaxS: 0.003 },
      { railId: rail('VOUT_3V3_SW'), nominalV: 3.3, analysisStartS: 0.008, steadyStartS: 0.008, steadyEndS: 0.011, recoveryBandV: 0.05, recoveryHoldS: 0.0005, recoveryMaxS: 0.003 },
    ],
    simulation: { traceStepS: 2e-6, maxStepS: 2e-6, relTol: 1e-4, absTol: 1e-7, loadStartupRampS: 0.001 },
    initial: { mode: 'zero' },
  };
}

export function integrationLimits(graph: PowerGraph) {
  const rail = (net: string) => graph.rails.find(item => item.net === net)!.id;
  return {
    source: { minVoltageV: 10, maxStartupCurrentA: 10, maxSteadyCurrentA: 10 },
    rails: [
      { railId: rail('VOUT_5'), droopMaxV: 0.2, overshootMaxV: 0.2, recoveryMaxMs: 5, minVoltageV: 4.5 },
      { railId: rail('VOUT_3V3'), droopMaxV: 0.15, overshootMaxV: 0.15, recoveryMaxMs: 5, minVoltageV: 3.0 },
      { railId: rail('VOUT_3V3_SW'), droopMaxV: 0.15, overshootMaxV: 0.15, recoveryMaxMs: 5, minVoltageV: 3.0 },
    ],
  };
}

export function singleBuckSnapshot(projectId: string): EdaConnectivitySnapshot {
  const components = [
    component('page-main:SJ1', 'J1', '12V 输入', 'external_source', 'EXT-12V', [
      { number: '1', name: 'VOUT', net: 'VIN_12' }, { number: '2', name: 'GND', net: 'GND' },
    ], { outputVoltageV: 12, maxCurrentA: 5 }),
    component('page-main:SU1', 'U1', 'TPS54331 Buck', 'buck', 'TPS54331', [
      { number: '2', name: 'VIN', net: 'VIN_12' }, { number: '8', name: 'SW', net: 'SW_5' },
      { number: '5', name: 'FB', net: 'FB_5' }, { number: '3', name: 'EN', net: 'EN_5' },
      { number: '6', name: 'GND', net: 'GND' },
    ], { vinMinV: 4.5, vinMaxV: 28, voutV: 5, ioutMaxA: 3, efficiency: 0.9, idleLossW: 0.1, fswHz: 570_000, controllerResponseTimeS: 0.00001, controllerResponseSource: 'user', conditions: '单级引擎检查夹具' }),
    component('page-main:SL1', 'L1', '4.7uH', 'inductor', 'XAL5030-472', [
      { number: '1', name: '1', net: 'SW_5' }, { number: '2', name: '2', net: 'VOUT_5' },
    ], { inductanceH: 4.7e-6, saturationCurrentA: 5, rmsCurrentA: 4.5, dcrOhm: 0.02, conditions: '夹具额定条件' }),
    component('page-main:SC1', 'C1', '100uF', 'capacitor', 'GRM32ER61A107M', [
      { number: '1', name: '1', net: 'VOUT_5' }, { number: '2', name: '2', net: 'GND' },
    ], { capacitanceF: 100e-6, ratedVoltageV: 10, esrOhm: 0.003, eslH: 1e-9, tolerancePct: 20, tempDeratingPct: 10, biasDeratingPct: 20, conditions: '夹具条件' }),
    component('page-main:SR1', 'R1', '5V 负载', 'load', 'LOAD-5V', [
      { number: '1', name: 'IN', net: 'VOUT_5' }, { number: '2', name: 'GND', net: 'GND' },
    ], { currentA: 1 }),
  ];
  return {
    format: 'harderagent-eda-connectivity-v1', source: 'json_import', capturedAt: '2026-12-05T08:00:00.000Z',
    originLabel: '单级 Buck 引擎检查夹具（不是完整 V1 板级模型）', netlistFormat: 'harderagent-import-v1', sourceHash: H(projectId),
    host: { sessionId: null, hostProjectUuid: null, hostProjectName: null, pages: [] }, components,
    warnings: ['单级开环引擎检查夹具；不代表多轨/闭环能力。'],
  };
}

export function profilesFor(design: PowerGraph): { profiles: LoadProfile[]; scenario: OperatingScenario } {
  const rail3 = design.rails.find(rail => rail.net === 'VOUT_3V3_SW')!;
  const load = design.loads.find(item => item.name === 'LOAD-SENSOR')!;
  const profile: LoadProfile = {
    id: randomUUID(), name: '传感器 0.2→0.7 A 阶跃', railId: rail3.id, loadId: load.id, kind: 'pulses',
    states: [], pulses: [{ id: 'p1', startS: 0.0001, endS: 0.0002, startCurrentA: 0.2, endCurrentA: 0.7, slewAps: 500_000, triggerProfileId: null, note: '有限斜率 0.5 A 阶跃' }],
    samples: [], origin: 'user', holdPolicy: 'last', sourceNote: '验收用例，不是实测', createdAt: '2026-12-05T08:00:00.000Z', updatedAt: '2026-12-05T08:00:00.000Z',
  };
  const scenario: OperatingScenario = {
    id: randomUUID(), name: '同时脉冲', mode: 'simultaneous',
    bindings: [{ profileId: profile.id, railId: rail3.id, startOffsetS: 0, durationS: 0.01, enabled: true }],
    triggers: [], durationS: 0.01,
    environment: { ambientC: 25, inputVoltageV: 12, airflow: 'still', testPointNote: 'C1 焊盘' },
    thresholds: { measurementBandwidthHz: 20e6, measurementWindowStartS: 0.0001, measurementWindowEndS: 0.00011, measurementPoint: 'C1 焊盘' },
    source: 'test', createdAt: '2026-12-05T08:00:00.000Z', updatedAt: '2026-12-05T08:00:00.000Z',
  };
  return { profiles: [profile], scenario };
}

export function attachProfile(graph: PowerGraph, profiles: LoadProfile[]): PowerGraph {
  const copy = structuredClone(graph);
  const profile = profiles[0];
  const load = copy.loads.find(item => item.id === profile.loadId);
  if (load) load.profileIds = [profile.id];
  return copy;
}

export function sequenceFor(graph: PowerGraph, mode: 'valid' | 'cycle' | 'ordering' = 'valid'): SequenceGraph {
  const nodes = graph.stages.flatMap(stage => [
    { id: `seq:${stage.id}:power`, kind: 'stage' as const, label: `${stage.refdes} 输出上电`, stageId: stage.id, railId: stage.outputRailId, refdes: stage.refdes, pin: 'vout' as const, thresholdV: stage.constraints.voutMinV ?? stage.model.voutTypicalV, actualDelayMs: stage.riseTimeMs, riseTimeMs: stage.riseTimeMs, fallTimeMs: stage.fallTimeMs },
    ...(stage.pinNets.en ? [{ id: `seq:${stage.id}:en`, kind: 'pin' as const, label: `${stage.refdes} EN`, stageId: stage.id, railId: stage.inputRailId, refdes: stage.refdes, pin: 'en' as const, thresholdV: null, actualDelayMs: stage.enableDelayMs, riseTimeMs: null, fallTimeMs: null }] : []),
    ...(stage.pinNets.pgood ? [{ id: `seq:${stage.id}:pgood`, kind: 'pin' as const, label: `${stage.refdes} PGOOD`, stageId: stage.id, railId: stage.outputRailId, refdes: stage.refdes, pin: 'pgood' as const, thresholdV: null, actualDelayMs: stage.powerGoodDelayMs, riseTimeMs: null, fallTimeMs: null }] : []),
  ]);
  const edges: SequenceGraph['edges'] = [];
  if (mode === 'cycle') {
    edges.push({ id: 'e-cycle-1', from: 'seq:stage:U1:power', to: 'seq:stage:U2:power', kind: 'power', minDelayMs: 1, maxDelayMs: 2, locked: false, evidence: '测试环路' });
    edges.push({ id: 'e-cycle-2', from: 'seq:stage:U2:power', to: 'seq:stage:U1:power', kind: 'power', minDelayMs: 1, maxDelayMs: 2, locked: false, evidence: '测试环路' });
  } else if (mode === 'ordering') {
    edges.push({ id: 'e-order-1', from: 'seq:stage:U1:pgood', to: 'seq:stage:U2:en', kind: 'pgood', minDelayMs: 5, maxDelayMs: 5, locked: false, evidence: 'PGOOD 设定 5ms' });
    edges.push({ id: 'e-order-2', from: 'seq:stage:U2:en', to: 'seq:stage:U1:pgood', kind: 'dependency', minDelayMs: 1, maxDelayMs: 1, locked: false, evidence: '错误反向要求' });
  } else {
    edges.push({ id: 'e-valid-1', from: 'seq:stage:U1:power', to: 'seq:stage:U2:power', kind: 'power', minDelayMs: 1, maxDelayMs: 5, locked: false, evidence: '5V 先建立' });
    edges.push({ id: 'e-valid-2', from: 'seq:stage:U1:pgood', to: 'seq:stage:U2:en', kind: 'pgood', minDelayMs: 5, maxDelayMs: 5, locked: false, evidence: 'PGOOD 使能 LDO' });
  }
  return {
    format: 'harderagent-sequence-graph-v1', nodes, edges,
    requirements: mode === 'valid' ? [{ id: 'req-1', upstreamNodeId: 'seq:stage:U1:power', downstreamNodeId: 'seq:stage:U2:power', relation: 'power_before_enable', minDelayMs: 1, maxDelayMs: 10, locked: true, evidence: '验收要求：5V 建立后再开 3V3 LDO' }] : [],
  };
}
