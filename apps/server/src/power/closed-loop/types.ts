/**
 * Bounded closed-loop multirail engine templates.
 *
 * Scope: one DC source feeding a single series chain of Buck / LDO / load-switch
 * stages, with loads and decoupling on each rail. This is an averaged model, not
 * a vendor IC model and not a PCB/EMI prediction. Unsupported topology or missing
 * values fail explicitly; no electrical default is filled in.
 */
import type { LoadProfile, OperatingScenario, PowerGraph, SequenceGraph } from '@harderagent/contracts';

export type ClosedLoopEngine = 'ngspice' | 'matlab';
export type ClosedLoopMode = 'analog' | 'digital';
export type ClosedLoopStatus = 'completed' | 'failed' | 'unsupported' | 'cancelled' | 'timeout';

/**
 * Exact digital-control policy shared by every engine. Sample timing is indexed from
 * firstSampleS; each update uses the current error and a current-error accumulator.
 */
export interface DigitalControlConfig {
  sampleTimeS: number;
  firstSampleS: number;
  /** Finite ngspice sampling aperture; a bounded approximation, never "exact". */
  sampleApertureS: number;
  integrator: 'current_error_update_then_output';
  antiWindup: 'clamp';
  computationDelaySamples: 0;
  outputHold: 'zoh';
}

/** Explicit Buck feedback controller. Gains and limits are never inferred. */
export interface BuckControllerConfig {
  stageId: string;
  /** Fixed nominal reference; metrics use this same value. */
  referenceV: number;
  /** Duty error gain, duty/V. */
  kp: number;
  /** Duty integral gain, duty/(V*s). */
  ki: number;
  dutyMin: number;
  dutyMax: number;
  /** Initial integrator value (normally the feed-forward duty). */
  initialIntegrator: number;
  /** Required for digital mode; must be null for analog mode. */
  sampleTimeS: number | null;
  /** Required for digital mode; rejected for analog mode. */
  digital?: DigitalControlConfig;
}

/** Series path/cap parasitics for a switched or regulated stage output. */
export interface StagePathConfig {
  stageId: string;
  /** Explicit path + effective cap ESR contribution, ohm. */
  resistanceOhm: number;
  /** Explicit path + effective cap ESL contribution, henry. */
  inductanceH: number;
}

/** Ideal-target LDO behind an explicit series R/L; internal vendor loop is not modeled. */
export interface LdoConfig {
  stageId: string;
  referenceV: number;
  dropoutV: number;
  quiescentA: number;
  seriesResistanceOhm: number;
  seriesInductanceH: number;
}

/** Resistive load switch; reverse blocking and gate charge are not modeled. */
export interface LoadSwitchConfig {
  stageId: string;
  ronOhm: number;
  quiescentA: number;
}

export interface StageTimingConfig {
  stageId: string;
  /** If omitted, derived from the SequenceGraph stage/enable node. */
  startS?: number;
  /** Enable/soft-start ramp duration; 0 means a step at startS. */
  softStartS: number;
}

export interface LoadPathConfig {
  loadId: string;
  /** Output-path resistance from rail to load node, ohm. */
  resistanceOhm: number;
  /** Explicit finite slew used for operating-state transitions, A/s. */
  transitionSlewAps: number;
}

/** Only constant-current loads are supported; constant-power conversion is never implicit. */
export interface LoadModeConfig {
  loadId: string;
  mode: 'constant_current';
}

export interface MetricWindowConfig {
  railId: string;
  /** Fixed nominal reference for droop/overshoot/ripple; never taken from the run. */
  nominalV: number;
  analysisStartS: number;
  steadyStartS: number;
  steadyEndS: number;
  recoveryBandV: number;
  recoveryHoldS: number;
  recoveryMaxS: number;
}

export interface SimulationConfig {
  traceStepS: number;
  maxStepS: number;
  relTol: number;
  absTol: number;
  /** Base-load ramp from zero at t=0; explicit to avoid a hidden startup step. */
  loadStartupRampS: number;
}

/** Fully explicit template configuration. All electrical values are required. */
export interface ClosedLoopTemplateConfig {
  template: 'average-multirail-v1';
  source: {
    voltageV: number;
    resistanceOhm: number;
    inductanceH: number;
  };
  stagePaths: StagePathConfig[];
  buckControllers: BuckControllerConfig[];
  ldos: LdoConfig[];
  loadSwitches: LoadSwitchConfig[];
  stageTiming: StageTimingConfig[];
  loadPaths: LoadPathConfig[];
  loadModes: LoadModeConfig[];
  metrics: MetricWindowConfig[];
  simulation: SimulationConfig;
  initial: { mode: 'zero' };
}

export interface ClosedLoopRequest {
  graph: PowerGraph;
  sequence: SequenceGraph;
  profiles: LoadProfile[];
  scenario: OperatingScenario;
  engine: ClosedLoopEngine;
  mode: ClosedLoopMode;
  template: ClosedLoopTemplateConfig;
  artifactsRoot: string;
  signal: AbortSignal;
  /** Explicit executable paths; no machine-specific fallback is invented. */
  enginePaths?: { ngspice?: string; matlab?: string };
}

export interface SourceMetrics {
  railId: string;
  nominalV: number;
  minV: number;
  maxV: number;
  steadyMeanV: number;
  peakCurrentA: number;
  startupPeakCurrentA: number;
}

export interface RailMetrics {
  railId: string;
  nominalV: number;
  minV: number;
  maxV: number;
  steadyMeanV: number;
  /** Peak-to-peak of the averaged model residual; NOT switching ripple. */
  steadyAveragedResidualPpV: number;
  startupMaxV: number;
}

export interface LoadMetrics {
  loadId: string;
  railId: string;
  nominalV: number;
  minV: number;
  maxV: number;
  /** Peak-to-peak of the averaged model residual; NOT switching ripple. */
  steadyAveragedResidualPpV: number;
  /** Positive droop below nominal in the defined transient windows. */
  droopV: number | null;
  /** Positive overshoot above nominal in the defined transient windows. */
  overshootV: number | null;
  /** Worst recovery time after a pulse; null if never recovered. */
  recoveryMs: number | null;
  recoveryVerified: boolean;
}

export interface StageMetrics {
  stageId: string;
  kind: 'buck' | 'ldo' | 'load_switch';
  /** Averaged-model current; does NOT include switching ripple. */
  averagedInductorPeakA: number | null;
  /** Averaged-model RMS; does NOT include switching ripple. */
  averagedInductorRmsA: number | null;
  /** Reported only for Buck; not a saturation acceptance from the averaged run. */
  saturationA: number | null;
}

export interface ClosedLoopMetrics {
  source: SourceMetrics;
  rails: RailMetrics[];
  loads: LoadMetrics[];
  stages: StageMetrics[];
  coverage: {
    requestedStartS: number;
    requestedEndS: number;
    traceStartS: number;
    traceEndS: number;
    /** True only if the trace starts at the requested 0 s startup boundary. */
    startupCoverageComplete: boolean;
  };
}

export interface ClosedLoopArtifact {
  name: string;
  path: string;
  bytes: number;
}

export interface ClosedLoopResult {
  id: string;
  engine: ClosedLoopEngine;
  mode: ClosedLoopMode;
  status: ClosedLoopStatus;
  fidelity: string;
  version: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  artifacts: ClosedLoopArtifact[];
  tracePath: string | null;
  channels: Record<string, string>;
  metrics: ClosedLoopMetrics | null;
  assumptions: string[];
  warnings: string[];
  /** Bounded subset actually modeled; never a whole-board claim. */
  scope: 'single_series_chain_average' | 'single_source_dag_average';
  topology: {
    sourceRailId: string;
    railIds: string[];
    stageIds: string[];
    branchCount: number;
  };
  control: {
    mode: ClosedLoopMode;
    sampleTimeS: number | null;
    firstSampleS: number | null;
    integrator: string;
    antiWindup: string;
    computationDelaySamples: number;
    outputHold: string;
    controllerChannels: string[];
    /** Explicitly false when ngspice uses finite aperture approximation. */
    exactDiscrete: boolean;
  } | null;
  inputHashes: { graph: string; sequence: string; profiles: string; scenario: string; template: string; model: string };
  unsupportedReason: string | null;
  error: string | null;
}
