import { useCallback, useEffect, useRef, useState, type ReactNode, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { z } from 'zod';
import {
  ProjectSchema, ProjectDetailSchema, CapabilitiesSchema, SettingsSchema, ModelCapabilitySchema, EdaCapabilitySchema,
  RunSchema, RunEventSchema, ArtifactSchema, stages, statusLabels,
  type Project, type ProjectDetail, type Capabilities, type Settings, type Run,
  ResearchStateSchema, type ResearchState,
} from '@harderagent/contracts';
import {
  ArrowUp, ArrowUpRight, ArrowRight, Plus, ChevronDown, ChevronRight, Check, X, Settings2,
  CircuitBoard, Layers3, MessageSquare, FolderOpen, FileText, Cpu, Box, ScanLine, ShieldCheck,
  Download, Cable, PlugZap, CircleHelp, AlertCircle, LoaderCircle, Square, RotateCcw, Radio,
  Search, SlidersHorizontal, ZoomIn, ZoomOut, Maximize2, GripVertical, CheckCircle2, Clock3,
} from 'lucide-react';
import { api, readLocal, writeLocal } from './api';
import { ResearchWorkspace, ResearchActivity } from './ResearchWorkspace';

type Tab = 'plan' | 'parts' | 'footprints' | 'schematic' | 'issues' | 'files';
const tabs: { id: Tab; label: string; icon: typeof Cpu }[] = [
  { id: 'plan', label: '方案', icon: Layers3 }, { id: 'parts', label: '器件', icon: Cpu },
  { id: 'footprints', label: '封装', icon: Box }, { id: 'schematic', label: '原理图', icon: CircuitBoard },
  { id: 'issues', label: '问题', icon: ShieldCheck }, { id: 'files', label: '文件', icon: FolderOpen },
];
const date = (value: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value));
const revision = (number: number) => `R${String(number).padStart(2, '0')}`;
const prompts = [
  { label: 'MCU 最小系统', icon: Cpu, content: '我想做一块 3.3 V 供电的 MCU 最小系统板，保留 SWD 调试接口、一个 LED 和一个按键。请先帮我整理需要明确的需求。' },
  { label: '温度采集板', icon: Radio, content: '我想做一块温度采集板，通过 I²C 连接传感器，UART 输出数据。供电方式、温度范围和器件型号还没有确定，请先帮我梳理需求。' },
  { label: '低压供电模块', icon: PlugZap, content: '我需要一个低压直流供电模块，输入范围、输出电流和纹波要求尚未确定。请先列出需要明确的关键条件。' },
];
function Logo({ small = false }: { small?: boolean }) { return <span className={`logo-mark ${small ? 'small' : ''}`}><span>h</span><i /><b /></span>; }
function Dialog({ title, subtitle, children, onClose, wide = false }: { title: string; subtitle: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>('input, button, textarea')?.focus();
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key !== 'Tab') return;
      const focusables = [...(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input, textarea, a[href]') ?? [])];
      const first = focusables[0], last = focusables.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', handler);
    return () => { document.removeEventListener('keydown', handler); previous?.focus(); };
  }, [onClose]);
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}><div className={`dialog ${wide ? 'wide' : ''}`} ref={ref} role="dialog" aria-modal="true" aria-label={title}>
    <div className="dialog-header"><div><span className="eyebrow">HARDER WORKSPACE</span><h2>{title}</h2><p>{subtitle}</p></div><button className="icon-button" aria-label="关闭弹窗" onClick={onClose}><X size={19} /></button></div>{children}
  </div></div>;
}
function EmptyState({ icon: Icon, title, children }: { icon: typeof Cpu; title: string; children: ReactNode }) {
  return <div className="empty-state"><div className="empty-icon"><Icon size={27} strokeWidth={1.35} /></div><h3>{title}</h3><p>{children}</p></div>;
}

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [research, setResearch] = useState<ResearchState | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [online, setOnline] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('schematic');
  const [showProjects, setShowProjects] = useState(false);
  const [newProject, setNewProject] = useState<{ name: string; content: string } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [streamConnected, setStreamConnected] = useState(false);
  const [mobilePane, setMobilePane] = useState('chat');
  const [leftWidth, setLeftWidth] = useState(() => Math.max(35, Math.min(65, Number(readLocal('harder.split') ?? 54))));
  const [zoom, setZoom] = useState(100);
  const splitRef = useRef<HTMLDivElement>(null);
  const chatEnd = useRef<HTMLDivElement>(null);
  const selectedRef = useRef(selected);
  const detailRequest = useRef(0);
  selectedRef.current = selected;
  const project = detail?.project;
  const latest = detail?.runs[0];
  const activeRun = latest && ['queued', 'running', 'cancelling'].includes(latest.status);
  const inputBlocked = busy || !!activeRun || !!latest?.recoveryRequired;

  const refreshCapabilities = useCallback(async () => {
    const result = await api('/capabilities', CapabilitiesSchema);
    setCapabilities(result); setOnline(true);
  }, []);
  const refreshDetail = useCallback(async (id: string) => {
    const ticket = ++detailRequest.current;
    const [result, state] = await Promise.all([api(`/projects/${id}`, ProjectDetailSchema), api(`/projects/${id}/research`, ResearchStateSchema.nullable())]);
    if (selectedRef.current === id && ticket === detailRequest.current) { setDetail(result); setResearch(state); }
    setOnline(true);
    const list = await api('/projects', z.array(ProjectSchema));
    setProjects(list);
  }, []);
  useEffect(() => {
    let disposed = false;
    Promise.all([api('/projects', z.array(ProjectSchema)), api('/capabilities', CapabilitiesSchema)]).then(([list, caps]) => {
      if (disposed) return;
      setProjects(list); setCapabilities(caps); setOnline(true);
      const saved = readLocal('harder.project');
      setSelected(list.find(p => p.id === saved)?.id ?? list[0]?.id ?? null);
    }).catch(e => { if (!disposed) setError(e.message); }).finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, []);
  useEffect(() => {
    setDetail(null); setResearch(null); setContent(''); setStreamConnected(false);
    if (!selected) return;
    writeLocal('harder.project', selected);
    refreshDetail(selected).catch(e => setError(e.message));
  }, [selected, refreshDetail]);
  useEffect(() => {
    const check = () => api('/health', z.object({ status: z.literal('ok') }), 'GET', undefined, 5000)
      .then(() => setOnline(true)).catch(() => setOnline(false));
    const timer = setInterval(check, 15000);
    window.addEventListener('focus', check);
    return () => { clearInterval(timer); window.removeEventListener('focus', check); };
  }, []);
  useEffect(() => { chatEnd.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [detail?.messages.length, latest?.status]);
  useEffect(() => {
    if (!latest || !selected || ['completed', 'failed', 'cancelled'].includes(latest.status)) { setStreamConnected(false); return; }
    const id = latest.id, projectId = selected;
    const cursorKey = `harder.cursor.${id}`;
    const source = new EventSource(`/api/runs/${id}/events?after=${Number(readLocal(cursorKey) ?? 0)}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    source.onopen = () => setStreamConnected(true);
    source.onerror = () => setStreamConnected(false);
    source.addEventListener('update', e => {
      const event = RunEventSchema.safeParse(JSON.parse((e as MessageEvent).data));
      if (!event.success) return;
      writeLocal(cursorKey, String(event.data.id));
      clearTimeout(timer);
      timer = setTimeout(() => { refreshDetail(projectId).catch(err => setError(err.message)); }, 50);
    });
    return () => { source.close(); clearTimeout(timer); };
  }, [latest?.id, latest?.status, selected, refreshDetail]);
  useEffect(() => {
    if (!activeRun || !selected) return;
    const timer = setInterval(() => refreshDetail(selected).catch(e => { setOnline(false); setError(e.message); }), 2500);
    return () => clearInterval(timer);
  }, [activeRun, selected, refreshDetail]);

  async function createProject(e: FormEvent) {
    e.preventDefault(); if (!newProject || busy) return;
    setBusy(true); setError('');
    try {
      const p = await api('/projects', ProjectSchema, 'POST', { name: newProject.name });
      setProjects(previous => [p, ...previous]); setSelected(p.id); selectedRef.current = p.id;
      if (newProject.content.trim()) await api(`/projects/${p.id}/messages`, z.object({ runId: z.uuid(), revision: z.number() }), 'POST', { content: newProject.content, baseRevision: 0 });
      setNewProject(null); setTab('plan'); await refreshDetail(p.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function send(e: FormEvent) {
    e.preventDefault(); if (!project || !content.trim() || inputBlocked) return;
    setBusy(true); setError('');
    try {
      await api(`/projects/${project.id}/messages`, z.object({ runId: z.uuid(), revision: z.number() }), 'POST', { content, baseRevision: project.revision });
      setContent(''); await refreshDetail(project.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function runAction(run: Run, action: 'cancel' | 'resume') {
    setBusy(true); setError('');
    try { await api(`/runs/${run.id}/${action}`, RunSchema, 'POST'); await refreshDetail(run.projectId); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function exportProject() {
    if (!project || busy) return;
    setBusy(true); setError('');
    try {
      const artifact = await api(`/projects/${project.id}/exports`, ArtifactSchema, 'POST');
      const link = document.createElement('a'); link.href = `/api/projects/${project.id}/artifacts/${artifact.id}`; link.download = artifact.name; link.click();
      setTab('files'); await refreshDetail(project.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function startDrag(e: ReactPointerEvent<HTMLDivElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    const move = (event: PointerEvent) => {
      const rect = splitRef.current?.getBoundingClientRect();
      if (!rect) return;
      const next = Math.max(35, Math.min(65, ((event.clientX - rect.left) / rect.width) * 100));
      setLeftWidth(next); writeLocal('harder.split', String(next));
    };
    const stop = () => { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', stop); };
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', stop, { once: true });
  }
  const closeNew = useCallback(() => setNewProject(null), []);
  const closeSettings = useCallback(() => setShowSettings(false), []);
  const newBlank = () => setNewProject({ name: '', content: '' });
  function selectPrompt(prompt: typeof prompts[number]) {
    if (project) { setContent(prompt.content); document.getElementById('composer')?.focus(); }
    else setNewProject({ name: prompt.label, content: prompt.content });
  }

  return <div className="app-shell">
    <aside className="rail" aria-label="工作台导航"><a className="brand-link" href="/" aria-label="Harder 工作台"><Logo small /></a><div className="rail-navigation"><button className="rail-button selected" aria-label="工程列表" onClick={() => setShowProjects(v => !v)}><Layers3 size={21} /></button><button className="rail-button" aria-label="新建工程" onClick={newBlank}><Plus size={21} /></button></div><div className="rail-bottom"><button className="rail-button" aria-label="打开设置" onClick={() => setShowSettings(true)}><Settings2 size={21} /></button><button className="rail-button" aria-label="查看使用说明" onClick={() => { setTab('plan'); setMobilePane('workspace'); }}><CircleHelp size={20} /></button><span className="avatar">H</span></div></aside>
    <div className="main-shell">
      <header className="topbar"><div className="project-picker"><button className="project-title" onClick={() => setShowProjects(v => !v)}><span className="project-symbol"><CircuitBoard size={17} /></span><span>{project?.name ?? (loading ? '正在加载…' : '我的工作台')}</span><ChevronDown size={15} /></button>{project && <span className="revision-tag">{revision(project.revision)}</span>}</div><div className="topbar-actions"><span className={`service-status ${online ? '' : 'offline'}`}><i />{online ? '本机服务已连接' : '本机服务未连接'}</span><span className="topbar-divider" /><button className="button subtle small" onClick={newBlank}><Plus size={15} />新建工程</button><button className="button small" disabled={!project || busy} onClick={exportProject}><Download size={15} />导出需求</button></div></header>
      {showProjects && <div className="project-popover"><div className="popover-title">本机工程 <span>{projects.length}</span><button className="icon-button" aria-label="关闭工程列表" onClick={() => setShowProjects(false)}><X size={15} /></button></div>{projects.length === 0 ? <p className="popover-empty">还没有工程，先记录你的第一个想法。</p> : projects.map(p => <button key={p.id} className={`project-option ${p.id === selected ? 'active' : ''}`} onClick={() => { setSelected(p.id); setShowProjects(false); }}><CircuitBoard size={17} /><span><strong>{p.name}</strong><small>{revision(p.revision)} · {date(p.updatedAt)}</small></span>{p.id === selected && <Check size={15} />}</button>)}<button className="button subtle full" onClick={() => { setShowProjects(false); newBlank(); }}><Plus size={16} />新建工程</button></div>}
      <div className="stagebar"><span className="stage-caption">设计流程</span><div className="stages">{stages.map((stage, index) => <div key={stage.id} className={`stage ${project?.stage === stage.id ? 'current' : ''}`}><span className="stage-number">{String(index + 1).padStart(2, '0')}</span><span>{stage.label}</span>{index < 4 && <ChevronRight className="stage-chevron" size={13} />}</div>)}</div><span className="phase-tag">P2 · 研究与选型</span></div>
      {error && <div className="error-banner" role="alert"><AlertCircle size={17} /><span>{error}</span><button onClick={() => { setError(''); if (!online) { refreshCapabilities().catch(e => setError(e.message)); } }} aria-label="关闭错误提示"><X size={16} /></button></div>}
      <div className="mobile-switch"><button className={mobilePane === 'chat' ? 'active' : ''} onClick={() => setMobilePane('chat')}><MessageSquare size={16} />需求对话</button><button className={mobilePane === 'workspace' ? 'active' : ''} onClick={() => setMobilePane('workspace')}><Layers3 size={16} />设计工作区</button></div>
      <div className="split-layout" ref={splitRef} style={{ '--left-width': `${leftWidth}%` } as React.CSSProperties}>
        <section className={`chat-pane ${mobilePane === 'chat' ? 'mobile-visible' : ''}`} aria-label="需求对话">
          <div className="pane-heading"><div><MessageSquare size={17} /><h2>需求与对话</h2></div><span className="quiet-label">{project ? '自动保存到本机' : '从一个想法开始'}</span></div>
          <div className="chat-scroll">
            {!detail?.messages.length ? <div className="welcome"><span className="welcome-tag"><span /> YOUR NEXT HARDWARE IDEA</span><div className="welcome-logo"><Logo /><span className="tiny-spark">+</span></div><h1>把想法，<br />接成电路<span>。</span></h1><p>描述你想实现的功能。<br />先理清需求，再走向器件、封装和真实图纸。</p><div className="prompt-cards">{prompts.map(prompt => <button key={prompt.label} onClick={() => selectPrompt(prompt)}><prompt.icon size={20} strokeWidth={1.6} /><span>{prompt.label}</span><ArrowUpRight size={15} /></button>)}</div><div className="scope-note"><ShieldCheck size={15} />本机工程 · 低压硬件 · 每一步有据可查</div></div> : <div className="messages"><div className="conversation-start"><span>工程已建立</span><span>{date(project!.createdAt)}</span></div>{detail.messages.map(message => <article key={message.id} className={`message ${message.role}`}><div className="message-meta">{message.role === 'user' ? <span className="user-avatar">你</span> : <Logo small />}<strong>{message.role === 'user' ? '你的需求' : '需求助手'}</strong><span>{revision(message.revision)}</span><time>{date(message.createdAt)}</time></div><div className="message-content">{message.content}</div>{message.role === 'user' && <div className="saved-note"><Check size={13} />已保存到工程修订</div>}</article>)}
              {latest && <div className={`run-card ${latest.status}`}><div className="run-card-title">{activeRun ? <LoaderCircle size={17} className="spin" /> : latest.status === 'completed' ? <CheckCircle2 size={17} /> : <AlertCircle size={17} />}<strong>{latest.kind === 'research' ? '模块研究' : '需求对话'}</strong><span className="run-status">{statusLabels[latest.status]}</span><span className="quiet-label">{revision(latest.revision)}</span></div><p>{latest.reason ?? (latest.status === 'completed' ? '回复已保存，可进入方案页开始模块研究。嘉立创绘图尚未执行。' : latest.kind === 'research' ? '正在按模块查找器件、比较候选和整理资料…' : '正在根据当前需求整理回复…')}</p>{(latest.status === 'blocked' || activeRun) && <div className="run-card-actions">{latest.status === 'blocked' && <><button className="button small" disabled={busy} onClick={() => setShowSettings(true)}><Settings2 size={14} />连接设置</button><button className="button subtle small" disabled={busy} onClick={() => runAction(latest, 'resume')}><RotateCcw size={13} />{latest.kind === 'research' ? '恢复研究' : '恢复对话'}</button></>}<button className="button subtle small" disabled={busy} onClick={() => runAction(latest, 'cancel')}><Square size={12} />取消运行</button></div>}</div>}
              <ResearchActivity state={research} /><div className="next-step"><div className="next-step-icon"><Layers3 size={18} /></div><div><strong>研究与选型</strong><p>到方案页分发模块研究，或在器件页按完整型号查找；关键选择需集中确认。</p></div><button className="button subtle small" onClick={() => setTab('plan')}>查看方案</button></div><div ref={chatEnd} />
            </div>}
          </div>
          <div className="composer-area">{(!capabilities || capabilities.model.status === 'unconfigured') && <button className="connection-hint" onClick={() => setShowSettings(true)}><span><PlugZap size={14} />{capabilities?.model.reason ?? '正在检查模型配置'}</span><ArrowUpRight size={14} /></button>}<form className="composer" onSubmit={send}><label className="sr-only" htmlFor="composer">需求消息</label><textarea id="composer" value={content} disabled={!project || inputBlocked} onChange={e => setContent(e.target.value)} maxLength={12000} placeholder={project ? latest?.recoveryRequired ? '请先恢复或取消中断的运行' : '描述需求、补充参数，或提出问题…' : '新建一个工程，开始记录你的需求…'} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(e); } }} /><div className="composer-bottom"><span><Cable size={14} />{project ? `${revision(project.revision)} · 需求阶段` : '工程需求'}</span>{!project ? <button className="button primary small" type="button" onClick={newBlank}><Plus size={14} />新建工程</button> : <button className="send-button" type="submit" disabled={!content.trim() || inputBlocked} aria-label="发送需求">{busy ? <LoaderCircle size={18} className="spin" /> : <ArrowUp size={19} />}</button>}</div></form><div className="composer-footer"><span><i className={streamConnected ? 'live-dot' : ''} />{streamConnected ? '事件流已连接' : '需求保存在本机'}</span><span>Enter 发送 · Shift + Enter 换行</span></div></div>
        </section>
        <div className="split-handle" role="separator" aria-label="调整对话与工作区宽度" aria-orientation="vertical" tabIndex={0} aria-valuenow={Math.round(leftWidth)} aria-valuemin={35} aria-valuemax={65} onPointerDown={startDrag} onKeyDown={e => { if (['ArrowLeft', 'ArrowRight'].includes(e.key)) { e.preventDefault(); const value = Math.max(35, Math.min(65, leftWidth + (e.key === 'ArrowRight' ? 2 : -2))); setLeftWidth(value); writeLocal('harder.split', String(value)); } }}><GripVertical size={14} /></div>
        <section className={`workspace-pane ${mobilePane === 'workspace' ? 'mobile-visible' : ''}`} aria-label="设计工作区"><div className="workspace-tabs" role="tablist" aria-label="工作区视图">{tabs.map(item => <button key={item.id} id={`tab-${item.id}`} role="tab" aria-selected={tab === item.id} aria-controls={`panel-${item.id}`} className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)}><item.icon size={15} /><span>{item.label}</span></button>)}</div><div className="workspace-body" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
          {tab === 'schematic' && <div className="schematic-view"><div className="canvas-toolbar"><span><FileText size={15} />{project ? project.name : '设计图纸'}<span className="muted-tag">尚未生成</span></span><button className="icon-button" title="暂无图纸可适配" aria-label="适配图纸" disabled><Maximize2 size={15} /></button></div><div className="drawing-canvas"><div className="canvas-coordinate">X: — &nbsp; Y: —</div><div className="canvas-empty" style={{ transform: `scale(${zoom / 100})` }}><div className="sheet-placeholder"><div className="sheet-cross tl" /><div className="sheet-cross tr" /><div className="sheet-cross bl" /><div className="sheet-cross br" /><ScanLine size={40} strokeWidth={1} /><span>SCHEMATIC / 01</span><div className="sheet-title-block"><i /><i /><i /></div></div><h3>原理图将在这里展开</h3><p>确认方案后，由嘉立创生成真实图纸。<br />这里将显示实际导出的 SVG。</p><button className="button" onClick={() => setTab('plan')}>先整理设计需求<ArrowRight size={14} /></button></div><div className="canvas-scale"><span>图纸预览</span><div><button className="icon-button" aria-label="缩小预览" onClick={() => setZoom(v => Math.max(70, v - 10))}><ZoomOut size={16} /></button><button className="zoom-label" onClick={() => setZoom(100)} aria-label="重置缩放">{zoom}%</button><button className="icon-button" aria-label="放大预览" onClick={() => setZoom(v => Math.min(130, v + 10))}><ZoomIn size={16} /></button></div></div></div><div className="canvas-footer"><span><ShieldCheck size={13} />无图纸 · 网络与封装尚未检查</span><span>实际工程回读</span></div></div>}
          {project && ['plan', 'parts', 'footprints'].includes(tab) && <ResearchWorkspace project={project} state={research} view={tab as 'plan' | 'parts' | 'footprints'} onRefresh={() => refreshDetail(project.id)} onSettings={() => setShowSettings(true)} onError={setError} onExpand={() => { setLeftWidth(35); writeLocal('harder.split', '35'); }} busyRun={!!activeRun || !!latest?.recoveryRequired} />}
          {tab === 'plan' && !project && <div className="panel-content"><div className="section-heading"><span className="eyebrow">DESIGN BRIEF</span><h2>从需求建立设计基线</h2><p>记录确定的条件，保留尚待研究的选择。</p></div><EmptyState icon={FileText} title="还没有设计需求">新建工程后，你的需求和每次修订会保存在这里。</EmptyState></div>}
          {tab === 'parts' && !project && <div className="panel-content"><div className="section-heading"><span className="eyebrow">BILL OF MATERIALS</span><h2>让每个型号都有依据</h2><p>完整 MPN、资料来源与封装核验将一同记录。</p></div><div className="table-header"><span>器件 / 完整型号</span><span>封装</span><span>核验状态</span></div><EmptyState icon={Cpu} title="器件研究尚未开始">先新建或打开工程，再查找实际库器件并启动模块研究。</EmptyState><div className="info-note"><ShieldCheck size={17} /><p>指定型号会保留为约束；缺少资料或封装的候选会保持待核验。</p></div></div>}
          {tab === 'footprints' && !project && <div className="panel-content"><div className="section-heading"><span className="eyebrow">PACKAGE VERIFICATION</span><h2>从符号，到真实焊盘</h2><p>封装关联与引脚映射共同构成器件绑定。</p></div><EmptyState icon={Box} title="暂无已核验的封装">选型后将核对完整型号后缀、焊盘、第一脚、尺寸与映射，当前没有封装核验结果。</EmptyState><div className="binding-chain"><span>完整型号</span><ChevronRight size={14} /><span>符号引脚</span><ChevronRight size={14} /><span>封装焊盘</span></div><div className="info-note"><AlertCircle size={17} /><p>存在封装名称或库 UUID，不代表引脚与焊盘已经核验。</p></div></div>}
          {tab === 'issues' && <div className="panel-content"><div className="section-heading"><span className="eyebrow">DESIGN CHECKS</span><h2>检查有结果，也有来源</h2><p>连接、选型、封装与图面分别核验。</p></div><div className="check-summary"><ShieldCheck size={19} /><strong>检查尚未运行</strong><span className="muted-tag">未执行</span></div><EmptyState icon={ShieldCheck} title="等待实际工程快照">真实网表、DRC 和封装结果尚未接入，当前不能判定电路是否通过检查。</EmptyState><div className="check-categories">{['电气连接', '器件参数', '封装映射', '图面布局'].map(name => <div key={name}><span>{name}</span><small>未执行</small></div>)}</div></div>}
          {tab === 'files' && <div className="panel-content"><div className="section-heading"><span className="eyebrow">PROJECT ARTIFACTS</span><h2>留下一份可追溯的记录</h2><p>文件绑定实际生成时间与需求修订。</p></div>{detail?.artifacts.length ? <div className="artifact-list">{detail.artifacts.map(file => <div className="artifact" key={file.id}><span className="file-icon"><FileText size={21} /></span><div><strong>{file.name}</strong><small>{revision(file.revision)} · {date(file.createdAt)} · {(file.size / 1024).toFixed(1)} KB</small><p>本机需求记录 · 包含消息、修订与运行状态</p></div><a className="button small" href={`/api/projects/${file.projectId}/artifacts/${file.id}`} download={file.name} aria-label={`下载 ${file.name}`}><Download size={14} />下载</a></div>)}</div> : <EmptyState icon={FolderOpen} title="暂无生成文件">你可以先导出已保存的需求记录。原生工程、SVG、BOM 和检查报告将在对应阶段产生。</EmptyState>}<button className="button full" disabled={!project || busy} onClick={exportProject}><Download size={16} />导出当前需求 JSON</button><div className="info-note"><FileText size={17} /><p>需求 JSON 是本机工程记录；嘉立创原生工程和图纸尚未生成。</p></div></div>}
        </div><div className="integration-strip"><button onClick={() => setShowSettings(true)}><span className={`status-dot ${capabilities?.model.status === 'verified' ? 'green' : ''}`} /><span>模型</span><strong>{capabilities?.model.status === 'verified' ? '工具调用已验证' : capabilities?.model.status === 'unconfigured' ? '未配置' : '待验证'}</strong><ArrowUpRight size={12} /></button><button onClick={() => setShowSettings(true)}><span className={`status-dot ${capabilities?.eda.status === 'blocked' ? 'amber' : ''}`} /><span>嘉立创</span><strong>{capabilities?.eda.version ? `v${capabilities.eda.version}` : '待配置'}</strong><span className="quiet-label">{capabilities?.eda.status === 'blocked' ? '版本不满足' : 'CLI 未验证'}</span></button></div></section>
      </div>
      <footer className="app-footer"><span><Logo small /><strong>HARDER</strong><span>硬件 Agent 工作台</span></span><span>本机模式<span className="footer-dot">·</span>数据保存在当前电脑<span className="footer-dot">·</span><span className="version-text">v0.1.0</span></span></footer>
    </div>
    {newProject && <Dialog title="新建硬件工程" subtitle="先给这个想法一个名字，需求可以随时补充。" onClose={closeNew}><form onSubmit={createProject}><label className="field">工程名称<input value={newProject.name} required maxLength={80} placeholder="例如：环境温度采集板" onChange={e => setNewProject({ ...newProject, name: e.target.value })} /></label><label className="field">初始需求<span className="optional">可选</span><textarea rows={5} value={newProject.content} maxLength={12000} placeholder="用途、供电、接口，以及已确定的型号或参数…" onChange={e => setNewProject({ ...newProject, content: e.target.value })} /></label><div className="dialog-note"><FolderOpen size={16} />建立本机需求记录，嘉立创工程将在绘图阶段创建。</div><div className="dialog-actions"><button className="button" type="button" onClick={closeNew}>取消</button><button className="button primary" disabled={busy || !newProject.name.trim()} type="submit">{busy ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}建立工程</button></div></form></Dialog>}
    {showSettings && <SettingsDialog onClose={closeSettings} capabilities={capabilities} refresh={refreshCapabilities} onError={message => setError(message)} />}
  </div>;
}

function SettingsDialog({ onClose, capabilities, refresh, onError }: { onClose: () => void; capabilities: Capabilities | null; refresh: () => Promise<void>; onError: (message: string) => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [keyConfigured, setKeyConfigured] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => { api('/settings', z.object({ settings: SettingsSchema, keyConfigured: z.boolean() })).then(r => { setSettings(r.settings); setKeyConfigured(r.keyConfigured); }).catch(e => onError(e.message)); }, []);
  async function perform(kind: 'save' | 'model' | 'eda') {
    if (!settings || busy) return;
    setBusy(kind); setNotice('');
    try {
      await api('/settings', z.object({ settings: SettingsSchema, keyConfigured: z.boolean() }), 'PUT', settings);
      if (kind === 'model') { const result = await api('/model/check', ModelCapabilitySchema, 'POST'); setNotice(result.reason); }
      else if (kind === 'eda') { const result = await api('/eda/check', EdaCapabilitySchema, 'POST'); setNotice(result.reason); }
      else setNotice('设置已保存到本机。');
      await refresh();
    } catch (e) { setNotice((e as Error).message); }
    finally { setBusy(''); }
  }
  return <Dialog title="连接与设置" subtitle="连接模型服务，查看嘉立创客户端的实际能力。" onClose={onClose} wide><div className="settings-body">{settings ? <><div className="settings-section-label"><PlugZap size={17} /><h3>OpenAI 兼容模型</h3><span className={`muted-tag ${capabilities?.model.status === 'verified' ? 'success' : ''}`}>{capabilities?.model.status === 'verified' ? '工具调用已验证' : '待连接验证'}</span></div><label className="field">API Base URL<input type="url" value={settings.modelBaseUrl} onChange={e => setSettings({ ...settings, modelBaseUrl: e.target.value })} placeholder="https://api.example.com/v1" /></label><label className="field">模型名称<input value={settings.modelName} onChange={e => setSettings({ ...settings, modelName: e.target.value })} placeholder="兼容服务提供的准确模型名称" maxLength={200} /></label><div className="credential-note"><ShieldCheck size={17} /><div><strong>{keyConfigured ? '服务端密钥已配置' : '服务端密钥尚未配置'}</strong><p>在根目录 .env 设置 OPENAI_API_KEY 后重启服务。密钥只保存在服务端，界面不会读取或显示。</p></div></div><button className="button" onClick={() => perform('model')} disabled={!!busy}>{busy === 'model' ? <LoaderCircle size={16} className="spin" /> : <PlugZap size={16} />}测试模型与工具调用</button><div className="settings-section-label eda-label"><CircuitBoard size={17} /><h3>嘉立创专业版</h3><span className="muted-tag">CLI 未验证</span></div><label className="field">客户端路径<input value={settings.cliPath} onChange={e => setSettings({ ...settings, cliPath: e.target.value })} /></label><div className="eda-note"><AlertCircle size={16} /><p>{capabilities?.eda.reason ?? '需要 4.1.60 及以上版本。版本满足后，仍需完成实际 CLI 验证。'}</p></div><button className="button" onClick={() => perform('eda')} disabled={!!busy}>{busy === 'eda' ? <LoaderCircle size={16} className="spin" /> : <Search size={16} />}检查客户端版本</button>{notice && <div className="settings-notice" role="status">{notice}</div>}</> : <div className="loading-state"><LoaderCircle className="spin" />正在读取配置…</div>}</div><div className="dialog-actions"><button className="button" onClick={onClose}>关闭</button><button className="button primary" onClick={() => perform('save')} disabled={!!busy || !settings}>{busy === 'save' && <LoaderCircle size={16} className="spin" />}保存设置</button></div></Dialog>;
}
