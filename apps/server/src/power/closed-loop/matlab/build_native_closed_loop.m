function build_native_closed_loop()
% Native Simulink/Simscape closed-loop model builder.
% The generated .slx contains ordinary Simulink/Simscape blocks; no S-function
% or external ODE wrapper is used.
outdir = pwd;
S = jsondecode(fileread(fullfile(outdir, 'model_spec.json')));
rails = asArray(S.rails);
stages = asArray(S.stages);
loads = asArray(S.loads);
libs = {'fl_lib','nesl_utility','simulink'};
for k = 1:numel(libs), load_system(libs{k}); end
mdl = 'harder_closed_loop_native';
if bdIsLoaded(mdl), close_system(mdl, 0); end
new_system(mdl);

ref = addBlock(mdl, 'ElectricalReference', 'fl_lib/Electrical/Electrical Elements/Electrical Reference');
ground = port(ref, 'LConn', 1);
solver = addBlock(mdl, 'SolverConfig', sprintf('nesl_utility/Solver\nConfiguration'));
add_line(mdl, port(solver, 'RConn', 1), ground, 'autorouting', 'on');

nR = numel(rails);
railAnchor = cell(1, nR); railVolt = cell(1, nR);
for i = 1:nR
  vs = addBlock(mdl, sprintf('Vrail%d', i), 'fl_lib/Electrical/Electrical Sensors/Voltage Sensor');
  railAnchor{i} = port(vs, 'LConn', 1);
  add_line(mdl, port(vs, 'RConn', 2), ground, 'autorouting', 'on');
  ps = addBlock(mdl, sprintf('VrailPS%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
  add_line(mdl, port(vs, 'RConn', 1), port(ps, 'LConn', 1), 'autorouting', 'on');
  railVolt{i} = port(ps, 'Outport', 1);
end

sourceIndex = find(cellfun(@(r) logical(r.isSource), rails), 1);
vdc = addBlock(mdl, 'Vdc', 'fl_lib/Electrical/Electrical Sources/DC Voltage Source');
set_param(vdc, 'V0', n2s(S.source.voltageV));
isrc = addBlock(mdl, 'Isource', 'fl_lib/Electrical/Electrical Sensors/Current Sensor');
rsrc = addBlock(mdl, 'Rsource', 'fl_lib/Electrical/Electrical Elements/Resistor');
set_param(rsrc, 'R', n2s(S.source.resistanceOhm));
lsrc = addBlock(mdl, 'Lsource', 'fl_lib/Electrical/Electrical Elements/Inductor');
set_param(lsrc, 'L', n2s(S.source.inductanceH));
add_line(mdl, port(vdc, 'LConn', 1), port(isrc, 'LConn', 1), 'autorouting', 'on');
add_line(mdl, port(vdc, 'RConn', 1), ground, 'autorouting', 'on');
add_line(mdl, port(isrc, 'RConn', 2), port(rsrc, 'LConn', 1), 'autorouting', 'on');
add_line(mdl, port(rsrc, 'RConn', 1), port(lsrc, 'LConn', 1), 'autorouting', 'on');
add_line(mdl, port(lsrc, 'RConn', 1), railAnchor{sourceIndex}, 'autorouting', 'on');
isrcPS = addBlock(mdl, 'IsourcePS', sprintf('nesl_utility/PS-Simulink\nConverter'));
add_line(mdl, port(isrc, 'RConn', 1), port(isrcPS, 'LConn', 1), 'autorouting', 'on');
sourceCurrent = port(isrcPS, 'Outport', 1);

for i = 1:nR
  top = railAnchor{i};
  caps = asArray(rails{i}.capBranches);
  for j = 1:numel(caps)
    cap = caps{j};
    top = railAnchor{i};
    if isempty(cap), continue; end
    ret = ground;
    if isfield(cap, 'returnRail') && ~isempty(cap.returnRail)
      ret = railAnchor{double(cap.returnRail) + 1};
    end
    if double(cap.eslH) > 0
      l = addBlock(mdl, sprintf('C%dcapL%d', i, j), 'fl_lib/Electrical/Electrical Elements/Inductor');
      set_param(l, 'L', n2s(cap.eslH));
      add_line(mdl, top, port(l, 'LConn', 1), 'autorouting', 'on');
      top = port(l, 'RConn', 1);
    end
    if double(cap.esrOhm) > 0
      r = addBlock(mdl, sprintf('C%dcapR%d', i, j), 'fl_lib/Electrical/Electrical Elements/Resistor');
      set_param(r, 'R', n2s(cap.esrOhm));
      add_line(mdl, top, port(r, 'LConn', 1), 'autorouting', 'on');
      top = port(r, 'RConn', 1);
    end
    c = addBlock(mdl, sprintf('C%dcapC%d', i, j), 'fl_lib/Electrical/Electrical Elements/Capacitor');
    set_param(c, 'C', n2s(cap.capF));
    add_line(mdl, top, port(c, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, port(c, 'RConn', 1), ret, 'autorouting', 'on');
  end
end

nS = numel(stages);
stageCurrent = cell(1, nS); stageDuty = cell(1, nS); stageError = cell(1, nS); stageState = cell(1, nS);
for i = 1:nS
  stage = stages{i};
  inRail = double(stage.inputRail) + 1;
  outRail = double(stage.outputRail) + 1;
  enName = sprintf('enable_%d', i);
  assignin('base', enName, enableTimeseries(stage.startS, stage.softStartS, S.stopTimeS));
  enBlock = addBlock(mdl, sprintf('Enable%d', i), 'simulink/Sources/From Workspace');
  set_param(enBlock, 'VariableName', enName, 'Interpolate', 'on', 'OutputAfterFinalValue', 'Holding final value');
  enSig = port(enBlock, 'Outport', 1);

  if strcmp(stage.kind, 'load_switch')
    isense = addBlock(mdl, sprintf('Istage%d', i), 'fl_lib/Electrical/Electrical Sensors/Current Sensor');
    swNode = port(isense, 'RConn', 2);
    add_line(mdl, railAnchor{inRail}, port(isense, 'LConn', 1), 'autorouting', 'on');
    ci = addBlock(mdl, sprintf('Iswitch%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Current Source');
    add_line(mdl, swNode, port(ci, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, port(ci, 'RConn', 2), railAnchor{outRail}, 'autorouting', 'on');
    ps = addBlock(mdl, sprintf('IstagePS%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
    add_line(mdl, port(isense, 'RConn', 1), port(ps, 'LConn', 1), 'autorouting', 'on');
    stageCurrent{i} = port(ps, 'Outport', 1);
    ctl = addBlock(mdl, sprintf('IswitchCtl%d', i), sprintf('nesl_utility/Simulink-PS\nConverter'));
    add_line(mdl, port(ctl, 'RConn', 1), port(ci, 'RConn', 1), 'autorouting', 'on');
    % I = enable * max(0, vin-vout) / R
    diff = addBlock(mdl, sprintf('SwDiff%d', i), 'simulink/Math Operations/Sum');
    set_param(diff, 'Inputs', '+-');
    add_line(mdl, railVolt{inRail}, port(diff, 'Inport', 1), 'autorouting', 'on');
    add_line(mdl, railVolt{outRail}, port(diff, 'Inport', 2), 'autorouting', 'on');
    sat = addBlock(mdl, sprintf('SwSat%d', i), 'simulink/Discontinuities/Saturation');
    set_param(sat, 'LowerLimit', '0', 'UpperLimit', '1e9');
    add_line(mdl, port(diff, 'Outport', 1), port(sat, 'Inport', 1), 'autorouting', 'on');
    gain = addBlock(mdl, sprintf('SwGain%d', i), 'simulink/Math Operations/Gain');
    set_param(gain, 'Gain', n2s(1 / double(stage.seriesR)));
    add_line(mdl, port(sat, 'Outport', 1), port(gain, 'Inport', 1), 'autorouting', 'on');
    prod = addBlock(mdl, sprintf('SwProd%d', i), 'simulink/Math Operations/Product');
    set_param(prod, 'Inputs', '2');
    add_line(mdl, port(gain, 'Outport', 1), port(prod, 'Inport', 1), 'autorouting', 'on');
    add_line(mdl, enSig, port(prod, 'Inport', 2), 'autorouting', 'on');
    add_line(mdl, port(prod, 'Outport', 1), port(ctl, 'Inport', 1), 'autorouting', 'on');
    q = addBlock(mdl, sprintf('SwIq%d', i), 'simulink/Sources/Constant');
    set_param(q, 'Value', n2s(stage.config.quiescentA));
    qps = addBlock(mdl, sprintf('SwIqPS%d', i), sprintf('nesl_utility/Simulink-PS\nConverter'));
    add_line(mdl, port(q, 'Outport', 1), port(qps, 'Inport', 1), 'autorouting', 'on');
    qci = addBlock(mdl, sprintf('SwIqCi%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Current Source');
    add_line(mdl, railAnchor{inRail}, port(qci, 'LConn', 1), 'autorouting', 'on');
    add_line(mdl, port(qci, 'RConn', 2), ground, 'autorouting', 'on');
    add_line(mdl, port(qps, 'RConn', 1), port(qci, 'RConn', 1), 'autorouting', 'on');
    continue;
  end

  cv = addBlock(mdl, sprintf('Vstage%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Voltage Source');
  stageAnchor = port(cv, 'LConn', 1);
  add_line(mdl, port(cv, 'RConn', 2), ground, 'autorouting', 'on');
  isense = addBlock(mdl, sprintf('Istage%d', i), 'fl_lib/Electrical/Electrical Sensors/Current Sensor');
  add_line(mdl, stageAnchor, port(isense, 'LConn', 1), 'autorouting', 'on');
  l = addBlock(mdl, sprintf('Lstage%d', i), 'fl_lib/Electrical/Electrical Elements/Inductor');
  set_param(l, 'L', n2s(stage.seriesL));
  add_line(mdl, port(isense, 'RConn', 2), port(l, 'LConn', 1), 'autorouting', 'on');
  r = addBlock(mdl, sprintf('Rstage%d', i), 'fl_lib/Electrical/Electrical Elements/Resistor');
  set_param(r, 'R', n2s(stage.seriesR));
  add_line(mdl, port(l, 'RConn', 1), port(r, 'LConn', 1), 'autorouting', 'on');
  add_line(mdl, port(r, 'RConn', 1), railAnchor{outRail}, 'autorouting', 'on');
  ps = addBlock(mdl, sprintf('IstagePS%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
  add_line(mdl, port(isense, 'RConn', 1), port(ps, 'LConn', 1), 'autorouting', 'on');
  stageCurrent{i} = port(ps, 'Outport', 1);
  ci = addBlock(mdl, sprintf('Iinput%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Current Source');
  add_line(mdl, railAnchor{inRail}, port(ci, 'LConn', 1), 'autorouting', 'on');
  add_line(mdl, port(ci, 'RConn', 2), stageAnchor, 'autorouting', 'on');
  ctl = addBlock(mdl, sprintf('VstageCtl%d', i), sprintf('nesl_utility/Simulink-PS\nConverter'));
  add_line(mdl, port(ctl, 'RConn', 1), port(cv, 'RConn', 1), 'autorouting', 'on');
  ctlI = addBlock(mdl, sprintf('IinputCtl%d', i), sprintf('nesl_utility/Simulink-PS\nConverter'));
  add_line(mdl, port(ctlI, 'RConn', 1), port(ci, 'RConn', 1), 'autorouting', 'on');

  if strcmp(stage.kind, 'buck')
    refBlock = addBlock(mdl, sprintf('Ref%d', i), 'simulink/Sources/Constant');
    set_param(refBlock, 'Value', n2s(stage.controller.referenceV));
    err = addBlock(mdl, sprintf('Err%d', i), 'simulink/Math Operations/Sum');
    set_param(err, 'Inputs', '+-');
    add_line(mdl, port(refBlock, 'Outport', 1), port(err, 'Inport', 1), 'autorouting', 'on');
    add_line(mdl, railVolt{outRail}, port(err, 'Inport', 2), 'autorouting', 'on');
    eSig = port(err, 'Outport', 1);
    stageError{i} = eSig;
    if strcmp(S.mode, 'analog')
      gkp = addBlock(mdl, sprintf('Kp%d', i), 'simulink/Math Operations/Gain');
      set_param(gkp, 'Gain', n2s(stage.controller.kp));
      add_line(mdl, eSig, port(gkp, 'Inport', 1), 'autorouting', 'on');
      gki = addBlock(mdl, sprintf('Ki%d', i), 'simulink/Math Operations/Gain');
      set_param(gki, 'Gain', n2s(stage.controller.ki));
      add_line(mdl, eSig, port(gki, 'Inport', 1), 'autorouting', 'on');
      p = addBlock(mdl, sprintf('KiEn%d', i), 'simulink/Math Operations/Product');
      set_param(p, 'Inputs', '2');
      add_line(mdl, port(gki, 'Outport', 1), port(p, 'Inport', 1), 'autorouting', 'on');
      add_line(mdl, enSig, port(p, 'Inport', 2), 'autorouting', 'on');
      integ = addBlock(mdl, sprintf('Int%d', i), 'simulink/Continuous/Integrator');
      set_param(integ, 'InitialCondition', n2s(stage.controller.initialIntegrator));
      add_line(mdl, port(p, 'Outport', 1), port(integ, 'Inport', 1), 'autorouting', 'on');
      sum = addBlock(mdl, sprintf('DutySum%d', i), 'simulink/Math Operations/Sum');
      set_param(sum, 'Inputs', '++');
      add_line(mdl, port(gkp, 'Outport', 1), port(sum, 'Inport', 1), 'autorouting', 'on');
      add_line(mdl, port(integ, 'Outport', 1), port(sum, 'Inport', 2), 'autorouting', 'on');
      stageState{i} = port(integ, 'Outport', 1);
      duty = addBlock(mdl, sprintf('Duty%d', i), 'simulink/Discontinuities/Saturation');
      set_param(duty, 'LowerLimit', n2s(stage.controller.dutyMin), 'UpperLimit', n2s(stage.controller.dutyMax));
      add_line(mdl, port(sum, 'Outport', 1), port(duty, 'Inport', 1), 'autorouting', 'on');
      stageDuty{i} = port(duty, 'Outport', 1);
    else
      dg = stage.controller.digital;
      zoh = addBlock(mdl, sprintf('ErrZoh%d', i), 'simulink/Discrete/Zero-Order Hold');
      set_param(zoh, 'SampleTime', sprintf('[%.17g %.17g]', dg.sampleTimeS, dg.firstSampleS));
      add_line(mdl, eSig, port(zoh, 'Inport', 1), 'autorouting', 'on');
      eh = port(zoh, 'Outport', 1);
      stageError{i} = eh;
      gkp = addBlock(mdl, sprintf('Kp%d', i), 'simulink/Math Operations/Gain');
      set_param(gkp, 'Gain', n2s(stage.controller.kp));
      add_line(mdl, eh, port(gkp, 'Inport', 1), 'autorouting', 'on');
      dgain = addBlock(mdl, sprintf('KiTs%d', i), 'simulink/Math Operations/Gain');
      set_param(dgain, 'Gain', n2s(stage.controller.ki * dg.sampleTimeS));
      add_line(mdl, eh, port(dgain, 'Inport', 1), 'autorouting', 'on');
      enZoh = addBlock(mdl, sprintf('EnableZoh%d', i), 'simulink/Discrete/Zero-Order Hold');
      set_param(enZoh, 'SampleTime', sprintf('[%.17g %.17g]', dg.sampleTimeS, dg.firstSampleS));
      add_line(mdl, enSig, port(enZoh, 'Inport', 1), 'autorouting', 'on');
      den = addBlock(mdl, sprintf('KiEn%d', i), 'simulink/Math Operations/Product');
      set_param(den, 'Inputs', '2');
      add_line(mdl, port(dgain, 'Outport', 1), port(den, 'Inport', 1), 'autorouting', 'on');
      add_line(mdl, port(enZoh, 'Outport', 1), port(den, 'Inport', 2), 'autorouting', 'on');
      delay = addBlock(mdl, sprintf('StateDelay%d', i), 'simulink/Discrete/Unit Delay');
      set_param(delay, 'InitialCondition', n2s(stage.controller.initialIntegrator), 'SampleTime', sprintf('[%.17g %.17g]', dg.sampleTimeS, dg.firstSampleS));
      xprev = port(delay, 'Outport', 1);
      xcand = addBlock(mdl, sprintf('StateCand%d', i), 'simulink/Math Operations/Sum');
      set_param(xcand, 'Inputs', '++');
      add_line(mdl, xprev, port(xcand, 'Inport', 1), 'autorouting', 'on');
      add_line(mdl, port(den, 'Outport', 1), port(xcand, 'Inport', 2), 'autorouting', 'on');
      maxBlk = addBlock(mdl, sprintf('StateMax%d', i), 'simulink/Math Operations/MinMax');
      set_param(maxBlk, 'Function', 'max', 'NumberOfInputs', '2');
      minBlk = addBlock(mdl, sprintf('StateMin%d', i), 'simulink/Math Operations/MinMax');
      set_param(minBlk, 'Function', 'min', 'NumberOfInputs', '2');
      cmin = addBlock(mdl, sprintf('DutyMin%d', i), 'simulink/Sources/Constant');
      set_param(cmin, 'Value', n2s(stage.controller.dutyMin));
      cmax = addBlock(mdl, sprintf('DutyMax%d', i), 'simulink/Sources/Constant');
      set_param(cmax, 'Value', n2s(stage.controller.dutyMax));
      add_line(mdl, port(xcand, 'Outport', 1), port(maxBlk, 'Inport', 1), 'autorouting', 'on');
      add_line(mdl, port(cmin, 'Outport', 1), port(maxBlk, 'Inport', 2), 'autorouting', 'on');
      add_line(mdl, port(maxBlk, 'Outport', 1), port(minBlk, 'Inport', 1), 'autorouting', 'on');
      add_line(mdl, port(cmax, 'Outport', 1), port(minBlk, 'Inport', 2), 'autorouting', 'on');
      xN = port(minBlk, 'Outport', 1);
      stageState{i} = xN;
      add_line(mdl, xN, port(delay, 'Inport', 1), 'autorouting', 'on');
      sum = addBlock(mdl, sprintf('DutySum%d', i), 'simulink/Math Operations/Sum');
      set_param(sum, 'Inputs', '++');
      add_line(mdl, port(gkp, 'Outport', 1), port(sum, 'Inport', 1), 'autorouting', 'on');
      add_line(mdl, xN, port(sum, 'Inport', 2), 'autorouting', 'on');
      duty = addBlock(mdl, sprintf('Duty%d', i), 'simulink/Discontinuities/Saturation');
      set_param(duty, 'LowerLimit', n2s(stage.controller.dutyMin), 'UpperLimit', n2s(stage.controller.dutyMax));
      add_line(mdl, port(sum, 'Outport', 1), port(duty, 'Inport', 1), 'autorouting', 'on');
      stageDuty{i} = port(duty, 'Outport', 1);
    end
    vinProd = addBlock(mdl, sprintf('VinProd%d', i), 'simulink/Math Operations/Product');
    set_param(vinProd, 'Inputs', '3');
    add_line(mdl, stageDuty{i}, port(vinProd, 'Inport', 1), 'autorouting', 'on');
    add_line(mdl, enSig, port(vinProd, 'Inport', 2), 'autorouting', 'on');
    add_line(mdl, railVolt{inRail}, port(vinProd, 'Inport', 3), 'autorouting', 'on');
    add_line(mdl, port(vinProd, 'Outport', 1), port(ctl, 'Inport', 1), 'autorouting', 'on');
    iProd = addBlock(mdl, sprintf('IinProd%d', i), 'simulink/Math Operations/Product');
    set_param(iProd, 'Inputs', '3');
    add_line(mdl, stageDuty{i}, port(iProd, 'Inport', 1), 'autorouting', 'on');
    add_line(mdl, enSig, port(iProd, 'Inport', 2), 'autorouting', 'on');
    add_line(mdl, stageCurrent{i}, port(iProd, 'Inport', 3), 'autorouting', 'on');
    add_line(mdl, port(iProd, 'Outport', 1), port(ctlI, 'Inport', 1), 'autorouting', 'on');
  elseif strcmp(stage.kind, 'ldo')
    diff = addBlock(mdl, sprintf('LdoDiff%d', i), 'simulink/Math Operations/Sum');
    set_param(diff, 'Inputs', '+-');
    add_line(mdl, railVolt{inRail}, port(diff, 'Inport', 1), 'autorouting', 'on');
    drop = addBlock(mdl, sprintf('LdoDrop%d', i), 'simulink/Sources/Constant');
    set_param(drop, 'Value', n2s(stage.config.dropoutV));
    add_line(mdl, port(drop, 'Outport', 1), port(diff, 'Inport', 2), 'autorouting', 'on');
    sat1 = addBlock(mdl, sprintf('LdoSat%d', i), 'simulink/Discontinuities/Saturation');
    set_param(sat1, 'LowerLimit', '-1e9', 'UpperLimit', n2s(stage.config.referenceV));
    add_line(mdl, port(diff, 'Outport', 1), port(sat1, 'Inport', 1), 'autorouting', 'on');
    sat2 = addBlock(mdl, sprintf('LdoNonNeg%d', i), 'simulink/Discontinuities/Saturation');
    set_param(sat2, 'LowerLimit', '0', 'UpperLimit', '1e9');
    add_line(mdl, port(sat1, 'Outport', 1), port(sat2, 'Inport', 1), 'autorouting', 'on');
    p = addBlock(mdl, sprintf('LdoEn%d', i), 'simulink/Math Operations/Product');
    set_param(p, 'Inputs', '2');
    add_line(mdl, port(sat2, 'Outport', 1), port(p, 'Inport', 1), 'autorouting', 'on');
    add_line(mdl, enSig, port(p, 'Inport', 2), 'autorouting', 'on');
    add_line(mdl, port(p, 'Outport', 1), port(ctl, 'Inport', 1), 'autorouting', 'on');
    iq = addBlock(mdl, sprintf('LdoIq%d', i), 'simulink/Sources/Constant');
    set_param(iq, 'Value', n2s(stage.config.quiescentA));
    isum = addBlock(mdl, sprintf('LdoIin%d', i), 'simulink/Math Operations/Sum');
    set_param(isum, 'Inputs', '++');
    add_line(mdl, stageCurrent{i}, port(isum, 'Inport', 1), 'autorouting', 'on');
    add_line(mdl, port(iq, 'Outport', 1), port(isum, 'Inport', 2), 'autorouting', 'on');
    add_line(mdl, port(isum, 'Outport', 1), port(ctlI, 'Inport', 1), 'autorouting', 'on');
  end
end

nL = numel(loads);
loadVolt = cell(1, nL); loadCurrent = cell(1, nL);
for i = 1:nL
  load = loads{i};
  name = sprintf('load_%d', i);
  assignin('base', name, timeseries(load.currents(:), load.times(:)));
  fw = addBlock(mdl, sprintf('LoadSrc%d', i), 'simulink/Sources/From Workspace');
  set_param(fw, 'VariableName', name, 'Interpolate', 'on', 'OutputAfterFinalValue', 'Holding final value');
  loadCurrent{i} = port(fw, 'Outport', 1);
  r = addBlock(mdl, sprintf('LoadR%d', i), 'fl_lib/Electrical/Electrical Elements/Resistor');
  set_param(r, 'R', n2s(load.pathR));
  add_line(mdl, railAnchor{double(load.rail) + 1}, port(r, 'LConn', 1), 'autorouting', 'on');
  node = port(r, 'RConn', 1);
  ci = addBlock(mdl, sprintf('LoadI%d', i), 'fl_lib/Electrical/Electrical Sources/Controlled Current Source');
  add_line(mdl, node, port(ci, 'LConn', 1), 'autorouting', 'on');
  add_line(mdl, port(ci, 'RConn', 2), ground, 'autorouting', 'on');
  ps = addBlock(mdl, sprintf('LoadIPS%d', i), sprintf('nesl_utility/Simulink-PS\nConverter'));
  add_line(mdl, loadCurrent{i}, port(ps, 'Inport', 1), 'autorouting', 'on');
  add_line(mdl, port(ps, 'RConn', 1), port(ci, 'RConn', 1), 'autorouting', 'on');
  vs = addBlock(mdl, sprintf('LoadV%d', i), 'fl_lib/Electrical/Electrical Sensors/Voltage Sensor');
  add_line(mdl, node, port(vs, 'LConn', 1), 'autorouting', 'on');
  add_line(mdl, port(vs, 'RConn', 2), ground, 'autorouting', 'on');
  vps = addBlock(mdl, sprintf('LoadVPS%d', i), sprintf('nesl_utility/PS-Simulink\nConverter'));
  add_line(mdl, port(vs, 'RConn', 1), port(vps, 'LConn', 1), 'autorouting', 'on');
  loadVolt{i} = port(vps, 'Outport', 1);
end

channels = cellstr(string(S.channels));
signals = cell(1, numel(channels));
for k = 1:numel(channels)
  name = channels{k};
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
  tw = addBlock(mdl, sprintf('Trace%d', k), 'simulink/Sinks/To Workspace');
  set_param(tw, 'VariableName', sprintf('ch%d', k), 'SampleTime', n2s(S.traceStepS), 'SaveFormat', 'Structure With Time');
  add_line(mdl, sig, port(tw, 'Inport', 1), 'autorouting', 'on');
  signals{k} = sig;
end

set_param(mdl, 'StopTime', n2s(S.stopTimeS), 'Solver', 'ode23t', ...
  'MaxStep', n2s(S.maxStepS), 'RelTol', n2s(S.relTol), 'AbsTol', n2s(S.absTol), ...
  'SaveTime', 'on', 'SaveOutput', 'on');
satBlocks = find_system(mdl, 'BlockType', 'Saturate');
for sk = 1:numel(satBlocks)
  set_param(satBlocks{sk}, 'ZeroCross', 'off');
end
workspaceVars = who('enable_*', 'load_*');
workspacePath = fullfile(outdir, 'harder_closed_loop_native_workspace.mat');
save(workspacePath, workspaceVars{:});
set_param(mdl, 'PreLoadFcn', "load('harder_closed_loop_native_workspace.mat');");
modelPath = fullfile(outdir, 'harder_closed_loop_native.slx');
save_system(mdl, modelPath);
fprintf('MODEL_SAVED=%s\n', modelPath);
out = sim(mdl);
t = [];
Y = [];
for k = 1:numel(channels)
  name = sprintf('ch%d', k);
  if isprop(out, name) || ismethod(out, 'get')
    try
      ts = out.get(name);
    catch
      ts = out.(name);
    end
  else
    ts = evalin('base', name);
  end
  values = squeeze(ts.signals.values);
  if isrow(values), values = values.'; end
  if isempty(t), t = ts.time(:); end
  if numel(ts.time) ~= numel(t) || max(abs(ts.time(:) - t)) > 1e-15
    values = interp1(ts.time(:), values, t, 'linear', 'extrap');
  end
  Y(:, k) = values;
end
writematrix([t Y], fullfile(outdir, 'trace.csv'));
controlIdx = find(startsWith(channels, 'e') | startsWith(channels, 'x') | startsWith(channels, 'd'));
writematrix([t Y(:, controlIdx)], fullfile(outdir, 'control.csv'));
fprintf('MATLAB_VERSION=%s\n', version);
fprintf('SIM_SAMPLES=%d\n', numel(t));
close_system(mdl, 0);
end

function p = port(block, field, index)
ph = get_param(block, 'PortHandles');
p = ph.(field)(index);
end

function b = addBlock(mdl, name, lib)
b = [mdl '/' name];
add_block(lib, b);
set_param(b, 'Position', positionFor());
end

function p = positionFor()
persistent n
if isempty(n), n = 0; end
n = n + 1;
p = [20 + mod(n - 1, 10) * 120, 20 + floor((n - 1) / 10) * 80, 100 + mod(n - 1, 10) * 120, 60 + floor((n - 1) / 10) * 80];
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

function ts = enableTimeseries(startS, softStartS, stopS)
if softStartS <= 0
  if startS <= 0
    t = [0; stopS]; v = [1; 1];
  else
    t = [0; startS; startS + 1e-12; stopS]; v = [0; 0; 1; 1];
  end
else
  if startS <= 0
    t = [0; softStartS; stopS]; v = [0; 1; 1];
  else
    t = [0; startS; startS + softStartS; stopS]; v = [0; 0; 1; 1];
  end
end
ts = timeseries(v, t);
end
