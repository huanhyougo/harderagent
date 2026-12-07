import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { LocalEdaDiscoverySchema, type LocalEdaDiscovery, type PowerDesign } from '@harderagent/contracts';
import { createApp } from '../apps/server/src/app.js';

function encodeDataStr(rows: unknown[]): string {
  const text = rows.map(row => JSON.stringify(row)).join('\n');
  return `base64${gzipSync(Buffer.from(text, 'utf8')).toString('base64')}`;
}

function createSyntheticEprj2(filePath: string) {
  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE projects (uuid TEXT, name TEXT, friendly_name TEXT);
    CREATE TABLE components (uuid TEXT, title TEXT, dataStr TEXT);
    CREATE TABLE devices (uuid TEXT, title TEXT, display_title TEXT);
    CREATE TABLE attributes (device_uuid TEXT, key TEXT, value TEXT);
    CREATE TABLE documents (uuid TEXT, title TEXT, display_title TEXT, docType INTEGER, schematic_uuid TEXT, dataStr TEXT);
  `);

  db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run('proj-eprj2-001', 'foc-demo', 'FOC 控制板实验夹具');

  // Symbol 1: Two-pin passive (pin 1 at -20,0; pin 2 at +20,0)
  const symPassive = encodeDataStr([
    ['DOCTYPE', 'SYM', '1.1'],
    ['PART', '0.1', {}],
    ['PIN', 'p1', 1, null, -20, 0, 10, 0, null, 0, 0],
    ['ATTR', 'a1', 'p1', 'NUMBER', '1'],
    ['ATTR', 'a2', 'p1', 'NAME', '1'],
    ['PIN', 'p2', 1, null, 20, 0, 10, 180, null, 0, 0],
    ['ATTR', 'a3', 'p2', 'NUMBER', '2'],
    ['ATTR', 'a4', 'p2', 'NAME', '2'],
  ]);
  db.prepare('INSERT INTO components VALUES (?, ?, ?)').run('sym-passive', 'Passive2P', symPassive);

  // Symbol 2: Net flag (1 pin at 0,0)
  const symFlag = encodeDataStr([
    ['DOCTYPE', 'SYM', '1.1'],
    ['PART', '0.1', {}],
    ['PIN', 'pf1', 1, null, 0, 0, 0, 0, null, 0, 0],
    ['ATTR', 'af1', 'pf1', 'NUMBER', '1'],
    ['ATTR', 'af2', 'pf1', 'NAME', '1'],
  ]);
  db.prepare('INSERT INTO components VALUES (?, ?, ?)').run('sym-flag', 'NetFlag', symFlag);

  // Symbol 3: Buck LM5164 (VIN at -30,0; SW at 30,0; GND at 0,20; RON at -30,20; FB at 30,20)
  const symBuck = encodeDataStr([
    ['DOCTYPE', 'SYM', '1.1'],
    ['PART', '0.1', {}],
    ['PIN', 'pb1', 1, null, -30, 0, 10, 0, null, 0, 0],
    ['ATTR', 'ab1', 'pb1', 'NUMBER', '2'], ['ATTR', 'ab2', 'pb1', 'NAME', 'VIN'],
    ['PIN', 'pb2', 1, null, 30, 0, 10, 180, null, 0, 0],
    ['ATTR', 'ab3', 'pb2', 'NUMBER', '8'], ['ATTR', 'ab4', 'pb2', 'NAME', 'SW'],
    ['PIN', 'pb3', 1, null, 0, 20, 10, 270, null, 0, 0],
    ['ATTR', 'ab5', 'pb3', 'NUMBER', '1'], ['ATTR', 'ab6', 'pb3', 'NAME', 'GND'],
    ['PIN', 'pb4', 1, null, -30, 20, 10, 0, null, 0, 0],
    ['ATTR', 'ab7', 'pb4', 'NUMBER', '4'], ['ATTR', 'ab8', 'pb4', 'NAME', 'RON'],
    ['PIN', 'pb5', 1, null, 30, 20, 10, 180, null, 0, 0],
    ['ATTR', 'ab9', 'pb5', 'NUMBER', '5'], ['ATTR', 'ab10', 'pb5', 'NAME', 'FB'],
  ]);
  db.prepare('INSERT INTO components VALUES (?, ?, ?)').run('sym-buck', 'LM5164', symBuck);

  // Symbol 4: LDO AMS1117-3.3V (VIN at -20,0; VOUT at 20,0; ADJ/VSS at 0,20)
  const symLdo = encodeDataStr([
    ['DOCTYPE', 'SYM', '1.1'],
    ['PART', '0.1', {}],
    ['PIN', 'pl1', 1, null, -20, 0, 10, 0, null, 0, 0],
    ['ATTR', 'al1', 'pl1', 'NUMBER', '3'], ['ATTR', 'al2', 'pl1', 'NAME', 'VIN'],
    ['PIN', 'pl2', 1, null, 20, 0, 10, 180, null, 0, 0],
    ['ATTR', 'al3', 'pl2', 'NUMBER', '2'], ['ATTR', 'al4', 'pl2', 'NAME', 'VOUT'],
    ['PIN', 'pl3', 1, null, 0, 20, 10, 270, null, 0, 0],
    ['ATTR', 'al5', 'pl3', 'NUMBER', '1'], ['ATTR', 'al6', 'pl3', 'NAME', 'ADJ/VSS'],
  ]);
  db.prepare('INSERT INTO components VALUES (?, ?, ?)').run('sym-ldo', 'AMS1117-3.3', symLdo);

  // Symbol 5: Multi-unit MCU STM32G431 (Part 0.1 GPIO, Part 0.2 Power VDD/VSS)
  const symMcu = encodeDataStr([
    ['DOCTYPE', 'SYM', '1.1'],
    ['PART', '0.1', {}],
    ['PIN', 'pm1', 1, null, 20, 0, 10, 0, null, 0, 0],
    ['ATTR', 'am1', 'pm1', 'NUMBER', '10'], ['ATTR', 'am2', 'pm1', 'NAME', 'PA0'],
    ['PART', '0.2', {}],
    ['PIN', 'pm2', 1, null, -20, 0, 10, 0, null, 0, 0],
    ['ATTR', 'am3', 'pm2', 'NUMBER', '1'], ['ATTR', 'am4', 'pm2', 'NAME', 'VDD'],
    ['PIN', 'pm3', 1, null, 0, 20, 10, 270, null, 0, 0],
    ['ATTR', 'am5', 'pm3', 'NUMBER', '2'], ['ATTR', 'am6', 'pm3', 'NAME', 'VSS'],
  ]);
  db.prepare('INSERT INTO components VALUES (?, ?, ?)').run('sym-mcu', 'STM32G431', symMcu);

  // Symbol 6: USB-C Input (VBUS at 20,0; GND at 0,20)
  const symUsb = encodeDataStr([
    ['DOCTYPE', 'SYM', '1.1'],
    ['PART', '0.1', {}],
    ['PIN', 'pu1', 1, null, 20, 0, 10, 0, null, 0, 0],
    ['ATTR', 'au1', 'pu1', 'NUMBER', 'A4'], ['ATTR', 'au2', 'pu1', 'NAME', 'VBUS'],
    ['PIN', 'pu2', 1, null, 0, 20, 10, 270, null, 0, 0],
    ['ATTR', 'au3', 'pu2', 'NUMBER', 'A1'], ['ATTR', 'au4', 'pu2', 'NAME', 'GND'],
  ]);
  db.prepare('INSERT INTO components VALUES (?, ?, ?)').run('sym-usb', 'USB-C', symUsb);

  // Devices & attributes
  const addDev = (uuid: string, title: string, sym: string, mpn: string, val = '') => {
    db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run(uuid, title, title);
    db.prepare('INSERT INTO attributes VALUES (?, ?, ?)').run(uuid, 'Symbol', sym);
    if (mpn) db.prepare('INSERT INTO attributes VALUES (?, ?, ?)').run(uuid, 'Manufacturer Part', mpn);
    if (val) db.prepare('INSERT INTO attributes VALUES (?, ?, ?)').run(uuid, 'Value', val);
  };
  addDev('dev-usb', 'USB-TYPE-C', 'sym-usb', 'TYPE-C-16P');
  addDev('dev-buck', 'LM5164DDAR', 'sym-buck', 'LM5164DDAR');
  addDev('dev-ind', '68uH', 'sym-passive', 'PSPMAA0605H-680M', '68uH');
  addDev('dev-cap12', '47uF/25V', 'sym-passive', 'GRM32ER61E476KE15L', '47uF/25V');
  addDev('dev-cap33', '10uF/16V', 'sym-passive', 'GRM188R61C106MA73D', '10uF/16V');
  addDev('dev-ldo', 'AMS1117-3.3V', 'sym-ldo', 'AMS1117-3.3V');
  addDev('dev-mcu', 'STM32G431CBT6', 'sym-mcu', 'STM32G431CBT6');

  // Schematic sheet:
  // USB1 at (100,100) -> VBUS at (120,100), GND at (100,120)
  // U1 Buck at (200,100) -> VIN at (170,100), SW at (230,100), GND at (200,120)
  // L1 68uH at (280,100) -> p1 at (260,100), p2 at (300,100)
  // C1 47uF at (340,120) rot=90 -> mx=-20,0 -> cos=0,sin=1 -> rx=340, ry=100; p2=(20,0)->rx=340, ry=140
  // U2 LDO at (400,100) -> VIN at (380,100), VOUT at (420,100), ADJ/VSS at (400,120)
  // C2 10uF at (460,120) rot=90 -> p1=(460,100), p2=(460,140)
  // U3.1 MCU GPIO at (600,300) -> PA0 at (620,300)
  // U3.2 MCU Power at (520,100) -> VDD at (500,100), VSS at (520,120)
  const docData = encodeDataStr([
    ['DOCTYPE', 'SCH', '1.1'],
    ['COMPONENT', 'c_usb', '0.1', 100, 100, 0, 0, {}, 0],
    ['ATTR', 'ca1', 'c_usb', 'Designator', 'USB1'], ['ATTR', 'ca2', 'c_usb', 'Device', 'dev-usb'],
    ['COMPONENT', 'c_u1', '0.1', 200, 100, 0, 0, {}, 0],
    ['ATTR', 'ca3', 'c_u1', 'Designator', 'U1'], ['ATTR', 'ca4', 'c_u1', 'Device', 'dev-buck'],
    ['COMPONENT', 'c_l1', '0.1', 280, 100, 0, 0, {}, 0],
    ['ATTR', 'ca5', 'c_l1', 'Designator', 'L1'], ['ATTR', 'ca6', 'c_l1', 'Device', 'dev-ind'], ['ATTR', 'ca6v', 'c_l1', 'Value', '68uH'],
    ['COMPONENT', 'c_c1', '0.1', 340, 120, 90, 0, {}, 0],
    ['ATTR', 'ca7', 'c_c1', 'Designator', 'C1'], ['ATTR', 'ca8', 'c_c1', 'Device', 'dev-cap12'], ['ATTR', 'ca8v', 'c_c1', 'Value', '47uF/25V'],
    ['COMPONENT', 'c_u2', '0.1', 400, 100, 0, 0, {}, 0],
    ['ATTR', 'ca9', 'c_u2', 'Designator', 'U2'], ['ATTR', 'ca10', 'c_u2', 'Device', 'dev-ldo'],
    ['COMPONENT', 'c_c2', '0.1', 460, 120, 90, 0, {}, 0],
    ['ATTR', 'ca11', 'c_c2', 'Designator', 'C2'], ['ATTR', 'ca12', 'c_c2', 'Device', 'dev-cap33'], ['ATTR', 'ca12v', 'c_c2', 'Value', '10uF/16V'],
    ['COMPONENT', 'c_u3a', '0.1', 600, 300, 0, 0, {}, 0],
    ['ATTR', 'ca13', 'c_u3a', 'Designator', 'U3'], ['ATTR', 'ca14', 'c_u3a', 'Device', 'dev-mcu'],
    ['COMPONENT', 'c_u3b', '0.2', 520, 100, 0, 0, {}, 0],
    ['ATTR', 'ca15', 'c_u3b', 'Designator', 'U3'], ['ATTR', 'ca16', 'c_u3b', 'Device', 'dev-mcu'],

    // Net flags
    ['COMPONENT', 'nf_vin', '0.1', 150, 100, 0, 0, {}, 0],
    ['ATTR', 'nfa1', 'nf_vin', 'Symbol', 'sym-flag'], ['ATTR', 'nfa2', 'nf_vin', 'Global Net Name', 'VBUS_24V'],
    ['COMPONENT', 'nf_12v', '0.1', 340, 100, 0, 0, {}, 0],
    ['ATTR', 'nfa3', 'nf_12v', 'Symbol', 'sym-flag'], ['ATTR', 'nfa4', 'nf_12v', 'Global Net Name', '+12V'],
    ['COMPONENT', 'nf_3v3', '0.1', 460, 100, 0, 0, {}, 0],
    ['ATTR', 'nfa5', 'nf_3v3', 'Symbol', 'sym-flag'], ['ATTR', 'nfa6', 'nf_3v3', 'Global Net Name', '+3.3V'],
    ['COMPONENT', 'nf_gnd1', '0.1', 100, 140, 0, 0, {}, 0],
    ['ATTR', 'nfa7', 'nf_gnd1', 'Symbol', 'sym-flag'], ['ATTR', 'nfa8', 'nf_gnd1', 'Global Net Name', 'GND'],

    // Wires (including T-junctions along y=100 and y=140!)
    ['WIRE', 'w_in', [[120, 100, 170, 100]]],
    ['WIRE', 'w_sw', [[230, 100, 260, 100]]],
    ['WIRE', 'w_12v', [[300, 100, 380, 100]]],
    ['WIRE', 'w_3v3', [[420, 100, 500, 100]]],
    ['WIRE', 'w_gnd_bus', [[100, 140, 520, 140]]],
    ['WIRE', 'w_gnd_usb', [[100, 120, 100, 140]]],
    ['WIRE', 'w_gnd_u1', [[200, 120, 200, 140]]],
    ['WIRE', 'w_gnd_u2', [[400, 120, 400, 140]]],
    ['WIRE', 'w_gnd_u3', [[520, 120, 520, 140]]],
    ['WIRE', 'w_pa0', [[620, 300, 650, 300]]],
    ['COMPONENT', 'nf_pa0', '0.1', 650, 300, 0, 0, {}, 0],
    ['ATTR', 'nfa9', 'nf_pa0', 'Symbol', 'sym-flag'], ['ATTR', 'nfa10', 'nf_pa0', 'Global Net Name', 'PA0_PWM'],
  ]);
  db.prepare('INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?)').run('page-foc-1', 'P1', '主控与供电', 1, 'sch-foc-1', docData);
  db.close();
}

test('原生 .eprj2 SQLite 归档直读支持多单元符号合并、T 型导线节点、工程值解析与工作区路由导入', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'harder-eprj2-test-'));
  const eprj2Path = join(dir, 'FOC_Control_Board.eprj2');
  createSyntheticEprj2(eprj2Path);

  const created = await createApp({
    dataDir: join(dir, 'data'),
    settings: { modelProtocol: 'openai', modelBaseUrl: 'https://api.openai.com/v1', modelName: '', cliPath: 'C:/test/client.exe' },
    edaProbe: async (cliPath: string) => ({ cliPath, installed: true, version: '4.1.126', minimumVersion: '4.1.60', status: 'blocked' as const, checkedAt: new Date().toISOString(), reason: '测试替身' }),
    powerProvider: {
      sessions: async () => [{ sessionId: 'sess-real-1', status: 'alive', origin: 'user', path: null, title: 'LCEDA-Pro', headless: false, pid: 12345, createdAt: '2026-12-06T00:00:00Z' } as any],
      context: async () => { throw new Error('unused'); },
      read: async () => { throw new Error('unused'); },
    },
    modelTimeoutMs: 1000,
  });
  t.after(async () => {
    await created.app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const discoveryRes = await created.app.inject({ method: 'GET', url: '/api/eda/local-projects' });
  assert.equal(discoveryRes.statusCode, 200, discoveryRes.body);
  const discovery = LocalEdaDiscoverySchema.parse(discoveryRes.json());
  assert.equal(discovery.sessions.length, 1);
  assert.equal(discovery.sessions[0].sessionId, 'sess-real-1');

  const projRes = await created.app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'EPRJ2 直读测试' } });
  assert.equal(projRes.statusCode, 201);
  const proj = projRes.json() as { id: string };

  const badRes = await created.app.inject({
    method: 'POST',
    url: `/api/projects/${proj.id}/power/import-archive`,
    payload: { baseRevision: 0, template: 'mcu-digital-control', filePath: join(dir, 'missing.eprj3') },
  });
  assert.equal(badRes.statusCode, 503);

  const importRes = await created.app.inject({
    method: 'POST',
    url: `/api/projects/${proj.id}/power/import-archive`,
    payload: { baseRevision: 0, template: 'mcu-digital-control', filePath: eprj2Path },
  });
  assert.equal(importRes.statusCode, 201, importRes.body);
  const design = importRes.json() as PowerDesign;

  // Multi-unit U3.1 (PA0_PWM) + U3.2 (VDD -> +3.3V, VSS -> GND) merged into single U3 load on +3.3V!
  const u3Parts = design.graph.parts.filter(p => p.refdes === 'U3');
  assert.equal(u3Parts.length, 1);
  assert.equal(u3Parts[0].pins.length, 3);
  const loadU3 = design.graph.loads.find(l => l.id === 'load:U3')!;
  assert.ok(loadU3, 'U3 load must exist');
  const rail3v3 = design.graph.rails.find(r => r.net === '+3.3V')!;
  assert.equal(loadU3.railId, rail3v3.id, 'U3 load must bind to +3.3V VDD pin, not PA0_PWM GPIO');
  assert.equal(rail3v3.kind, 'converted');
  assert.equal(rail3v3.voltageTypicalV, 3.3);

  // Buck U1 + L1 68uH -> +12V, LDO U2 -> +3.3V
  const stageBuck = design.graph.stages.find(s => s.refdes === 'U1')!;
  assert.equal(stageBuck.kind, 'buck');
  const rail12v = design.graph.rails.find(r => r.net === '+12V')!;
  assert.equal(stageBuck.outputRailId, rail12v.id);
  assert.ok(!stageBuck.unknownFields.includes('pinRoles'), `RON pin should resolve cleanly, got: ${stageBuck.unknownFields.join(',')}`);

  const stageLdo = design.graph.stages.find(s => s.refdes === 'U2')!;
  assert.equal(stageLdo.kind, 'ldo');
  assert.equal(stageLdo.inputRailId, rail12v.id);
  assert.equal(stageLdo.outputRailId, rail3v3.id);
  assert.ok(!stageLdo.unknownFields.includes('pinRoles'), `ADJ/VSS pin should resolve cleanly, got: ${stageLdo.unknownFields.join(',')}`);

  // Engineering Value parsing for L1 (68uH) and C1 (47uF/25V) & C2 (10uF/16V)
  const indPart = design.graph.parts.find(p => p.refdes === 'L1')!;
  assert.ok(Math.abs((indPart.model.inductanceH ?? 0) - 68e-6) < 1e-12);
  const cap1 = design.graph.decoupling.find(c => c.refdes === 'C1')!;
  assert.ok(Math.abs(cap1.nominalF - 47e-6) < 1e-12);
  assert.equal(cap1.ratedVoltageV, 25);
  const cap2 = design.graph.decoupling.find(c => c.refdes === 'C2')!;
  assert.ok(Math.abs(cap2.nominalF - 10e-6) < 1e-12);
  assert.equal(cap2.ratedVoltageV, 16);
});
