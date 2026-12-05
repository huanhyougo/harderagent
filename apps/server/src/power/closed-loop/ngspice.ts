import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ClosedLoopArtifact, ClosedLoopStatus } from './types.js';
import type { ModelBuckStage, ModelLoad, ModelSpec, ModelStage } from './model.js';
import { runProcess } from './process.js';

export interface NgspiceRun {
  status: ClosedLoopStatus;
  id: string;
  version: string | null;
  artifacts: ClosedLoopArtifact[];
  tracePath: string | null;
  error: string | null;
  directory: string;
}

const fmt = (value: number) => {
  if (value === 0) return '0';
  if (!Number.isFinite(value)) throw new Error('netlist value is not finite');
  return value.toExponential(12);
};
const node = (prefix: string, index: number) => `${prefix}${index}`;
const railNode = (spec: ModelSpec, index: number) => spec.rails[index].isSource ? 'vin' : node('r', index);
const stageNode = (stage: ModelStage) => node('s', stage.index);
const stageMidNode = (stage: ModelStage) => node('m', stage.index);
const inputNode = (spec: ModelSpec, stage: ModelStage) => railNode(spec, stage.inputRail);
const outputNode = (spec: ModelSpec, stage: ModelStage) => railNode(spec, stage.outputRail);

function pwl(load: ModelLoad) {
  return `PWL(${load.times.map((time, index) => `${fmt(time)} ${fmt(load.currents[index])}`).join(' ')})`;
}

function enablePwl(stage: ModelStage, stopTimeS: number) {
  const start = stage.startS;
  const soft = stage.softStartS;
  if (!(soft > 0)) {
    if (start <= 0) return `PWL(0 ${fmt(1)} ${fmt(stopTimeS)} ${fmt(1)})`;
    return `PWL(0 0 ${fmt(start)} 0 ${fmt(start + 1e-12)} ${fmt(1)} ${fmt(stopTimeS)} ${fmt(1)})`;
  }
  const points = start > 0
    ? `0 0 ${fmt(start)} 0 ${fmt(start + soft)} ${fmt(1)} ${fmt(stopTimeS)} ${fmt(1)}`
    : `0 0 ${fmt(soft)} ${fmt(1)} ${fmt(stopTimeS)} ${fmt(1)}`;
  return `PWL(${points})`;
}

function controllerNetlist(spec: ModelSpec, stage: ModelBuckStage) {
  const out = railNode(spec, stage.outputRail);
  const idx = stage.index;
  const e = node('e', idx), d = node('d', idx), ci = node('ci', idx), ih = node('ih', idx);
  const c = stage.controller;
  const ref = fmt(c.referenceV);
  const kp = fmt(c.kp), ki = fmt(c.ki);
  if (spec.mode === 'analog') {
    return [
      `Be${idx} ${e} 0 V = ${ref} - V(${out})`,
      `Cci${idx} ${ci} 0 1`,
      `Rci${idx} ${ci} 0 1G`,
      `Bci${idx} 0 ${ci} I = ${ki}*V(${e})*V(${node('en', idx)})`,
      `Bd${idx} ${d} 0 V = min(${fmt(c.dutyMax)}, max(${fmt(c.dutyMin)}, ${kp}*V(${e}) + V(${ci})))`,
      `.ic V(${ci})=${fmt(c.initialIntegrator)}`,
    ];
  }
  const digital = c.digital!;
  const ts = digital.sampleTimeS, ta = digital.sampleApertureS, first = digital.firstSampleS;
  const clkA = node('clka', idx), clkE = node('clke', idx), clkB = node('clkb', idx);
  const eh = node('eh', idx), ehEn = node('ehen', idx), old = node('old', idx), oldBuf = node('oldbuf', idx), state = node('state', idx), xNew = node('xnew', idx);
  const en = node('en', idx);
  const kpTerm = `${kp}*V(${eh})`;
  const delta = `${ki}*${fmt(ts)}*V(${eh})`;
  return [
    `Be${idx} ${e} 0 V = ${ref} - V(${out})`,
    `Vclka${idx} ${clkA} 0 PULSE(0 5 ${fmt(first)} 1n 1n ${fmt(ta)} ${fmt(ts)})`,
    `Vclke${idx} ${clkE} 0 PULSE(0 5 ${fmt(first + ta)} 1n 1n ${fmt(ta)} ${fmt(ts)})`,
    `Vclkb${idx} ${clkB} 0 PULSE(0 5 ${fmt(first + 2 * ta)} 1n 1n ${fmt(ta)} ${fmt(ts)})`,
    `Boldbuf${idx} ${oldBuf} 0 V = V(${state})`,
    `Sold${idx} ${oldBuf} ${old} ${clkA} 0 SWCLK`,
    `Cold${idx} ${old} 0 1e-8`,
    `Rold${idx} ${old} 0 1G`,
    `Ssamp${idx} ${e} ${eh} ${clkE} 0 SWCLK`,
    `Che${idx} ${eh} 0 1e-8`,
    `Rhe${idx} ${eh} 0 1G`,
    `SsampEn${idx} ${en} ${ehEn} ${clkE} 0 SWCLK`,
    `Chen${idx} ${ehEn} 0 1e-8`,
    `Rhen${idx} ${ehEn} 0 1G`,
    `Bxnew${idx} ${xNew} 0 V = min(${fmt(c.dutyMax)}, max(${fmt(c.dutyMin)}, V(${old}) + ${delta}*V(${ehEn})))`,
    `Sstate${idx} ${xNew} ${state} ${clkB} 0 SWCLK`,
    `Cstate${idx} ${state} 0 1e-8`,
    `Rstate${idx} ${state} 0 1G`,
    `Bd${idx} ${d} 0 V = min(${fmt(c.dutyMax)}, max(${fmt(c.dutyMin)}, ${kpTerm} + V(${xNew})))`,
    `.ic V(${state})=${fmt(c.initialIntegrator)} V(${old})=${fmt(c.initialIntegrator)} V(${eh})=0 V(${ehEn})=0`,
  ];
}

function stageNetlist(spec: ModelSpec, stage: ModelStage) {
  const idx = stage.index, input = inputNode(spec, stage), output = outputNode(spec, stage);
  const s = stageNode(stage), m = stageMidNode(stage), en = node('en', idx);
  const lines = [
    `Ven${idx} ${en} 0 ${enablePwl(stage, spec.simulation.stopTimeS)}`,
  ];
  if (stage.kind === 'buck') {
    lines.push(`Bsw${idx} ${s} 0 V = V(${node('d', idx)})*V(${en})*V(${input})`);
    lines.push(`Bin${idx} ${input} ${s} I = V(${node('d', idx)})*V(${en})*I(Lstage${idx})`);
  } else if (stage.kind === 'ldo') {
    const target = stage.config;
    lines.push(`Bsw${idx} ${s} 0 V = V(${en})*max(0, min(${fmt(target.referenceV)}, V(${input}) - ${fmt(target.dropoutV)}))`);
    lines.push(`Bin${idx} ${input} ${s} I = I(Lstage${idx}) + ${fmt(target.quiescentA)}`);
  } else {
    const sense = node('sws', idx);
    lines.push(`Vsws${idx} ${input} ${sense} 0`);
    lines.push(`Bsw${idx} ${sense} ${output} I = V(${en})*max(0, V(${input}) - V(${output}))/${fmt(stage.seriesR)}`);
    lines.push(`Bq${idx} ${input} 0 I = ${fmt(stage.config.quiescentA)}`);
    return lines;
  }
  lines.push(
    `Lstage${idx} ${s} ${m} ${fmt(stage.seriesL)}`,
    `Rstage${idx} ${m} ${output} ${fmt(stage.seriesR)}`,
  );
  if (stage.kind === 'buck') lines.push(...controllerNetlist(spec, stage));
  return lines;
}

export function generateNetlist(spec: ModelSpec) {
  const lines: string[] = [
    '* Harder POWER closed-loop averaged multirail template (generated; do not edit)',
    '* Fidelity: averaged switch/regulator, no switching ripple, thermal, EMI or vendor IC model.',
    '.option noacct',
    '.options abstol=' + fmt(spec.simulation.absTol) + ' reltol=' + fmt(spec.simulation.relTol) + ' vntol=' + fmt(spec.simulation.absTol),
    `Vsrc src 0 DC ${fmt(spec.source.voltageV)}`,
    `Rsrc src nsrc ${fmt(spec.source.resistanceOhm)}`,
    `Lsrc nsrc vin ${fmt(spec.source.inductanceH)}`,
  ];
  for (const rail of spec.rails) {
    for (const branch of rail.capBranches) {
      const top = railNode(spec, rail.index);
      const prefix = `cap${rail.index}_${branch.index}`;
      let current = top;
      if (branch.eslH > 0) {
        const next = `${prefix}_l`;
        lines.push(`L${prefix} ${current} ${next} ${fmt(branch.eslH)}`);
        current = next;
      }
      if (branch.esrOhm > 0) {
        const next = `${prefix}_r`;
        lines.push(`R${prefix} ${current} ${next} ${fmt(branch.esrOhm)}`);
        current = next;
      }
      const ret = branch.returnRail == null ? '0' : railNode(spec, branch.returnRail);
      lines.push(`C${prefix} ${current} ${ret} ${fmt(branch.capF)}`);
    }
  }
  for (const stage of spec.stages) lines.push(...stageNetlist(spec, stage));
  for (const load of spec.loads) {
    const r = railNode(spec, load.rail);
    lines.push(`Rload${load.index} ${r} l${load.index} ${fmt(load.pathR)}`);
    lines.push(`Vls${load.index} l${load.index} l${load.index}s 0`);
    lines.push(`Iload${load.index} l${load.index}s 0 ${pwl(load)}`);
  }
  const digital = spec.mode === 'digital' ? spec.stages.find((stage): stage is ModelBuckStage => stage.kind === 'buck')?.controller.digital : undefined;
  const tmax = digital
    ? Math.min(spec.simulation.maxStepS, digital.sampleTimeS / 10, digital.sampleApertureS)
    : spec.simulation.maxStepS;
  if (digital) lines.push('.model SWCLK SW(Ron=1 Roff=1G Vt=2.5)');
  lines.push(`.tran ${fmt(spec.simulation.traceStepS)} ${fmt(spec.simulation.stopTimeS)} 0 ${fmt(tmax)} uic`);

  const vectorNames: string[] = [];
  const expressions: string[] = [];
  for (const name of spec.channelNames) {
    expressions.push(channelExpression(spec, name));
    vectorNames.push(name);
  }
  const trace = 'trace.csv';
  lines.push(
    '.control',
    'run',
    'set wr_singlescale',
    'set wr_vecnames',
    `wrdata ${trace} ${expressions.join(' ')}`,
    'quit',
    '.endc',
    '.end',
  );
  return { text: lines.join('\n') + '\n', expressions, tmax };
}

function channelExpression(spec: ModelSpec, name: string) {
  if (name === 'vsrc') return 'v(vin)';
  if (name === 'isrc') return 'i(Lsrc)';
  if (name.startsWith('v') && /^v\d+$/.test(name)) return `v(r${name.slice(1)})`;
  if (name.startsWith('i') && /^i\d+$/.test(name)) {
    const index = Number(name.slice(1));
    const stage = spec.stages.find(item => item.index === index);
    if (stage?.kind === 'load_switch') return `i(Vsws${index})`;
    return `i(Lstage${index})`;
  }
  if (name.startsWith('d') && /^d\d+$/.test(name)) return `v(d${name.slice(1)})`;
  if (name.startsWith('e') && /^e\d+$/.test(name)) {
    const index = Number(name.slice(1));
    return spec.mode === 'digital' ? `v(eh${index})` : `v(e${index})`;
  }
  if (name.startsWith('x') && /^x\d+$/.test(name)) {
    const index = Number(name.slice(1));
    return spec.mode === 'digital' ? `v(state${index})` : `v(ci${index})`;
  }
  if (name.startsWith('vl') && /^vl\d+$/.test(name)) return `v(l${name.slice(2)})`;
  if (name.startsWith('il') && /^il\d+$/.test(name)) return `i(Vls${name.slice(2)})`;
  throw new Error(`未知轨迹通道 ${name}`);
}

export async function runNgspice(spec: ModelSpec, executable: string, artifactsRoot: string, signal: AbortSignal): Promise<NgspiceRun> {
  const id = randomUUID();
  const directory = resolve(artifactsRoot, 'closed-loop', id);
  await mkdir(directory, { recursive: true });
  const tmp = join(directory, 'tmp');
  await mkdir(tmp, { recursive: true });
  const netlistPath = join(directory, 'netlist.cir');
  const tracePath = join(directory, 'trace.csv');
  const logPath = join(directory, 'ngspice.log');
  const generated = generateNetlist(spec);
  await writeFile(netlistPath, generated.text, 'utf8');
  const artifacts: ClosedLoopArtifact[] = [];
  const addFile = async (path: string, name: string) => {
    try { const info = await stat(path); artifacts.push({ name, path, bytes: info.size }); } catch { /* missing artifact is reported by status */ }
  };
  await addFile(netlistPath, 'netlist.cir');
  try { await access(executable); } catch { return { status: 'unsupported', id, version: null, artifacts, tracePath: null, error: `ngspice 可执行文件不存在：${executable}`, directory }; }
  const versionRun = await runProcess(executable, ['-v'], { cwd: directory, env: { ...process.env, TEMP: tmp, TMP: tmp }, timeoutMs: 15_000, signal });
  const versionText = `${versionRun.stdout}\n${versionRun.stderr}`;
  const version = versionText.match(/ngspice-\d+(?:\.\d+)?/i)?.[0] ?? null;
  const result = await runProcess(executable, ['-b', '-o', logPath, netlistPath], {
    cwd: directory, env: { ...process.env, TEMP: tmp, TMP: tmp }, timeoutMs: 120_000, signal,
  });
  let fileLog = '';
  try { fileLog = await readFile(logPath, 'utf8'); } catch { /* ngspice can fail before creating the log */ }
  const log = `${fileLog}\n${result.stdout}\n${result.stderr}`;
  await writeFile(logPath, log, 'utf8').catch(() => {});
  await addFile(logPath, 'ngspice.log');
  await addFile(tracePath, 'trace.csv');
  if (result.aborted) return { status: 'cancelled', id, version, artifacts, tracePath: null, error: 'ngspice cancelled', directory };
  if (result.timedOut) return { status: 'timeout', id, version, artifacts, tracePath: null, error: 'ngspice timed out', directory };
  if (result.code !== 0) return { status: 'failed', id, version, artifacts, tracePath: null, error: `ngspice exit ${result.code}: ${log.slice(-2000)}`, directory };
  try { await access(tracePath); } catch { return { status: 'failed', id, version, artifacts, tracePath: null, error: 'ngspice 未生成轨迹文件', directory }; }
  return { status: 'completed', id, version, artifacts, tracePath, error: null, directory };
}
