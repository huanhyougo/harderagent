import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  createPowerEdaWritebackProvider,
  inspectPowerEdaHost,
  type PowerEdaAddParallelCapacitorAction,
  type PowerEdaSetPropertyAction,
  type PowerEdaWriteAction,
  type PowerEdaWritebackTarget,
} from '../packages/eda-adapter/src/power-writeback.ts';

const execute = promisify(execFile);
const cliPath = process.env.LCEDA_CLI || 'D:/Program Files/lceda-pro/lceda-pro.exe';
const projectPath = resolve(process.cwd(), '.harder-validation/eda-writeback/Harder EDA Writeback 20261205-1/Harder EDA Writeback 20261205-1.eprj3');
const fixtureScript = fileURLToPath(new URL('./eda-writeback-fixture.js', import.meta.url));
const outDir = resolve(process.cwd(), `.harder-validation/eda-writeback/live-${new Date().toISOString().replace(/[:.]/g, '-')}`);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

async function cli(args: string[], timeoutMs = 180_000): Promise<any> {
  try {
    const { stdout } = await execute(cliPath, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } });
    const envelope = JSON.parse(stdout.trim());
    if (!envelope.ok) throw new Error(envelope.error?.message || 'CLI error');
    return envelope.value;
  } catch (error) {
    const candidate = error as { stdout?: string; message?: string };
    if (candidate.stdout) {
      try { const envelope = JSON.parse(candidate.stdout.trim()); if (!envelope.ok) throw new Error(envelope.error?.message || 'CLI error'); return envelope.value; } catch {}
    }
    throw error;
  }
}

async function fixture(sessionId: string, hostProjectUuid: string, pageUuid: string, args: Record<string, unknown>) {
  return cli(['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--code-file', fixtureScript, '--args', JSON.stringify({ hostProjectUuid, pageUuid, ...args }), '--timeout', '180000']);
}

async function main() {
  await mkdir(outDir, { recursive: true });
  const sessions = await cli(['session', 'list']);
  const session = (sessions as any[]).find(item => item.status === 'alive' && item.origin === 'cli' && item.path && resolve(item.path).toLowerCase() === projectPath.toLowerCase());
  if (!session) throw new Error('No alive CLI session opened at the isolated project path');
  const binding = await inspectPowerEdaHost(() => cliPath, session.sessionId, projectPath);
  if (binding.sessionOrigin !== 'cli' || resolve(binding.sessionPath).toLowerCase() !== projectPath.toLowerCase()) throw new Error('Session binding mismatch');
  if (!binding.pages.length) throw new Error('Project has no pages');
  const pageUuid = binding.pages[0].uuid;
  const target: PowerEdaWritebackTarget = { sessionId: session.sessionId, hostProjectUuid: binding.hostProjectUuid, hostProjectPath: projectPath, pageUuids: binding.pages.map(page => page.uuid), template: 'analog-power-ic' };
  const provider = createPowerEdaWritebackProvider(() => cliPath, { journalDir: join(outDir, 'journal'), collectDiskEvidence: true });
  const log: Array<Record<string, unknown>> = [];
  const record = (step: string, value: unknown) => { log.push({ at: new Date().toISOString(), step, value }); };

  record('binding', binding);
  const reset = await fixture(session.sessionId, binding.hostProjectUuid, pageUuid, { action: 'reset' });
  record('fixture_reset', reset.persist);
  const initial = await provider.readback({ target });
  if (initial.status !== 'ok' || !initial.snapshot) throw new Error(`Initial readback failed: ${initial.error}`);
  const c1 = initial.snapshot.components.find(component => component.refdes === 'C1');
  const c2 = initial.snapshot.components.find(component => component.refdes === 'C2');
  if (!c1 || !c2) throw new Error('Fixture components C1/C2 missing');
  if (!c1.rawPrimitiveId || c1.rawPrimitiveId.includes(':')) throw new Error('rawPrimitiveId is not a real primitive ID');
  record('initial', { sourceHash: initial.sourceHash, netlists: initial.snapshot.netlists, c1: { rawPrimitiveId: c1.rawPrimitiveId, properties: c1.properties, pins: c1.pins }, c2: { rawPrimitiveId: c2.rawPrimitiveId, properties: c2.properties, pins: c2.pins } });

  const valueActions: PowerEdaSetPropertyAction[] = [
    { kind: 'set_property', actionId: 'value', component: { hostId: c1.hostId, rawPrimitiveId: c1.rawPrimitiveId, pageUuid: c1.pageUuid, refdes: c1.refdes }, property: 'Value', before: c1.properties.Value ?? null, after: '22uF' },
    { kind: 'set_property', actionId: 'capf', component: { hostId: c1.hostId, rawPrimitiveId: c1.rawPrimitiveId, pageUuid: c1.pageUuid, refdes: c1.refdes }, property: 'capacitanceF', before: c1.properties.capacitanceF ?? null, after: 22e-6 },
  ];
  const valuePreview = await provider.preview({ target, expectedSourceHash: initial.sourceHash!, actions: valueActions, proposalId: 'live-value' });
  record('value_preview', valuePreview);
  if (valuePreview.status !== 'ready') throw new Error(`Value preview not ready: ${valuePreview.blockedReasons.join('; ')}`);
  const valueApply = await provider.apply({ target, preview: valuePreview, requestId: `live-value-${Date.now()}` });
  record('value_apply', valueApply);
  if (valueApply.status !== 'applied') {
    console.error('value apply verification:', JSON.stringify(valueApply.verification, null, 2));
    console.error('value apply readback:', JSON.stringify(valueApply.readback?.components.find(component => component.hostId === c1.hostId), null, 2));
    throw new Error(`Value apply failed: ${valueApply.error}`);
  }
  const afterValue = await provider.readback({ target });
  const c1After = afterValue.snapshot?.components.find(component => component.hostId === c1.hostId);
  if (c1After?.properties.Value !== '22uF') throw new Error('C1 Value did not read back as 22uF');
  record('value_readback', { sourceHash: afterValue.sourceHash, netlists: afterValue.snapshot?.netlists, c1: c1After?.properties, disk: valueApply.disk });

  // Simulated user edit after apply; undo must refuse and must not overwrite it.
  const manual = await fixture(session.sessionId, binding.hostProjectUuid, pageUuid, { action: 'manual-set', refdes: 'C1', value: '15uF' });
  record('manual_edit', manual);
  const conflictedUndo = await provider.undo({ target, changeToken: valueApply.changeToken!, expectedAfterSourceHash: valueApply.sourceHashAfter!, requestId: `live-undo-conflict-${Date.now()}` });
  record('undo_conflict', conflictedUndo);
  if (conflictedUndo.status !== 'conflict') throw new Error(`Undo after manual edit should conflict, got ${conflictedUndo.status}`);
  const afterConflict = await provider.readback({ target });
  if (afterConflict.snapshot?.components.find(component => component.hostId === c1.hostId)?.properties.Value !== '15uF') throw new Error('Undo conflict overwrote the manual edit');

  // Reset the isolated fixture with the explicit test helper, then prove a clean undo on a fresh change.
  const reset2 = await fixture(session.sessionId, binding.hostProjectUuid, pageUuid, { action: 'reset' });
  record('fixture_reset_after_conflict', reset2.persist);
  const cleanBase = await provider.readback({ target });
  if (cleanBase.status !== 'ok' || !cleanBase.snapshot) throw new Error('Clean base readback failed');
  const cleanC1 = cleanBase.snapshot.components.find(component => component.refdes === 'C1')!;
  const cleanActions: PowerEdaSetPropertyAction[] = [{ kind: 'set_property', actionId: 'clean-value', component: { hostId: cleanC1.hostId, rawPrimitiveId: cleanC1.rawPrimitiveId, pageUuid: cleanC1.pageUuid, refdes: cleanC1.refdes }, property: 'Value', before: cleanC1.properties.Value ?? null, after: '18uF' }];
  const cleanPreview = await provider.preview({ target, expectedSourceHash: cleanBase.sourceHash!, actions: cleanActions });
  if (cleanPreview.status !== 'ready') throw new Error(`Clean preview failed: ${cleanPreview.blockedReasons.join('; ')}`);
  const cleanApply = await provider.apply({ target, preview: cleanPreview, requestId: `live-clean-${Date.now()}` });
  record('clean_apply', cleanApply);
  if (cleanApply.status !== 'applied') throw new Error(`Clean apply failed: ${cleanApply.error}`);
  const cleanUndo = await provider.undo({ target, changeToken: cleanApply.changeToken!, expectedAfterSourceHash: cleanApply.sourceHashAfter!, requestId: `live-clean-undo-${Date.now()}` });
  record('clean_undo', cleanUndo);
  if (cleanUndo.status !== 'undone') throw new Error(`Clean undo failed: ${cleanUndo.error}`);
  const restored = await provider.readback({ target });
  if (restored.snapshot?.components.find(component => component.refdes === 'C1')?.properties.Value !== '10uF') throw new Error('Clean undo did not restore C1=10uF');

  // Real parallel capacitor with an explicit library mapping, then undo by deleting only this app's part/wires.
  const lookup = await fixture(session.sessionId, binding.hostProjectUuid, pageUuid, { action: 'lookup', name: '22UF/25V/0603' });
  record('parallel_lookup', lookup);
  const device = lookup.device;
  const currentC2 = restored.snapshot.components.find(component => component.refdes === 'C2');
  if (!currentC2) throw new Error('C2 missing before parallel add');
  const parallel: PowerEdaAddParallelCapacitorAction = {
    kind: 'add_parallel_capacitor', actionId: 'parallel', anchor: { hostId: currentC2.hostId, rawPrimitiveId: currentC2.rawPrimitiveId, pageUuid: currentC2.pageUuid, refdes: currentC2.refdes },
    device: {
      libraryUuid: device.libraryUuid, deviceUuid: device.uuid, symbolUuid: device.symbolUuid, footprintUuid: device.footprintUuid,
      name: device.name, mpn: device.otherProperty['Manufacturer Part'] || device.name, manufacturer: device.manufacturer,
      supplierPart: device.otherProperty['Supplier Part'] || device.supplierPart,
      properties: { Value: '22uF', capacitanceF: 22e-6, 'Supplier Footprint': device.otherProperty['Supplier Footprint'] || 'C0603' },
    },
    refdes: 'C9', nets: { pin1: 'VCC', pin2: 'GND' }, nonPolarized: true,
  };
  const parallelPreview = await provider.preview({ target, expectedSourceHash: restored.sourceHash!, actions: [parallel] });
  record('parallel_preview', parallelPreview);
  if (parallelPreview.status !== 'ready') throw new Error(`Parallel preview failed: ${parallelPreview.blockedReasons.join('; ')}`);
  const parallelApply = await provider.apply({ target, preview: parallelPreview, requestId: `live-parallel-${Date.now()}` });
  record('parallel_apply', parallelApply);
  if (parallelApply.status !== 'applied') {
    console.error('parallel verification:', JSON.stringify(parallelApply.verification, null, 2));
    console.error('parallel readback:', JSON.stringify(parallelApply.readback?.components.find(component => component.refdes === 'C9'), null, 2));
    throw new Error(`Parallel apply failed: ${parallelApply.error}`);
  }
  const parallelRead = await provider.readback({ target });
  const c9 = parallelRead.snapshot?.components.find(component => component.refdes === 'C9');
  if (!c9) throw new Error('C9 was not written');
  if (!c9.library.deviceUuid) throw new Error('C9 has no project library deviceUuid');
  if (c9.library.libraryUuid !== parallel.device.libraryUuid) throw new Error('C9 libraryUuid mismatch');
  if (c9.bomProperties['Manufacturer Part'] !== parallel.device.mpn) throw new Error('C9 Manufacturer Part mismatch');
  if (parallel.device.supplierPart && c9.bomProperties['Supplier Part'] !== parallel.device.supplierPart) throw new Error('C9 Supplier Part mismatch');
  record('parallel_readback', { c9: { rawPrimitiveId: c9.rawPrimitiveId, properties: c9.properties, library: c9.library, pins: c9.pins, bomProperties: c9.bomProperties }, netlists: parallelRead.snapshot?.netlists, sourceHash: parallelRead.sourceHash, disk: parallelApply.disk });
  const parallelUndo = await provider.undo({ target, changeToken: parallelApply.changeToken!, expectedAfterSourceHash: parallelApply.sourceHashAfter!, requestId: `live-parallel-undo-${Date.now()}` });
  record('parallel_undo', parallelUndo);
  if (parallelUndo.status !== 'undone') {
    console.error('parallel undo:', JSON.stringify({ status: parallelUndo.status, verification: parallelUndo.verification, sourceHashBefore: parallelUndo.sourceHashBefore, sourceHashAfter: parallelUndo.sourceHashAfter, expectedRestoredHash: parallelUndo.expectedRestoredHash, error: parallelUndo.error }, null, 2));
    console.error('parallel undo components:', JSON.stringify(parallelUndo.readback?.components.map(component => ({ refdes: component.refdes, rawPrimitiveId: component.rawPrimitiveId, pins: component.pins, properties: component.properties })), null, 2));
    throw new Error(`Parallel undo failed: ${parallelUndo.error}`);
  }
  const final = await provider.readback({ target });
  if (final.snapshot?.components.some(component => component.refdes === 'C9')) throw new Error('C9 still present after undo');
  const finalC1 = final.snapshot?.components.find(component => component.refdes === 'C1');
  const finalC2 = final.snapshot?.components.find(component => component.refdes === 'C2');
  if (finalC1?.properties.Value !== '10uF' || finalC2?.properties.Value !== '10uF') throw new Error('Final fixture values are not restored');
  for (const component of [finalC1, finalC2]) {
    const nets = new Map(component?.pins.map(pin => [pin.number, pin.net]));
    if (nets.get('1') !== 'VCC' || nets.get('2') !== 'GND') throw new Error(`Final ${component?.refdes} pins are not VCC/GND`);
  }
  const audit = await fixture(session.sessionId, binding.hostProjectUuid, pageUuid, { action: 'audit' });
  record('final_audit', audit);
  record('final_readback', { sourceHash: final.sourceHash, netlists: final.snapshot?.netlists, components: final.snapshot?.components.map(component => ({ refdes: component.refdes, rawPrimitiveId: component.rawPrimitiveId, properties: component.properties, pins: component.pins })) });
  if (audit.part !== 2 || audit.netport !== 0 || audit.netflag !== 0 || audit.wires !== 2) throw new Error(`Clean undo left artifacts: ${JSON.stringify(audit)}`);

  const summary = { ok: true, sessionId: session.sessionId, projectPath, hostProjectUuid: binding.hostProjectUuid, pageUuid, outDir, finalSourceHash: final.sourceHash, finalAudit: audit, log };
  await writeFile(join(outDir, 'live-result.json'), JSON.stringify(summary, null, 2), 'utf8');
  await writeFile(join(outDir, 'live.log.jsonl'), log.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8');
  console.log(JSON.stringify({ ok: true, outDir, finalSourceHash: final.sourceHash, steps: log.map(item => item.step) }, null, 2));
}

main().catch(async error => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  try { await mkdir(outDir, { recursive: true }); await writeFile(join(outDir, 'live-error.txt'), message, 'utf8'); } catch {}
  console.error(message);
  process.exitCode = 1;
});

