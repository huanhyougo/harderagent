import { useEffect, useRef, useState, type FormEvent } from 'react';
import { PreflightSummary } from './PreflightSummary';
import { z } from 'zod';
import { Cpu, Layers3, CheckCircle2, Clock3, AlertCircle, ArrowUpRight, Search, LoaderCircle, Check, RefreshCw, GitBranch, ExternalLink, ShieldCheck, Box, Maximize2, Radio } from 'lucide-react';
import { CandidateSchema, ResearchStateSchema, type Candidate, type ResearchState, type Project, type ResearchTask } from '@harderagent/contracts';
import { api } from './api';

const taskLabels = { queued: '排队中', running: '正在研究', completed: '已有提案', failed: '失败', blocked: '已阻塞', cancelled: '已取消', stale: '旧修订' };
export function ResearchActivity({ state }: { state: ResearchState | null }) {
  if (!state?.tasks.length) return null;
  return <div className="research-activity"><div><GitBranch size={15} /><strong>方案进度</strong><span>{state.tasks.filter(t => t.proposal).length}/{state.tasks.length} 已提交</span></div>{state.tasks.map(t => <div className="activity-task" key={t.id}><span className={`task-dot ${t.status}`} /><strong>{t.module.title}</strong><span>{taskLabels[t.status]}</span></div>)}{state.stale && <p>需求已更新，相关方案需要重新核对。</p>}</div>;
}

export function ResearchWorkspace({ project, inputSummary, state, view, onRefresh, onSettings, onError, onExpand, busyRun }: {
  project: Project; inputSummary: string; state: ResearchState | null; view: 'plan' | 'parts' | 'footprints';
  onRefresh: () => Promise<void>; onSettings: () => void; onError: (message: string) => void; onExpand: () => void; busyRun: boolean;
}) {
  const [moduleId, setModuleId] = useState<string | null>(null);
  const [pending, setPending] = useState('');
  const [query, setQuery] = useState('');
  const [catalog, setCatalog] = useState<Candidate[]>([]);
  const [notice, setNotice] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const confirmAttempt = useRef<{ signature: string; id: string } | null>(null);
  useEffect(() => { api(`/projects/${project.id}/parts`, z.array(CandidateSchema)).then(setCatalog).catch(e => onError(e.message)); }, [project.id]);
  useEffect(() => { setModuleId(null); setConfirming(false); setAnswers({}); }, [state?.batchId]);
  const task = state?.tasks.find(t => t.id === moduleId);
  const completed = state?.tasks.filter(t => t.proposal).length ?? 0;
  const selected = state?.tasks.filter(t => t.proposal?.selectedId).length ?? 0;
  const confirmed = state?.tasks.filter(t => t.proposal?.confirmed).length ?? 0;
  const candidates = state?.candidates ?? [];
  const proposal = task?.proposal;
  const shown = proposal ? candidates.filter(c => proposal.candidateIds.includes(c.id)) : catalog;
  const questions = state?.plan?.questions ?? [];
  const questionHint = (q: (typeof questions)[number]) => {
    const validation = q.validation;
    if (!validation || validation.kind === 'text') return '';
    return ` · ${state?.tasks.find(t => t.module.key === validation.moduleKey)?.module.title}，单位 ${validation.kind === 'demand_ma' ? 'mA' : 'V'}`;
  };
  const usable = !!state?.tasks.length && selected === state.tasks.length && !state.stale && !busyRun;
  async function start() {
    setPending('research'); setNotice('');
    try { await api(`/projects/${project.id}/research`, ResearchStateSchema, 'POST', { baseRevision: project.revision }); await onRefresh(); }
    catch (e) { onError((e as Error).message); }
    finally { setPending(''); }
  }
  async function search(e: FormEvent) {
    e.preventDefault(); if (!query.trim() || pending) return;
    setPending('search'); setNotice('');
    try {
      const rows = await api(`/projects/${project.id}/parts/search`, z.array(CandidateSchema), 'POST', { query });
      setCatalog(rows); setModuleId(null);
      setNotice(rows.length ? `实际找到 ${rows.length} 个库器件。库参数和封装关联仍需核验。` : '库中未找到匹配器件，请使用完整型号或其他关键词。');
    } catch (e) { setNotice((e as Error).message); }
    finally { setPending(''); }
  }
  async function select(candidate: Candidate) {
    if (!state || !task?.proposal) return;
    setPending(candidate.id);
    try { await api(`/projects/${project.id}/selection`, ResearchStateSchema, 'POST', { batchId: state.batchId, revision: state.revision, taskId: task.id, proposalId: task.proposal.id, candidateId: candidate.id }); await onRefresh(); }
    catch (e) { onError((e as Error).message); }
    finally { setPending(''); }
  }
  async function confirm(e: FormEvent) {
    e.preventDefault(); if (!state) return;
    setPending('confirm'); onError('');
    try {
      const payload = { batchId: state.batchId, revision: state.revision, choices: state.tasks.map(t => ({ taskId: t.id, proposalId: t.proposal!.id, candidateId: t.proposal!.selectedId })), answers: questions.map(q => ({ questionId: q.id, question: q.question, answer: answers[q.id ?? q.question] ?? '' })) };
      const signature = JSON.stringify(payload);
      if (confirmAttempt.current?.signature !== signature) confirmAttempt.current = { signature, id: crypto.randomUUID() };
      await api(`/projects/${project.id}/decisions`, ResearchStateSchema, 'POST', { ...payload, requestId: confirmAttempt.current.id });
      setConfirming(false); await onRefresh();
    } catch (e) { onError((e as Error).message); await onRefresh(); }
    finally { setPending(''); }
  }
  return <div className="research-workspace">
    <div className="research-top"><div><span className="eyebrow">MODULE RESEARCH & SELECTION</span><div className="research-title"><h2>{view === 'footprints' ? '封装与器件绑定' : view === 'parts' ? '器件查找与对比' : '方案选型'}</h2><span className={`selection-pill ${confirmed ? 'confirmed' : ''}`}>{state?.stale ? '旧修订 · 已失效' : confirmed ? `已确认 ${confirmed}/${state!.tasks.length}` : completed ? '提案待确认' : '待研究'}</span></div></div><button className="icon-button" onClick={onExpand} aria-label="展开方案工作区"><Maximize2 size={17} /></button></div>
    <p className="research-objective">{state?.plan?.summary || project.requirement || (inputSummary ? `已保存的设计输入，待整理：${inputSummary}` : '请先记录设计需求。')}</p>
    <PreflightSummary projectId={project.id} revision={project.revision} updatedAt={state?.updatedAt} />
    <div className="research-progress"><div className="progress-track"><i style={{ width: `${state?.tasks.length ? completed / state.tasks.length * 100 : 0}%` }} /></div><span>提案 {completed}/{state?.tasks.length ?? 0}</span><span>已选用 {selected}</span><span className="unverified"><ShieldCheck size={12} />可绘图 0 · 映射待核验</span></div>
    <div className="research-actions"><button className="button primary small" disabled={!!pending || busyRun || !(project.requirement || inputSummary).trim()} onClick={start}>{pending === 'research' ? <LoaderCircle size={14} className="spin" /> : <GitBranch size={14} />}{state ? '重新整理方案' : '整理方案'}</button><button className="button small" disabled={!usable || !!pending} onClick={() => setConfirming(v => !v)}><Check size={14} />集中确认选型</button><button className="button subtle small" onClick={onSettings}>模型设置<ArrowUpRight size={12} /></button></div>
    {state?.source === 'test' && <div className="fixture-banner">自动化测试替身数据 · 用于验证交互，未执行真实模型研究</div>}
    {state?.stale && <div className="research-warning"><AlertCircle size={15} />需求修订已更新，旧选型和确认失效，请重新分发。</div>}
    {confirming && <form className="selection-confirm" onSubmit={confirm}><h3>确认当前修订的关键选择</h3><p>提交时将重新核验当前候选和回答。确认的是选型意图；封装映射和实际电路仍待核验。</p>{state?.tasks.map(t => <div className="confirm-choice" key={t.id}><span>{t.module.title}</span><strong>{candidates.find(c => c.id === t.proposal?.selectedId)?.mpn}</strong></div>)}{state?.tasks.flatMap(t => t.proposal?.conflicts ?? []).map((c, i) => <p className="conflict" key={i}>{c}</p>)}{questions.map(q => <label className="field" key={q.id ?? q.question}>{q.question}<span className="question-advice">建议：{q.recommendation} · 依据：{q.basis}{questionHint(q)}</span><input required value={answers[q.id ?? q.question] ?? ''} onChange={e => setAnswers({ ...answers, [q.id ?? q.question]: e.target.value })} placeholder={q.validation && q.validation.kind !== 'text' ? `填写单个数值（${q.validation.kind === 'demand_ma' ? 'mA' : 'V'}）` : '填写你确定的指标或选择'} /></label>)}<button className="button primary small" disabled={!!pending} type="submit">确认本修订的选型与答案</button></form>}
    <div className="research-layout"><nav className="module-nav" aria-label="研究模块"><button className={!moduleId ? 'active' : ''} onClick={() => setModuleId(null)}><Layers3 size={16} /><span>系统方案<small>{state?.tasks.length ?? 0} 个模块 · {state?.plan?.interfaces.length ?? 0} 个接口</small></span></button><div className="module-section-title">模块 · {state?.tasks.length ?? 0}</div>{state?.tasks.map(t => <button key={t.id} className={moduleId === t.id ? 'active' : ''} onClick={() => setModuleId(t.id)}>{t.proposal?.confirmed ? <CheckCircle2 size={15} className="confirmed-icon" /> : t.status === 'running' ? <LoaderCircle size={15} className="spin" /> : t.status === 'failed' ? <AlertCircle size={15} /> : <span className={`task-dot ${t.status}`} />}<span>{t.module.title}<small>{t.proposal?.confirmed ? '已确认' : taskLabels[t.status]} · {t.proposal?.selectedId ? candidates.find(c => c.id === t.proposal?.selectedId)?.mpn : `${t.rounds}/12 轮`}</small></span></button>)}</nav>
      <div className="research-content">
        <form className="part-search" onSubmit={search}><Search size={15} /><label className="sr-only" htmlFor="part-query">查找器件型号</label><input id="part-query" value={query} onChange={e => setQuery(e.target.value)} placeholder="输入完整型号或 C 编号，查找实际库器件" maxLength={120} /><button className="button small" type="submit" disabled={!!pending || !query.trim()}>{pending === 'search' ? <LoaderCircle size={13} className="spin" /> : '查找'}</button></form>{notice && <div className="search-notice" role="status">{notice}</div>}
        {task ? <><div className="module-detail-heading"><h3>{task.module.title}</h3><span className="selection-pill">{task.proposal?.confirmed ? '选型已确认' : taskLabels[task.status]}</span></div><p className="module-description">{task.module.objective}</p>{task.module.lockedMpns.length > 0 && <div className="locked-note"><ShieldCheck size={13} />用户锁定：{task.module.lockedMpns.join(' / ')}</div>}<div className="module-dependencies">依赖 {task.module.dependencies.length ? task.module.dependencies.map(key => <span key={key}>{state?.tasks.find(t => t.module.key === key)?.module.title}</span>) : <span>独立模块</span>}</div>{task.reason && <div className="research-warning"><AlertCircle size={14} />{task.reason}</div>}{proposal && <><p className="proposal-summary">{proposal.summary}</p>{[...proposal.conflicts, ...proposal.pending].length > 0 && <details className="pending-list" open={!!proposal.conflicts.length}><summary>冲突与待补充 <span>{proposal.conflicts.length + proposal.pending.length}</span></summary>{proposal.conflicts.map((r, i) => <p className="conflict" key={`c${i}`}>{r}</p>)}{proposal.pending.map((r, i) => <p key={`p${i}`}>{r}</p>)}</details>}<div className="candidate-heading"><strong>候选器件 {shown.length}</strong><small>完整型号 · 实际库身份 · 参数来源</small></div><div className="candidate-grid">{shown.map(candidate => <CandidateCard key={candidate.id} candidate={candidate} task={task} state={state!} onSelect={() => select(candidate)} pending={!!pending} view={view} />)}</div>{!shown.length && <div className="research-empty"><Cpu size={24} /><h3>暂无可比较候选</h3><p>资料或库资源缺失会保留为待补充，不自动补造型号。</p></div>}</>}</> : <>
          {view === 'plan' && <><div className="module-detail-heading"><h3>系统方案</h3><span className="quiet-label">R{String(project.revision).padStart(2, '0')} · 模块草案</span></div><div className="system-overview"><div className="overview-title"><strong>整机概览</strong><span>{selected}/{state?.tasks.length ?? 0} 个模块已选用</span></div><div className="overview-grid"><div><span>待报价器件</span><strong>{candidates.filter(c => c.price == null).length || '—'}</strong></div><div><span>待核验封装</span><strong>{candidates.length || '—'}</strong></div><div><span>接口草案</span><strong>{state?.plan?.interfaces.length ?? '—'}</strong></div><div><span>用户已确认</span><strong>{confirmed}</strong></div><div><span>关键指标待回答</span><strong>{state?.decisions.length ? 0 : questions.length}</strong></div><div><span>采购数据</span><strong className="text-muted">未查询</strong></div></div><p>库存、报价、器件参数和封装核验分别记录。未知采购数据不会填成有货或零成本。</p></div><div className="evidence-meter"><ShieldCheck size={16} /><strong>资料与核验</strong><span>已读取 {state?.evidence.length ?? 0} 份资料</span><span>封装映射未核验</span></div>{questions.length > 0 && <details className="pending-list"><summary>关键指标与建议<span>{questions.length}</span></summary>{questions.map(q => <div key={q.question}><strong>{q.question}</strong><p>建议：{q.recommendation}</p><small>依据：{q.basis}</small></div>)}</details>}<SystemGraph state={state} onModule={setModuleId} />{state?.plan?.interfaces.length ? <details className="interface-list"><summary><Radio size={15} />接口明细<span>{state.plan.interfaces.length} 个接口</span></summary>{state.plan.interfaces.map((edge, i) => <div key={i}><strong>{edge.label}</strong><span>{edge.from} → {edge.to}</span><small>{edge.voltage != null ? `${edge.voltage} V` : '电平待研究'} · {edge.source === 'user' ? '用户条件' : '建议草案'}</small></div>)}</details> : null}</>}
          {(!state || view !== 'plan' || catalog.length > 0) && <><div className="candidate-heading"><strong>实际库查找结果 {catalog.length}</strong><small>手动查找不会代替研究或用户确认</small></div>{catalog.length > 0 ? <div className="candidate-grid">{catalog.map(candidate => <CandidateCard key={candidate.id} candidate={candidate} view={view} pending={!!pending} />)}</div> : <div className="research-empty"><Cpu size={26} /><h3>{view === 'footprints' ? '暂无已核验的封装' : '器件研究尚未开始'}</h3><p>使用上方查找读取实际库器件，或配置模型后开始模块研究。候选参数保持来源标记。</p></div>}</>}
        </>}
      </div>
    </div>
  </div>;
}

function CandidateCard({ candidate: c, task, state, onSelect, pending, view }: { candidate: Candidate; task?: ResearchTask; state?: ResearchState; onSelect?: () => void; pending: boolean; view: string }) {
  const p = task?.proposal, selected = p?.selectedId === c.id, recommended = p?.recommendedId === c.id;
  const lockedConflict = !!task?.module.lockedMpns.length && !task.module.lockedMpns.includes(c.mpn);
  const citations = p?.citations.filter(q => q.candidateId === c.id) ?? [];
  const sourceLabels = { library: '库参数', datasheet: '资料参数', calculated: '计算值', proposed: '建议值' };
  return <article className={`candidate-card ${selected ? 'chosen' : recommended ? 'recommended' : ''}`}>
    <div className="candidate-title"><h4>{c.mpn}</h4>{recommended && <span>☆ 推荐</span>}{p?.confirmed && selected && <CheckCircle2 size={16} />}</div>
    <p className="candidate-manufacturer">{c.manufacturer || '厂商待核对'} · {c.packageName || '缺少封装'}</p>
    <div className="comparison-note">资料参数 {citations.length} 项 · 库参数 {c.parameters.length} 项</div>
    <dl className="candidate-parameters">
      {c.parameters.slice(0, 10).map((param, i) => <div key={i}><dt>{param.name}</dt><dd>{param.value}<span className="parameter-source library">{sourceLabels[param.source]}</span></dd></div>)}
      {citations.map((fact, i) => <div key={`e${i}`}><dt>{fact.name}</dt><dd>{fact.value}<span className="parameter-source evidence" title={fact.quote}>原文 · 第 {fact.page} 页</span></dd></div>)}
    </dl>
    <div className="candidate-library"><div><span>器件库</span><strong className={c.library.symbolUuid && c.library.footprintUuid ? 'linked' : 'missing'}>{c.library.symbolUuid && c.library.footprintUuid ? '符号 / 封装已关联' : '库关联不完整'}</strong></div><div><span>封装映射</span><strong className="missing">待核验</strong></div><div><span>立创编号</span>{c.lcsc ? <a href={`https://item.szlcsc.com/${c.lcsc}.html`} target="_blank" rel="noreferrer">{c.lcsc}<ExternalLink size={10} /></a> : <strong>—</strong>}</div><div><span>库存 / 价格</span><strong>未查询 / 未查询</strong></div></div>
    {view === 'footprints' && <div className="package-binding"><Box size={17} /><span>{c.packageName || '缺少封装'}<small>封装 UUID：{c.library.footprintUuid || '缺失'}</small><small>引脚—焊盘、第一脚与几何仍待实际核验</small></span></div>}
    {p && <div className="candidate-reasons">{(recommended ? p.reasons : []).map((r, i) => <p key={`r${i}`}><b>+</b>{r}</p>)}{p.risks.map((r, i) => <p className="risk" key={`r${i}`}><b>−</b>{r}</p>)}</div>}
    <div className="candidate-sources"><span>资料</span>{c.datasheetUrl ? <a href={c.datasheetUrl} target="_blank" rel="noreferrer">库返回的资料链接<ExternalLink size={10} /></a> : <span>暂无资料链接</span>}{citations.map((fact, i) => {
      const e = state?.evidence.find(e => e.id === fact.evidenceId);
      return e ? <a key={i} href={e.kind === 'pdf' ? `${e.url.split('#')[0]}#page=${fact.page}` : e.url} target="_blank" rel="noreferrer" title={fact.quote}>原文证据 · 第 {fact.page} 页<ExternalLink size={10} /></a> : null;
    })}</div>
    <time>查询：{new Date(c.fetchedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</time>
    {onSelect ? <button className={`button full small ${selected ? 'selected-choice' : ''}`} disabled={pending || !!state?.stale || lockedConflict || p?.confirmed} onClick={onSelect}>{selected ? <Check size={13} /> : null}{lockedConflict ? '与锁定型号不一致' : selected ? p?.confirmed ? '用户已确认 · 映射待核验' : '已选用 · 等待集中确认' : '选用此候选'}</button> : <div className="manual-result-note">只读查询结果 · 尚未加入模块提案</div>}
  </article>;
}

function SystemGraph({ state, onModule }: { state: ResearchState | null; onModule: (id: string) => void }) {
  const tasks = state?.tasks ?? [];
  const depths = new Map<string, number>();
  function depth(key: string): number {
    if (depths.has(key)) return depths.get(key)!;
    const dependencies = tasks.find(t => t.module.key === key)?.module.dependencies ?? [];
    const value = dependencies.length ? 1 + Math.max(...dependencies.map(depth)) : 0;
    depths.set(key, value); return value;
  }
  const maxDepth = Math.max(0, ...tasks.map(t => depth(t.module.key)));
  const layered = maxDepth > 0 && maxDepth <= 2;
  const cols = layered ? maxDepth + 1 : tasks.length > 4 ? 3 : 2;
  const positions = tasks.map((task, index) => {
    const col = layered ? depth(task.module.key) : index % cols;
    const row = layered ? tasks.slice(0, index).filter(t => depth(t.module.key) === col).length : Math.floor(index / cols);
    return { x: 20 + col * 280, y: 35 + row * 125 };
  });
  const width = cols * 280 - 68, height = Math.max(200, ...positions.map(p => p.y + 90));
  return <div className="system-graph"><div className="graph-heading"><strong>系统框图</strong><span>点击模块查看候选</span><small>模块关系草案</small></div>{tasks.length ? <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="系统模块关系图">
    <defs><marker id="module-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="var(--svg-edge)" /></marker></defs>
    {state?.plan?.interfaces.map((edge, i) => {
      const from = tasks.findIndex(t => t.module.key === edge.from), to = tasks.findIndex(t => t.module.key === edge.to);
      if (from < 0 || to < 0) return null;
      const a = positions[from], b = positions[to], horizontal = a.x !== b.x;
      const direction = horizontal ? Math.sign(b.x - a.x) : Math.sign(b.y - a.y);
      const x1 = a.x + (horizontal ? direction > 0 ? 172 : 0 : 86), y1 = a.y + (horizontal ? 29 : direction > 0 ? 58 : 0);
      const x2 = b.x + (horizontal ? direction > 0 ? 0 : 172 : 86), y2 = b.y + (horizontal ? 29 : direction > 0 ? 0 : 58);
      const middleX = (x1 + x2) / 2, middleY = (y1 + y2) / 2;
      const path = horizontal ? `M${x1},${y1} C${middleX},${y1} ${middleX},${y2} ${x2},${y2}` : `M${x1},${y1} L${x2},${y2}`;
      return <g key={i}><path d={path} fill="none" stroke="var(--svg-edge)" strokeOpacity="0.6" strokeWidth="1.5" markerEnd="url(#module-arrow)" /><text x={horizontal ? middleX : middleX + 12} y={horizontal ? middleY - 9 : middleY + 3} textAnchor={horizontal ? 'middle' : 'start'} fontSize="10" fill="var(--svg-sub)">{edge.label.slice(0, 16)}</text></g>;
    })}
    {tasks.map((task, index) => {
      const p = positions[index], c = state?.candidates.find(c => c.id === task.proposal?.selectedId);
      return <g className="graph-node" key={task.id} transform={`translate(${p.x} ${p.y})`} role="button" tabIndex={0} aria-label={`查看${task.module.title}候选`} onClick={() => onModule(task.id)} onKeyDown={e => { if (['Enter', ' '].includes(e.key)) { e.preventDefault(); onModule(task.id); } }}><rect width="172" height="58" rx="8" fill={task.proposal?.confirmed ? 'var(--svg-node-ok-bg)' : 'var(--svg-node-bg)'} stroke={task.proposal?.confirmed ? 'var(--svg-node-ok-border)' : 'var(--svg-node-border)'} /><text x="86" y="24" textAnchor="middle" fontSize="12" fill="var(--svg-text)">{task.module.title.slice(0, 13)}</text><text x="86" y="43" textAnchor="middle" fontSize="9" fill="var(--svg-muted)">{c?.mpn ?? taskLabels[task.status]}</text></g>;
    })}
  </svg> : <div className="graph-empty"><GitBranch size={28} /><p>模块研究计划生成后，显示实际的模块与接口草案。</p></div>}</div>;
}
