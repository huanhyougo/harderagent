function build_native_closed_loop()
% Builds and runs the native Simulink/Simscape branching DAG model for Harder Power.
% Supports both continuous ('analog') and exact-discrete zero-delay ZOH PI ('digital').
outdir = pwd;
S = jsondecode(fileread(fullfile(outdir, 'model_spec.json')));
rails = asArray(S.rails);
stages = asArray(S.stages);
loads = asArray(S.loads);
isDigital = isfield(S, 'mode') && strcmp(S.mode, 'digital');

libs = {'fl_lib', 'nesl_utility', 'simulink'};
for k = 1:numel(libs)
  load_system(libs{k});
end

mdl = 'harder_closed_loop_native';
if bdIsLoaded(mdl)
  close_system(mdl, 0);
end
new_system(mdl);

% Deterministic block placement counter scoped per build invocation.
layout = struct('index', 0);
function p = nextPos()
  layout.index = layout.index + 1;
  col = mod(layout.index - 1, 14);
  row = floor((layout.index - 1) / 14);
  p = [24 + col * 115, 24 + row * 75, 96 + col * 115, 58 + row * 75];
end
function b = makeBlock(name, lib)
  b = [mdl '/' name];
  add_block(lib, b);
  set_param(b, 'Position', nextPos());
end

ref = makeBlock('ElectricalReference', 'fl_lib/Electrical/Electrical Elements/Electrical Reference');
ground = port(ref, 'LConn', 1);
solver = makeBlock('SolverConfig', sprintf('nesl_utility/Solver\nConfiguration'));
add_line(mdl, port(solver, 'RConn', 1), ground, 'autorouting', 'on');

% Compute exact local solver sample time dividing all discrete controller and trace clocks.
discretePeriods = [double(S.traceStepS)];
for i = 1:numel(stages)
  st = stages{i};
  if strcmp(st.kind, 'buck') && isDigital
    cTs = double(st.controller.digital.sampleTimeS);
    ct0 = double(st.controller.digital.firstSampleS);
    discretePeriods(end + 1) = cTs; %#ok<AGROW>
    discretePeriods(end + 1) = cTs / 2; %#ok<AGROW>
    if ct0 > 0
      discretePeriods(end + 1) = ct0; %#ok<AGROW>
    end
  end
end
localTs = chooseLocalStep(discretePeriods, 1e-7);

nR = numel(rails);
railAnchor = cell(1, nR);
railPsVolt = cell(1, nR);
railVolt = cell(1, nR);
for i = 1:nR
  vs = makeBlock(sprintf('Vrail%d', i), 'fl_lib/Electrical/Electrical Sensors/Voltage Sensor');
  railAnchor{i} = port(vs, 'LConn', 1);
  add_line(mdl, port(vs, 'RConn', 2), ground, 'autorouting', 'on');
  railPsVolt{i} = port(vs, 'RConn', 1);
  ps = makeBlock(sprintf('VrailPS%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
  set_param(ps, 'Unit', 'V');
  add_line(mdl, railPsVolt{i}, port(ps, 'LConn', 1), 'autorouting', 'on');
  railVolt{i} = port(ps, 'Outport', 1);
  % Match SPICE gmin (1e-12 S -> 1e12 Ohm) so turned-off branches never isolate nodes.
  rgmin = makeBlock(sprintf('Rgmin%d', i), 'fl_lib/Electrical/Electrical Elements/Resistor');
  set_param(rgmin, 'R', '1e12');
  add_line(mdl, railAnchor{i}, port(rgmin, 'LConn', 1), 'autorouting', 'on');
  add_line(mdl, port(rgmin, 'RConn', 1), ground, 'autorouting', 'on');
end

sourceIndex = find(cellfun(@(r) logical(r.isSource), rails), 1);
vdc = makeBlock('Vdc', 'fl_lib/Electrical/Electrical Sources/DC Voltage Source');
set_param(vdc, 'v0', n2s(S.source.voltageV));
isrc = makeBlock('Isource', 'fl_lib/Electrical/Electrical Sensors/Current Sensor');
rsrc = makeBlock('Rsource', 'fl_lib/Electrical/Electrical Elements/Resistor');
set_param(rsrc, 'R', n2s(S.source.resistanceOhm));
lsrc = makeBlock('Lsource', 'fl_lib/Electrical/Electrical Elements/Inductor');
set_param(lsrc, 'l', n2s(S.source.inductanceH), 'r', '0', 'g', '0');
add_line(mdl, port(vdc, 'LConn', 1), port(isrc, 'LConn', 1), 'autorouting', 'on');
add_line(mdl, port(vdc, 'RConn', 1), ground, 'autorouting', 'on');
add_line(mdl, port(isrc, 'RConn', 2), port(rsrc, 'LConn', 1), 'autorouting', 'on');
add_line(mdl, port(rsrc, 'RConn', 1), port(lsrc, 'LConn', 1), 'autorouting', 'on');
add_line(mdl, port(lsrc, 'RConn', 1), railAnchor{sourceIndex}, 'autorouting', 'on');
isrcPS = makeBlock('IsourcePS', sprintf('nesl_utility/PS-Simulink\nConverter'));
set_param(isrcPS, 'Unit', 'A');
add_line(mdl, port(isrc, 'RConn', 1), port(isrcPS, 'LConn', 1), 'autorouting', 'on');
sourceCurrent = port(isrcPS, 'Outport', 1);

for i = 1:nR
  caps = asArray(rails{i}.capBranches);
  for j = 1:numel(caps)
    cap = caps{j};
    if isempty(cap)
      continue;
    end
    top = railAnchor{i};
    ret = ground;
    if isfield(cap, 'returnRail') && ~isempty(cap.returnRail)
      ret = railAnchor{double(cap.returnRail) + 1};
    end
    if double(cap.eslH) > 0
      l = makeBlock(sprintf('C%dcapL%d', i, j), 'fl_lib/Electrical/Electrical Elements/Inductor');
      set_param(l, 'l', n2s(cap.eslH), 'r', '0', 'g', '0');
      add_line(mdl, top, port(l, 'LConn', 1), 'autorouting', 'on');
      top = port(l, 'RConn', 1);
    end
    if double(cap.esrOhm) > 0
      r = makeBlock(sprintf('C%dcapR%d', i, j), 'fl_lib/Electrical/Electrical Elements/Resistor');
      set_param(r, 'R', n2s(cap.esrOhm));
      add_line(mdl, top, port(r, 'LConn', 1), 'autorouting', 'on');
      top = port(r, 'RConn', 1);
    end
    c = makeBlock(sprintf('C%dcapC%d', i, j), 'fl_lib/Electrical/Electrical Elements/Capacitor');
    set_param(c, 'c', n2s(cap.capF), 'r', '0', 'g', '0');
    add_line(mdl, top, port(c, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, port(c, 'RConn', 1), ret, 'autorouting', 'on');
  end
end

hws = get_param(mdl, 'ModelWorkspace');
wsVars = struct();
nS = numel(stages);
stageCurrent = cell(1, nS);
stageDuty = cell(1, nS);
stageError = cell(1, nS);
stageState = cell(1, nS);

for i = 1:nS
  stage = stages{i};
  inRail = double(stage.inputRail) + 1;
  outRail = double(stage.outputRail) + 1;
  enName = sprintf('enable_%d', i);
  enTs = enableTimeseries(stage.startS, stage.softStartS, S.stopTimeS);
  assignin(hws, enName, enTs);
  wsVars.(enName) = enTs;
  enBlock = makeBlock(sprintf('Enable%d', i), 'simulink/Sources/From Workspace');
  set_param(enBlock, 'VariableName', enName, 'Interpolate', 'on', 'OutputAfterFinalValue', 'Holding final value');
  enCv = makeBlock(sprintf('EnablePS%d', i), sprintf('nesl_utility/Simulink-PS\nConverter'));
  set_param(enCv, 'Unit', '1');
  add_line(mdl, port(enBlock, 'Outport', 1), port(enCv, 'Inport', 1), 'autorouting', 'on');
  enPs = port(enCv, 'RConn', 1);

  if strcmp(stage.kind, 'load_switch')
    isense = makeBlock(sprintf('Istage%d', i), 'fl_lib/Electrical/Electrical Sensors/Current Sensor');
    add_line(mdl, railAnchor{inRail}, port(isense, 'LConn', 1), 'autorouting', 'on');
    % fl_lib Controlled Current Source directs positive current tail (RConn2) -> head (LConn1)
    ci = makeBlock(sprintf('Iswitch%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Current Source');
    add_line(mdl, port(isense, 'RConn', 2), port(ci, 'RConn', 2), 'autorouting', 'on');
    add_line(mdl, port(ci, 'LConn', 1), railAnchor{outRail}, 'autorouting', 'on');
    ps = makeBlock(sprintf('IstagePS%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
    set_param(ps, 'Unit', 'A');
    add_line(mdl, port(isense, 'RConn', 1), port(ps, 'LConn', 1), 'autorouting', 'on');
    stageCurrent{i} = port(ps, 'Outport', 1);

    sub = makeBlock(sprintf('SwDiff%d', i), 'fl_lib/Physical Signals/Functions/PS Subtract');
    add_line(mdl, railPsVolt{inRail}, port(sub, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, railPsVolt{outRail}, port(sub, 'LConn', 2), 'autorouting', 'on');
    sat = makeBlock(sprintf('SwSat%d', i), 'fl_lib/Physical Signals/Nonlinear Operators/PS Saturation');
    set_param(sat, 'lower_limit', '0', 'lower_limit_unit', 'V', 'upper_limit', '1e9', 'upper_limit_unit', 'V');
    add_line(mdl, port(sub, 'RConn', 1), port(sat, 'LConn', 1), 'autorouting', 'on');
    gain = makeBlock(sprintf('SwGain%d', i), 'fl_lib/Physical Signals/Functions/PS Gain');
    set_param(gain, 'gain', n2s(1 / double(stage.seriesR)), 'gain_unit', '1/Ohm');
    add_line(mdl, port(sat, 'RConn', 1), port(gain, 'LConn', 1), 'autorouting', 'on');
    prod = makeBlock(sprintf('SwProd%d', i), 'fl_lib/Physical Signals/Functions/PS Product');
    add_line(mdl, port(gain, 'RConn', 1), port(prod, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, enPs, port(prod, 'LConn', 2), 'autorouting', 'on');
    add_line(mdl, port(prod, 'RConn', 1), port(ci, 'RConn', 1), 'autorouting', 'on');

    q = makeBlock(sprintf('SwIq%d', i), 'fl_lib/Physical Signals/Sources/PS Constant');
    set_param(q, 'constant', n2s(stage.config.quiescentA), 'constant_unit', 'A');
    qen = makeBlock(sprintf('SwIqEn%d', i), 'fl_lib/Physical Signals/Functions/PS Product');
    add_line(mdl, port(q, 'RConn', 1), port(qen, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, enPs, port(qen, 'LConn', 2), 'autorouting', 'on');
    qci = makeBlock(sprintf('SwIqCi%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Current Source');
    add_line(mdl, railAnchor{inRail}, port(qci, 'RConn', 2), 'autorouting', 'on');
    add_line(mdl, port(qci, 'LConn', 1), ground, 'autorouting', 'on');
    add_line(mdl, port(qen, 'RConn', 1), port(qci, 'RConn', 1), 'autorouting', 'on');
    continue;
  end

  cv = makeBlock(sprintf('Vstage%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Voltage Source');
  stageAnchor = port(cv, 'LConn', 1);
  add_line(mdl, port(cv, 'RConn', 2), ground, 'autorouting', 'on');
  isense = makeBlock(sprintf('Istage%d', i), 'fl_lib/Electrical/Electrical Sensors/Current Sensor');
  add_line(mdl, stageAnchor, port(isense, 'LConn', 1), 'autorouting', 'on');
  l = makeBlock(sprintf('Lstage%d', i), 'fl_lib/Electrical/Electrical Elements/Inductor');
  set_param(l, 'l', n2s(stage.seriesL), 'r', '0', 'g', '0');
  add_line(mdl, port(isense, 'RConn', 2), port(l, 'LConn', 1), 'autorouting', 'on');
  r = makeBlock(sprintf('Rstage%d', i), 'fl_lib/Electrical/Electrical Elements/Resistor');
  set_param(r, 'R', n2s(stage.seriesR));
  add_line(mdl, port(l, 'RConn', 1), port(r, 'LConn', 1), 'autorouting', 'on');
  add_line(mdl, port(r, 'RConn', 1), railAnchor{outRail}, 'autorouting', 'on');
  stagePsCurrent = port(isense, 'RConn', 1);
  ps = makeBlock(sprintf('IstagePS%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
  set_param(ps, 'Unit', 'A');
  add_line(mdl, stagePsCurrent, port(ps, 'LConn', 1), 'autorouting', 'on');
  stageCurrent{i} = port(ps, 'Outport', 1);

  ci = makeBlock(sprintf('Iinput%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Current Source');
  add_line(mdl, railAnchor{inRail}, port(ci, 'RConn', 2), 'autorouting', 'on');
  add_line(mdl, port(ci, 'LConn', 1), ground, 'autorouting', 'on');

  if strcmp(stage.kind, 'buck')
    refBlock = makeBlock(sprintf('Ref%d', i), 'fl_lib/Physical Signals/Sources/PS Constant');
    set_param(refBlock, 'constant', n2s(stage.controller.referenceV), 'constant_unit', 'V');
    err = makeBlock(sprintf('Err%d', i), 'fl_lib/Physical Signals/Functions/PS Subtract');
    add_line(mdl, port(refBlock, 'RConn', 1), port(err, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, railPsVolt{outRail}, port(err, 'LConn', 2), 'autorouting', 'on');
    eContPs = port(err, 'RConn', 1);

    if isDigital
      Ts = double(stage.controller.digital.sampleTimeS);
      t0 = double(stage.controller.digital.firstSampleS);

      if t0 <= 0
        lowDur = max(1, ceil((S.stopTimeS * 2) / Ts)) * Ts;
        p0a = makeBlock(sprintf('Clk0A%d', i), 'fl_lib/Physical Signals/Sources/PS Repeating Sequence');
        set_param(p0a, 'y_init', '-1', 'offset', '0', 'sig_type', '1', ...
          'durations', sprintf('[%s %s]', n2s(min(Ts / 2, 5 * localTs)), n2s(lowDur)), ...
          'y_start', '[1 -1]', 'y_end', '[1 -1]');
        clkPer = makeBlock(sprintf('ClkPer%d', i), 'fl_lib/Physical Signals/Sources/PS Repeating Sequence');
        set_param(clkPer, 'y_init', '-1', 'offset', n2s(Ts - localTs), ...
          'sig_type', '1', 'durations', sprintf('[%s %s]', n2s(Ts / 2), n2s(Ts / 2)), ...
          'y_start', '[1 -1]', 'y_end', '[1 -1]');
        clk1 = makeBlock(sprintf('ClkSample%d', i), 'fl_lib/Physical Signals/Nonlinear Operators/PS Max');
        add_line(mdl, port(p0a, 'RConn', 1), port(clk1, 'LConn', 1), 'autorouting', 'on');
        add_line(mdl, port(clkPer, 'RConn', 1), port(clk1, 'LConn', 2), 'autorouting', 'on');
      else
        clk1 = makeBlock(sprintf('ClkSample%d', i), 'fl_lib/Physical Signals/Sources/PS Repeating Sequence');
        set_param(clk1, 'y_init', '-1', 'offset', n2s(t0 - localTs), ...
          'sig_type', '1', 'durations', sprintf('[%s %s]', n2s(Ts / 2), n2s(Ts / 2)), ...
          'y_start', '[1 -1]', 'y_end', '[1 -1]');
      end
      clk2 = makeBlock(sprintf('ClkHold%d', i), 'fl_lib/Physical Signals/Sources/PS Repeating Sequence');
      set_param(clk2, 'y_init', '-1', 'offset', n2s(t0 + Ts / 2 - localTs), ...
        'sig_type', '1', 'durations', sprintf('[%s %s]', n2s(Ts / 2), n2s(Ts / 2)), ...
        'y_start', '[1 -1]', 'y_end', '[1 -1]');

      eHold = makeBlock(sprintf('ErrHold%d', i), 'fl_lib/Physical Signals/Discrete/PS Asynchronous Sample & Hold');
      set_param(eHold, 'Y0', '0', 'Y0_unit', 'V');
      add_line(mdl, eContPs, port(eHold, 'LConn', 1), 'autorouting', 'on');
      add_line(mdl, port(clk1, 'RConn', 1), port(eHold, 'LConn', 2), 'autorouting', 'on');
      eOut = makeBlock(sprintf('ErrOut%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
      set_param(eOut, 'Unit', 'V');
      add_line(mdl, port(eHold, 'RConn', 1), port(eOut, 'LConn', 1), 'autorouting', 'on');
      stageError{i} = port(eOut, 'Outport', 1);

      gki = makeBlock(sprintf('KiTs%d', i), 'fl_lib/Physical Signals/Functions/PS Gain');
      set_param(gki, 'gain', n2s(double(stage.controller.ki) * Ts), 'gain_unit', '1/V');
      add_line(mdl, eContPs, port(gki, 'LConn', 1), 'autorouting', 'on');
      kiEn = makeBlock(sprintf('KiEn%d', i), 'fl_lib/Physical Signals/Functions/PS Product');
      add_line(mdl, port(gki, 'RConn', 1), port(kiEn, 'LConn', 1), 'autorouting', 'on');
      add_line(mdl, enPs, port(kiEn, 'LConn', 2), 'autorouting', 'on');

      xPrev = makeBlock(sprintf('Xprev%d', i), 'fl_lib/Physical Signals/Discrete/PS Asynchronous Sample & Hold');
      set_param(xPrev, 'Y0', n2s(stage.controller.initialIntegrator), 'Y0_unit', '1');
      xAdd = makeBlock(sprintf('Xadd%d', i), 'fl_lib/Physical Signals/Functions/PS Add');
      add_line(mdl, port(xPrev, 'RConn', 1), port(xAdd, 'LConn', 1), 'autorouting', 'on');
      add_line(mdl, port(kiEn, 'RConn', 1), port(xAdd, 'LConn', 2), 'autorouting', 'on');
      xSatRaw = makeBlock(sprintf('XsatRaw%d', i), 'fl_lib/Physical Signals/Nonlinear Operators/PS Saturation');
      set_param(xSatRaw, 'lower_limit', n2s(stage.controller.dutyMin), 'lower_limit_unit', '1', ...
        'upper_limit', n2s(stage.controller.dutyMax), 'upper_limit_unit', '1');
      add_line(mdl, port(xAdd, 'RConn', 1), port(xSatRaw, 'LConn', 1), 'autorouting', 'on');

      xCur = makeBlock(sprintf('Xcur%d', i), 'fl_lib/Physical Signals/Discrete/PS Asynchronous Sample & Hold');
      set_param(xCur, 'Y0', n2s(stage.controller.initialIntegrator), 'Y0_unit', '1');
      add_line(mdl, port(xSatRaw, 'RConn', 1), port(xCur, 'LConn', 1), 'autorouting', 'on');
      add_line(mdl, port(clk1, 'RConn', 1), port(xCur, 'LConn', 2), 'autorouting', 'on');
      add_line(mdl, port(xCur, 'RConn', 1), port(xPrev, 'LConn', 1), 'autorouting', 'on');
      add_line(mdl, port(clk2, 'RConn', 1), port(xPrev, 'LConn', 2), 'autorouting', 'on');

      xOut = makeBlock(sprintf('StateOut%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
      set_param(xOut, 'Unit', '1');
      add_line(mdl, port(xCur, 'RConn', 1), port(xOut, 'LConn', 1), 'autorouting', 'on');
      stageState{i} = port(xOut, 'Outport', 1);

      gkp = makeBlock(sprintf('Kp%d', i), 'fl_lib/Physical Signals/Functions/PS Gain');
      set_param(gkp, 'gain', n2s(stage.controller.kp), 'gain_unit', '1/V');
      add_line(mdl, eContPs, port(gkp, 'LConn', 1), 'autorouting', 'on');
      dsum = makeBlock(sprintf('DutySum%d', i), 'fl_lib/Physical Signals/Functions/PS Add');
      add_line(mdl, port(gkp, 'RConn', 1), port(dsum, 'LConn', 1), 'autorouting', 'on');
      add_line(mdl, port(xSatRaw, 'RConn', 1), port(dsum, 'LConn', 2), 'autorouting', 'on');
      dSatRaw = makeBlock(sprintf('DutyRaw%d', i), 'fl_lib/Physical Signals/Nonlinear Operators/PS Saturation');
      set_param(dSatRaw, 'lower_limit', n2s(stage.controller.dutyMin), 'lower_limit_unit', '1', ...
        'upper_limit', n2s(stage.controller.dutyMax), 'upper_limit_unit', '1');
      add_line(mdl, port(dsum, 'RConn', 1), port(dSatRaw, 'LConn', 1), 'autorouting', 'on');

      d0Init = min(double(stage.controller.dutyMax), max(double(stage.controller.dutyMin), double(stage.controller.initialIntegrator)));
      dHold = makeBlock(sprintf('Duty%d', i), 'fl_lib/Physical Signals/Discrete/PS Asynchronous Sample & Hold');
      set_param(dHold, 'Y0', n2s(d0Init), 'Y0_unit', '1');
      add_line(mdl, port(dSatRaw, 'RConn', 1), port(dHold, 'LConn', 1), 'autorouting', 'on');
      add_line(mdl, port(clk1, 'RConn', 1), port(dHold, 'LConn', 2), 'autorouting', 'on');
      dPs = port(dHold, 'RConn', 1);
    else
      eOut = makeBlock(sprintf('ErrOut%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
      set_param(eOut, 'Unit', 'V');
      add_line(mdl, eContPs, port(eOut, 'LConn', 1), 'autorouting', 'on');
      stageError{i} = port(eOut, 'Outport', 1);

      gkp = makeBlock(sprintf('Kp%d', i), 'fl_lib/Physical Signals/Functions/PS Gain');
      set_param(gkp, 'gain', n2s(stage.controller.kp), 'gain_unit', '1/V');
      add_line(mdl, eContPs, port(gkp, 'LConn', 1), 'autorouting', 'on');
      gki = makeBlock(sprintf('Ki%d', i), 'fl_lib/Physical Signals/Functions/PS Gain');
      set_param(gki, 'gain', n2s(stage.controller.ki), 'gain_unit', '1/(V*s)');
      add_line(mdl, eContPs, port(gki, 'LConn', 1), 'autorouting', 'on');
      p = makeBlock(sprintf('KiEn%d', i), 'fl_lib/Physical Signals/Functions/PS Product');
      add_line(mdl, port(gki, 'RConn', 1), port(p, 'LConn', 1), 'autorouting', 'on');
      add_line(mdl, enPs, port(p, 'LConn', 2), 'autorouting', 'on');
      integ = makeBlock(sprintf('Int%d', i), 'fl_lib/Physical Signals/Linear Operators/PS Integrator');
      set_param(integ, 'x0', n2s(stage.controller.initialIntegrator), 'x0_unit', '1');
      add_line(mdl, port(p, 'RConn', 1), port(integ, 'LConn', 1), 'autorouting', 'on');
      xPs = port(integ, 'RConn', 1);
      xOut = makeBlock(sprintf('StateOut%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
      set_param(xOut, 'Unit', '1');
      add_line(mdl, xPs, port(xOut, 'LConn', 1), 'autorouting', 'on');
      stageState{i} = port(xOut, 'Outport', 1);

      dsum = makeBlock(sprintf('DutySum%d', i), 'fl_lib/Physical Signals/Functions/PS Add');
      add_line(mdl, port(gkp, 'RConn', 1), port(dsum, 'LConn', 1), 'autorouting', 'on');
      add_line(mdl, xPs, port(dsum, 'LConn', 2), 'autorouting', 'on');
      duty = makeBlock(sprintf('Duty%d', i), 'fl_lib/Physical Signals/Nonlinear Operators/PS Saturation');
      set_param(duty, 'lower_limit', n2s(stage.controller.dutyMin), 'lower_limit_unit', '1', ...
        'upper_limit', n2s(stage.controller.dutyMax), 'upper_limit_unit', '1');
      add_line(mdl, port(dsum, 'RConn', 1), port(duty, 'LConn', 1), 'autorouting', 'on');
      dPs = port(duty, 'RConn', 1);
    end

    dOut = makeBlock(sprintf('DutyOut%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
    set_param(dOut, 'Unit', '1');
    add_line(mdl, dPs, port(dOut, 'LConn', 1), 'autorouting', 'on');
    stageDuty{i} = port(dOut, 'Outport', 1);

    dEn = makeBlock(sprintf('DutyEn%d', i), 'fl_lib/Physical Signals/Functions/PS Product');
    add_line(mdl, dPs, port(dEn, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, enPs, port(dEn, 'LConn', 2), 'autorouting', 'on');
    vinProd = makeBlock(sprintf('VinProd%d', i), 'fl_lib/Physical Signals/Functions/PS Product');
    add_line(mdl, port(dEn, 'RConn', 1), port(vinProd, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, railPsVolt{inRail}, port(vinProd, 'LConn', 2), 'autorouting', 'on');
    add_line(mdl, port(vinProd, 'RConn', 1), port(cv, 'RConn', 1), 'autorouting', 'on');
    iProd = makeBlock(sprintf('IinProd%d', i), 'fl_lib/Physical Signals/Functions/PS Product');
    add_line(mdl, port(dEn, 'RConn', 1), port(iProd, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, stagePsCurrent, port(iProd, 'LConn', 2), 'autorouting', 'on');
    add_line(mdl, port(iProd, 'RConn', 1), port(ci, 'RConn', 1), 'autorouting', 'on');
  elseif strcmp(stage.kind, 'ldo')
    drop = makeBlock(sprintf('LdoDrop%d', i), 'fl_lib/Physical Signals/Sources/PS Constant');
    set_param(drop, 'constant', n2s(stage.config.dropoutV), 'constant_unit', 'V');
    diff = makeBlock(sprintf('LdoDiff%d', i), 'fl_lib/Physical Signals/Functions/PS Subtract');
    add_line(mdl, railPsVolt{inRail}, port(diff, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, port(drop, 'RConn', 1), port(diff, 'LConn', 2), 'autorouting', 'on');
    sat = makeBlock(sprintf('LdoSat%d', i), 'fl_lib/Physical Signals/Nonlinear Operators/PS Saturation');
    set_param(sat, 'lower_limit', '0', 'lower_limit_unit', 'V', 'upper_limit', n2s(stage.config.referenceV), 'upper_limit_unit', 'V');
    add_line(mdl, port(diff, 'RConn', 1), port(sat, 'LConn', 1), 'autorouting', 'on');
    p = makeBlock(sprintf('LdoEn%d', i), 'fl_lib/Physical Signals/Functions/PS Product');
    add_line(mdl, port(sat, 'RConn', 1), port(p, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, enPs, port(p, 'LConn', 2), 'autorouting', 'on');
    add_line(mdl, port(p, 'RConn', 1), port(cv, 'RConn', 1), 'autorouting', 'on');

    iq = makeBlock(sprintf('LdoIq%d', i), 'fl_lib/Physical Signals/Sources/PS Constant');
    set_param(iq, 'constant', n2s(stage.config.quiescentA), 'constant_unit', 'A');
    iqen = makeBlock(sprintf('LdoIqEn%d', i), 'fl_lib/Physical Signals/Functions/PS Product');
    add_line(mdl, port(iq, 'RConn', 1), port(iqen, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, enPs, port(iqen, 'LConn', 2), 'autorouting', 'on');
    isum = makeBlock(sprintf('LdoIin%d', i), 'fl_lib/Physical Signals/Functions/PS Add');
    add_line(mdl, stagePsCurrent, port(isum, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, port(iqen, 'RConn', 1), port(isum, 'LConn', 2), 'autorouting', 'on');
    add_line(mdl, port(isum, 'RConn', 1), port(ci, 'RConn', 1), 'autorouting', 'on');
  end
end

nL = numel(loads);
loadVolt = cell(1, nL);
loadCurrent = cell(1, nL);
for i = 1:nL
  ld = loads{i};
  name = sprintf('load_%d', i);
  ldTs = timeseries(ld.currents(:), ld.times(:));
  assignin(hws, name, ldTs);
  wsVars.(name) = ldTs;
  fw = makeBlock(sprintf('LoadSrc%d', i), 'simulink/Sources/From Workspace');
  set_param(fw, 'VariableName', name, 'Interpolate', 'on', 'OutputAfterFinalValue', 'Holding final value');
  loadCurrent{i} = port(fw, 'Outport', 1);
  r = makeBlock(sprintf('LoadR%d', i), 'fl_lib/Electrical/Electrical Elements/Resistor');
  set_param(r, 'R', n2s(ld.pathR));
  add_line(mdl, railAnchor{double(ld.rail) + 1}, port(r, 'LConn', 1), 'autorouting', 'on');
  node = port(r, 'RConn', 1);
  ci = makeBlock(sprintf('LoadI%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Current Source');
  add_line(mdl, node, port(ci, 'RConn', 2), 'autorouting', 'on');
  add_line(mdl, port(ci, 'LConn', 1), ground, 'autorouting', 'on');
  ps = makeBlock(sprintf('LoadIPS%d', i), sprintf('nesl_utility/Simulink-PS\nConverter'));
  set_param(ps, 'Unit', 'A');
  add_line(mdl, loadCurrent{i}, port(ps, 'Inport', 1), 'autorouting', 'on');
  add_line(mdl, port(ps, 'RConn', 1), port(ci, 'RConn', 1), 'autorouting', 'on');
  vs = makeBlock(sprintf('LoadV%d', i), 'fl_lib/Electrical/Electrical Sensors/Voltage Sensor');
  add_line(mdl, node, port(vs, 'LConn', 1), 'autorouting', 'on');
  add_line(mdl, port(vs, 'RConn', 2), ground, 'autorouting', 'on');
  vps = makeBlock(sprintf('LoadVPS%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
  set_param(vps, 'Unit', 'V');
  add_line(mdl, port(vs, 'RConn', 1), port(vps, 'LConn', 1), 'autorouting', 'on');
  loadVolt{i} = port(vps, 'Outport', 1);
end

channels = cellstr(string(S.channels));
controlSet = cellstr(string(S.control.controllerChannels));
controlIndices = [];
for k = 1:numel(channels)
  name = channels{k};
  sig = [];
  if strcmp(name, 'vsrc'), sig = railVolt{sourceIndex};
  elseif strcmp(name, 'isrc'), sig = sourceCurrent;
  elseif startsWith(name, 'v') && numel(name) > 1 && all(isstrprop(name(2:end), 'digit'))
    sig = railVolt{str2double(name(2:end)) + 1};
  elseif startsWith(name, 'i') && numel(name) > 1 && all(isstrprop(name(2:end), 'digit'))
    sig = stageCurrent{str2double(name(2:end)) + 1};
  elseif startsWith(name, 'd') && numel(name) > 1 && all(isstrprop(name(2:end), 'digit'))
    sig = stageDuty{str2double(name(2:end)) + 1};
  elseif startsWith(name, 'e') && numel(name) > 1 && all(isstrprop(name(2:end), 'digit'))
    sig = stageError{str2double(name(2:end)) + 1};
  elseif startsWith(name, 'x') && numel(name) > 1 && all(isstrprop(name(2:end), 'digit'))
    sig = stageState{str2double(name(2:end)) + 1};
  elseif startsWith(name, 'vl') && all(isstrprop(name(3:end), 'digit'))
    sig = loadVolt{str2double(name(3:end)) + 1};
  elseif startsWith(name, 'il') && all(isstrprop(name(3:end), 'digit'))
    sig = loadCurrent{str2double(name(3:end)) + 1};
  else
    error('unsupported trace channel %s', name);
  end
  if isempty(sig)
    error('unwired trace channel %s', name);
  end
  tw = makeBlock(sprintf('Trace%d', k), 'simulink/Sinks/To Workspace');
  set_param(tw, 'VariableName', sprintf('ch%d', k), 'SampleTime', n2s(S.traceStepS), 'SaveFormat', 'Structure With Time');
  add_line(mdl, sig, port(tw, 'Inport', 1), 'autorouting', 'on');
  if any(strcmp(controlSet, name))
    controlIndices(end + 1) = k; %#ok<AGROW>
  end
end

set_param([mdl '/SolverConfig'], 'UseLocalSolver', 'on', ...
  'LocalSolverChoice', 'NE_TRAPEZOIDAL_ADVANCER', 'LocalSolverSampleTime', n2s(localTs));
set_param(mdl, 'StopTime', n2s(S.stopTimeS), 'Solver', 'ode23t', ...
  'MaxStep', n2s(S.maxStepS), 'RelTol', n2s(S.relTol), 'AbsTol', n2s(S.absTol), ...
  'SaveTime', 'on', 'SaveOutput', 'on');

save(fullfile(outdir, 'harder_closed_loop_native_workspace.mat'), '-struct', 'wsVars');
save_system(mdl, fullfile(outdir, 'harder_closed_loop_native.slx'));
loops = Simulink.BlockDiagram.getAlgebraicLoops(mdl);
if ~isempty(loops)
  error('algebraic loop detected (%d)', numel(loops));
end

out = sim(mdl);
t = out.get('ch1').time(:);
Y = zeros(numel(t), numel(channels));
for k = 1:numel(channels)
  ts = out.get(sprintf('ch%d', k));
  vals = squeeze(ts.signals.values);
  if isrow(vals), vals = vals.'; end
  if numel(ts.time) ~= numel(t) || max(abs(ts.time(:) - t)) > 1e-15
    vals = interp1(ts.time(:), vals, t, 'linear', 'extrap');
  end
  Y(:, k) = vals;
end

writematrix([t Y], fullfile(outdir, 'trace.csv'));
if ~isempty(controlIndices)
  writematrix([t Y(:, controlIndices)], fullfile(outdir, 'control.csv'));
else
  writematrix(t, fullfile(outdir, 'control.csv'));
end
fprintf('MATLAB_VERSION=%s\n', version);
close_system(mdl, 0);
end

function p = port(block, field, index)
ph = get_param(block, 'PortHandles');
p = ph.(field)(index);
end

function items = asArray(value)
if isempty(value)
  items = {};
elseif iscell(value)
  items = value;
else
  items = num2cell(value);
end
end

function s = n2s(value)
s = sprintf('%.17g', double(value));
end

function h = chooseLocalStep(periods, maxLocalStep)
ps = round(periods(:) * 1e12);
ps = ps(ps > 0);
g = ps(1);
for i = 2:numel(ps)
  g = gcd(g, ps(i));
end
targetPs = max(1, round(min(maxLocalStep, min(periods) / 10) * 1e12));
div = max(1, ceil(double(g) / double(targetPs)));
h = (double(g) / double(div)) * 1e-12;
end

function ts = enableTimeseries(startS, softStartS, stopS)
startS = max(0, double(startS));
softStartS = max(0, double(softStartS));
stopS = max(1e-9, double(stopS));
if softStartS <= 0
  if startS <= 0
    t = [0; stopS];
    v = [1; 1];
  elseif startS >= stopS
    t = [0; stopS];
    v = [0; 0];
  else
    t = [0; startS; min(stopS, startS + 1e-12); stopS];
    v = [0; 0; 1; 1];
  end
else
  if startS <= 0
    tEndRamp = min(stopS, softStartS);
    vEndRamp = tEndRamp / softStartS;
    if tEndRamp >= stopS
      t = [0; stopS];
      v = [0; vEndRamp];
    else
      t = [0; tEndRamp; stopS];
      v = [0; 1; 1];
    end
  elseif startS >= stopS
    t = [0; stopS];
    v = [0; 0];
  else
    tEndRamp = min(stopS, startS + softStartS);
    vEndRamp = (tEndRamp - startS) / softStartS;
    if tEndRamp >= stopS
      t = [0; startS; stopS];
      v = [0; 0; vEndRamp];
    else
      t = [0; startS; tEndRamp; stopS];
      v = [0; 0; 1; 1];
    end
  end
end
[t, idx] = unique(t, 'stable');
v = v(idx);
ts = timeseries(v, t);
end
