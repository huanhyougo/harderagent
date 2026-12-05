import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareClosedLoopResults, validateClosedLoopLimits, analyticalHardFailures } from '../apps/server/src/power/service.ts';
import type { ClosedLoopResult } from '../apps/server/src/power/closed-loop/types.ts';
import type { ClosedLoopLimits, PowerGraph } from '@harderagent/contracts';

const RAIL = 'rail:test';
const limits: ClosedLoopLimits = {
  source: { minVoltageV: 10, maxStartupCurrentA: 5, maxSteadyCurrentA: 5 },
  rails: [{ railId: RAIL, droopMaxV: 0.1, overshootMaxV: 0.1, recoveryMaxMs: 2, minVoltageV: 3.0 }],
};
function result(overrides: { recovery?: number | null; verified?: boolean; loadMinV?: number; railMinV?: number; startup?: boolean; engine?: 'ngspice' | 'matlab'; sequence?: string; loadIds?: string[] } = {}): ClosedLoopResult {
  const coverage = { requestedStartS: 0, requestedEndS: 0.02, traceStartS: 0, traceEndS: 0.02, startupCoverageComplete: overrides.startup ?? true };
  return {
    id: 'run', engine: overrides.engine ?? 'ngspice', mode: 'analog', status: 'completed', fidelity: 'f', version: 'v1',
    startedAt: '2026-12-05T00:00:00.000Z', finishedAt: '2026-12-05T00:00:01.000Z', durationMs: 1000,
    artifacts: [], tracePath: null, channels: {},
    metrics: {
      source: { railId: 'src', nominalV: 12, minV: 11, maxV: 12, steadyMeanV: 12, peakCurrentA: 2, startupPeakCurrentA: 2 },
      rails: [{ railId: RAIL, nominalV: 3.3, minV: overrides.railMinV ?? 3.2, maxV: 3.4, steadyMeanV: 3.3, steadyAveragedResidualPpV: 0.01, startupMaxV: 3.4 }],
      loads: [{ loadId: 'load-a', railId: RAIL, nominalV: 3.3, minV: overrides.loadMinV ?? 3.2, maxV: 3.4, steadyAveragedResidualPpV: 0.01, droopV: 0.1, overshootV: 0.1, recoveryMs: overrides.recovery === undefined ? 1 : overrides.recovery, recoveryVerified: overrides.verified ?? true }],
      stages: [{ stageId: 'stage:U1', kind: 'buck', averagedInductorPeakA: 1.2, averagedInductorRmsA: 1, saturationA: 5 }],
      coverage,
    },
    assumptions: [], warnings: [], scope: 'single_source_dag_average',
    topology: { sourceRailId: 'src', railIds: [RAIL], stageIds: ['stage:U1'], branchCount: 1 },
    control: null,
    inputHashes: { graph: 'g', sequence: overrides.sequence ?? 's', profiles: 'p', scenario: 'sc', template: 't', model: 'm' },
    unsupportedReason: null, error: null,
  } as any;
}

test('closed-loop comparison fails no-recovery and missing/incorrect thresholds, includes load minV and all coverage', () => {
  const base = result();
  const noRecovery = result({ recovery: null, verified: true });
  const c1 = compareClosedLoopResults(base, noRecovery, limits);
  assert.equal(c1.averagedTransientPass, false);
  assert.ok(c1.hardLimitViolations.some(item => item.includes('未恢复')), JSON.stringify(c1));

  const unverifiedRecovery = result({ recovery: null, verified: false });
  const c2 = compareClosedLoopResults(base, unverifiedRecovery, limits);
  assert.equal(c2.averagedTransientPass, false);
  assert.ok(c2.coverageNotes.some(item => item.includes('recovery')), JSON.stringify(c2));

  const lowLoad = result({ loadMinV: 2.9 });
  const c3 = compareClosedLoopResults(base, lowLoad, limits);
  assert.ok(c3.hardLimitViolations.some(item => item.includes('负载 load-a 最低')), JSON.stringify(c3));
  assert.ok(Object.keys(c3.absolute).some(key => key.includes('load:load-a.minV')));

  const badStartup = result({ startup: false });
  const c4 = compareClosedLoopResults(base, badStartup, limits);
  assert.equal(c4.averagedTransientPass, false);
  assert.ok(c4.coverageNotes.some(item => item.includes('启动边界')));

  const engineMismatch = result({ engine: 'matlab' });
  const c5 = compareClosedLoopResults(base, engineMismatch, limits);
  assert.ok(c5.hardLimitViolations.some(item => item.includes('engine')), JSON.stringify(c5));

  const sequenceMismatch = result({ sequence: 'other' });
  const c6 = compareClosedLoopResults(base, sequenceMismatch, limits);
  assert.ok(c6.hardLimitViolations.some(item => item.includes('sequence')), JSON.stringify(c6));

  const noThresholds = validateClosedLoopLimits({ rails: [{ id: RAIL }] } as PowerGraph, { source: { minVoltageV: null, maxStartupCurrentA: null, maxSteadyCurrentA: null }, rails: [] });
  assert.ok(noThresholds.length > 0);
  const duplicate = validateClosedLoopLimits({ rails: [{ id: RAIL }] } as PowerGraph, { source: limits.source, rails: [limits.rails[0], { ...limits.rails[0] }] });
  assert.ok(duplicate.some(item => item.includes('重复')));
  const unknown = validateClosedLoopLimits({ rails: [{ id: RAIL }] } as PowerGraph, { source: limits.source, rails: [{ ...limits.rails[0], railId: 'missing' }] });
  assert.ok(unknown.some(item => item.includes('不存在')));

  const baseEmpty = result(); const candEmpty = result();
  const extraRail = { railId: 'rail:empty-branch', nominalV: 12, minV: 11.9, maxV: 12.1, steadyMeanV: 12, steadyAveragedResidualPpV: 0.01, startupMaxV: 12.1 };
  baseEmpty.metrics!.rails.push(extraRail as any); candEmpty.metrics!.rails.push(extraRail as any);
  const cEmpty = compareClosedLoopResults(baseEmpty, candEmpty, limits);
  assert.equal(cEmpty.averagedTransientPass, false);
  assert.ok(cEmpty.coverageNotes.some(item => item.includes('empty-branch')), JSON.stringify(cEmpty));

  const analytical = analyticalHardFailures({ domains: {
    power: { status: 'pass', summary: '' }, regulators: { status: 'pass', summary: '' }, inductors: { status: 'pass', summary: '' },
    capacitors: { status: 'fail', summary: '额定电压不足' }, waveform: { status: 'pass', summary: '' }, sequence: { status: 'pass', summary: '' },
    loop: { status: 'unknown', summary: '' }, thermal: { status: 'fail', summary: '条件结温超限' }, startup: { status: 'pass', summary: '' },
  }, waveformMetrics: [] } as any);
  assert.ok(analytical.some(item => item.includes('capacitors')), JSON.stringify(analytical));
  assert.ok(analytical.some(item => item.includes('thermal')), JSON.stringify(analytical));
});
