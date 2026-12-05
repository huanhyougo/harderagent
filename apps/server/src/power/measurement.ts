import {
  MeasurementRecordSchema,
  type MeasurementConditions, type MeasurementRecord, type PowerGraph,
} from '@harderagent/contracts';
import { hashText, isoNow, round } from './util.js';

export type ParsedCsv = { axis: 'time' | 'frequency'; columns: MeasurementRecord['columns']; rows: number; series: MeasurementRecord['series']; values: Record<string, number[]> };

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) { cells.push(cell); cell = ''; }
    else cell += char;
  }
  cells.push(cell);
  return cells.map(value => value.trim());
}

const UNITS: Record<string, { canonical: string; factor: number }> = {
  s: { canonical: 's', factor: 1 }, ms: { canonical: 's', factor: 1e-3 }, us: { canonical: 's', factor: 1e-6 }, 'µs': { canonical: 's', factor: 1e-6 },
  V: { canonical: 'V', factor: 1 }, mV: { canonical: 'V', factor: 1e-3 }, uV: { canonical: 'V', factor: 1e-6 },
  A: { canonical: 'A', factor: 1 }, mA: { canonical: 'A', factor: 1e-3 }, uA: { canonical: 'A', factor: 1e-6 },
  W: { canonical: 'W', factor: 1 }, mW: { canonical: 'W', factor: 1e-3 },
  C: { canonical: 'C', factor: 1 }, '°C': { canonical: 'C', factor: 1 },
  Hz: { canonical: 'Hz', factor: 1 }, kHz: { canonical: 'Hz', factor: 1e3 }, MHz: { canonical: 'Hz', factor: 1e6 },
};

function columnInfo(header: string): { name: string; unit: string; rawUnit: string; kind: MeasurementRecord['columns'][number]['kind'] } {
  const match = header.match(/^([A-Za-z][A-Za-z0-9 _./-]*?)(?:[_\s[(]+([A-Za-z%°µ]+)[)\]]?)?$/);
  const name = (match?.[1] ?? header).trim().replace(/\s+/g, ' ');
  const rawUnit = (match?.[2] ?? '').trim();
  const lower = name.toLowerCase();
  const inferred = /(^|_)(time|t|timestamp)($|_)/i.test(lower) || lower === 'time' || lower === 't' ? 'time'
    : /(freq|hz)/i.test(lower) ? 'frequency'
    : /(volt|vout|vin|v\(|^v$|^v_)/i.test(lower) || ['V', 'mV', 'uV'].includes(rawUnit) ? 'voltage'
    : /(curr|iout|iin|i\(|^i$|^i_)/i.test(lower) || ['A', 'mA', 'uA'].includes(rawUnit) ? 'current'
    : /(temp|tj|ta|°c|celsius)/i.test(lower) || ['C', '°C'].includes(rawUnit) ? 'temperature'
    : /(gain|phase|mag|db|deg)/i.test(lower) ? 'other' : 'other';
  const kind = inferred as MeasurementRecord['columns'][number]['kind'];
  let unit = rawUnit;
  if (['time', 'frequency', 'voltage', 'current', 'temperature'].includes(kind) && !unit) throw new Error(`列 ${header} 缺少明确单位；不默认秒/赫兹/伏特`);
  if (!unit) unit = kind === 'temperature' ? 'C' : '';
  if (kind !== 'other' && !UNITS[unit]) throw new Error(`列 ${header} 的单位 ${unit || '缺少'} 不受支持`);
  const canonical = UNITS[unit]?.canonical ?? unit;
  const expected: Record<string, string> = { time: 's', frequency: 'Hz', voltage: 'V', current: 'A', temperature: 'C' };
  if (expected[kind] && canonical !== expected[kind]) throw new Error(`列 ${header} 的单位 ${unit} 与 ${kind} 维度不匹配`);
  return { name, unit: canonical, rawUnit: unit || 'unknown', kind };
}

function normalize(value: number, rawUnit: string) { return value * (UNITS[rawUnit]?.factor ?? 1); }

export function parseMeasurementCsv(csvText: string): ParsedCsv {
  const text = csvText.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (lines.length < 3) throw new Error('CSV 至少需要表头和两行数据');
  if (lines.length > 100_001) throw new Error('CSV 超过 100000 行限制');
  const headers = splitCsvLine(lines[0]);
  if (headers.length < 2 || headers.length > 20) throw new Error('CSV 列数必须在 2–20 之间');
  if (new Set(headers.map(header => header.toLowerCase())).size !== headers.length) throw new Error('CSV 表头不能重复');
  const columns = headers.map(columnInfo);
  if (new Set(columns.map(column => column.name.toLowerCase())).size !== columns.length) throw new Error('CSV 规范化后通道名重复（例如 vout_mV 与 vout_V）；请为不同通道使用不同名称');
  const timeIndex = columns.findIndex(column => column.kind === 'time');
  const frequencyIndex = columns.findIndex(column => column.kind === 'frequency');
  const axisIndex = timeIndex >= 0 ? timeIndex : frequencyIndex;
  if (axisIndex < 0) throw new Error('CSV 必须包含时间列（s/ms/us）或频率列（Hz/kHz/MHz）');
  const axis: ParsedCsv['axis'] = timeIndex >= 0 ? 'time' : 'frequency';
  const rows = lines.slice(1).map((line, index) => {
    const cells = splitCsvLine(line);
    if (cells.length !== headers.length) throw new Error(`第 ${index + 2} 行字段数与表头不一致`);
    return cells.map((cell, columnIndex) => {
      if (cell === '') throw new Error(`第 ${index + 2} 行 ${headers[columnIndex]} 为空；空值不能当作 0`);
      const value = Number(cell);
      if (!Number.isFinite(value)) throw new Error(`第 ${index + 2} 行 ${headers[columnIndex]} 不是有限数值`);
      return normalize(value, columns[columnIndex].rawUnit);
    });
  });
  let previous = Number.NEGATIVE_INFINITY;
  for (const [index, row] of rows.entries()) {
    if (row[axisIndex] <= previous) throw new Error(`第 ${index + 2} 行${axis === 'time' ? '时间' : '频率'}未严格递增`);
    previous = row[axisIndex];
  }
  const values: Record<string, number[]> = {};
  const series = columns.map((column, index) => {
    const list = rows.map(row => row[index]);
    values[column.name] = list;
    return { column: column.name, unit: UNITS[column.rawUnit]?.canonical ?? column.unit, rawUnit: column.rawUnit, min: round(Math.min(...list), 12), max: round(Math.max(...list), 12), values: list };
  });
  return { axis, columns, rows: rows.length, series, values };
}

export function measurementConditionsValid(conditions: MeasurementConditions): string[] {
  const issues: string[] = [];
  if (!conditions.testPoint.trim()) issues.push('缺少测试点');
  if (!conditions.probe.trim()) issues.push('缺少探头/测量系统信息');
  if (!conditions.loadDescription.trim()) issues.push('缺少负载条件');
  if (!conditions.environment.trim()) issues.push('缺少环境条件');
  if (conditions.bandwidthHz == null) issues.push('缺少测量带宽');
  if (conditions.ambientC == null) issues.push('缺少环境温度');
  if (conditions.inputVoltageV == null) issues.push('缺少绑定输入电压');
  if (conditions.scenarioHash == null) issues.push('缺少绑定场景哈希');
  if (conditions.timeAlignmentS < 0) issues.push('时间对齐不能为负');
  return issues;
}

export function compareMeasurement(current: MeasurementRecord, previous: MeasurementRecord | null, _graph: PowerGraph): MeasurementRecord['comparison'] {
  if (!previous) return { match: 'no_baseline', reasons: ['没有同测试点/同实验条件的既有测量可作为基线'], absolute: {}, absoluteUnits: {}, relative: null, relativeUnit: 'percent', zeroBaseline: false, sideBySideOnly: true };
  const reasons: string[] = [];
  if (previous.conditions.testPoint !== current.conditions.testPoint) reasons.push('测试点不同');
  if (previous.conditions.probe !== current.conditions.probe) reasons.push('探头/测量系统不同');
  if (previous.conditions.scenarioHash !== current.conditions.scenarioHash) reasons.push('负载/场景哈希不同');
  if (previous.conditions.loadDescription !== current.conditions.loadDescription) reasons.push('负载条件不同');
  if (previous.conditions.environment !== current.conditions.environment) reasons.push('环境条件不同');
  if (previous.conditions.bandwidthHz !== current.conditions.bandwidthHz) reasons.push('带宽不同');
  if (previous.conditions.ambientC !== current.conditions.ambientC) reasons.push('环境温度不同');
  if (previous.conditions.inputVoltageV !== current.conditions.inputVoltageV) reasons.push('输入电压不同');
  if (previous.conditions.timeAlignmentS !== current.conditions.timeAlignmentS) reasons.push('时间对齐不同');
  if (previous.conditions.voltageRangeV !== current.conditions.voltageRangeV) reasons.push('电压量程不同');
  if (previous.conditions.currentRangeA !== current.conditions.currentRangeA) reasons.push('电流量程不同');
  if (current.axis !== previous.axis) reasons.push('测量轴类型不同（时间/频率）');
  const currentAxis = current.series.find(item => item.column === current.columns.find(column => column.kind === current.axis || (current.axis === 'time' && column.kind === 'time'))?.name);
  const previousAxis = previous.series.find(item => item.column === previous.columns.find(column => column.kind === previous.axis || (previous.axis === 'time' && column.kind === 'time'))?.name);
  if (!currentAxis || !previousAxis) reasons.push('缺少明确的时间/频率轴');
  else {
    if (currentAxis.unit !== previousAxis.unit) reasons.push('测量轴单位不同');
    if (Math.abs(currentAxis.min - previousAxis.min) > 1e-9 || Math.abs(currentAxis.max - previousAxis.max) > 1e-9) reasons.push('观察窗口不同（轴起点/终点不一致）');
  }
  const electrical = current.columns.filter(column => ['voltage', 'current', 'temperature'].includes(column.kind));
  if (!electrical.length) reasons.push('没有可比较的电压/电流/温度通道');
  if (current.columns.length !== previous.columns.length) reasons.push('通道数量不同');
  for (const column of current.columns) if (!previous.columns.some(item => item.name === column.name && item.kind === column.kind && item.unit === column.unit)) reasons.push(`通道 ${column.name} (${column.unit}) 不在基线中`);
  if (reasons.length) return { match: 'mismatch', reasons, absolute: {}, absoluteUnits: {}, relative: null, relativeUnit: 'percent', zeroBaseline: false, sideBySideOnly: true };
  const absolute: Record<string, number> = {}, absoluteUnits: Record<string, string> = {}, relative: Record<string, number> = {};
  let zeroBaseline = false;
  for (const column of current.series) {
    const info = current.columns.find(item => item.name === column.column);
    if (!info || info.kind === 'time' || info.kind === 'frequency') continue; // 时间/频率轴不是电气改善
    const before = previous.series.find(item => item.column === column.column && item.unit === column.unit);
    if (!before) continue;
    for (const metric of ['min', 'max'] as const) {
      const key = `${column.column}.${metric}`;
      const delta = column[metric] - before[metric];
      absolute[key] = round(delta, 12);
      absoluteUnits[key] = column.unit;
      if (Math.abs(before[metric]) < 1e-15) { zeroBaseline = true; continue; }
      relative[key] = round(delta / Math.abs(before[metric]) * 100, 9);
    }
  }
  return { match: 'matched', reasons: [`测试点、场景、负载、环境、带宽、量程、观察窗口和对齐一致${previous.conditions.designRevision !== current.conditions.designRevision ? `；设计修订 D${previous.conditions.designRevision}→D${current.conditions.designRevision}` : ''}`], absolute, absoluteUnits, relative: Object.keys(relative).length ? relative : null, relativeUnit: 'percent', zeroBaseline, sideBySideOnly: false };
}

export function buildMeasurementRecord(input: {
  id: string; projectId: string; designId: string; conditions: MeasurementConditions; parsed: ParsedCsv; csvText: string;
  comparison: MeasurementRecord['comparison'];
}): MeasurementRecord {
  return MeasurementRecordSchema.parse({
    id: input.id, projectId: input.projectId, designId: input.designId, conditions: input.conditions, axis: input.parsed.axis,
    columns: input.parsed.columns, rows: input.parsed.rows, series: input.parsed.series, rawCsvText: input.csvText,
    sourceHash: hashText(input.csvText), importedAt: isoNow(), comparison: input.comparison,
  });
}
