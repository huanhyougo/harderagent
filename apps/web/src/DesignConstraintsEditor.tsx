import { useEffect, useRef, useState } from 'react';
import { DesignSettingsSchema, RequirementLedgerSchema, UpdateDesignSettingsSchema, type DesignSettings, type Project, type RequirementLedger } from '@harderagent/contracts';
import { Plus, Trash2, SlidersHorizontal } from 'lucide-react';
import { api } from './api';

export function DesignConstraintsEditor({ project, busyRun, onApplied }: { project: Project | null; busyRun: boolean; onApplied: () => Promise<void> }) {
  const [saved, setSaved] = useState<DesignSettings | null>(null);
  const [rules, setRules] = useState<DesignSettings['constraints']>([]);
  const [current, setCurrent] = useState<RequirementLedger | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const attempt = useRef<{ signature: string; requestId: string } | null>(null);
  useEffect(() => {
    let active = true;
    Promise.all([api('/settings/design', DesignSettingsSchema), project ? api(`/projects/${project.id}/requirements`, RequirementLedgerSchema) : Promise.resolve(null)])
      .then(([settings, ledger]) => { if (active) { setSaved(settings); setRules(settings.constraints); setCurrent(ledger); } })
      .catch(e => { if (active) setNotice(e.message); });
    return () => { active = false; };
  }, [project?.id]);
  const dirty = !!saved && JSON.stringify(rules) !== JSON.stringify(saved.constraints);
  const enabled = saved?.constraints.filter(r => r.enabled) ?? [];
  const changed = !!current && JSON.stringify(enabled) !== JSON.stringify(current.constraintSnapshot.constraints);
  const requestId = (signature: string) => {
    if (attempt.current?.signature !== signature) attempt.current = { signature, requestId: crypto.randomUUID() };
    return attempt.current.requestId;
  };
  async function save() {
    if (!saved || busy) return;
    setBusy(true); setNotice(''); setPreview(false);
    try {
      const payload = UpdateDesignSettingsSchema.parse({ requestId: requestId(JSON.stringify({ revision: saved.revision, rules })), baseRevision: saved.revision, constraints: rules });
      const result = await api('/settings/design', DesignSettingsSchema, 'PUT', payload);
      setSaved(result); setRules(result.constraints); attempt.current = null;
      setNotice('设计规则已保存，作为新工程默认；已有工程保留原规则。');
    } catch (e) { setNotice(e instanceof Error && e.name === 'ZodError' ? '规则内容不能为空，每条最多 2000 字，最多 100 条。' : (e as Error).message); }
    finally { setBusy(false); }
  }
  async function apply() {
    if (!project || !current || !saved || busy) return;
    setBusy(true); setNotice('');
    try {
      const payload = { requestId: requestId(`apply:${project.id}:${current.revision}:${saved.revision}`), baseRevision: current.revision, settingsRevision: saved.revision };
      const result = await api(`/projects/${project.id}/design-constraints/apply`, RequirementLedgerSchema, 'POST', payload);
      setCurrent(result); attempt.current = null; setPreview(false);
      await onApplied(); setNotice('已应用到当前工程，受影响的方案与选型需要重新核对。');
    } catch (e) { setNotice((e as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="design-constraints" aria-label="设计偏好与附加约束">
    <div className="settings-section-label"><SlidersHorizontal size={17} /><h3>设计偏好与附加约束</h3></div>
    <p className="field-help">用日常语言补充你的规则。没有附加规则也可以直接描述目标。明确的工程要求优先于通用偏好；硬约束冲突时会集中提出。</p>
    {rules.map((rule, index) => <div className="design-rule" key={rule.id}>
      <label className="field">附加约束 {index + 1}<textarea aria-label={`附加约束 ${index + 1}`} rows={2} value={rule.text} maxLength={2000} disabled={busy} onChange={e => { setRules(rules.map(r => r.id === rule.id ? { ...r, text: e.target.value } : r)); setPreview(false); }} /></label>
      <div className="design-rule-actions"><label className="settings-checkbox"><input type="checkbox" checked={rule.enabled} disabled={busy} onChange={e => { setRules(rules.map(r => r.id === rule.id ? { ...r, enabled: e.target.checked } : r)); setPreview(false); }} />启用规则 {index + 1}</label>
        <label>规则强度 {index + 1}<select aria-label={`规则强度 ${index + 1}`} value={rule.strength} disabled={busy} onChange={e => { setRules(rules.map(r => r.id === rule.id ? { ...r, strength: e.target.value as 'preference' | 'required' } : r)); setPreview(false); }}><option value="preference">尽量满足</option><option value="required">必须满足</option></select></label>
        <button className="button small" disabled={busy} aria-label={`删除规则 ${index + 1}`} onClick={() => { setRules(rules.filter(r => r.id !== rule.id)); setPreview(false); }}><Trash2 size={14} />删除</button></div>
    </div>)}
    {saved && <div className="design-rule-buttons"><button className="button small" disabled={busy || rules.length >= 100} onClick={() => { setRules([...rules, { id: crypto.randomUUID(), text: '', enabled: true, strength: 'preference' }]); setPreview(false); }}><Plus size={14} />新增规则</button><button className="button small" disabled={busy || !dirty} onClick={save}>保存设计规则</button></div>}
    {project && current && <div className="design-rule-apply"><p className="field-help">当前工程「{project.name}」使用 {current.constraintSnapshot.constraints.length} 条规则。{busyRun ? '运行中不能替换工程规则。' : dirty ? '先保存，再查看应用到当前工程的变化。' : '应用后会重新核对受影响的结果。'}</p>
      <button className="button small" disabled={busy || busyRun || dirty || !changed} onClick={() => setPreview(v => !v)}>应用到当前工程</button>
      {preview && <div className="design-rule-preview"><strong>本次工程规则变化</strong><p>原规则：{current.constraintSnapshot.constraints.map(r => r.text).join('；') || '无'}</p><p>新规则：{enabled.map(r => `${r.strength === 'required' ? '必须满足' : '尽量满足'}：${r.text}`).join('；') || '无'}</p><button className="button primary small" disabled={busy || busyRun} onClick={apply}>确认应用这些规则</button></div>}
    </div>}
    {notice && <p className="settings-notice" role="status">{notice}</p>}
  </section>;
}
