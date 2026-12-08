import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { z } from 'zod';
import {
  ProjectSchema, ProjectDetailSchema, CapabilitiesSchema,
  RunSchema, RunEventSchema, ArtifactSchema, stages, statusLabels,
  type Project, type ProjectDetail, type Capabilities, type Run,
  ResearchStateSchema, type ResearchState,
  SchematicGenerationReportSchema, type SchematicGenerationReport,
  ManufacturingReportSchema, type ManufacturingReport,
} from '@harderagent/contracts';
import {
  ArrowUp, ArrowUpRight, Plus, ChevronDown, ChevronRight, Check, X, Settings2,
  CircuitBoard, Layers3, MessageSquare, FolderOpen, FileText, Cpu, Box, ShieldCheck,
  Download, Cable, PlugZap, CircleHelp, AlertCircle, LoaderCircle, Square, RotateCcw, Radio,
  SlidersHorizontal, GripVertical, CheckCircle2, Maximize2, Minimize2, Network, Sparkles, FileSpreadsheet,
  Sun, Moon, Monitor, Sunrise, Type,
} from 'lucide-react';
import { api, readLocal, writeLocal } from './api';
import {
  readThemeMode, writeThemeMode, readScalePreference, writeScalePreference,
  applyUiPreferencesToDom, UI_SCALE_MIN, UI_SCALE_MAX,
  type ThemeMode, type ScalePreference, type ResolvedTheme,
} from './uiPreferences';
import { ResearchWorkspace, ResearchActivity } from './ResearchWorkspace';
import type { EdaCrossProbe } from './PcbWorkspace';

const SchematicWorkspace = lazy(() => import('./SchematicWorkspace').then(m => ({ default: m.SchematicWorkspace })));
const PcbWorkspace = lazy(() => import('./PcbWorkspace').then(m => ({ default: m.PcbWorkspace })));
const PowerWorkspace = lazy(() => import('./PowerWorkspace').then(m => ({ default: m.PowerWorkspace })));
const SettingsBody = lazy(() => import('./SettingsDialog').then(m => ({ default: m.SettingsBody })));

type Tab = 'power' | 'plan' | 'parts' | 'footprints' | 'schematic' | 'pcb' | 'issues' | 'files';
const tabs: { id: Tab; label: string; icon: typeof Cpu }[] = [
  { id: 'power', label: '电源树', icon: Network },
  { id: 'plan', label: '方案', icon: Layers3 }, { id: 'parts', label: '器件', icon: Cpu },
  { id: 'footprints', label: '封装', icon: Box }, { id: 'schematic', label: '原理图', icon: CircuitBoard },
  { id: 'pcb', label: 'PCB', icon: SlidersHorizontal },
  { id: 'issues', label: '问题', icon: ShieldCheck }, { id: 'files', label: '文件', icon: FolderOpen },
];
const date = (value: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value));
const revision = (number: number) => `R${String(number).padStart(2, '0')}`;
const prompts = [
  { label: 'MCU 最小系统', icon: Cpu, content: '我想做一块 3.3 V 供电的 MCU 最小系统板，保留 SWD 调试接口、一个 LED 和一个按键。请先帮我整理需要明确的需求。' },
  { label: '温度采集板', icon: Radio, content: '我想做一块温度采集板，通过 I²C 连接传感器，UART 输出数据。供电方式、温度范围和器件型号还没有确定，请先帮我梳理需求。' },
  { label: '低压供电模块', icon: PlugZap, content: '我需要一个低压直流供电模块，输入范围、输出电流和纹波要求尚未确定。请先列出需要明确的关键条件。' },
  { label: '12V 双路电源全闭环板', icon: Sparkles, content: '请设计一块 12V 输入、经 TPS5430DDAR 降压到 5V 再经 AMS1117-3.3 给 STM32G030F6P6TR 供电的控制板：查立创库器件、生成原理图、同步 54x40mm 双面覆铜 PCB 自动布线、跑 ngspice 脉冲闭环仿真并导出嘉立创 BOM 与 CPL。' },
];
function Logo({ small = false }: { small?: boolean }) { return <span className={`logo-mark ${small ? 'small' : ''}`}><span>h</span><i /><b /></span>; }
type WindowBounds = { left: number; top: number; width: number; height: number };
function Dialog({ title, subtitle, children, onClose, wide = false, movable = false }: { title: string; subtitle: string; children: ReactNode; onClose: () => void; wide?: boolean; movable?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState<WindowBounds | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [narrow, setNarrow] = useState(() => window.innerWidth <= 600);
  const gesture = useRef<{ mode: 'move' | 'resize'; x: number; y: number; bounds: WindowBounds } | null>(null);
  const fit = (value: WindowBounds): WindowBounds => {
    const width = Math.max(Math.min(400, innerWidth - 32), Math.min(value.width, innerWidth - 32));
    const height = Math.max(Math.min(340, innerHeight - 32), Math.min(value.height, innerHeight - 32));
    return { width, height, left: Math.max(16, Math.min(value.left, innerWidth - width - 16)), top: Math.max(16, Math.min(value.top, innerHeight - height - 16)) };
  };
  const currentBounds = (): WindowBounds => {
    const rect = ref.current!.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  };
  const toggleMaximized = () => {
    if (narrow) return;
    if (!maximized) setBounds(currentBounds());
    setMaximized(value => !value);
  };
  const startGesture = (event: ReactPointerEvent<HTMLElement>, mode: 'move' | 'resize') => {
    if (!movable || narrow || maximized || event.button !== 0 || (mode === 'move' && (event.target as HTMLElement).closest('button'))) return;
    event.preventDefault();
    gesture.current = { mode, x: event.clientX, y: event.clientY, bounds: currentBounds() };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveGesture = (event: ReactPointerEvent<HTMLElement>) => {
    const active = gesture.current;
    if (!active) return;
    const dx = event.clientX - active.x, dy = event.clientY - active.y;
    const next = active.mode === 'move' ? { ...active.bounds, left: active.bounds.left + dx, top: active.bounds.top + dy }
      : { ...active.bounds, width: Math.min(active.bounds.width + dx, innerWidth - active.bounds.left - 16), height: Math.min(active.bounds.height + dy, innerHeight - active.bounds.top - 16) };
    setBounds(fit(next));
  };
  const stopGesture = (event: ReactPointerEvent<HTMLElement>) => {
    gesture.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const adjustByKey = (event: React.KeyboardEvent<HTMLElement>, mode: 'move' | 'resize') => {
    if (narrow || maximized || event.target !== event.currentTarget || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 32 : 8, current = currentBounds();
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    setBounds(fit(mode === 'move' ? { ...current, left: current.left + dx, top: current.top + dy } : { ...current, width: current.width + dx, height: current.height + dy }));
  };
  useEffect(() => {
    if (!movable) return;
    const resize = () => { setNarrow(innerWidth <= 600); gesture.current = null; setBounds(value => value ? fit(value) : value); };
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [movable]);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>('input, button, textarea')?.focus();
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key !== 'Tab') return;
      const focusables = [...(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]') ?? [])];
      const first = focusables[0], last = focusables.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', handler);
    return () => { document.removeEventListener('keydown', handler); previous?.focus(); };
  }, [onClose]);
  const floating = movable && !narrow;
  const windowStyle = floating ? maximized ? { position: 'fixed' as const, left: 16, top: 16, width: 'calc(100vw - 32px)', height: 'calc(100dvh - 32px)' }
    : bounds ? { position: 'fixed' as const, ...bounds } : undefined : undefined;
  return <div className="modal-backdrop" onMouseDown={e => { if (!movable && e.target === e.currentTarget) onClose(); }}><div className={`dialog ${wide ? 'wide' : ''} ${movable ? 'movable' : ''} ${maximized ? 'maximized' : ''}`} style={windowStyle} ref={ref} role="dialog" aria-modal="true" aria-label={title}>
    <div className="dialog-header" tabIndex={floating ? 0 : undefined} aria-label={floating ? '移动设置窗口' : undefined} title={floating ? '拖动移动，双击最大化；方向键微调位置' : undefined}
      onPointerDown={e => startGesture(e, 'move')} onPointerMove={moveGesture} onPointerUp={stopGesture} onPointerCancel={stopGesture} onLostPointerCapture={() => { gesture.current = null; }}
      onKeyDown={e => adjustByKey(e, 'move')} onDoubleClick={e => { if (floating && !(e.target as HTMLElement).closest('button')) toggleMaximized(); }}>
      <div><span className="eyebrow">HARDER WORKSPACE</span><h2>{title}</h2><p>{subtitle}</p></div><div className="dialog-window-actions">{floating && <button className="icon-button" aria-label={maximized ? '还原设置窗口' : '最大化设置窗口'} onClick={toggleMaximized}>{maximized ? <Minimize2 size={17} /> : <Maximize2 size={17} />}</button>}<button className="icon-button" aria-label="关闭弹窗" onClick={onClose}><X size={19} /></button></div>
    </div>{children}
    {floating && !maximized && <button className="dialog-resize-handle" aria-label="调整设置窗口大小" title="拖动调整大小，或使用方向键" onPointerDown={e => startGesture(e, 'resize')} onPointerMove={moveGesture} onPointerUp={stopGesture} onPointerCancel={stopGesture} onLostPointerCapture={() => { gesture.current = null; }} onKeyDown={e => adjustByKey(e, 'resize')} />}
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
  const [schSummary, setSchSummary] = useState<SchematicGenerationReport | null>(null);
  const [mfgSummary, setMfgSummary] = useState<ManufacturingReport | null>(null);
  const [edaFocus, setEdaFocus] = useState<EdaCrossProbe>({});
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
  const messageAttempt = useRef<{ projectId: string; content: string; revision: number; requestId: string } | null>(null);
  const [streamConnected, setStreamConnected] = useState(false);
  const [liveReply, setLiveReply] = useState<{ runId: string; responseId: string; text: string } | null>(null);
  const [mobilePane, setMobilePane] = useState('chat');
  const [leftWidth, setLeftWidth] = useState(() => Math.max(25, Math.min(78, Number(readLocal('harder.split') ?? 54))));
  const [themeMode, setThemeMode] = useState<ThemeMode>(readThemeMode);
  const [scalePref, setScalePref] = useState<ScalePreference>(readScalePreference);
  const [uiApplied, setUiApplied] = useState<{ resolvedTheme: ResolvedTheme; scalePct: number }>(() => applyUiPreferencesToDom(readThemeMode(), readScalePreference()));
  const [showDisplayMenu, setShowDisplayMenu] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const displayMenuRef = useRef<HTMLDivElement>(null);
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
    const [result, state, schRep, mfgRep] = await Promise.all([
      api(`/projects/${id}`, ProjectDetailSchema),
      api(`/projects/${id}/research`, ResearchStateSchema.nullable()),
      api(`/projects/${id}/schematic/report`, SchematicGenerationReportSchema.nullable()).catch(() => null),
      api(`/projects/${id}/manufacturing`, ManufacturingReportSchema).catch(() => null),
    ]);
    if (selectedRef.current === id && ticket === detailRequest.current) {
      setDetail(result);
      setResearch(state);
      setSchSummary(schRep);
      setMfgSummary(mfgRep);
    }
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
    setDetail(null); setResearch(null); setSchSummary(null); setMfgSummary(null); setEdaFocus({}); setContent(''); setStreamConnected(false); setLiveReply(null);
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
  useEffect(() => { chatEnd.current?.scrollIntoView({ behavior: liveReply?.text ? 'auto' : 'smooth', block: 'end' }); }, [detail?.messages.length, latest?.status, liveReply?.text]);
  useEffect(() => {
    if (!latest || !selected || ['completed', 'failed', 'cancelled'].includes(latest.status)) { setStreamConnected(false); return; }
    const id = latest.id, projectId = selected;
    const cursorKey = `harder.cursor.${id}`;
    // Replay conversation deltas on mount so refresh/reconnection cannot lose a partial reply.
    const source = new EventSource(`/api/runs/${id}/events?after=${latest.kind === 'conversation' ? 0 : Number(readLocal(cursorKey) ?? 0)}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    source.onopen = () => setStreamConnected(true);
    source.onerror = () => setStreamConnected(false);
    source.addEventListener('update', e => {
      const event = RunEventSchema.safeParse(JSON.parse((e as MessageEvent).data));
      if (!event.success) return;
      writeLocal(cursorKey, String(event.data.id));
      if (event.data.kind === 'assistant_delta') {
        const { responseId, text, reset } = event.data.payload;
        if (typeof responseId !== 'string' || typeof text !== 'string') return;
        setLiveReply(previous => ({ runId: id, responseId, text: reset ? '' : (previous?.runId === id && previous.responseId === responseId ? previous.text : '') + text }));
        return;
      }
      if (event.data.kind === 'message') setLiveReply(previous => previous?.runId === id ? null : previous);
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
      if (newProject.content.trim()) await api(`/projects/${p.id}/messages`, z.object({ runId: z.uuid(), revision: z.number() }), 'POST', { content: newProject.content, baseRevision: 0, requestId: crypto.randomUUID() });
      setNewProject(null); setTab('plan'); await refreshDetail(p.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function send(e: FormEvent) {
    e.preventDefault(); if (!project || !content.trim() || inputBlocked) return;
    setBusy(true); setError('');
    try {
      if (messageAttempt.current?.projectId !== project.id || messageAttempt.current?.content !== content || messageAttempt.current?.revision !== project.revision) messageAttempt.current = { projectId: project.id, content, revision: project.revision, requestId: crypto.randomUUID() };
      await api(`/projects/${project.id}/messages`, z.object({ runId: z.uuid(), revision: z.number() }), 'POST', { content, baseRevision: project.revision, requestId: messageAttempt.current.requestId });
      messageAttempt.current = null; setContent(''); await refreshDetail(project.id);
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
  async function exportDesign() {
    if (!project || busy) return;
    setBusy(true); setError('');
    try {
      await api(`/projects/${project.id}/design-exports`, z.object({ exportSnapshotId: z.uuid(), artifacts: z.array(ArtifactSchema) }), 'POST');
      await refreshDetail(project.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function exportMfgFiles() {
    if (!project || busy) return;
    setBusy(true); setError('');
    try {
      const res = await api(`/projects/${project.id}/manufacturing/export`, z.object({
        report: ManufacturingReportSchema,
        bomArtifact: ArtifactSchema.nullable(),
        cplArtifact: ArtifactSchema.nullable(),
      }), 'POST', {});
      for (const art of [res.bomArtifact, res.cplArtifact]) {
        if (art) {
          const link = document.createElement('a');
          link.href = `/api/projects/${project.id}/artifacts/${art.id}`;
          link.download = art.name;
          link.click();
        }
      }
      setTab('files');
      await refreshDetail(project.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    const sync = () => setUiApplied(applyUiPreferencesToDom(themeMode, scalePref));
    sync();
    const media = window.matchMedia?.('(prefers-color-scheme: light)');
    const onMedia = () => { if (themeMode === 'system') sync(); };
    const onResize = () => { if (scalePref === 'auto') sync(); };
    media?.addEventListener('change', onMedia);
    window.addEventListener('resize', onResize);
    const timer = themeMode === 'daylight' ? setInterval(sync, 60_000) : undefined;
    return () => {
      media?.removeEventListener('change', onMedia);
      window.removeEventListener('resize', onResize);
      if (timer) clearInterval(timer);
    };
  }, [themeMode, scalePref]);

  useEffect(() => {
    if (!showDisplayMenu) return;
    const onPointer = (event: MouseEvent) => {
      if (displayMenuRef.current && !displayMenuRef.current.contains(event.target as Node)) setShowDisplayMenu(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setShowDisplayMenu(false); };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onPointer); document.removeEventListener('keydown', onKey); };
  }, [showDisplayMenu]);

  function updateThemeMode(mode: ThemeMode) {
    setThemeMode(mode);
    writeThemeMode(mode);
  }
  function updateScalePref(pref: ScalePreference) {
    const normalized = pref === 'auto' ? 'auto' : Math.max(UI_SCALE_MIN, Math.min(UI_SCALE_MAX, Math.round(pref)));
    setScalePref(normalized);
    writeScalePreference(normalized);
  }
  function updateSplitWidth(next: number) {
    const clamped = Math.max(25, Math.min(78, Math.round(next)));
    setLeftWidth(clamped);
    writeLocal('harder.split', String(clamped));
  }

  function startDrag(e: ReactPointerEvent<HTMLDivElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    const move = (event: PointerEvent) => {
      const rect = splitRef.current?.getBoundingClientRect();
      if (!rect) return;
      const next = Math.max(25, Math.min(78, ((event.clientX - rect.left) / rect.width) * 100));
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
      <header className="topbar"><div className="project-picker"><button className="project-title" onClick={() => setShowProjects(v => !v)}><span className="project-symbol"><CircuitBoard size={16} /></span><span>{project?.name ?? (loading ? '正在加载…' : '我的工作台')}</span><ChevronDown size={14} /></button>{project && <span className="revision-tag">{revision(project.revision)}</span>}</div><div className="topbar-actions"><span className={`service-status ${online ? '' : 'offline'}`}><i />{online ? '本机服务已连接' : '本机服务未连接'}</span><div className="theme-switcher" role="group" aria-label="界面主题切换">
        <button type="button" className={themeMode === 'system' ? 'active' : ''} onClick={() => updateThemeMode('system')} title="跟随系统日夜自动切换" aria-label="跟随系统主题"><Monitor size={12} /><span>系统</span></button>
        <button type="button" className={themeMode === 'daylight' ? 'active' : ''} onClick={() => updateThemeMode('daylight')} title="随日出日落(06:30–18:30)自动切换纯白/纯黑" aria-label="随日出白天自动切换"><Sunrise size={12} /><span>日出</span></button>
        <button type="button" className={themeMode === 'light' ? 'active' : ''} onClick={() => updateThemeMode('light')} title="纯白日间主题" aria-label="纯白主题"><Sun size={12} /><span>纯白</span></button>
        <button type="button" className={themeMode === 'dark' ? 'active' : ''} onClick={() => updateThemeMode('dark')} title="纯黑夜间主题" aria-label="纯黑主题"><Moon size={12} /><span>纯黑</span></button>
      </div><div className="scale-control-wrap" ref={displayMenuRef}><button type="button" className="scale-trigger" aria-label="界面尺寸与字号调节" aria-expanded={showDisplayMenu} onClick={() => setShowDisplayMenu(v => !v)} title="自由调节字号、界面大小与分栏比例"><Type size={12} /><span>{scalePref === 'auto' ? `自动 ${uiApplied.scalePct}%` : `${uiApplied.scalePct}%`}</span></button>{showDisplayMenu && <div className="scale-popover" role="dialog" aria-label="界面显示与大小调控"><div className="scale-popover-head"><span>显示与大小调控</span><span className="quiet-label">{uiApplied.resolvedTheme === 'light' ? '纯白' : '纯黑'} · {uiApplied.scalePct}%</span></div><div className="scale-popover-row"><div><span>字体与界面缩放</span><strong>{scalePref === 'auto' ? `自适应 (${uiApplied.scalePct}%)` : `${uiApplied.scalePct}%`}</strong></div><input type="range" min={UI_SCALE_MIN} max={UI_SCALE_MAX} step={5} value={uiApplied.scalePct} aria-label="字体与界面缩放百分比" onChange={e => updateScalePref(Number(e.target.value))} /><div className="scale-presets"><button type="button" className={scalePref === 'auto' ? 'active' : ''} onClick={() => updateScalePref('auto')}>自动</button><button type="button" className={scalePref === 85 ? 'active' : ''} onClick={() => updateScalePref(85)}>紧凑 85%</button><button type="button" className={scalePref === 100 ? 'active' : ''} onClick={() => updateScalePref(100)}>标准 100%</button><button type="button" className={scalePref === 115 ? 'active' : ''} onClick={() => updateScalePref(115)}>大字 115%</button></div></div><div className="scale-popover-row"><div><span>左侧工作区占比</span><strong>{Math.round(leftWidth)}%</strong></div><input type="range" min={25} max={78} step={1} value={Math.round(leftWidth)} aria-label="左侧工作区宽度占比" onChange={e => updateSplitWidth(Number(e.target.value))} /><div className="scale-presets"><button type="button" className={Math.round(leftWidth) === 42 ? 'active' : ''} onClick={() => updateSplitWidth(42)}>42%</button><button type="button" className={Math.round(leftWidth) === 54 ? 'active' : ''} onClick={() => updateSplitWidth(54)}>54%</button><button type="button" className={Math.round(leftWidth) === 65 ? 'active' : ''} onClick={() => updateSplitWidth(65)}>65%</button><button type="button" className={Math.round(leftWidth) === 75 ? 'active' : ''} onClick={() => updateSplitWidth(75)}>75%</button></div></div></div>}</div><span className="topbar-divider" /><button className="button subtle small" onClick={newBlank}><Plus size={14} />新建工程</button><button className="button small" disabled={!project || busy} onClick={exportProject}><Download size={14} />导出需求</button></div></header>
      {showProjects && <div className="project-popover"><div className="popover-title">本机工程 <span>{projects.length}</span><button className="icon-button" aria-label="关闭工程列表" onClick={() => setShowProjects(false)}><X size={15} /></button></div>{projects.length === 0 ? <p className="popover-empty">还没有工程，先记录你的第一个想法。</p> : projects.map(p => <button key={p.id} className={`project-option ${p.id === selected ? 'active' : ''}`} onClick={() => { setSelected(p.id); setShowProjects(false); }}><CircuitBoard size={17} /><span><strong>{p.name}</strong><small>{revision(p.revision)} · {date(p.updatedAt)}</small></span>{p.id === selected && <Check size={15} />}</button>)}<button className="button subtle full" onClick={() => { setShowProjects(false); newBlank(); }}><Plus size={16} />新建工程</button></div>}
      <div className="stagebar"><span className="stage-caption">设计流程</span><div className="stages">{stages.map((stage, index) => <div key={stage.id} className={`stage ${project?.stage === stage.id ? 'current' : ''}`}><span className="stage-number">{String(index + 1).padStart(2, '0')}</span><span>{stage.label}</span>{index < 4 && <ChevronRight className="stage-chevron" size={13} />}</div>)}</div><span className="phase-tag">P2 · 研究与选型</span></div>
      {error && <div className="error-banner" role="alert"><AlertCircle size={17} /><span>{error}</span><button onClick={() => { setError(''); if (!online) { refreshCapabilities().catch(e => setError(e.message)); } }} aria-label="关闭错误提示"><X size={16} /></button></div>}
      <div className="mobile-switch"><button className={mobilePane === 'workspace' ? 'active' : ''} onClick={() => setMobilePane('workspace')}><Layers3 size={16} />设计工作区</button><button className={mobilePane === 'chat' ? 'active' : ''} onClick={() => setMobilePane('chat')}><MessageSquare size={16} />需求对话</button></div>
      <div className="split-layout" ref={splitRef} style={{ '--left-width': `${leftWidth}%` } as React.CSSProperties}>
        <section className={`workspace-pane ${mobilePane === 'workspace' ? 'mobile-visible' : ''}`} aria-label="设计工作区"><div className="workspace-tabs" role="tablist" aria-label="工作区视图">{tabs.map(item => <button key={item.id} id={`tab-${item.id}`} role="tab" aria-selected={tab === item.id} aria-controls={`panel-${item.id}`} className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)}><item.icon size={15} /><span>{item.label}</span></button>)}</div><div className="workspace-body" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
          <Suspense fallback={<div className="panel-content"><p className="quiet-label">正在加载工作区组件…</p></div>}>
            {tab === 'power' && (project ? <PowerWorkspace key={project.id} project={project} onError={setError} onRefresh={() => refreshDetail(project.id)} onExpand={() => { setLeftWidth(65); writeLocal('harder.split', '65'); setMobilePane('workspace'); }} /> : <div className="panel-content"><div className="section-heading"><span className="eyebrow">HARDER POWER / POWER TREE</span><h2>Harder Power / 电源树</h2><p>导入真实连接或显式 JSON，建立整板电源图；未知项会保留，不会按网络名猜测。</p></div><EmptyState icon={Network} title="还没有电源工程">新建或打开工程后，从电源树读取嘉立创连接、编辑负载场景、运行全链分析并比较候选。</EmptyState></div>)}
            {tab === 'schematic' && <SchematicWorkspace key={project?.id ?? 'empty'} project={project} refreshToken={(detail?.artifacts.length ?? 0) + (detail?.messages.length ?? 0)} onRefresh={() => project ? refreshDetail(project.id) : Promise.resolve()} onOpenPcb={() => setTab('pcb')} onCrossProbeToPcb={focus => { setEdaFocus(focus); setTab('pcb'); }} />}
            {tab === 'pcb' && <PcbWorkspace key={project?.id ?? 'empty'} project={project} refreshToken={(detail?.artifacts.length ?? 0) + (detail?.messages.length ?? 0)} focusTarget={edaFocus} onFocusChange={setEdaFocus} onRefresh={() => project ? refreshDetail(project.id) : Promise.resolve()} />}
          </Suspense>
          {project && ['plan', 'parts', 'footprints'].includes(tab) && <ResearchWorkspace project={project} inputSummary={detail?.messages.filter(m => m.role === 'user').map(m => m.content).join('\n\n') ?? ''} state={research} view={tab as 'plan' | 'parts' | 'footprints'} onRefresh={() => refreshDetail(project.id)} onSettings={() => setShowSettings(true)} onError={setError} onExpand={() => { setLeftWidth(65); writeLocal('harder.split', '65'); }} busyRun={!!activeRun || !!latest?.recoveryRequired} />}
          {tab === 'plan' && !project && <div className="panel-content"><div className="section-heading"><span className="eyebrow">DESIGN BRIEF</span><h2>从需求建立设计基线</h2><p>记录确定的条件，保留尚待研究的选择。</p></div><EmptyState icon={FileText} title="还没有设计需求">新建工程后，你的需求和每次修订会保存在这里。</EmptyState></div>}
          {tab === 'parts' && !project && <div className="panel-content"><div className="section-heading"><span className="eyebrow">BILL OF MATERIALS</span><h2>让每个型号都有依据</h2><p>完整 MPN、资料来源与封装核验将一同记录。</p></div><div className="table-header"><span>器件 / 完整型号</span><span>封装</span><span>核验状态</span></div><EmptyState icon={Cpu} title="器件研究尚未开始">先新建或打开工程，再查找实际库器件并启动模块研究。</EmptyState><div className="info-note"><ShieldCheck size={17} /><p>指定型号会保留为约束；缺少资料或封装的候选会保持待核验。</p></div></div>}
          {tab === 'footprints' && !project && <div className="panel-content"><div className="section-heading"><span className="eyebrow">PACKAGE VERIFICATION</span><h2>从符号，到真实焊盘</h2><p>封装关联与引脚映射共同构成器件绑定。</p></div><EmptyState icon={Box} title="暂无已核验的封装">选型后将核对完整型号后缀、焊盘、第一脚、尺寸与映射，当前没有封装核验结果。</EmptyState><div className="binding-chain"><span>完整型号</span><ChevronRight size={14} /><span>符号引脚</span><ChevronRight size={14} /><span>封装焊盘</span></div><div className="info-note"><AlertCircle size={17} /><p>存在封装名称或库 UUID，不代表引脚与焊盘已经核验。</p></div></div>}
          {tab === 'issues' && (
            (!schSummary && !mfgSummary?.hasPcb) ? (
              <div className="panel-content"><div className="section-heading"><span className="eyebrow">DESIGN CHECKS</span><h2>检查有结果，也有来源</h2><p>连接、选型、封装与图面分别核验。</p></div><div className="check-summary"><ShieldCheck size={19} /><strong>检查尚未运行</strong><span className="muted-tag">未执行</span></div><EmptyState icon={ShieldCheck} title="等待实际工程快照">真实网表、DRC 和封装结果尚未接入，当前不能判定电路是否通过检查。</EmptyState><div className="check-categories">{['电气连接', '器件参数', '封装映射', '图面布局'].map(name => <div key={name}><span>{name}</span><small>未执行</small></div>)}</div></div>
            ) : (
              <div className="panel-content">
                <div className="section-heading">
                  <span className="eyebrow">DESIGN &amp; DFM CHECKS</span>
                  <h2>工程电气检查与量产齐套中心</h2>
                  <p>汇总嘉立创真实原理图网表核验、DRC、PCB 飞线与立创 SMT 打样齐套状态。</p>
                </div>
                <div className="check-summary">
                  {mfgSummary?.ready && schSummary?.netlistVerified ? <CheckCircle2 size={19} /> : <AlertCircle size={19} />}
                  <strong>{mfgSummary?.ready && schSummary?.netlistVerified ? '原理图网表、PCB DRC 与贴片齐套均已通过' : '已接入真实快照 · 存在待关注检查项'}</strong>
                  <span className={`muted-tag ${mfgSummary?.ready ? 'success' : ''}`}>{mfgSummary?.ready ? '可交付打样' : '待复核'}</span>
                </div>
                <div className="check-categories">
                  <div>
                    <span>原理图网表核验</span>
                    <small>{schSummary ? (schSummary.netlistVerified ? `通过 (${schSummary.netSummary.length} 网络)` : `未匹配引脚 ${schSummary.unmatchedRequestedPins.length}`) : '未生成'}</small>
                  </div>
                  <div>
                    <span>原理图 DRC</span>
                    <small>{schSummary ? `${schSummary.drcViolationCount} 项告警` : '未执行'}</small>
                  </div>
                  <div>
                    <span>PCB 飞线与 DRC</span>
                    <small>{mfgSummary?.hasPcb ? (mfgSummary.ready ? '0 飞线 · DRC 通过' : '见下方 DFM 详情') : '待同步排板'}</small>
                  </div>
                  <div>
                    <span>立创 SMT 物料齐套</span>
                    <small>{mfgSummary ? `${mfgSummary.bomRows.length} 款物料 / 缺C号 ${mfgSummary.missingLcscRefdes.length}` : '待统计'}</small>
                  </div>
                </div>
                {mfgSummary && mfgSummary.dfmWarnings.length > 0 && (
                  <div className="issues-warning-list">
                    {mfgSummary.dfmWarnings.map((w, idx) => (
                      <div key={idx} className="info-note"><AlertCircle size={16} /><p>{w}</p></div>
                    ))}
                  </div>
                )}
                <div className="issues-actions">
                  <button className="button small" onClick={() => setTab('schematic')}><CircuitBoard size={14} />查看原理图</button>
                  <button className="button small" onClick={() => setTab('pcb')}><SlidersHorizontal size={14} />查看 PCB 版图</button>
                  <button className="button primary small" disabled={!project || busy} onClick={exportMfgFiles}><FileSpreadsheet size={14} />导出嘉立创 BOM &amp; CPL</button>
                </div>
              </div>
            )
          )}
          {tab === 'files' && <div className="panel-content"><div className="section-heading"><span className="eyebrow">PROJECT ARTIFACTS</span><h2>留下一份可追溯的记录</h2><p>文件绑定实际生成时间与需求修订。</p></div>{detail?.artifacts.length ? <div className="artifact-list">{detail.artifacts.map(file => <div className="artifact" key={file.id}><span className="file-icon"><FileText size={21} /></span><div><strong>{file.name}</strong><small>{revision(file.revision)} · {date(file.createdAt)} · {(file.size / 1024).toFixed(1)} KB</small><p>{file.kind === 'schematic-svg' ? '嘉立创实际原理图 SVG' : file.kind === 'pcb-svg' ? '嘉立创真实回读 2D PCB 版图 SVG（含双面覆铜与丝印包络）' : file.kind === 'bom-csv' ? '嘉立创 SMT 标准物料清单 BOM CSV（Comment / Designator / Footprint / LCSC Part #）' : file.kind === 'cpl-csv' ? '嘉立创 SMT 贴片坐标表 CPL CSV（Designator / Mid X / Mid Y / Layer / Rotation）' : file.kind.startsWith('design-') ? '同一快照的设计摘要 · 包含有效规则和绘图前置检查' : '本机需求记录 · 包含消息、修订与运行状态'}</p></div><a className="button small" href={`/api/projects/${file.projectId}/artifacts/${file.id}`} download={file.name} aria-label={`下载 ${file.name}`}><Download size={14} />下载</a></div>)}</div> : <EmptyState icon={FolderOpen} title="暂无生成文件">可导出已保存的需求记录，或在原理图页读取嘉立创实际 SVG。原生工程、BOM 和检查报告仍待对应流程。</EmptyState>}{(schSummary || mfgSummary?.hasPcb) && <button className="button primary full" disabled={!project || busy} onClick={exportMfgFiles}><FileSpreadsheet size={16} />导出嘉立创 SMT BOM &amp; CPL CSV</button>}<button className="button full" disabled={!project || busy} onClick={exportProject}><Download size={16} />导出当前需求 JSON</button><button className="button full" disabled={!project || busy} onClick={exportDesign}><FileText size={16} />导出设计摘要 JSON / Markdown</button><div className="info-note"><FileText size={17} /><p>JSON、BOM/CPL CSV 和 SVG 快照分别记录需求、贴片量产表与宿主图纸；原生 .eprj3 工程保存在本机工程隔离目录中。</p></div></div>}
        </div><div className="integration-strip"><button onClick={() => setShowSettings(true)}><span className={`status-dot ${capabilities?.model.status === 'verified' ? 'green' : ''}`} /><span>模型</span><strong>{capabilities?.model.status === 'verified' ? '工具调用已验证' : capabilities?.model.status === 'unconfigured' ? '未配置' : '待验证'}</strong><ArrowUpRight size={12} /></button><button onClick={() => setShowSettings(true)}><span className={`status-dot ${capabilities?.eda.status === 'blocked' ? 'amber' : ''}`} /><span>嘉立创</span><strong>{capabilities?.eda.version ? `v${capabilities.eda.version}` : '待配置'}</strong><span className="quiet-label">{capabilities?.eda.status === 'blocked' ? '版本不满足' : detail?.artifacts.some(f => f.kind === 'schematic-svg' && f.source === 'eda') ? 'SVG 已读取' : 'CLI 未验证'}</span></button></div></section>
        <div className="split-handle" role="separator" aria-label="调整工作区与对话宽度" aria-orientation="vertical" tabIndex={0} aria-valuenow={Math.round(leftWidth)} aria-valuemin={25} aria-valuemax={78} onPointerDown={startDrag} onKeyDown={e => { if (['ArrowLeft', 'ArrowRight'].includes(e.key)) { e.preventDefault(); const value = Math.max(25, Math.min(78, leftWidth + (e.key === 'ArrowRight' ? 2 : -2))); setLeftWidth(value); writeLocal('harder.split', String(value)); } }}><GripVertical size={14} /></div>
        <section className={`chat-pane ${mobilePane === 'chat' ? 'mobile-visible' : ''}`} aria-label="需求对话">
          <div className="pane-heading"><div><MessageSquare size={17} /><h2>需求与对话</h2></div><span className="quiet-label">{project ? '自动保存到本机' : '从一个想法开始'}</span></div>
          <div className="chat-scroll">
            {!detail?.messages.length ? <div className="welcome"><span className="welcome-tag"><span /> YOUR NEXT HARDWARE IDEA</span><div className="welcome-logo"><Logo /><span className="tiny-spark">+</span></div><h1>把想法，<br />接成电路<span>。</span></h1><p>描述你想实现的功能。<br />先理清需求，再走向器件、封装和真实图纸。</p><div className="prompt-cards">{prompts.map(prompt => <button key={prompt.label} onClick={() => selectPrompt(prompt)}><prompt.icon size={20} strokeWidth={1.6} /><span>{prompt.label}</span><ArrowUpRight size={15} /></button>)}</div><div className="scope-note"><ShieldCheck size={15} />本机工程 · 低压硬件 · 每一步有据可查</div></div> : <div className="messages"><div className="conversation-start"><span>工程已建立</span><span>{date(project!.createdAt)}</span></div>{detail.messages.map(message => <article key={message.id} className={`message ${message.role}`}><div className="message-meta">{message.role === 'user' ? <span className="user-avatar">你</span> : <Logo small />}<strong>{message.role === 'user' ? '你的消息' : '需求助手'}</strong><span>{revision(message.revision)}</span><time>{date(message.createdAt)}</time></div><div className="message-content">{message.content}</div>{message.role === 'user' && <div className="saved-note"><Check size={13} />原始消息已保存</div>}</article>)}
              {latest && <div className={`run-card ${latest.status}`}><div className="run-card-title">{activeRun ? <LoaderCircle size={17} className="spin" /> : latest.status === 'completed' ? <CheckCircle2 size={17} /> : <AlertCircle size={17} />}<strong>{latest.kind === 'research' ? '模块研究' : '需求对话'}</strong><span className="run-status">{statusLabels[latest.status]}</span><span className="quiet-label">{revision(latest.revision)}</span></div><p>{latest.reason ?? (latest.status === 'completed' ? (schSummary || mfgSummary?.hasPcb ? '本轮 AI 工程任务已完成，可在左侧切换原理图、PCB、电源树与文件查看实测结果。' : '回复已保存，可进入方案页开始模块研究。嘉立创绘图尚未执行。') : latest.kind === 'research' ? '正在按模块查找器件、比较候选和整理资料…' : '正在根据当前需求整理回复…')}</p>{(latest.status === 'blocked' || activeRun) && <div className="run-card-actions">{latest.status === 'blocked' && <><button className="button small" disabled={busy} onClick={() => setShowSettings(true)}><Settings2 size={14} />连接设置</button><button className="button subtle small" disabled={busy} onClick={() => runAction(latest, 'resume')}><RotateCcw size={13} />{latest.kind === 'research' ? '恢复研究' : '恢复对话'}</button></>}<button className="button subtle small" disabled={busy} onClick={() => runAction(latest, 'cancel')}><Square size={12} />取消运行</button></div>}</div>}
              {liveReply?.runId === latest?.id && liveReply?.text && !detail.messages.some(message => message.role === 'assistant' && message.runId === liveReply.runId) && <article className="message assistant streaming-message" aria-label="流式回复"><div className="message-meta"><Logo small /><strong>需求助手</strong><span>{activeRun ? '正在回复…' : '未完成的回复'}</span></div><div className="message-content">{liveReply.text}</div></article>}
              <ResearchActivity state={research} /><div className="next-step"><div className="next-step-icon"><Layers3 size={18} /></div><div><strong>研究与选型</strong><p>到方案页分发模块研究，或在器件页按完整型号查找；关键选择需集中确认。</p></div><button className="button subtle small" onClick={() => setTab('plan')}>查看方案</button></div><div ref={chatEnd} />
            </div>}
          </div>
          <div className="composer-area">
            {(!capabilities || capabilities.model.status === 'unconfigured') && <button className="connection-hint" onClick={() => setShowSettings(true)}><span><PlugZap size={14} />{capabilities?.model.reason ?? '正在检查模型配置'}</span><ArrowUpRight size={14} /></button>}
            {project && (
              <div className="composer-chips" aria-label="AI 快捷动作指令">
                {(!schSummary ? [
                  { label: '搜库生成原理图', text: '请按当前工程需求检索真实嘉立创库器件并生成 .eprj3 原理图（开启同步至电源树）。' },
                  { label: '启动多模块选型', text: '请启动多模块器件选型研究并给出推荐型号。' },
                ] : [
                  { label: '同步 PCB+双面覆铜', text: '请将当前原理图同步到 54x40mm PCB，开启自动布线与双面 GND 覆铜并检查 DRC。' },
                  { label: '跑 ngspice 脉冲闭环', text: '请配置动态负载脉冲场景并运行 ngspice 闭环瞬态电源仿真，汇报跌落与恢复指标。' },
                  { label: '去耦电容 MLCC 寻优', text: '请对主供电轨去耦电容运行实物 MLCC 寻优并将最优候选应用到设计副本。' },
                  { label: '导出嘉立创 BOM & CPL', text: '请导出嘉立创 SMT 标准 BOM CSV 与贴片坐标 CPL CSV 并检查齐套性。' },
                ]).map(chip => (
                  <button
                    key={chip.label}
                    type="button"
                    className="composer-chip"
                    disabled={inputBlocked}
                    onClick={() => { setContent(chip.text); document.getElementById('composer')?.focus(); }}
                  >
                    <Sparkles size={11} />{chip.label}
                  </button>
                ))}
              </div>
            )}
            <form className="composer" onSubmit={send}><label className="sr-only" htmlFor="composer">需求消息</label><textarea id="composer" value={content} disabled={!project || inputBlocked} onChange={e => setContent(e.target.value)} maxLength={12000} placeholder={project ? latest?.recoveryRequired ? '请先恢复或取消中断的运行' : '描述需求、补充参数，或提出问题…' : '新建一个工程，开始记录你的需求…'} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(e); } }} /><div className="composer-bottom"><span><Cable size={14} />{project ? `${revision(project.revision)} · ${stages.find(s => s.id === project.stage)?.label ?? '需求'}阶段` : '工程需求'}</span>{!project ? <button className="button primary small" type="button" onClick={newBlank}><Plus size={14} />新建工程</button> : <button className="send-button" type="submit" disabled={!content.trim() || inputBlocked} aria-label="发送需求">{busy ? <LoaderCircle size={18} className="spin" /> : <ArrowUp size={19} />}</button>}</div></form><div className="composer-footer"><span><i className={streamConnected ? 'live-dot' : ''} />{streamConnected ? '事件流已连接' : '需求保存在本机'}</span><span>Enter 发送 · Shift + Enter 换行</span></div></div>
        </section>
      </div>
      <footer className="app-footer"><span><Logo small /><strong>HARDER</strong><span>硬件 Agent 工作台</span></span><span>本机模式<span className="footer-dot">·</span>数据保存在当前电脑<span className="footer-dot">·</span><span className="version-text">v0.1.0</span></span></footer>
    </div>
    {newProject && <Dialog title="新建硬件工程" subtitle="先给这个想法一个名字，需求可以随时补充。" onClose={closeNew}><form onSubmit={createProject}><label className="field">工程名称<input value={newProject.name} required maxLength={80} placeholder="例如：环境温度采集板" onChange={e => setNewProject({ ...newProject, name: e.target.value })} /></label><label className="field">初始需求<span className="optional">可选</span><textarea rows={5} value={newProject.content} maxLength={12000} placeholder="用途、供电、接口，以及已确定的型号或参数…" onChange={e => setNewProject({ ...newProject, content: e.target.value })} /></label><div className="dialog-note"><FolderOpen size={16} />建立本机需求记录，嘉立创工程将在绘图阶段创建。</div><div className="dialog-actions"><button className="button" type="button" onClick={closeNew}>取消</button><button className="button primary" disabled={busy || !newProject.name.trim()} type="submit">{busy ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}建立工程</button></div></form></Dialog>}
    {showSettings && <SettingsDialog onClose={closeSettings} capabilities={capabilities} refresh={refreshCapabilities} onError={message => setError(message)} project={project ?? null} busyRun={!!activeRun || !!latest?.recoveryRequired} onApplied={() => project ? refreshDetail(project.id) : Promise.resolve()} appearance={{ themeMode, onThemeModeChange: updateThemeMode, scalePref, onScalePrefChange: updateScalePref, resolvedTheme: uiApplied.resolvedTheme, resolvedScalePct: uiApplied.scalePct }} />}
  </div>;
}

function SettingsDialog(props: { onClose: () => void; capabilities: Capabilities | null; refresh: () => Promise<void>; onError: (message: string) => void; project: Project | null; busyRun: boolean; onApplied: () => Promise<void>; appearance?: { themeMode: ThemeMode; onThemeModeChange: (m: ThemeMode) => void; scalePref: ScalePreference; onScalePrefChange: (p: ScalePreference) => void; resolvedTheme: ResolvedTheme; resolvedScalePct: number } }) {
  return <Dialog title="连接与设置" subtitle="配置模型、客户端和自己的设计偏好。" onClose={props.onClose} wide movable><Suspense fallback={<div className="settings-body"><p className="quiet-label">正在加载设置…</p></div>}><SettingsBody {...props} /></Suspense></Dialog>;
}
