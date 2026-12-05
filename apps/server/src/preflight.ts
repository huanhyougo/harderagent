import { DrawingPreflightReportSchema, type EdaCapability } from '@harderagent/contracts';
import type { Store } from './store.js';
import { revalidateSelection, validateAnswers } from './selection.js';

export function drawingPreflight(store: Store, projectId: string, eda?: EdaCapability) {
  const ledger = store.requirements.ledger(projectId), state = store.research(projectId);
  const current = !!state && !state.stale && state.revision === ledger.revision;
  let selectionConfirmed = false;
  if (current && state.tasks.length && state.decisions.length) {
    try {
      revalidateSelection(state, validateAnswers(state, state.decisions.at(-1)!.answers));
      selectionConfirmed = state.tasks.every(t => t.status === 'completed' && t.proposal?.selectedId && t.proposal.confirmed && !t.proposal.conflicts.length);
    } catch { /* A legacy confirmation without current contracts is not current approval. */ }
  }
  const requirementsConfirmed = !!ledger.baseline && ledger.snapshot.status === 'confirmed' && ledger.baseline.snapshotId === ledger.snapshot.id;
  const modules = current ? state.tasks : [];
  const fieldGaps = modules.flatMap(t => [...(t.proposal?.unverified ?? []), ...(!t.proposal || !Object.values(t.proposal.electrical).some(v => typeof v === 'number') ? [`${t.module.title}：电气条件及其适用性尚未明确`] : [])]);
  const libraryComplete = modules.length > 0 && modules.every(t => {
    const candidate = state!.candidates.find(c => c.id === t.proposal?.selectedId);
    return candidate?.library.deviceUuid && candidate.library.symbolUuid && candidate.library.footprintUuid;
  });
  const common = { evidenceIds: [] as string[], requirementItemIds: ledger.snapshot.items.map(i => i.id), moduleKeys: modules.map(t => t.module.key) };
  const checks = [
    { ...common, id: 'requirements', status: requirementsConfirmed ? 'passed' : 'unverified', reason: requirementsConfirmed ? '当前需求与集中回答已记录基线' : ledger.inputs.some(i => i.status !== 'processed') ? '仍有未分析或待澄清的原始输入' : '当前需求尚未形成集中确认的基线', nextStep: requirementsConfirmed ? null : '完成必要问题与当前修订的集中确认' },
    { ...common, id: 'selection', status: selectionConfirmed ? 'passed' : 'unverified', reason: selectionConfirmed ? '当前候选和回答已重新核验并记录选型意图' : '当前修订的选型确认尚未完成或已失效', nextStep: selectionConfirmed ? null : '处理已知冲突并确认当前候选' },
    { ...common, id: 'modules', status: modules.length && modules.every(t => t.proposal?.candidateIds.length) ? 'passed' : 'failed', reason: modules.length ? '逐模块核对提案与候选是否存在' : '尚无当前修订的有效模块，不能用空方案生成图纸', nextStep: modules.length ? null : '先形成有效模块和器件提案' },
    { ...common, id: 'electrical', status: modules.length && !fieldGaps.length && modules.every(t => t.proposal && !t.proposal.conflicts.length) ? 'passed' : 'unverified', reason: fieldGaps.length ? `电气证据、接口或预算仍有 ${fieldGaps.length} 项未核验：${fieldGaps.slice(0, 3).join('；')}` : '按候选字段、接口类型和当前回答核对电气条件', nextStep: fieldGaps.length ? '补充适用资料、逐字段来源和未知电气条件' : null },
    { ...common, id: 'library', status: libraryComplete ? 'passed' : 'unverified', reason: libraryComplete ? '当前候选具备符号和封装关联' : '有器件尚未完整绑定实际库符号与封装', nextStep: libraryComplete ? null : '选择带完整库关联的器件' },
    { ...common, id: 'mapping', status: 'unverified', reason: '符号引脚到封装焊盘的实际映射尚未核验', nextStep: '读取并核对真实封装几何和引脚—焊盘映射' },
    { ...common, id: 'host', status: eda?.status === 'missing' || eda?.status === 'blocked' ? 'failed' : 'unverified', reason: eda?.reason ?? '宿主写入、回读和保存重开能力尚未实测', nextStep: '在独立工程验证当前版本的创建、连线、回读与保存重开' },
  ];
  return DrawingPreflightReportSchema.parse({ projectId, revision: ledger.revision, requirementSnapshotId: ledger.snapshot.id,
    requirementsConfirmed, selectionConfirmed, drawingReady: checks.every(c => c.status === 'passed'), checks, createdAt: new Date().toISOString() });
}

export function designMarkdown(bundle: { exportedAt: string; exportSnapshotId: string; project: { name: string; revision: number }; requirements: ReturnType<Store['requirements']['ledger']>; research: ReturnType<Store['research']>; preflight: ReturnType<typeof drawingPreflight> }): string {
  const escape = (value: unknown) => String(value ?? '未知').replaceAll('|', '\\|').replaceAll('\r', '').replaceAll('\n', ' ');
  const lines = [`# ${escape(bundle.project.name)}：设计摘要`, '', `修订：R${bundle.project.revision} · 生成时间：${bundle.exportedAt} · 导出快照：${bundle.exportSnapshotId}`, '', '## 有效需求', '', '| 需求 | 值与单位 | 来源 | 核验 |', '|---|---|---|---|'];
  for (const i of bundle.requirements.snapshot.items) lines.push(`| ${escape(i.name)} | ${escape(typeof i.value === 'object' && i.value !== null ? `${i.value.min}–${i.value.max}` : i.value)} ${escape(i.unit ?? '')} | ${escape(i.source.kind)} / ${escape(i.source.referenceId)} | ${i.verification} |`);
  lines.push('', '## 用户有效规则', '', ...bundle.requirements.constraintSnapshot.constraints.map(r => `- ${r.strength === 'required' ? '必须满足' : '尽量满足'}：${escape(r.text)}`), '', '## 模块与候选', '', '| 模块 | 当前候选 | 封装 | 映射 |', '|---|---|---|---|');
  for (const task of bundle.research?.tasks ?? []) {
    const c = bundle.research!.candidates.find(c => c.id === (task.proposal?.selectedId ?? task.proposal?.recommendedId));
    lines.push(`| ${escape(task.module.title)} | ${escape(c?.mpn)} | ${escape(c?.packageName)} | ${c?.library.mapping ?? '未核验'} |`);
  }
  lines.push('', '## 集中回答', '', ...bundle.requirements.snapshot.questions.map(q => `- ${escape(q.question)}：${escape(q.answer)}`), '', '## 绘图前置检查', '', `需求已确认：${bundle.preflight.requirementsConfirmed ? '是' : '否'}；选型已确认：${bundle.preflight.selectionConfirmed ? '是' : '否'}；绘图条件满足：${bundle.preflight.drawingReady ? '是' : '否'}。`, '', ...bundle.preflight.checks.map(c => `- ${c.status}：${escape(c.reason)}${c.nextStep ? `；下一步：${escape(c.nextStep)}` : ''}`), '', '未执行新图生成、网表/DRC、保存重开、仿真或实物验证。', '');
  return lines.join('\n');
}
