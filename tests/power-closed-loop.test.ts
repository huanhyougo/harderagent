import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { PowerGraph } from '@harderagent/contracts';
import { CLOSED_LOOP_CAPABILITIES, runClosedLoop } from '../apps/server/src/power/closed-loop/index.ts';
import { buildModel, UnsupportedInput, waveValueAt } from '../apps/server/src/power/closed-loop/model.ts';
import { generateNetlist } from '../apps/server/src/power/closed-loop/ngspice.ts';
import { readTrace, recoveryMs, sampleAt, windowStats } from '../apps/server/src/power/closed-loop/trace.ts';
import { makeBranchFixture, makeClosedLoopFixture, requestFor, withOneCapacitorChanged } from './power-closed-loop-fixtures.ts';

const artifactsRoot = join(process.cwd(), '.harder-validation', 'closed-loop', 'test-artifacts');
const ngspicePath = process.env.NGSPICE_PATH ?? join(process.cwd(), '.harder-validation', 'engine-environment', 'ngspice', 'ngspice-47_64', 'Spice64', 'bin', 'ngspice_con.exe');

function cloneTemplate<T>(value: T): T { return structuredClone(value); }

test('bounded template rejects unsupported topology/load/controller cases', async () => {
  const fixture = makeClosedLoopFixture('analog');
  const request = requestFor(fixture, 'ngspice', artifactsRoot);
  assert.doesNotThrow(() => buildModel(request));

  const switchPath = cloneTemplate(fixture.template);
  const u3 = fixture.graph.stages.find(stage => stage.refdes === 'U3')!;
  switchPath.stagePaths.find(item => item.stageId === u3.id)!.inductanceH = 1e-9;
  assert.throws(() => buildModel({ ...request, template: switchPath }), UnsupportedInput);

  const powerLoad = structuredClone(fixture.graph);
  const r2 = powerLoad.loads.find(load => load.name === 'LOAD-MCU')!;
  r2.currentA = null;
  r2.powerW = 0.33;
  assert.throws(() => buildModel({ ...request, graph: powerLoad }), UnsupportedInput);

  const digital = makeClosedLoopFixture('digital');
  const digitalRequest = requestFor(digital, 'ngspice', artifactsRoot);
  digital.template.buckControllers[0].ki = 0;
  assert.throws(() => buildModel({ ...digitalRequest, template: digital.template }), UnsupportedInput);

  const unknownGraph = structuredClone(fixture.graph);
  const u1 = unknownGraph.stages.find(stage => stage.refdes === 'U1')!;
  unknownGraph.unknowns.push({ id: 'unknown:test', nodeId: u1.id, field: 'testField', reason: 'synthetic blocking unknown', blocking: true, source: 'import' });
  assert.throws(() => buildModel({ ...request, graph: unknownGraph }), UnsupportedInput);

  const unknownPartGraph = structuredClone(fixture.graph);
  const donor = unknownPartGraph.parts.find(part => part.refdes === 'R2')!;
  const u99 = structuredClone(donor);
  u99.id = 'part:U99';
  u99.refdes = 'U99';
  u99.name = 'unmodeled unknown on VOUT_5';
  u99.kind = 'unknown';
  u99.pins[0] = { ...u99.pins[0], net: 'VOUT_5' };
  unknownPartGraph.parts.push(u99);
  assert.throws(() => buildModel({ ...request, graph: unknownPartGraph }), UnsupportedInput);

  const multiSource = structuredClone(fixture.graph);
  const source = multiSource.stages.find(stage => stage.kind === 'external_input')!;
  multiSource.stages.push({ ...structuredClone(source), id: 'stage:J2', partId: 'part:J2', refdes: 'J2' });
  assert.throws(() => buildModel({ ...request, graph: multiSource }), UnsupportedInput);

  const cycle = structuredClone(fixture.graph);
  const cycleStage = cycle.stages.find(stage => stage.refdes === 'U3')!;
  cycle.stages.push({ ...structuredClone(cycleStage), id: 'stage:U99', partId: 'part:U99', refdes: 'U99', inputRailId: cycleStage.outputRailId, outputRailId: cycleStage.inputRailId });
  assert.throws(() => buildModel({ ...request, graph: cycle }), UnsupportedInput);

  const digitalSpec = buildModel(requestFor(makeClosedLoopFixture('digital'), 'ngspice', artifactsRoot));
  const digitalNetlist = generateNetlist(digitalSpec).text;
  assert.match(digitalNetlist, /Vclka0/);
  assert.match(digitalNetlist, /Vclkb0/);
  assert.doesNotMatch(digitalNetlist, /^Sx0 /m);
});

test('capacitor parasitics are shunt branches, not converter series R/L', () => {
  const fixture = makeClosedLoopFixture('analog');
  const request = requestFor(fixture, 'ngspice', artifactsRoot);
  const spec = buildModel(request);
  const sourceCap = spec.rails[0].capBranches[0];
  assert.ok(sourceCap);
  assert.ok(sourceCap.capF > 0);
  assert.ok(sourceCap.esrOhm > 0);
  assert.ok(sourceCap.eslH > 0);
  const u1 = spec.stages.find(stage => stage.kind === 'buck')!;
  const inductor = fixture.graph.parts.find(part => part.id === fixture.graph.stages.find(stage => stage.refdes === 'U1')!.inductorPartId)!;
  assert.equal(u1.seriesR, 0.02 + (inductor.model.dcrOhm ?? 0));
  assert.ok(Math.abs(u1.seriesL - ((inductor.model.inductanceH ?? 0) + 0)) < 1e-18);
  const netlist = generateNetlist(spec).text;
  assert.match(netlist, /Lcap0_0 vin cap0_0_l 1\.000000000000e-9/);
  assert.match(netlist, /Rcap0_0 cap0_0_l cap0_0_r 1\.000000000000e-2/);
  assert.match(netlist, /Ccap0_0 cap0_0_r 0 /);
  assert.doesNotMatch(netlist, /Crail/);
});

test('trace parser rejects malformed/nonfinite rows and only collapses exact duplicate times', async () => {
  const dir = join(artifactsRoot, 'trace-parser');
  await mkdir(dir, { recursive: true });
  const good = join(dir, 'good.csv');
  await writeFile(good, 'time v1\n0 0\n0.1 1\n0.1 2\n0.2 3\n', 'utf8');
  const parsed = await readTrace(good, ['v1']);
  assert.deepEqual(parsed.time, [0, 0.1, 0.2]);
  assert.equal(parsed.channels.v1[1], 2);
  const bad = join(dir, 'bad.csv');
  await writeFile(bad, 'time v1\n0 0\n0.1 nope\n0.2 3\n', 'utf8');
  await assert.rejects(readTrace(bad, ['v1']));
  const wrong = join(dir, 'wrong.csv');
  await writeFile(wrong, 'time v1\n0 0 9\n0.1 1 9\n0.2 2 9\n', 'utf8');
  await assert.rejects(readTrace(wrong, ['v1']));
  const nonfinite = join(dir, 'nonfinite.csv');
  await writeFile(nonfinite, 'time v1\n0 0\n0.1 NaN\n0.2 2\n', 'utf8');
  await assert.rejects(readTrace(nonfinite, ['v1']));
});

test('window statistics use exact linear time integration and reject incomplete windows', () => {
  const coarse = { time: [0, 0.1, 0.2], channels: { v: [0, 1, 2] } };
  const fine = { time: [0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.1, 0.11, 0.12, 0.13, 0.14, 0.15, 0.16, 0.17, 0.18, 0.19, 0.2], channels: { v: [] as number[] } };
  fine.channels.v = fine.time.map(t => t * 10);
  const a = windowStats(coarse, 'v', 0, 0.2);
  const b = windowStats(fine, 'v', 0, 0.2);
  assert.ok(Math.abs(a.mean - 1) < 1e-12);
  assert.ok(Math.abs(a.rms - Math.sqrt(4 / 3)) < 1e-12);
  assert.ok(Math.abs(a.mean - b.mean) < 1e-12);
  assert.ok(Math.abs(a.rms - b.rms) < 1e-12);
  assert.throws(() => windowStats(coarse, 'v', -0.01, 0.1));
  assert.throws(() => windowStats(coarse, 'v', 0.2, 0.2));
});

test('recovery requires full hold coverage inside the deadline and trace', () => {
  const times = Array.from({ length: 101 }, (_, i) => i / 100);
  const make = (valueAt: (t: number) => number, end = 1) => ({
    time: times.filter(t => t <= end), channels: { v: times.filter(t => t <= end).map(valueAt) },
  });
  const recovers = make(t => t >= 0.2 ? 1 : 0);
  const first = recoveryMs(recovers, 'v', 1, 0.1, 0.05, 0.1, 0.5);
  assert.ok(first != null && first > 99 && first < 100.1);
  assert.equal(recoveryMs(make(() => 0), 'v', 1, 0.1, 0.05, 0.1, 0.5), null);
  assert.equal(recoveryMs(make(t => t >= 0.7 ? 1 : 0), 'v', 1, 0.1, 0.05, 0.1, 0.5), null);
  assert.equal(recoveryMs(make(t => t >= 0.45 ? 1 : 0, 0.5), 'v', 1, 0.1, 0.05, 0.1, 0.5), null);
  const boundary = make(t => t >= 0.4 ? 1 : 0, 0.5);
  const boundaryMs = recoveryMs(boundary, 'v', 1, 0.1, 0.05, 0.1, 0.5);
  assert.ok(boundaryMs != null && boundaryMs > 299 && boundaryMs < 300.1);
});

test('digital ngspice sampled PI advances once per sample within bounded aperture error and exits saturation', { timeout: 120_000 }, async () => {
  if (!existsSync(ngspicePath)) return;
  const dir = join(artifactsRoot, 'digital-recurrence');
  await mkdir(dir, { recursive: true });
  const fixture = makeClosedLoopFixture('digital');
  const spec = buildModel(requestFor(fixture, 'ngspice', dir));
  spec.simulation.stopTimeS = 0.0002;
  spec.simulation.traceStepS = 1e-7;
  spec.simulation.maxStepS = 1e-8;
  const buck = spec.stages.find(stage => stage.kind === 'buck')!;
  if (buck.kind !== 'buck') throw new Error('missing buck');
  buck.startS = 0; buck.softStartS = 0;
  const controller = buck.controller;
  const digital = controller.digital!;
  const run = async (errorSource: string, name: string) => {
    const errorLine = errorSource.startsWith('PWL(') ? `Ve0 e0 0 ${errorSource}` : `Be0 e0 0 V = ${errorSource}`;
    const text = generateNetlist(spec).text
      .replace(/^Be0 .*$/m, errorLine)
      .replace('wrdata trace.csv', `wrdata ${name}.csv`);
    const netlist = join(dir, `${name}.cir`);
    await writeFile(netlist, text, 'utf8');
    execFileSync(ngspicePath, ['-b', '-o', `${name}.log`, netlist], {
      cwd: dir, env: { ...process.env, TEMP: dir, TMP: dir }, windowsHide: true, timeout: 60_000,
    });
    return readTrace(join(dir, `${name}.csv`), spec.channelNames);
  };
  const times = [5e-6, 25e-6, 45e-6, 65e-6];
  for (const [error, name] of [[0.1, 'positive'], [-0.1, 'negative']] as const) {
    const trace = await run(String(error), name);
    const expected = times.map(time => {
      const samples = Math.round((time - digital.firstSampleS) / digital.sampleTimeS);
      return controller.initialIntegrator + samples * controller.ki * digital.sampleTimeS * error;
    });
    const actual = times.map(time => sampleAt(trace, 'x0', time));
    const maxError = Math.max(...actual.map((value, index) => Math.abs(value - expected[index])));
    assert.ok(maxError < 5e-5, `${name} recurrence max error ${maxError}`);
    for (let index = 0; index < times.length; index++) {
      const duty = sampleAt(trace, 'd0', times[index]);
      assert.ok(Math.abs(duty - Math.min(controller.dutyMax, Math.max(controller.dutyMin, controller.kp * error + actual[index]))) < 1e-5);
    }
  }
  const saturated = await run('PWL(0 5000 0.0001 5000 0.000100001 -5000 0.0002 -5000)', 'saturation');
  assert.ok(sampleAt(saturated, 'x0', 9e-5) >= controller.dutyMax - 1e-4, 'positive saturation must reach dutyMax');
  assert.ok(sampleAt(saturated, 'x0', 1.8e-4) < controller.dutyMax - 1e-3, 'negative error must exit saturation');
});

test('actual ngspice analog closed-loop, baseline/candidate, and cap-ESR counterexample', { timeout: 240_000 }, async (t) => {
  if (!existsSync(ngspicePath)) { t.skip(`ngspice portable executable not found: ${ngspicePath}`); return; }
  await mkdir(artifactsRoot, { recursive: true });
  const fixture = makeClosedLoopFixture('analog');
  const request = requestFor(fixture, 'ngspice', artifactsRoot);
  const baseline = await runClosedLoop(request);
  assert.equal(baseline.status, 'completed', baseline.error ?? baseline.unsupportedReason ?? 'no reason');
  assert.ok(baseline.tracePath);
  assert.ok(baseline.metrics);
  assert.deepEqual(Object.keys(baseline.channels), ['vsrc', 'isrc', 'v1', 'v2', 'v3', 'i0', 'i1', 'i2', 'e0', 'x0', 'd0', 'vl0', 'vl1', 'vl2', 'il0', 'il1', 'il2']);
  assert.ok(baseline.metrics.coverage.traceEndS >= 0.02 - 1e-9);
  assert.ok(baseline.metrics.coverage.startupCoverageComplete === false, 'ngspice starts after t=0; coverage must be reported, not hidden');
  assert.ok(baseline.warnings.some(item => item.includes('ioutMaxA')));
  const r3 = baseline.metrics.loads.find(item => item.loadId === 'load:R3');
  assert.ok(r3);
  assert.ok((r3.droopV ?? 0) > 0);
  assert.equal(r3.recoveryVerified, true);
  const sourceExpected = windowStats(await readTrace(baseline.tracePath, buildModel(request).channelNames), 'vsrc', 0.008, 0.011);
  assert.ok(Math.abs((baseline.metrics.source.steadyMeanV ?? NaN) - sourceExpected.mean) < 1e-9);
  assert.ok(Object.values(baseline.inputHashes).every(hash => /^[a-f0-9]{64}$/.test(hash)));
  const u2 = baseline.metrics.stages.find(item => item.stageId === fixture.graph.stages.find(stage => stage.refdes === 'U2')!.id);
  assert.ok(u2);
  assert.equal(u2.saturationA, null);
  assert.equal(u2.averagedInductorPeakA, null);
  assert.ok(baseline.artifacts.some(item => item.name === 'hashes.json'));
  assert.ok(baseline.artifacts.some(item => item.name === 'input.json'));

  const candidateGraph = withOneCapacitorChanged(fixture.graph, 'C4', 22e-6);
  const candidate = await runClosedLoop({ ...request, graph: candidateGraph });
  assert.equal(candidate.status, 'completed', candidate.error ?? 'candidate failed');
  const candidateR3 = candidate.metrics?.loads.find(item => item.loadId === 'load:R3');
  assert.ok(candidateR3?.droopV != null && r3.droopV != null);
  assert.ok(candidateR3.droopV < r3.droopV - 0.005, `expected measured droop improvement; base=${r3.droopV}, candidate=${candidateR3.droopV}`);
  assert.ok((candidateR3.overshootV ?? Infinity) < (r3.overshootV ?? Infinity));

  const highEsrGraph = structuredClone(fixture.graph);
  highEsrGraph.decoupling.find(cap => cap.refdes === 'C4')!.esrOhm = 0.5;
  const highEsr = await runClosedLoop({ ...request, graph: highEsrGraph });
  assert.equal(highEsr.status, 'completed', highEsr.error ?? 'high ESR failed');
  const highR3 = highEsr.metrics?.loads.find(item => item.loadId === 'load:R3');
  const highRail = highEsr.metrics?.rails.find(item => item.railId.includes('VOUT_3V3_SW'));
  const baseRail = baseline.metrics.rails.find(item => item.railId.includes('VOUT_3V3_SW'));
  assert.ok(highR3 && highRail && baseRail);
  assert.ok(Math.abs(highRail.steadyMeanV - baseRail.steadyMeanV) < 1e-5, 'capacitor ESR must not add DC drop');
  assert.ok(Math.abs((highR3.droopV ?? 0) - (r3.droopV ?? 0)) > 0.001, 'finite-edge response must change with ESR');

  await mkdir(join(artifactsRoot, 'comparison'), { recursive: true });
  const artifactHashes = async (result: typeof baseline) => Object.fromEntries(await Promise.all(result.artifacts.map(async artifact => [
    artifact.name,
    { path: artifact.path, bytes: artifact.bytes, sha256: createHash('sha256').update(await readFile(artifact.path)).digest('hex') },
  ])));
  await writeFile(join(artifactsRoot, 'comparison', 'baseline-candidate.json'), JSON.stringify({
    ngspice: baseline.version,
    ngspicePath,
    baseline: { r3DroopV: r3.droopV, r3OvershootV: r3.overshootV, r3RecoveryMs: r3.recoveryMs, source: baseline.metrics.source, rail: baseRail },
    candidate: { r3DroopV: candidateR3.droopV, r3OvershootV: candidateR3.overshootV, r3RecoveryMs: candidateR3.recoveryMs, source: candidate.metrics?.source, rail: candidate.metrics?.rails.find(item => item.railId.includes('VOUT_3V3_SW')) },
    highEsr: { r3DroopV: highR3.droopV, rail: highRail },
    hashes: { baseline: baseline.inputHashes, candidate: candidate.inputHashes, highEsr: highEsr.inputHashes },
    artifactHashes: { baseline: await artifactHashes(baseline), candidate: await artifactHashes(candidate), highEsr: await artifactHashes(highEsr) },
  }, null, 2), 'utf8');
});

test('branch DAG couples child stage currents at the parent and keeps parallel cap branches independent', { timeout: 240_000 }, async (t) => {
  if (!existsSync(ngspicePath)) { t.skip(`ngspice portable executable not found: ${ngspicePath}`); return; }
  const fixture = makeBranchFixture('analog');
  const request = requestFor(fixture, 'ngspice', artifactsRoot);
  const spec = buildModel(request);
  assert.equal(spec.topology.stageIds.length, 4);
  assert.ok(spec.topology.railIds.some(id => id.includes('VOUT_1V8')));
  const five = spec.rails.find(rail => rail.id.includes('VOUT_5'))!;
  assert.equal(five.capBranches.length, 2, 'VOUT_5 must retain two distinct shunt branches');
  assert.notEqual(five.capBranches[0].esrOhm, five.capBranches[1].esrOhm);
  const netlist = generateNetlist(spec).text;
  assert.equal((netlist.match(new RegExp(`Lcap${five.index}_`, 'g')) ?? []).length, 2);
  const loadR3 = spec.loads.find(item => item.id === 'load:R3')!;
  const loadR5 = spec.loads.find(item => item.id === fixture.branchLoadId)!;
  assert.ok(Math.abs(waveValueAt(loadR3, 0.0132) - 0.7) < 1e-9);
  assert.ok(waveValueAt(loadR5, 0.0132) > 0.15);
  assert.ok(waveValueAt(loadR3, 0.0137) + waveValueAt(loadR5, 0.0137) > Math.max(waveValueAt(loadR3, 0.0137), waveValueAt(loadR5, 0.0137)) + 0.2);

  const baseline = await runClosedLoop(request);
  assert.equal(baseline.status, 'completed', baseline.error ?? baseline.unsupportedReason ?? 'branch run failed');
  const r3 = baseline.metrics?.loads.find(item => item.loadId === 'load:R3');
  const r5 = baseline.metrics?.loads.find(item => item.loadId === fixture.branchLoadId);
  assert.ok(r3?.droopV != null);
  assert.ok(r5);
  assert.ok(baseline.metrics?.rails.some(item => item.railId.includes('VOUT_1V8')));

  const candidate = await runClosedLoop({ ...request, graph: withOneCapacitorChanged(fixture.graph, 'C4', 22e-6) });
  assert.equal(candidate.status, 'completed', candidate.error ?? 'branch candidate failed');
  const candidateR3 = candidate.metrics?.loads.find(item => item.loadId === 'load:R3');
  assert.ok(candidateR3?.droopV != null);
  assert.ok(candidateR3.droopV < r3.droopV - 0.002, `branch droop: ${r3.droopV} -> ${candidateR3.droopV}`);
});

test('unsupported combinations and support matrix are explicit', async () => {
  const fixture = makeClosedLoopFixture('analog');
  const digital = makeClosedLoopFixture('digital');
  const root = join(artifactsRoot, 'unsupported');
  const ngDigital = await runClosedLoop(requestFor(digital, 'ngspice', root));
  assert.equal(ngDigital.status, 'completed', ngDigital.error ?? ngDigital.unsupportedReason ?? 'digital run failed');
  assert.equal(ngDigital.control?.exactDiscrete, false);
  assert.ok(ngDigital.control?.controllerChannels.includes('e0'));
  assert.ok(ngDigital.control?.controllerChannels.includes('x0'));
  assert.ok(ngDigital.control?.controllerChannels.includes('d0'));
  const matlabAnalog = await runClosedLoop(requestFor(fixture, 'matlab', root));
  assert.equal(matlabAnalog.status, 'unsupported');
  const matlabDigital = await runClosedLoop(requestFor(digital, 'matlab', root));
  assert.equal(matlabDigital.status, 'unsupported');
  const supported = CLOSED_LOOP_CAPABILITIES.filter(item => item.status === 'supported' || item.status === 'supported_approximate');
  assert.deepEqual(supported.map(item => `${item.engine}:${item.mode}`), ['ngspice:analog', 'ngspice:digital']);
});
