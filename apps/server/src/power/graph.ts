import {
  PartRecordSchema, PowerGraphSchema, SequenceGraphSchema, RailSchema,
  type Decoupling, type EdaConnectivityComponent, type EdaConnectivitySnapshot, type Load, type PartModel,
  type PartRecord, type PowerGraph, type PowerPin, type PowerPinRole, type PowerPartKind, type Rail,
  type SequenceEdge, type SequenceGraph, type SequenceNode, type ConversionStage, type StageConstraints,
} from '@harderagent/contracts';
import { hashValue, numberProp, stableStringify, uniqueBy } from './util.js';

const STAGE_KINDS = new Set<PowerPartKind>(['buck', 'ldo', 'load_switch', 'external_source']);
const PASSIVE_KINDS = new Set<PowerPartKind>(['inductor', 'capacitor', 'resistor']);
const ALIASES: Record<Exclude<PowerPinRole, 'unknown'>, string[]> = {
  vin: ['vin', 'vcc', 'vi', 'in', 'in+', 'vdd', 'pvin', 'avin', 'input', 'vin1', 'vin2', 'vbus', '+5v', '5v'],
  vout: ['vout', 'vo', 'out', 'out+', 'output', 'vout1', 'vout2'],
  en: ['en', 'ce', 'enuvlo', 'on', 'shdn', 'run', 'cen', 'enable', 'en1'],
  pgood: ['pgood', 'pg', 'pg#', 'powergood', 'reset', 'sysok', 'ok'],
  fb: ['fb', 'vfb', 'vsense', 'sense', 'adj', 'fb1'],
  sw: ['sw', 'sw1', 'sw2', 'ph', 'lx', 'switch'],
  gnd: ['gnd', 'agnd', 'pgnd', 'dgnd', 'ep', 'vss', 'vssa', 'adjvss', 'vssadj', 'gndadj', 'adjgnd', 'com', 'ground', 'gnd1', 'gnd2', 'gndpad', ' pad', 'shell'],
  boot: ['boot', 'bst', 'bootstrap'],
  comp: ['comp', 'comp1', 'comp2'],
  ilim: ['ilim', 'clim', 'ilimit'],
  ss: ['ss', 'tr', 'softstart', 'ss1'],
  adj: ['adj', 'vadj'],
  input: ['in', 'in+', 'vin', 'vcc', 'v+', 'input', 'vdd', 'vddio', 'vdda', 'avdd', 'dvdd', 'vbat', '3v3', '+3v3', '5v', '+5v'],
  output: ['out', 'out+', 'vout', 'v+', 'output', 'vbus'],
  passive: ['1', '2', 'a', 'b', 'p', 'n', 'nc'],
};

function normPin(value: string) {
  return value.trim().toLowerCase().replace(/[\s/\\_-]+/g, '').replace(/[()]/g, '');
}
function aliasesFor(role: Exclude<PowerPinRole, 'unknown'>) {
  return new Set(ALIASES[role].map(normPin));
}
const ROLE_ALIASES = (Object.keys(ALIASES) as Array<Exclude<PowerPinRole, 'unknown'>>).filter(role => role !== 'passive').map(role => ({ role, aliases: aliasesFor(role) }));

function resolvePin(component: EdaConnectivityComponent, pin: { number: string; name: string; net: string | null; noConnect?: boolean }): Pick<PowerPin, 'role' | 'roleSource' | 'evidence'> {
  if (component.kind === 'unknown') return { role: 'unknown', roleSource: 'unresolved', evidence: 'EDA 未提供可识别的库/模板类型；需用户确认器件类型' };
  if (PASSIVE_KINDS.has(component.kind) || component.kind === 'other' || component.kind === 'test_point') {
    return { role: 'passive', roleSource: component.kindSource === 'eda_library' ? 'library_map' : 'template_map', evidence: `${component.kind} 引脚；回流角色由真实地网络绑定，不按引脚名猜` };
  }
  const nName = normPin(pin.name);
  if ((pin.noConnect && !pin.net) || nName === 'nc') {
    return { role: 'passive', roleSource: component.kindSource === 'eda_library' ? 'library_map' : 'template_map', evidence: 'NC 悬空/无电气连接引脚' };
  }
  if (component.kind === 'external_source') {
    const gnd = aliasesFor('gnd');
    if (gnd.has(nName)) return { role: 'gnd', roleSource: 'template_map', evidence: '外部直流源模板 GND 引脚' };
    if (/^(cc\d*|dp\d*|dn\d*|d[+-]|sbu\d*|id|rx.*|tx.*)$/.test(nName)) return { role: 'passive', roleSource: 'library_map', evidence: '连接器非供电信号/配置引脚' };
    if (nName === 'vin' || nName === 'in' || nName === 'in+') return { role: 'vin', roleSource: 'template_map', evidence: '外部直流源模板输入引脚' };
    return { role: 'output', roleSource: 'template_map', evidence: '外部直流源模板输出引脚' };
  }
  if (component.kind === 'load') {
    if (ALIASES.gnd.map(normPin).includes(nName) || /^vss/.test(nName)) return { role: 'gnd', roleSource: 'template_map', evidence: '负载模板接地引脚' };
    if (ALIASES.input.map(normPin).includes(nName) || /^vdd|^avdd|^dvdd|^vcc/.test(nName)) return { role: 'input', roleSource: 'template_map', evidence: '负载模板输入引脚' };
    if (component.kindSource === 'eda_library' && nName && !/^(pwr|power|supply|vin|vcc|vdd)/.test(nName)) {
      return { role: 'passive', roleSource: 'library_map', evidence: 'MCU/数字负载非供电信号 I/O 引脚' };
    }
    return { role: 'unknown', roleSource: 'unresolved', evidence: '负载引脚名不在受支持模板中' };
  }
  if (component.kind === 'connector') {
    if (ALIASES.gnd.map(normPin).includes(normPin(pin.name))) return { role: 'gnd', roleSource: 'template_map', evidence: '连接器模板接地引脚' };
    if (ALIASES.output.map(normPin).includes(normPin(pin.name)) || ALIASES.vin.map(normPin).includes(normPin(pin.name))) return { role: component.kind === 'connector' && /out/i.test(pin.name) ? 'output' : 'vin', roleSource: 'template_map', evidence: '连接器模板电源引脚' };
    return { role: 'unknown', roleSource: 'unresolved', evidence: '连接器电源引脚角色待确认' };
  }
  if (!STAGE_KINDS.has(component.kind)) return { role: 'unknown', roleSource: 'unresolved', evidence: '当前类型不在受支持电源模板中' };
  if (/^(ron|rt|fsw|freq|sync|mode|vccx|bias|ith|ss\/tr)$/.test(nName)) {
    return { role: 'passive', roleSource: component.kindSource === 'eda_library' ? 'library_map' : 'template_map', evidence: `${component.kind} 频率/偏置辅助配置引脚：${pin.name || pin.number}` };
  }
  for (const { role, aliases } of ROLE_ALIASES) {
    if (aliases.has(normPin(pin.name)) || aliases.has(normPin(pin.number))) {
      if (component.kind === 'ldo' && role === 'sw') continue;
      return { role, roleSource: component.kindSource === 'eda_library' ? 'library_map' : 'template_map', evidence: `${component.kind} 受支持引脚模板：${pin.name || pin.number}` };
    }
  }
  return { role: 'unknown', roleSource: 'unresolved', evidence: `${component.kind} 引脚 ${pin.name || pin.number} 不在受支持模板中` };
}

function parseEngineeringSpec(raw: string): { capF: number | null; indH: number | null; resOhm: number | null; ratedV: number | null } {
  const s = raw.trim();
  if (!s) return { capF: null, indH: null, resOhm: null, ratedV: null };
  const scale: Record<string, number> = { p: 1e-12, n: 1e-9, u: 1e-6, 'µ': 1e-6, 'μ': 1e-6, m: 1e-3, '': 1, k: 1e3, K: 1e3, M: 1e6 };
  let capF: number | null = null;
  const capMatch = s.match(/(?:^|[^a-zA-Z0-9])(\d+(?:\.\d+)?)\s*([pnuµμm])?[fF](?:[^a-zA-Z]|$)/);
  if (capMatch) {
    const v = Number(capMatch[1]) * (scale[capMatch[2]?.toLowerCase() === 'm' ? 'm' : (capMatch[2]?.toLowerCase() ?? '')] ?? 1);
    if (Number.isFinite(v) && v > 0) capF = v;
  }
  let indH: number | null = null;
  const indMatch = s.match(/(?:^|[^a-zA-Z0-9])(\d+(?:\.\d+)?)\s*([nuµμm])?[hH](?:[^a-zA-Z]|$)/);
  if (indMatch) {
    const v = Number(indMatch[1]) * (scale[indMatch[2]?.toLowerCase() === 'm' ? 'm' : (indMatch[2]?.toLowerCase() ?? '')] ?? 1);
    if (Number.isFinite(v) && v > 0) indH = v;
  }
  let resOhm: number | null = null;
  const resMatch = s.match(/^(\d+(?:\.\d+)?)\s*([mkKM])?(?:[rRΩΩ]|ohm|OHM)?$/);
  if (resMatch && (/[rRΩΩkKM]|ohm/i.test(s))) {
    const unit = resMatch[2] ?? '';
    const mult = unit === 'm' ? 1e-3 : unit === 'k' || unit === 'K' ? 1e3 : unit === 'M' ? 1e6 : 1;
    const v = Number(resMatch[1]) * mult;
    if (Number.isFinite(v) && v >= 0) resOhm = v;
  }
  let ratedV: number | null = null;
  const voltMatch = s.match(/(?:\/|\s)(\d+(?:\.\d+)?)\s*[vV](?:[^a-zA-Z0-9]|$)/);
  if (voltMatch) {
    const v = Number(voltMatch[1]);
    if (Number.isFinite(v) && v > 0) ratedV = v;
  }
  return { capF, indH, resOhm, ratedV };
}

function modelFor(component: EdaConnectivityComponent): PartModel {

  const p = component.properties;
  const num = (...keys: string[]) => { for (const key of keys) { const value = numberProp(p[key]); if (value != null) return value; } return null; };
  const text = (...keys: string[]) => { for (const key of keys) { const value = p[key]; if (typeof value === 'string' && value.trim()) return value.trim(); } return ''; };
  const source = text('modelSource');
  const modelSource = component.kindSource === 'template' ? 'template' : source === 'datasheet' || source === 'library' || source === 'user' || source === 'measured' ? source : component.kindSource === 'eda_library' ? 'library' : 'unknown';
  const micro = num('nominalUF', 'capacitanceUF', 'uf');
  const nh = num('inductanceNH');
  const parsedVal = parseEngineeringSpec(`${text('Value')} ${text('Voltage Rated')}`);
  return {
    vinMinV: num('vinMinV', 'inputVoltageMinV'), vinMaxV: num('vinMaxV', 'inputVoltageMaxV'),
    voutMinV: num('voutMinV'), voutMaxV: num('voutMaxV'), voutTypicalV: num('voutV', 'outputVoltageV', 'voutTypicalV'),
    ioutMaxA: num('ioutMaxA', 'outputCurrentA'), iinMaxA: num('iinMaxA', 'inputCurrentMaxA'),
    quiescentCurrentA: num('quiescentCurrentA', 'iqA'),
    efficiency: num('efficiency'), idleLossW: num('idleLossW'), uvloV: num('uvloV', 'uvlo'), dropoutV: num('dropoutV'),
    switchingFrequencyHz: num('switchingFrequencyHz', 'fswHz'), softStartMs: num('softStartMs', 'softStart'),
    thetaJaCPerW: num('thetaJaCPerW'), tjMaxC: num('tjMaxC'), powerLossW: num('powerLossW'),
    inductanceH: num('inductanceH') ?? (nh != null ? nh * 1e-9 : null) ?? (component.kind === 'inductor' ? parsedVal.indH : null),
    saturationCurrentA: num('saturationCurrentA', 'isatA'), rmsCurrentA: num('rmsCurrentA', 'irmsA'), dcrOhm: num('dcrOhm'),
    capacitanceF: num('capacitanceF') ?? (micro != null ? micro * 1e-6 : null) ?? (component.kind === 'capacitor' ? parsedVal.capF : null),
    ratedVoltageV: num('ratedVoltageV', 'voltageRatingV') ?? (component.kind === 'capacitor' ? parsedVal.ratedV : null), esrOhm: num('esrOhm'), eslH: num('eslH') ?? (num('eslNH') != null ? num('eslNH')! * 1e-9 : null),
    tolerancePct: num('tolerancePct'), tempDeratingPct: num('tempDeratingPct'), biasDeratingPct: num('biasDeratingPct'),
    resistanceOhm: num('resistanceOhm') ?? (component.kind === 'resistor' || component.kind === 'inductor' ? parsedVal.resOhm : null),
    controllerResponseTimeS: num('controllerResponseTimeS', 'responseTimeS'),
    controllerResponseSource: (() => { const value = text('controllerResponseSource'); return ['datasheet', 'measured', 'user'].includes(value) ? value as PartModel['controllerResponseSource'] : 'unknown'; })(),
    conditions: text('conditions'), modelSource, modelReference: text('modelReference', 'datasheetUrl'),
  };
}

function constraintsFor(component: EdaConnectivityComponent): StageConstraints {
  const p = component.properties, num = (key: string) => numberProp(p[key]);
  return {
    voutMinV: num('voutMinV'), voutMaxV: num('voutMaxV'), droopMaxV: num('droopMaxV'), rippleMaxV: num('rippleMaxV'),
    overshootMaxV: num('overshootMaxV'), recoveryMaxMs: num('recoveryMaxMs'), maxInputCurrentA: num('maxInputCurrentA'),
    maxInrushA: num('maxInrushA'), maxStartupMs: num('maxStartupMs'), minPhaseMarginDeg: num('minPhaseMarginDeg'),
    minGainMarginDb: num('minGainMarginDb'), maxJunctionC: num('maxJunctionC'),
  };
}

function partFrom(component: EdaConnectivityComponent): PartRecord {
  const pins: PowerPin[] = component.pins.map(pin => {
    const role = resolvePin(component, pin);
    return { number: pin.number, name: pin.name || pin.number, net: pin.net ?? null, ...role };
  });
  return PartRecordSchema.parse({
    id: component.hostId, refdes: component.refdes, name: component.name, mpn: component.mpn, kind: component.kind,
    kindSource: component.kindSource, library: { ...component.library, mapping: 'unverified' },
    hostIds: { componentId: component.hostId, rawPrimitiveId: component.rawPrimitiveId, pageUuid: component.pageUuid, schematicUuid: component.schematicUuid },
    pins, properties: component.properties, model: modelFor(component), locked: false, sourceHash: component.sourceHash,
  });
}

function railIdFor(net: string, index: number) {
  const safe = net.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 80) || 'net';
  return `rail:${index + 1}:${safe}`;
}

function stageKind(part: PartRecord): ConversionStage['kind'] | null {
  if (part.kind === 'external_source') return 'external_input';
  return STAGE_KINDS.has(part.kind) ? part.kind as ConversionStage['kind'] : null;
}
function pinNet(part: PartRecord, role: PowerPinRole) { return part.pins.find(pin => pin.role === role)?.net ?? null; }

export type GraphBuildResult = { graph: PowerGraph; sequence: SequenceGraph; warnings: string[] };

export function buildPowerGraph(snapshot: EdaConnectivitySnapshot, projectId: string, projectRevision: number, template: PowerGraph['template']): GraphBuildResult {
  const parts = snapshot.components.map(partFrom);
  const warnings = [...snapshot.warnings];
  const stageParts = parts.filter(part => stageKind(part) != null);
  const stageNets = new Map<string, { input: string | null; output: string | null; powerRailNet?: string; inductor?: PartRecord }>();
  const driven = new Map<string, string[]>();
  const groundNets = new Set<string>();
  for (const part of parts) for (const pin of part.pins) if (pin.role === 'gnd' && pin.net) groundNets.add(pin.net);
  // 无源器件只按真实网络绑定回流角色；不把“引脚 1/2”当作地。
  for (const part of parts.filter(item => PASSIVE_KINDS.has(item.kind))) {
    for (const pin of part.pins) if (pin.net && groundNets.has(pin.net)) {
      pin.role = 'gnd';
      pin.evidence = `真实网络 ${pin.net} 已由其他器件的 GND 引脚确认`;
    }
  }

  for (const part of stageParts) {
    const kind = stageKind(part)!;
    const vin = pinNet(part, 'vin');
    const vout = kind === 'external_input' ? (pinNet(part, 'vout') ?? pinNet(part, 'output')) : pinNet(part, 'vout');
    const sw = pinNet(part, 'sw');
    let output = vout;
    let inductor: PartRecord | undefined;
    if (kind === 'buck') {
      const candidates = parts.filter(candidate => candidate.kind === 'inductor' && candidate.pins.some(pin => pin.net && pin.net === sw));
      if (candidates.length === 1) {
        inductor = candidates[0];
        output = inductor.pins.find(pin => pin.net && pin.net !== sw)?.net ?? null;
      } else if (candidates.length > 1) {
        warnings.push(`Buck ${part.refdes} 的 SW 网络连接多个电感，输出轨无法唯一确定`);
        output = null;
      } else {
        warnings.push(`Buck ${part.refdes} 缺少连接到 SW 引脚的电感，输出轨保持未知`);
        output = null;
      }
    }
    stageNets.set(part.id, { input: vin, output, inductor });
    if (output) driven.set(output, [...(driven.get(output) ?? []), part.refdes]);
  }
  for (const [net, drivers] of driven) if (drivers.length > 1) warnings.push(`网络 ${net} 由多个变换级驱动（${drivers.join('、')}），多源输出不受支持，分析保持未知`);

  const allNets = [...new Set(parts.flatMap(part => part.pins.map(pin => pin.net).filter((net): net is string => !!net)))].sort();
  const sourceNets = new Map<string, { voltage: number | null; current: number | null; refs: Rail['sourcePinRefs'] }>();
  for (const part of parts.filter(p => p.kind === 'external_source' || p.kind === 'connector')) {
    const sourcePin = part.pins.find(pin => pin.role === 'vout' || pin.role === 'output') ?? part.pins.find(pin => pin.role === 'vin');
    if (!sourcePin?.net) continue;
    const existing = sourceNets.get(sourcePin.net) ?? { voltage: null, current: null, refs: [] };
    existing.voltage = existing.voltage ?? numberProp(part.properties.outputVoltageV) ?? numberProp(part.properties.voltageV);
    existing.current = existing.current ?? numberProp(part.properties.maxCurrentA) ?? numberProp(part.properties.outputCurrentA);
    existing.refs.push({ partId: part.id, pin: sourcePin.number, role: sourcePin.role });
    sourceNets.set(sourcePin.net, existing);
  }
  const railMap = new Map<string, Rail>();
  allNets.forEach((net, index) => {
    const id = railIdFor(net, index);
    const refs: Rail['sourcePinRefs'] = [];
    for (const part of parts) for (const pin of part.pins) if (pin.net === net && pin.role !== 'unknown') refs.push({ partId: part.id, pin: pin.number, role: pin.role });
    const source = sourceNets.get(net);
    let kind: Rail['kind'] = groundNets.has(net) ? 'ground' : source ? 'source' : 'unknown';
    let provenance: Rail['provenance'] = groundNets.has(net) ? 'source_pin' : source ? 'source_pin' : 'unknown';
    if (kind !== 'ground' && kind !== 'source') {
      for (const part of stageParts) {
        const info = stageNets.get(part.id)!;
        if (info.output === net) { kind = 'converted'; provenance = 'stage_output'; break; }
        if (pinNet(part, 'sw') === net) { kind = 'switch_node'; provenance = 'switch_pin'; }
        if (pinNet(part, 'fb') === net) { kind = 'feedback'; provenance = 'feedback_pin'; }
      }
      if (kind === 'unknown' && parts.some(part => part.kind === 'load' && part.pins.some(pin => (pin.role === 'input' || pin.role === 'vin') && pin.net === net))) { kind = 'load'; provenance = 'load_pin'; }
    }
    const rail = {
      id, name: net, net, kind, voltageTypicalV: source?.voltage ?? null, voltageMinV: null, voltageMaxV: null,
      currentMaxA: source?.current ?? null, sourcePinRefs: refs, provenance, locked: false,
    } satisfies Rail;
    railMap.set(net, rail);
  });

  const stages: ConversionStage[] = [];
  for (const part of stageParts) {
    const kind = stageKind(part)!;
    const info = stageNets.get(part.id)!;
    const inputRail = info.input ? railMap.get(info.input) : undefined;
    const outputRail = info.output ? railMap.get(info.output) : undefined;
    if (outputRail && !outputRail.voltageTypicalV) outputRail.voltageTypicalV = part.model.voutTypicalV;
    // 输入轨实际电压只来自外部源/上游真实输出；vinMin 是工作范围，不是实际工作点。
    const outputCaps: string[] = [];
    const inputCaps: string[] = [];
    const unknownFields: string[] = [];
    if (!info.input && kind !== 'external_input') unknownFields.push('inputRailId');
    if (!info.output) unknownFields.push('outputRailId');
    if (part.pins.some(pin => pin.role === 'unknown')) unknownFields.push('pinRoles');
    if (!part.model.voutTypicalV) unknownFields.push('voutTypicalV');
    if (!part.model.ioutMaxA) unknownFields.push('ioutMaxA');
    if (part.model.efficiency == null) unknownFields.push('efficiency');
    const stage: ConversionStage = {
      id: `stage:${part.refdes}`, partId: part.id, refdes: part.refdes, kind, inputRailId: inputRail?.id ?? null,
      outputRailId: outputRail?.id ?? null, switchRailId: pinNet(part, 'sw') ? railMap.get(pinNet(part, 'sw')!)?.id ?? null : null,
      feedbackRailId: pinNet(part, 'fb') ? railMap.get(pinNet(part, 'fb')!)?.id ?? null : null,
      pinNets: { vin: pinNet(part, 'vin'), vout: pinNet(part, 'vout'), en: pinNet(part, 'en'), pgood: pinNet(part, 'pgood'), fb: pinNet(part, 'fb'), sw: pinNet(part, 'sw'), gnd: pinNet(part, 'gnd') },
      pinRolesResolved: !part.pins.some(pin => pin.role === 'unknown' && pin.name !== ''), model: part.model, constraints: constraintsFor(snapshot.components.find(c => c.hostId === part.id)!),
      loopResponse: null, inductorPartId: info.inductor?.id ?? null, inputCapacitorPartIds: inputCaps, outputCapacitorPartIds: outputCaps,
      powerGoodDelayMs: numberProp(part.properties.powerGoodDelayMs), enableDelayMs: numberProp(part.properties.enableDelayMs),
      riseTimeMs: numberProp(part.properties.riseTimeMs), fallTimeMs: numberProp(part.properties.fallTimeMs),
      locked: false, unknownFields,
    };
    stages.push(stage);
    if (outputRail) {
      outputRail.currentMaxA = outputRail.currentMaxA ?? stage.model.ioutMaxA;
      if (!outputRail.voltageMinV) outputRail.voltageMinV = stage.constraints.voutMinV;
      if (!outputRail.voltageMaxV) outputRail.voltageMaxV = stage.constraints.voutMaxV;
    }
  }

  const loads: Load[] = [];
  const pendingUnknowns: { nodeId: string; field: string; reason: string }[] = [];
  for (const part of parts.filter(p => p.kind === 'load')) {
    const pin = part.pins.find(p => p.role === 'input') ?? part.pins.find(p => p.role !== 'gnd' && p.net);
    let rail = pin?.net ? railMap.get(pin.net) : undefined;
    if (!rail) {
      // 保留无法解析的负载，而不是静默丢弃；挂到显式未知轨，分析会因此保持未知。
      const id = `rail:unresolved:${part.refdes}`;
      rail = RailSchema.parse({ id, name: `未解析/${part.refdes}`, net: pin?.net ?? `unresolved:${part.refdes}`, kind: 'unknown', voltageTypicalV: null, voltageMinV: null, voltageMaxV: null, currentMaxA: null, sourcePinRefs: [], provenance: 'unknown', locked: false });
      railMap.set(rail.net, rail);
      warnings.push(`负载 ${part.refdes} 未找到已识别的供电轨，保留为未知负载`);
    }
    const currentA = numberProp(part.properties.currentA) ?? numberProp(part.properties.loadCurrentA);
    const powerW = numberProp(part.properties.powerW);
    const unknownReason = rail.kind === 'unknown' ? '负载供电网络无法从模板引脚确定' : currentA == null && powerW == null ? '原理图不能推断实际工作负载电流或功率' : null;
    loads.push({
      id: `load:${part.refdes}`, name: part.mpn || part.name || part.refdes, railId: rail.id,
      partId: part.id, profileIds: [], currentA, powerW, unknownReason, locked: false,
    });
    if (rail.kind === 'unknown') pendingUnknowns.push({ nodeId: rail.id, field: 'loadRail', reason: `负载 ${part.refdes} 的供电轨未解析` });
  }

  const decoupling: Decoupling[] = [];
  for (const part of parts.filter(p => p.kind === 'capacitor')) {
    const nets = part.pins.filter(pin => pin.net).map(pin => pin.net!);
    const nonGroundNets = [...new Set(nets.filter(net => !groundNets.has(net)))];
    const explicitRailNet = typeof part.properties.railNet === 'string' ? part.properties.railNet : null;
    const explicitReturnNet = typeof part.properties.returnRailNet === 'string' ? part.properties.returnRailNet : null;
    const railNet = explicitRailNet && railMap.has(explicitRailNet) ? explicitRailNet : nonGroundNets.length === 1 ? nonGroundNets[0] : null;
    const returnNet = explicitReturnNet && railMap.has(explicitReturnNet) ? explicitReturnNet : nets.find(net => groundNets.has(net)) ?? null;
    const rail = railNet ? railMap.get(railNet) : null;
    const returnRail = returnNet ? railMap.get(returnNet) : null;
    if (!rail || !returnRail) {
      warnings.push(`电容 ${part.refdes} 不是可确认的电源对回流并联去耦（缺少唯一电源网络或真实回流网络），未计入有效去耦`);
      continue;
    }
    if (!['source', 'converted', 'load'].includes(rail.kind) || returnRail.kind !== 'ground') {
      warnings.push(`电容 ${part.refdes} 连接 ${rail.net} ↔ ${returnRail.net}，不是电源对地并联去耦；未计入有效去耦`);
      continue;
    }
    const nominal = part.model.capacitanceF ?? numberProp(part.properties.nominalF);
    if (nominal == null) { warnings.push(`电容 ${part.refdes} 缺少标称容量，保留为未知`); continue; }
    decoupling.push({
      id: `cap:${part.refdes}`, partId: part.id, refdes: part.refdes, railId: rail.id, returnRailId: returnRail.id,
      nominalF: nominal, quantity: Math.max(1, Math.round(numberProp(part.properties.quantity) ?? 1)),
      tolerancePct: part.model.tolerancePct, tempDeratingPct: part.model.tempDeratingPct, biasDeratingPct: part.model.biasDeratingPct,
      esrOhm: part.model.esrOhm, eslH: part.model.eslH, ratedVoltageV: part.model.ratedVoltageV,
      manufacturerConditions: part.model.conditions,
      unlocked: part.properties.unlocked === true || part.properties.tunable === true,
      locked: part.properties.unlocked !== true && part.properties.tunable !== true,
    });
  }
  for (const stage of stages) {
    stage.outputCapacitorPartIds = stage.outputRailId ? decoupling.filter(cap => cap.railId === stage.outputRailId).map(cap => cap.partId) : [];
    stage.inputCapacitorPartIds = stage.inputRailId ? decoupling.filter(cap => cap.railId === stage.inputRailId).map(cap => cap.partId) : [];
  }

  const unknowns: PowerGraph['unknowns'] = [];
  const addUnknown = (nodeId: string, field: string, reason: string, blocking = true) => {
    if (!unknowns.some(item => item.nodeId === nodeId && item.field === field)) unknowns.push({ id: `unknown:${unknowns.length + 1}:${field}`, nodeId, field, reason, blocking, source: 'import' });
  };
  for (const item of pendingUnknowns) addUnknown(item.nodeId, item.field, item.reason, true);
  for (const part of parts.filter(p => p.kind === 'unknown')) {
    addUnknown(part.id, 'partKind', `器件 ${part.refdes} 的类型未由库/模板确认，需用户编辑`, true);
    if (part.pins.some(pin => pin.role === 'unknown' && pin.net)) addUnknown(part.id, 'pinRoles', `器件 ${part.refdes} 有已连接但未解析的引脚角色`, true);
  }
  for (const stage of stages) {
    if (!stage.inputRailId && stage.kind !== 'external_input') addUnknown(stage.id, 'inputRailId', `${stage.refdes} 的输入电源网络未从模板引脚确认`, true);
    if (!stage.outputRailId) addUnknown(stage.id, 'outputRailId', `${stage.refdes} 的输出电源轨未能由真实连接和电感确定`, true);
    if (!stage.pinRolesResolved) addUnknown(stage.id, 'pinRoles', `${stage.refdes} 有未映射引脚，不能判断完整电源关系`, true);
    if (stage.model.efficiency == null && (stage.kind === 'buck' || stage.kind === 'load_switch')) addUnknown(stage.id, 'efficiency', `${stage.refdes} 缺少效率/损耗模型；上游预算只能给出已知下界`, false);
    if (stage.model.ioutMaxA == null) addUnknown(stage.id, 'ioutMaxA', `${stage.refdes} 缺少输出电流能力，不能判定容量`, true);
  }
  for (const rail of railMap.values()) if (rail.kind === 'unknown') addUnknown(rail.id, 'railRole', `网络 ${rail.net} 未连接到受支持的电源引脚，保持未知`, false);
  for (const [net, drivers] of driven) if (drivers.length > 1) addUnknown(railMap.get(net)!.id, 'multiSource', `网络 ${net} 有多个驱动级（${drivers.join('、')}），多源/反向流不受支持`, true);
  if (![...railMap.values()].some(rail => rail.kind === 'source')) addUnknown(stages[0]?.id ?? parts[0]?.id ?? 'graph', 'externalSource', '未识别到外部直流输入或受支持电源，整链无法建立', true);

  const graph = PowerGraphSchema.parse({
    format: 'harderagent-power-graph-v1', template,
    source: {
      kind: snapshot.source === 'eda_live' ? 'eda' : 'import', projectId, projectRevision,
      sourceHash: snapshot.sourceHash, capturedAt: snapshot.capturedAt, originLabel: snapshot.originLabel,
      host: snapshot.host, netlistFormat: snapshot.netlistFormat === 'harderagent-import-v1' ? 'harderagent-import-v1' : snapshot.netlistFormat,
    },
    parts, rails: [...railMap.values()], stages, loads, decoupling, supplyPaths: [], unknowns, notes: warnings.slice(0, 200),
  });
  const sequence = deriveSequence(graph);
  return { graph, sequence, warnings };
}

export function deriveSequence(graph: PowerGraph): SequenceGraph {
  const nodes: SequenceNode[] = [];
  const edges: SequenceEdge[] = [];
  const railByStage = new Map<string, string | null>();
  for (const stage of graph.stages) {
    const powerId = `seq:${stage.id}:power`, enId = `seq:${stage.id}:en`, pgId = `seq:${stage.id}:pgood`;
    nodes.push({ id: powerId, kind: 'stage', label: `${stage.refdes} 输出上电`, stageId: stage.id, railId: stage.outputRailId, refdes: stage.refdes, pin: 'vout', thresholdV: stage.constraints.voutMinV ?? stage.model.voutTypicalV, actualDelayMs: stage.riseTimeMs, riseTimeMs: stage.riseTimeMs, fallTimeMs: stage.fallTimeMs });
    if (stage.pinNets.en) nodes.push({ id: enId, kind: 'pin', label: `${stage.refdes} EN`, stageId: stage.id, railId: stage.inputRailId, refdes: stage.refdes, pin: 'en', thresholdV: null, actualDelayMs: stage.enableDelayMs, riseTimeMs: null, fallTimeMs: null });
    if (stage.pinNets.pgood) nodes.push({ id: pgId, kind: 'pin', label: `${stage.refdes} PGOOD`, stageId: stage.id, railId: stage.outputRailId, refdes: stage.refdes, pin: 'pgood', thresholdV: null, actualDelayMs: stage.powerGoodDelayMs, riseTimeMs: null, fallTimeMs: null });
    if (stage.pinNets.en) edges.push({ id: `seq:${stage.refdes}:enable`, from: enId, to: powerId, kind: 'enable', minDelayMs: stage.enableDelayMs, maxDelayMs: stage.enableDelayMs, locked: false, evidence: 'EN 引脚真实网络与模板阈值关系；延时需由数据表/用户补充' });
    if (stage.pinNets.pgood) edges.push({ id: `seq:${stage.refdes}:pgood`, from: powerId, to: pgId, kind: 'pgood', minDelayMs: stage.powerGoodDelayMs, maxDelayMs: stage.powerGoodDelayMs, locked: false, evidence: 'PGOOD 为输出电源建立后的状态，不是反馈电源环路' });
    railByStage.set(stage.outputRailId ?? '', stage.id);
  }
  for (const downstream of graph.stages) {
    if (!downstream.inputRailId) continue;
    const upstream = graph.stages.find(stage => stage.id !== downstream.id && stage.outputRailId === downstream.inputRailId);
    if (upstream) edges.push({ id: `seq:${upstream.refdes}:${downstream.refdes}:power`, from: `seq:${upstream.id}:power`, to: `seq:${downstream.id}:power`, kind: 'power', minDelayMs: null, maxDelayMs: null, locked: false, evidence: '真实电源轨连接，反馈引脚不进入上电序列' });
  }
  // 真实网络把上游 PGOOD 连到下游 EN 时必须形成序列依赖；阈值/延时仍保持未知，不能凭网络名当已验证时序。
  for (const upstream of graph.stages) {
    if (!upstream.pinNets.pgood) continue;
    for (const downstream of graph.stages) {
      if (downstream.id === upstream.id || downstream.pinNets.en !== upstream.pinNets.pgood) continue;
      const from = `seq:${upstream.id}:pgood`, to = `seq:${downstream.id}:en`;
      if (!nodes.some(node => node.id === from) || !nodes.some(node => node.id === to)) continue;
      edges.push({ id: `seq:${upstream.refdes}:${downstream.refdes}:pg-en`, from, to, kind: 'pgood', minDelayMs: upstream.powerGoodDelayMs, maxDelayMs: upstream.powerGoodDelayMs, locked: false, evidence: `真实网络 ${upstream.pinNets.pgood} 连接 ${upstream.refdes}.PGOOD → ${downstream.refdes}.EN；阈值与延时来源需补充` });
    }
  }
  return SequenceGraphSchema.parse({ format: 'harderagent-sequence-graph-v1', nodes, edges, requirements: [] });
}

export type GraphValidation = {
  powerCycles: string[][];
  sequenceCycles: string[][];
  reverseFlow: string[];
  multiSource: string[];
  issues: { nodeId: string; code: string; message: string }[];
};

function cycles(nodes: string[], edges: { from: string; to: string }[]): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) adjacency.set(node, []);
  for (const edge of edges) adjacency.get(edge.from)?.push(edge.to);
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [], found: string[][] = [];
  const visit = (node: string) => {
    state.set(node, 1); stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      if (state.get(next) === 1) { const at = stack.indexOf(next); found.push([...stack.slice(at), next]); }
      else if (!state.get(next)) visit(next);
    }
    stack.pop(); state.set(node, 2);
  };
  for (const node of nodes) if (!state.get(node)) visit(node);
  return found;
}

export function validatePowerGraph(graph: PowerGraph, sequence: SequenceGraph): GraphValidation {
  const stageNodes = graph.stages.map(stage => stage.id);
  const stageEdges = graph.stages.flatMap(downstream => {
    if (!downstream.inputRailId) return [];
    return graph.stages.filter(upstream => upstream.id !== downstream.id && upstream.outputRailId === downstream.inputRailId)
      .map(upstream => ({ from: upstream.id, to: downstream.id }));
  });
  const powerCycles = cycles(stageNodes, stageEdges);
  const sequenceCycles = cycles(sequence.nodes.map(node => node.id), sequence.edges);
  const reverseFlow = powerCycles.map(cycle => cycle.map(id => graph.stages.find(stage => stage.id === id)?.refdes ?? id).join(' → '));
  const drivers = new Map<string, string[]>();
  for (const stage of graph.stages) if (stage.outputRailId) drivers.set(stage.outputRailId, [...(drivers.get(stage.outputRailId) ?? []), stage.refdes]);
  const multiSource = [...drivers.entries()].filter(([, refs]) => refs.length > 1).map(([rail, refs]) => `${graph.rails.find(item => item.id === rail)?.net ?? rail}: ${refs.join('、')}`);
  const issues: GraphValidation['issues'] = [];
  for (const cycle of powerCycles) issues.push({ nodeId: cycle[0], code: 'power_cycle', message: `电源链存在反向流/环路：${cycle.map(id => graph.stages.find(stage => stage.id === id)?.refdes ?? id).join(' → ')}。反馈(FB)不得作为电源供电路径。` });
  for (const cycle of sequenceCycles) issues.push({ nodeId: cycle[0], code: 'sequence_cycle', message: `上电序列存在环路：${cycle.join(' → ')}` });
  for (const item of multiSource) issues.push({ nodeId: item.split(':')[0], code: 'multi_source', message: `不支持的多个电源级共同驱动同一个网络：${item}` });
  for (const node of sequence.nodes) {
    for (const edge of sequence.edges.filter(item => item.from === node.id || item.to === node.id)) {
      if (!sequence.nodes.some(item => item.id === edge.from) || !sequence.nodes.some(item => item.id === edge.to)) issues.push({ nodeId: node.id, code: 'sequence_missing_reference', message: `序列边 ${edge.id} 引用了不存在的节点` });
    }
  }
  return { powerCycles, sequenceCycles, reverseFlow, multiSource, issues };
}

export function graphHash(graph: PowerGraph) { return hashValue(graph); }
export function sequenceHash(sequence: SequenceGraph) { return hashValue(sequence); }
export function editableGraphCopy(graph: PowerGraph): PowerGraph {
  const copy = structuredClone(graph);
  copy.parts = uniqueBy(copy.parts, part => part.id);
  return PowerGraphSchema.parse(copy);
}
export function sameGraph(a: PowerGraph, b: PowerGraph) { return stableStringify(a) === stableStringify(b); }
