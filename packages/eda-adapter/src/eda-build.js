// Headless JLCEDA Pro 4.1.70+ builder for isolated .eprj3 Schematic + PCB generation.
// Never invoked on user-originated desktop sessions; always runs against an isolated headless session.
const input = __CLI__.args || {};

function sleep(ms) {
  return new Promise(resolve => {
    try {
      eda.sys_Timer.setTimeoutTimer('harder-delay-' + Date.now() + '-' + Math.random(), ms, resolve);
    } catch {
      setTimeout(resolve, ms);
    }
  });
}

async function waitProjectReady() {
  await eda.dmt_Project.waitForReady();
  let project = await eda.dmt_Project.getCurrentProjectInfo();
  for (let i = 0; i < 25 && !project; i++) {
    await sleep(200);
    await eda.dmt_Project.waitForReady();
    project = await eda.dmt_Project.getCurrentProjectInfo();
  }
  if (!project) throw new Error('JLCEDA project failed to become ready');
  return project;
}

function normKey(s) {
  return String(s || '').trim().toUpperCase().replace(/^[~#/]+/, '');
}

async function findLibraryDevice(spec, sysLib) {
  if (spec.libraryUuid && spec.deviceUuid) {
    try {
      const exact = await eda.lib_Device.get(spec.deviceUuid, spec.libraryUuid);
      if (exact && exact.uuid) {
        return {
          uuid: exact.uuid,
          libraryUuid: exact.libraryUuid || spec.libraryUuid,
          mpn: exact.property?.otherProperty?.['Manufacturer Part'] || exact.property?.['Manufacturer Part'] || exact.name || spec.query,
          lcsc: exact.supplierId || exact.property?.otherProperty?.['Supplier Part'] || spec.lcsc || null,
          packageName: exact.footprintName || exact.footprint?.name || exact.property?.otherProperty?.['Supplier Footprint'] || '',
          properties: exact.property?.otherProperty || exact.property || {},
        };
      }
    } catch {}
  }

  let candidates = [];
  const lcscMatch = (spec.lcsc || (String(spec.query || '').trim().match(/^C\d+$/i)?.[0]) || '').toUpperCase();
  if (lcscMatch) {
    try {
      candidates = (await eda.lib_Device.searchByProperties({ supplierId: lcscMatch }, undefined, undefined, undefined, 10, 1)) || [];
    } catch {}
  }
  if (!candidates.length && spec.query) {
    try {
      candidates = (await eda.lib_Device.search(spec.query, sysLib, undefined, undefined, 15, 1)) || [];
    } catch {}
    if (!candidates.length) {
      try {
        candidates = (await eda.lib_Device.search(spec.query, undefined, undefined, undefined, 15, 1)) || [];
      } catch {}
    }
  }

  const hasFootprint = d => Boolean(
    d?.footprintUuid
    || d?.footprint?.uuid
    || d?.footprintName
    || d?.association?.footprint
    || d?.property?.Footprint
    || d?.property?.otherProperty?.Footprint
    || d?.property?.otherProperty?.['Supplier Footprint'],
  );
  const picked = candidates.find(hasFootprint) || candidates[0];
  if (!picked || !picked.uuid) {
    throw new Error(`嘉立创库中未找到可用器件：${spec.refdes} (${spec.lcsc || spec.query})`);
  }
  const prop = picked.property?.otherProperty || picked.property || {};
  const lcscRaw = picked.supplierId || prop['Supplier Part'] || lcscMatch || '';
  return {
    uuid: picked.uuid,
    libraryUuid: picked.libraryUuid || sysLib,
    mpn: String(prop['Manufacturer Part'] || picked.name || spec.query),
    lcsc: /^C\d+$/i.test(String(lcscRaw)) ? String(lcscRaw).toUpperCase() : null,
    packageName: String(prop['Supplier Footprint'] || picked.footprintName || picked.footprint?.name || ''),
    properties: prop,
  };
}

function resolvePinNet(pinNumber, pinName, pinNets, totalPins, pinIndex) {
  if (!pinNets || typeof pinNets !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(pinNets, pinNumber)) return pinNets[pinNumber];
  if (pinName && Object.prototype.hasOwnProperty.call(pinNets, pinName)) return pinNets[pinName];
  const nNum = normKey(pinNumber);
  const nName = normKey(pinName);
  const nameTokens = String(pinName || '').split(/[\/,|\s]+/).map(normKey).filter(Boolean);
  for (const [k, v] of Object.entries(pinNets)) {
    const nk = normKey(k);
    if (nk === nNum || (nName && nk === nName) || nameTokens.includes(nk)) return v;
  }
  for (const [k, v] of Object.entries(pinNets)) {
    const nk = normKey(k);
    if (['VDD', 'VCC'].includes(nk) && nameTokens.some(t => /^(VDD\d*|VDDA|VCC\d*)$/.test(t))) return v;
    if (['VSS', 'GND'].includes(nk) && nameTokens.some(t => /^(VSS\d*|VSSA|GND|AGND|PGND)$/.test(t))) return v;
  }
  if (totalPins === 2) {
    const isFirstPin = nNum === '1' || nNum === 'A' || (nNum !== '2' && nNum !== 'K' && pinIndex === 0);
    const isSecondPin = nNum === '2' || nNum === 'K' || (nNum !== '1' && nNum !== 'A' && pinIndex === 1);
    for (const [k, v] of Object.entries(pinNets)) {
      const nk = normKey(k);
      if (isFirstPin && ['1', 'A', 'ANODE', 'POS', '+', 'IN', 'P1'].includes(nk)) return v;
      if (isSecondPin && ['2', 'K', 'CATHODE', 'NEG', '-', 'OUT', 'P2'].includes(nk)) return v;
    }
  }
  return null;
}

if (input.action === 'generate_schematic') {
  const project = await waitProjectReady();
  let allSchs = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];
  let allPages = (await eda.dmt_Schematic.getAllSchematicPagesInfo()) || [];
  let allPcbs = (await eda.dmt_Pcb.getAllPcbsInfo()) || [];
  let allBoards = (await eda.dmt_Board.getAllBoardsInfo()) || [];

  let schUuid = allSchs[0]?.uuid;
  if (!schUuid) {
    schUuid = await eda.dmt_Schematic.createSchematic();
    await eda.dmt_Project.waitForReady();
    allPages = (await eda.dmt_Schematic.getAllSchematicPagesInfo()) || [];
  }
  let pageUuid = allPages.find(p => p.parentSchematicUuid === schUuid || p.schematicUuid === schUuid)?.uuid || allPages[0]?.uuid;
  if (!pageUuid) {
    pageUuid = await eda.dmt_Schematic.createSchematicPage(schUuid);
    await eda.dmt_Project.waitForReady();
  }
  let pcbUuid = allPcbs[0]?.uuid;
  if (!pcbUuid) {
    pcbUuid = await eda.dmt_Pcb.createPcb();
    await eda.dmt_Project.waitForReady();
  }
  let boardName = allBoards[0]?.name || allBoards[0]?.boardName || 'Board1';
  if (!allBoards.length) {
    boardName = (await eda.dmt_Board.createBoard(schUuid, pcbUuid)) || 'Board1';
    await eda.dmt_Project.waitForReady();
  }

  let tabId = pageUuid ? await eda.dmt_EditorControl.openDocument(pageUuid) : null;
  if (!tabId) {
    // Bootstrap seed sheet cannot be opened directly: ask JLCEDA to create native Schematic + PCB + Board!
    const oldBoards = [...allBoards];
    const oldPcbs = [...allPcbs];
    const oldSchs = [...allSchs];
    const oldPageUuids = new Set(allPages.map(p => p.uuid));

    schUuid = await eda.dmt_Schematic.createSchematic();
    await eda.dmt_Project.waitForReady();
    allPages = (await eda.dmt_Schematic.getAllSchematicPagesInfo()) || [];
    pageUuid = allPages.find(p => p.parentSchematicUuid === schUuid || p.schematicUuid === schUuid || !oldPageUuids.has(p.uuid))?.uuid;
    if (!pageUuid) {
      pageUuid = await eda.dmt_Schematic.createSchematicPage(schUuid);
      await eda.dmt_Project.waitForReady();
    }
    pcbUuid = await eda.dmt_Pcb.createPcb();
    await eda.dmt_Project.waitForReady();
    boardName = (await eda.dmt_Board.createBoard(schUuid, pcbUuid)) || 'Board2';
    await eda.dmt_Project.waitForReady();

    for (const b of oldBoards) {
      try { await eda.dmt_Board.deleteBoard(b.name || b.boardName || b.uuid); await eda.dmt_Project.waitForReady(); } catch {}
    }
    for (const p of oldPcbs) {
      if (p.uuid !== pcbUuid) { try { await eda.dmt_Pcb.deletePcb(p.uuid); await eda.dmt_Project.waitForReady(); } catch {} }
    }
    for (const s of oldSchs) {
      if (s.uuid !== schUuid) { try { await eda.dmt_Schematic.deleteSchematic(s.uuid); await eda.dmt_Project.waitForReady(); } catch {} }
    }

    tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
  }
  if (!tabId) throw new Error('无法打开原理图图页');
  await eda.dmt_EditorControl.waitForDocumentReady(tabId);
  await eda.dmt_EditorControl.activateDocument(tabId);

  // Clear any prior components/wires on P1 cleanly so repeated generate_schematic calls are idempotent
  try {
    const oldWires = (await eda.sch_PrimitiveWire.getAll()) || [];
    if (oldWires.length) await eda.sch_PrimitiveWire.delete(oldWires.map(w => w.getState_PrimitiveId()));
  } catch {}
  for (const primType of ['part', 'netport', 'netflag']) {
    try {
      const oldItems = (await eda.sch_PrimitiveComponent.getAll(primType, false)) || [];
      if (oldItems.length) await eda.sch_PrimitiveComponent.delete(oldItems.map(item => item.getState_PrimitiveId()));
    } catch {}
  }

  const sysLib = await eda.lib_LibrariesList.getSystemLibraryUuid();
  const specs = Array.isArray(input.components) ? input.components : [];
  const placedComponents = [];
  const hostComponents = [];
  const unmatchedRequestedPins = [];
  const stubSet = new Set();
  const occupiedEndpoints = new Map();

  for (let idx = 0; idx < specs.length; idx++) {
    const spec = specs[idx];
    const dev = await findLibraryDevice(spec, sysLib);
    const col = idx % 4;
    const row = Math.floor(idx / 4);
    const x = typeof spec.x === 'number' && Number.isFinite(spec.x) ? spec.x : 700 + col * 1150;
    const y = typeof spec.y === 'number' && Number.isFinite(spec.y) ? spec.y : 700 + row * 1050;
    const rot = [0, 90, 180, 270].includes(spec.rotation) ? spec.rotation : 0;

    const created = await eda.sch_PrimitiveComponent.create(
      { libraryUuid: dev.libraryUuid, uuid: dev.uuid },
      x, y, undefined, rot, false, true, true,
    );
    const compId = created.getState_PrimitiveId();
    const otherProp = {};
    const inferredValue = spec.value
      || dev.properties?.Capacitance
      || dev.properties?.Inductance
      || dev.properties?.Resistance
      || String(spec.query || '').match(/\b\d+(?:\.\d+)?\s*(?:pF|nF|uF|µF|μF|nH|uH|µH|μH|mH|mR|ohm|k|K|M)\b/i)?.[0]
      || '';
    if (inferredValue) otherProp.Value = String(inferredValue).replace(/\s+/g, '');
    if (spec.partKind) otherProp.HarderPartKind = String(spec.partKind);
    await eda.sch_PrimitiveComponent.modify(compId, {
      designator: spec.refdes,
      ...(Object.keys(otherProp).length ? { otherProperty: otherProp } : {}),
    });

    const refreshed = await eda.sch_PrimitiveComponent.get(compId);
    const rawPins = (await refreshed.getAllPins()) || [];
    const pinCoords = rawPins.map(p => ({
      num: String(p.getState_PinNumber?.() ?? ''),
      name: String(p.getState_PinName?.() ?? ''),
      px: Number(p.getState_X()),
      py: Number(p.getState_Y()),
      pinRot: Number(p.getState_Rotation?.() ?? NaN),
    }));
    const bodyX = pinCoords.length
      ? (Math.min(...pinCoords.map(pt => pt.px)) + Math.max(...pinCoords.map(pt => pt.px))) / 2
      : Number(refreshed.getState_X());
    const bodyY = pinCoords.length
      ? (Math.min(...pinCoords.map(pt => pt.py)) + Math.max(...pinCoords.map(pt => pt.py))) / 2
      : Number(refreshed.getState_Y());

    const matchedKeys = new Set();
    const pinsOut = [];
    for (let pi = 0; pi < pinCoords.length; pi++) {
      const p = pinCoords[pi];
      const net = resolvePinNet(p.num, p.name, spec.pinNets, pinCoords.length, pi);
      if (net) {
        const nameTokens = String(p.name || '').split(/[\/,|\s]+/).map(normKey).filter(Boolean);
        for (const k of Object.keys(spec.pinNets || {})) {
          const nk = normKey(k);
          const synMatch = (['VDD', 'VCC'].includes(nk) && nameTokens.some(t => /^(VDD\d*|VDDA|VCC\d*)$/.test(t)))
            || (['VSS', 'GND'].includes(nk) && nameTokens.some(t => /^(VSS\d*|VSSA|GND|AGND|PGND)$/.test(t)));
          if (spec.pinNets[k] === net && (nk === normKey(p.num) || nk === normKey(p.name) || nameTokens.includes(nk) || synMatch || pinCoords.length === 2)) {
            matchedKeys.add(k);
          }
        }
        const dx = p.px - bodyX;
        const dy = p.py - bodyY;
        let ux = 0, uy = 0, portRot = 0;
        if (Math.abs(dx) > Math.abs(dy) || (Math.abs(dx) === Math.abs(dy) && dx !== 0)) {
          ux = dx >= 0 ? 1 : -1;
          portRot = dx >= 0 ? 180 : 0;
        } else if (dy !== 0) {
          uy = dy >= 0 ? 1 : -1;
          portRot = dy >= 0 ? 270 : 90;
        } else {
          ux = pi % 2 === 0 ? -1 : 1;
          portRot = ux > 0 ? 180 : 0;
        }
        let stubLen = 90;
        for (let step = 0; step < 5; step++) {
          const candKey = `${Math.round(p.px + ux * stubLen)}:${Math.round(p.py + uy * stubLen)}`;
          const owner = occupiedEndpoints.get(candKey);
          if (!owner || owner === net) {
            occupiedEndpoints.set(candKey, net);
            break;
          }
          stubLen += 35;
        }
        const sx = ux * stubLen;
        const sy = uy * stubLen;
        const stubKey = `${p.px}:${p.py}:${net}`;
        if (!stubSet.has(stubKey)) {
          stubSet.add(stubKey);
          const port = await eda.sch_PrimitiveComponent.createNetPort('BI', net, p.px + sx, p.py + sy, portRot, false);
          const portPins = (await port?.getAllPins?.()) || [];
          const portPin = portPins[0];
          const tx = portPin ? Number(portPin.getState_X()) : p.px + sx;
          const ty = portPin ? Number(portPin.getState_Y()) : p.py + sy;
          const wirePts = (Math.abs(tx - p.px) < 1e-6 || Math.abs(ty - p.py) < 1e-6)
            ? [p.px, p.py, tx, ty]
            : [p.px, p.py, tx, p.py, tx, ty];
          await eda.sch_PrimitiveWire.create(wirePts, net);
        }
      }
      pinsOut.push({
        pinNumber: p.num,
        pinName: p.name,
        x: p.px,
        y: p.py,
        net: net || null,
      });
    }

    for (const reqKey of Object.keys(spec.pinNets || {})) {
      const nk = normKey(reqKey);
      const matched = pinsOut.some(po => {
        if (po.net !== spec.pinNets[reqKey]) return false;
        const toks = String(po.pinName || '').split(/[\/,|\s]+/).map(normKey).filter(Boolean);
        return normKey(po.pinNumber) === nk || normKey(po.pinName) === nk || toks.includes(nk);
      }) || matchedKeys.has(reqKey);
      if (!matched) unmatchedRequestedPins.push(`${spec.refdes}.${reqKey}`);
    }

    placedComponents.push({
      refdes: spec.refdes,
      mpn: dev.mpn,
      lcsc: dev.lcsc,
      packageName: dev.packageName,
      libraryUuid: dev.libraryUuid,
      deviceUuid: dev.uuid,
      x: Number(refreshed.getState_X()),
      y: Number(refreshed.getState_Y()),
      rotation: Number(refreshed.getState_Rotation()),
      pins: pinsOut,
    });

    const cleanProps = {};
    for (const [k, v] of Object.entries({ ...(dev.properties || {}), ...otherProp })) {
      if (['string', 'number', 'boolean'].includes(typeof v)) cleanProps[k] = v;
    }
    if (dev.lcsc) cleanProps['Supplier Part'] = dev.lcsc;
    if (dev.packageName) cleanProps['Supplier Footprint'] = dev.packageName;
    hostComponents.push({
      componentId: compId,
      designator: spec.refdes,
      name: spec.value || dev.mpn,
      mpn: dev.mpn,
      properties: cleanProps,
      library: { libraryUuid: dev.libraryUuid, deviceUuid: dev.uuid, symbolUuid: null, footprintUuid: null },
      pins: pinsOut.map(po => ({ number: po.pinNumber, name: po.pinName, net: po.net, noConnect: false })),
    });
  }

  await eda.sch_Document.save();
  await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 30000 });
  const netlist = String((await eda.sch_Netlist.getNetlist('JLCEDA')) || '');
  const schDrc = await eda.sch_Drc.check(true, false, true);
  const svgFile = await eda.sch_ManufactureData.getSvgFile('harder-schematic');
  if (!svgFile || svgFile.size > 16_000_000) throw new Error('原理图 SVG 导出失败或超出限制');
  const bytes = new Uint8Array(await svgFile.arrayBuffer());
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
  }

  const finalSchs = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];
  const finalPages = (await eda.dmt_Schematic.getAllSchematicPagesInfo()) || [];
  const pageInfo = finalPages.find(p => p.uuid === pageUuid) || { uuid: pageUuid, name: 'P1', parentSchematicUuid: schUuid };
  const schName = finalSchs.find(s => s.uuid === schUuid)?.name || 'Schematic1';

  return {
    hostProjectUuid: project.uuid,
    hostProjectName: project.friendlyName || input.boardTitle || 'HarderBoard',
    schematicUuid: schUuid,
    schematicName: schName,
    pageUuid,
    pageName: pageInfo.name || 'P1',
    pcbUuid,
    boardName: String(boardName || 'Board1'),
    placedComponents,
    hostComponents,
    unmatchedRequestedPins,
    netlist,
    drcViolationCount: Array.isArray(schDrc) ? schDrc.length : (schDrc ? 0 : 1),
    svgFileName: svgFile.name || 'P1.svg',
    svgBase64: btoa(chunks.join('')),
  };
}

if (input.action === 'generate_pcb') {
  const project = await waitProjectReady();
  const allSchs = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];
  let allPcbs = (await eda.dmt_Pcb.getAllPcbsInfo()) || [];
  const schUuid = input.schematicUuid && allSchs.some(s => s.uuid === input.schematicUuid)
    ? input.schematicUuid
    : allSchs[0]?.uuid;
  if (!schUuid) throw new Error('当前工程中没有可同步的原理图，请先生成原理图');

  let pcbUuid = input.pcbUuid && allPcbs.some(p => p.uuid === input.pcbUuid)
    ? input.pcbUuid
    : allPcbs[0]?.uuid;
  if (!pcbUuid) {
    pcbUuid = await eda.dmt_Pcb.createPcb();
    await eda.dmt_Project.waitForReady();
    await eda.dmt_Board.createBoard(schUuid, pcbUuid);
    await eda.dmt_Project.waitForReady();
  }

  const tabId = await eda.dmt_EditorControl.openDocument(pcbUuid);
  if (!tabId) throw new Error('无法打开 PCB 文档');
  await eda.dmt_EditorControl.waitForDocumentReady(tabId);
  await eda.dmt_EditorControl.activateDocument(tabId);

  const imported = Boolean(await eda.pcb_Document.importChanges(schUuid, true));

  try { await eda.pcb_Document.clearRouting(); } catch {}
  try {
    const oldOutlines = (await eda.pcb_PrimitivePolyline.getAll(11)) || [];
    if (oldOutlines.length) {
      await eda.pcb_PrimitivePolyline.delete(oldOutlines.map(o => o.getState_PrimitiveId()));
    }
  } catch {}

  const widthMm = Math.max(15, Math.min(400, Number(input.boardWidthMm) || 50));
  const heightMm = Math.max(15, Math.min(400, Number(input.boardHeightMm) || 40));
  const x0 = 1000;
  const y0 = 1000;
  const wMil = Math.round(eda.sys_Unit.mmToMil(widthMm));
  const hMil = Math.round(eda.sys_Unit.mmToMil(heightMm));

  const outlinePoly = eda.pcb_MathPolygon.createPolygon([
    x0, y0, 'L',
    x0 + wMil, y0,
    x0 + wMil, y0 + hMil,
    x0, y0 + hMil,
    x0, y0,
  ]);
  await eda.pcb_PrimitivePolyline.create('', 11, outlinePoly, 10, false);

  if (input.autoLayout) {
    try {
      const job = await eda.pcb_Document.startAutoLayout();
      for (let i = 0; i < 40; i++) {
        await sleep(500);
        const st = await eda.pcb_Document.getAutoJobStatus(job.jobId);
        if (st && ['completed', 'failed', 'cancelled'].includes(st.state || st.status)) break;
      }
    } catch {}
  }

  const explicitMap = new Map();
  for (const item of Array.isArray(input.placements) ? input.placements : []) {
    if (item && item.refdes) explicitMap.set(String(item.refdes).trim().toUpperCase(), item);
  }

  const compsBefore = (await eda.pcb_PrimitiveComponent.getAll()) || [];
  const roleWeight = ref => {
    const r = String(ref || '').toUpperCase();
    if (/^(J|P|CN|USB|CON)/.test(r)) return 0;
    if (/^(U|IC|Q)/.test(r)) return 1;
    if (/^(L|T|FB)/.test(r)) return 2;
    if (/^C/.test(r)) return 3;
    return 4;
  };
  const sortedComps = [...compsBefore].sort((a, b) => {
    const ra = String(a.getState_Designator() || '');
    const rb = String(b.getState_Designator() || '');
    return roleWeight(ra) - roleWeight(rb) || ra.localeCompare(rb, undefined, { numeric: true });
  });

  const autoComps = sortedComps.filter(c => {
    const ref = String(c.getState_Designator() || '').toUpperCase();
    if (explicitMap.has(ref)) return false;
    if (input.autoLayout) {
      const cx = Number(c.getState_X());
      const cy = Number(c.getState_Y());
      if (cx > x0 + 80 && cx < x0 + wMil - 80 && cy > y0 + 80 && cy < y0 + hMil - 80) return false;
    }
    return true;
  });

  // Clean non-overlapping zone grid inside [marginMm .. widthMm - marginMm]
  const marginMm = Math.min(6, widthMm * 0.15, heightMm * 0.15);
  const usableW = Math.max(8, widthMm - marginMm * 2);
  const usableH = Math.max(8, heightMm - marginMm * 2);
  const cols = Math.max(1, Math.ceil(Math.sqrt(autoComps.length * (usableW / usableH))));
  const rows = Math.max(1, Math.ceil(autoComps.length / cols));

  for (const c of sortedComps) {
    const ref = String(c.getState_Designator() || '');
    const id = c.getState_PrimitiveId();
    const exp = explicitMap.get(ref.toUpperCase());
    if (exp) {
      const edgePad = /^(J|P|CN|USB|CON)/i.test(ref) ? 1.2 : 2.2;
      const clampedX = Math.max(edgePad, Math.min(widthMm - edgePad, Number(exp.xMm)));
      const clampedY = Math.max(edgePad, Math.min(heightMm - edgePad, Number(exp.yMm)));
      await eda.pcb_PrimitiveComponent.modify(id, {
        layer: exp.layer === 'bottom' ? 2 : 1,
        x: x0 + Math.round(eda.sys_Unit.mmToMil(clampedX)),
        y: y0 + Math.round(eda.sys_Unit.mmToMil(clampedY)),
        rotation: Number(exp.rotation) || 0,
      });
    } else {
      const autoIdx = autoComps.indexOf(c);
      if (autoIdx >= 0) {
        const col = autoIdx % cols;
        const row = Math.floor(autoIdx / cols);
        const xMm = cols === 1 ? widthMm / 2 : marginMm + (col + 0.5) * (usableW / cols);
        const yMm = rows === 1 ? heightMm / 2 : marginMm + (row + 0.5) * (usableH / rows);
        await eda.pcb_PrimitiveComponent.modify(id, {
          layer: 1,
          x: x0 + Math.round(eda.sys_Unit.mmToMil(xMm)),
          y: y0 + Math.round(eda.sys_Unit.mmToMil(yMm)),
          rotation: 0,
        });
      }
    }
  }

  await eda.pcb_Document.save();

  let routeState = input.autoRoute === false ? 'skipped' : 'pending';
  if (input.autoRoute !== false) {
    try {
      const layers = (await eda.pcb_Layer.getAllLayers()) || [];
      const signalLayers = layers.filter(l => l.type === 'SIGNAL' && l.layerStatus === 1);
      const padsPre = (await eda.pcb_PrimitivePad.getAll()) || [];
      const detectedPowerNets = new Set(Array.isArray(input.powerNets) ? input.powerNets : []);
      for (const p of padsPre) {
        const net = String(p.getState_Net?.() ?? '');
        if (/^(GND|PGND|AGND|VBUS|VIN|VOUT|VCC|VDD|VBAT|\+\d|\d+V\d*)/i.test(net)) {
          detectedPowerNets.add(net);
        }
      }
      const pwrWidth = Math.max(8, Math.min(80, Number(input.powerTrackWidthMil) || 16));
      const job = await eda.pcb_Document.startAutoRouting({
        optimization: EPCB_AutoRoutingOptimization.ULTRA_FAST,
        existingPrimitiveMode: EPCB_AutoRoutingExistingPrimitiveMode.REMOVE,
        engineConfig: {
          layers: (signalLayers.length ? signalLayers : [{ id: 1 }, { id: 2 }]).map(l => ({ id: l.id })),
          ...(detectedPowerNets.size
            ? { classes: [{ name: 'PWR_AUTO', nets: [...detectedPowerNets], width: pwrWidth, priority: 20 }] }
            : {}),
        },
      });
      for (let i = 0; i < 80; i++) {
        await sleep(500);
        const st = await eda.pcb_Document.getAutoJobStatus(job.jobId);
        const s = st?.state || st?.status;
        if (s && ['completed', 'failed', 'cancelled'].includes(s)) {
          routeState = String(s);
          break;
        }
      }
      if (routeState === 'pending') routeState = 'timeout';
    } catch (err) {
      routeState = 'error:' + String(err?.message || err).slice(0, 80);
    }
  }

  await eda.pcb_Document.save();

  // Dual-layer Copper Pour (GND / pourNet) with safe headless degradation
  const pours = [];
  if (input.copperPour !== false) {
    try {
      const oldPours = (await eda.pcb_PrimitivePour?.getAll?.()) || [];
      if (oldPours.length) {
        await eda.pcb_PrimitivePour.delete(oldPours.map(op => op.getState_PrimitiveId()));
      }
    } catch {}
    try {
      const padsForNet = (await eda.pcb_PrimitivePad.getAll()) || [];
      const boardNets = new Set(padsForNet.map(p => String(p.getState_Net?.() || '')).filter(Boolean));
      const requestedNet = String(input.pourNet || 'GND').trim();
      const chosenPourNet = boardNets.has(requestedNet)
        ? requestedNet
        : ['GND', 'PGND', 'AGND', 'DGND', 'VSS'].find(n => boardNets.has(n)) || null;
      const insetMm = Math.max(0.2, Math.min(5, Number(input.pourInsetMm) || 0.4));
      if (chosenPourNet && eda.pcb_PrimitivePour?.create && widthMm > insetMm * 4 && heightMm > insetMm * 4) {
        const insetMil = Math.round(eda.sys_Unit.mmToMil(insetMm));
        const pourPoly = eda.pcb_MathPolygon.createPolygon([
          x0 + insetMil, y0 + insetMil, 'L',
          x0 + wMil - insetMil, y0 + insetMil,
          x0 + wMil - insetMil, y0 + hMil - insetMil,
          x0 + insetMil, y0 + hMil - insetMil,
          x0 + insetMil, y0 + insetMil,
        ]);
        const createdLayers = [];
        for (const [layerId, layerName] of [[1, 'top'], [2, 'bottom']]) {
          const createdPour = await eda.pcb_PrimitivePour.create(
            chosenPourNet,
            layerId,
            pourPoly,
            'solid',
            false,
            `POUR_${chosenPourNet}_${layerName.toUpperCase()}`,
            1,
            8,
            false,
          );
          if (createdPour) createdLayers.push(layerName);
        }
        let rebuiltOk = false;
        let fillCount = 0;
        try {
          if (typeof eda.pcb_PrimitivePour.rebuildAllCopperRegions === 'function') {
            const poured = (await eda.pcb_PrimitivePour.rebuildAllCopperRegions()) || [];
            fillCount = Array.isArray(poured) ? poured.length : 0;
            rebuiltOk = fillCount > 0;
          }
          if (!rebuiltOk && eda.pcb_PrimitivePoured?.getAll) {
            const allPoured = (await eda.pcb_PrimitivePoured.getAll()) || [];
            fillCount = Array.isArray(allPoured) ? allPoured.length : 0;
            rebuiltOk = fillCount > 0;
          }
        } catch {
          rebuiltOk = false;
        }
        for (const layerName of createdLayers) {
          pours.push({
            layer: layerName,
            net: chosenPourNet,
            insetMm,
            status: rebuiltOk ? 'rebuilt' : 'border_only',
            fillCount,
          });
        }
        await eda.pcb_Document.save();
      }
    } catch {}
  }

  const toMmX = mil => Number(eda.sys_Unit.milToMm(Number(mil) - x0).toFixed(3));
  const toMmY = mil => Number(eda.sys_Unit.milToMm(Number(mil) - y0).toFixed(3));
  const lenMm = mil => Math.max(0.05, Number(eda.sys_Unit.milToMm(Math.abs(Number(mil) || 4)).toFixed(3)));

  const compsAfter = (await eda.pcb_PrimitiveComponent.getAll()) || [];
  const padsRaw = (await eda.pcb_PrimitivePad.getAll()) || [];
  const linesRaw = (await eda.pcb_PrimitiveLine.getAll()) || [];
  let viasRaw = [];
  try { viasRaw = (await eda.pcb_PrimitiveVia.getAll()) || []; } catch {}
  const ratRes = await eda.pcb_Document.getRatlines({ limit: 500 });
  const drcTree = await eda.pcb_Drc.check(true, false, true);
  const drcPassed = Boolean(await eda.pcb_Drc.check(true, false, false));

  const padOwnerByPrimId = new Map();
  const components = compsAfter.map(c => {
    const fp = c.getState_Footprint?.();
    const padsArr = c.getState_Pads?.();
    const refdes = String(c.getState_Designator?.() || '');
    if (Array.isArray(padsArr) && refdes) {
      for (const sp of padsArr) {
        if (sp?.primitiveId) padOwnerByPrimId.set(String(sp.primitiveId), refdes);
      }
    }
    return {
      refdes,
      name: String(c.getState_ManufacturerId?.() || c.getState_Name?.() || ''),
      packageName: String((typeof fp === 'object' && fp?.name) || c.getState_OtherProperty?.()?.['Supplier Footprint'] || ''),
      xMm: toMmX(c.getState_X()),
      yMm: toMmY(c.getState_Y()),
      rotation: Number(c.getState_Rotation?.() || 0),
      layer: Number(c.getState_Layer?.() || 1) === 2 ? 'bottom' : 'top',
      padCount: Array.isArray(padsArr) ? padsArr.length : 0,
    };
  });

  const pads = padsRaw.slice(0, 8000).map(p => {
    const primId = String(p.getState_PrimitiveId?.() || '');
    const padShape = p.getState_Pad?.();
    const shape = Array.isArray(padShape) && padShape[0] ? String(padShape[0]) : 'RECT';
    const wMilPad = Array.isArray(padShape) && Number(padShape[1]) > 0 ? Number(padShape[1]) : 40;
    const hMilPad = Array.isArray(padShape) && Number(padShape[2]) > 0 ? Number(padShape[2]) : wMilPad;
    const layerId = Number(p.getState_Layer?.() || 1);
    const hole = p.getState_Hole?.();
    const pxMm = toMmX(p.getState_X());
    const pyMm = toMmY(p.getState_Y());
    let ownerRef = padOwnerByPrimId.get(primId);
    if (!ownerRef && components.length) {
      let bestDist = Infinity;
      for (const comp of components) {
        const d = Math.hypot(comp.xMm - pxMm, comp.yMm - pyMm);
        if (d < bestDist && d <= 18) {
          bestDist = d;
          ownerRef = comp.refdes;
        }
      }
    }
    return {
      ...(ownerRef ? { refdes: ownerRef } : {}),
      padNumber: String(p.getState_PadNumber?.() || ''),
      net: String(p.getState_Net?.() || ''),
      xMm: pxMm,
      yMm: pyMm,
      widthMm: lenMm(wMilPad),
      heightMm: lenMm(hMilPad),
      rotation: Number(p.getState_Rotation?.() || 0),
      layer: layerId === 1 ? 'top' : layerId === 2 ? 'bottom' : 'multi',
      shape,
      isThroughHole: Boolean(hole && (Array.isArray(hole) ? hole.length > 0 : true)),
    };
  });

  const tracks = linesRaw.slice(0, 15000).map(l => {
    const layerId = Number(l.getState_Layer?.() || 1);
    return {
      net: String(l.getState_Net?.() || ''),
      layer: layerId === 1 ? 'top' : layerId === 2 ? 'bottom' : 'other',
      x1Mm: toMmX(l.getState_StartX()),
      y1Mm: toMmY(l.getState_StartY()),
      x2Mm: toMmX(l.getState_EndX()),
      y2Mm: toMmY(l.getState_EndY()),
      widthMm: lenMm(l.getState_LineWidth?.() || 10),
    };
  });

  const vias = viasRaw.slice(0, 4000).map(v => ({
    net: String(v.getState_Net?.() || ''),
    xMm: toMmX(v.getState_X?.() ?? 0),
    yMm: toMmY(v.getState_Y?.() ?? 0),
    outerDiameterMm: lenMm(v.getState_Diameter?.() ?? 24),
    holeDiameterMm: lenMm(v.getState_HoleDiameter?.() ?? 12),
  }));

  const ratItems = Array.isArray(ratRes?.items) ? ratRes.items : [];
  const ratlines = ratItems.slice(0, 4000).map(r => ({
    net: String(r.net || ''),
    x1Mm: toMmX(r.start?.x ?? 0),
    y1Mm: toMmY(r.start?.y ?? 0),
    x2Mm: toMmX(r.end?.x ?? 0),
    y2Mm: toMmY(r.end?.y ?? 0),
  }));

  const drcList = Array.isArray(drcTree)
    ? drcTree.slice(0, 80).map(item => typeof item === 'string' ? item : JSON.stringify(item).slice(0, 240))
    : [];

  return {
    hostProjectUuid: project.uuid,
    schematicUuid: schUuid,
    pcbUuid,
    boardWidthMm: widthMm,
    boardHeightMm: heightMm,
    importedFromSchematic: imported,
    autoRouted: input.autoRoute !== false,
    routeState,
    components,
    pads,
    tracks,
    vias,
    ratlines,
    pours,
    ratlineCount: typeof ratRes?.total === 'number' ? ratRes.total : ratItems.length,
    trackCount: linesRaw.length,
    drc: {
      passed: drcPassed,
      categoryCount: Array.isArray(drcTree) ? drcTree.length : (drcPassed ? 0 : 1),
      items: drcList,
    },
  };
}

throw new Error('Unsupported eda-build action: ' + String(input.action));
