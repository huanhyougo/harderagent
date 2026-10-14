import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { CircuitBoard, FileText, LoaderCircle, Maximize2, RefreshCw, ScanLine, ShieldCheck, ZoomIn, ZoomOut, Download } from 'lucide-react';
import { EdaContextSchema, SchematicSnapshotSchema, type EdaContext, type Project, type SchematicSnapshot } from '@harderagent/contracts';
import { api, readLocal, writeLocal } from './api';

export function SchematicWorkspace({ project, onRefresh }: { project?: Project; onRefresh: () => Promise<void> }) {
  const [snapshot, setSnapshot] = useState<SchematicSnapshot | null>(null);
  const [context, setContext] = useState<EdaContext | null>(null);
  const [hostPage, setHostPage] = useState('');
  const [artifactId, setArtifactId] = useState('');
  const [pending, setPending] = useState('');
  const [notice, setNotice] = useState('');
  const [loadedId, setLoadedId] = useState('');
  const [zoom, setZoom] = useState(100);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [size, setSize] = useState({ width: 600, height: 500 });
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const page = snapshot?.pages.find(p => p.artifactId === artifactId);
  const loaded = loadedId === artifactId;
  const stale = !!snapshot && snapshot.revision !== project?.revision;

  useEffect(() => {
    let disposed = false;
    if (project) api(`/projects/${project.id}/schematic`, SchematicSnapshotSchema.nullable()).then(s => { if (!disposed) setSnapshot(s); }).catch(e => { if (!disposed) setNotice(e.message); });
    return () => { disposed = true; };
  }, [project?.id, project?.revision]);
  useEffect(() => {
    if (!snapshot) return;
    const saved = readLocal(`harder.sheet.${snapshot.projectId}`);
    setArtifactId(snapshot.pages.find(p => p.artifactId === saved)?.artifactId ?? snapshot.pages.find(p => p.hostPageUuid === snapshot.requestedPageUuid)?.artifactId ?? snapshot.pages[0].artifactId);
  }, [snapshot?.id]);
  useEffect(() => { setZoom(100); setPan({ x: 0, y: 0 }); }, [artifactId]);
  useEffect(() => {
    if (!canvas.current) return;
    const observer = new ResizeObserver(entries => { const { width, height } = entries[0].contentRect; setSize({ width, height }); });
    observer.observe(canvas.current); return () => observer.disconnect();
  }, []);

  async function discover() {
    setPending('context'); setNotice('');
    try {
      const c = await api('/eda/schematic-context', EdaContextSchema, 'GET', undefined, 35000);
      setContext(c);
      setHostPage(c.pages.find(p => p.uuid === c.currentDocument?.uuid)?.uuid ?? c.pages[0]?.uuid ?? '');
      if (!c.pages.length) setNotice('当前嘉立创工程中没有原理图图页。');
    } catch (e) { setNotice((e as Error).message); }
    finally { setPending(''); }
  }
  async function capture() {
    if (!project || !context || !hostPage) return;
    setPending('capture'); setNotice('');
    try {
      const s = await api(`/projects/${project.id}/schematic`, SchematicSnapshotSchema, 'POST', { baseRevision: project.revision, sessionId: context.sessionId, hostProjectUuid: context.hostProjectUuid, pageUuid: hostPage }, 45000);
      const target = s.pages.find(p => p.hostPageUuid === hostPage) ?? s.pages[0];
      writeLocal(`harder.sheet.${project.id}`, target.artifactId);
      setSnapshot(s); setContext(null);
      setNotice(`已读取 ${s.pages.length} 张实际 SVG 图纸。${s.focusRestored === false ? '宿主焦点发生变化，请检查当前标签页。' : ''}`);
      await onRefresh();
    } catch (e) { setNotice((e as Error).message); }
    finally { setPending(''); }
  }
  function startPan(e: PointerEvent<HTMLDivElement>) {
    if (!page || e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
  }
  const scale = page ? Math.max(0.01, Math.min((size.width - 48) / page.width, (size.height - 48) / page.height)) * zoom / 100 : 1;
  const source = page && project ? `/api/projects/${project.id}/schematic/svg/${page.artifactId}` : '';
  return <div className="schematic-view">
    <div className="canvas-toolbar"><span><FileText size={15} />{snapshot?.hostProjectName ?? project?.name ?? '设计图纸'}<span className="muted-tag">{snapshot ? stale ? '旧修订 SVG' : '实际 SVG' : '尚未生成'}</span></span><div className="schematic-toolbar-actions"><button className="button small" disabled={!project || !!pending} onClick={discover}>{pending === 'context' ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}读取嘉立创图页</button><button className="icon-button" aria-label="适配图纸" disabled={!page} onClick={() => { setZoom(100); setPan({ x: 0, y: 0 }); }}><Maximize2 size={15} /></button></div></div>
    {context && <div className="schematic-source-picker"><strong><CircuitBoard size={14} />{context.hostProjectName}</strong><label>选择原理图页<select value={hostPage} onChange={e => setHostPage(e.target.value)} disabled={!!pending}>{context.pages.map(p => <option key={p.uuid} value={p.uuid}>{p.schematicName} / {p.name}</option>)}</select></label><button className="button primary small" onClick={capture} disabled={!!pending || !hostPage}>{pending === 'capture' ? <LoaderCircle size={13} className="spin" /> : <ScanLine size={13} />}读取所选图页</button><small>显示宿主当前内容；电路与封装检查另行执行。</small></div>}
    {notice && <div className="schematic-notice" role="status">{notice}</div>}
    {stale && <div className="schematic-notice stale">需求修订已变化，当前图纸仅为旧修订快照，请重新读取并核对。</div>}
    {snapshot && <div className="schematic-pagebar"><label>预览图页<select aria-label="预览图页" value={artifactId} onChange={e => { setArtifactId(e.target.value); writeLocal(`harder.sheet.${snapshot.projectId}`, e.target.value); }}>{snapshot.pages.map(p => <option key={p.artifactId} value={p.artifactId}>{p.name}</option>)}</select></label><span>{snapshot.pages.findIndex(p => p.artifactId === artifactId) + 1} / {snapshot.pages.length} 页</span>{page && <a className="button subtle small" href={`/api/projects/${snapshot.projectId}/artifacts/${page.artifactId}`} download><Download size={13} />下载 SVG</a>}</div>}
    <div className={`drawing-canvas ${page ? 'has-schematic' : ''}`} ref={canvas} onPointerDown={startPan} onPointerMove={e => { if (drag.current) setPan({ x: drag.current.panX + e.clientX - drag.current.x, y: drag.current.panY + e.clientY - drag.current.y }); }} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
      {page ? <><img className="schematic-svg" src={source} alt={`嘉立创原理图：${page.name}`} draggable={false} style={{ width: page.width * scale, height: page.height * scale, transform: `translate(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px))` }} onLoad={() => setLoadedId(artifactId)} onError={() => { setLoadedId(''); setNotice('SVG 加载失败，请检查服务连接或重新读取图纸。'); }} />{!loaded && <div className="schematic-loading"><LoaderCircle size={20} className="spin" />正在加载图纸…</div>}</> : <div className="canvas-empty"><div className="sheet-placeholder"><ScanLine size={40} strokeWidth={1} /><span>SCHEMATIC / 01</span></div><h3>原理图将在这里展开</h3><p>读取嘉立创已有原理图，显示实际导出的 SVG。<br />新电路绘图仍需完成方案与封装核验。</p>{!project && <span className="muted-tag">请先新建或打开工作台工程</span>}</div>}
      <div className="canvas-scale"><span>{page ? '拖动平移 · SVG 快照' : '图纸预览'}</span><div><button className="icon-button" aria-label="缩小预览" disabled={!page} onClick={() => setZoom(v => Math.max(20, v - 20))}><ZoomOut size={16} /></button><button className="zoom-label" aria-label="重置缩放" disabled={!page} onClick={() => { setZoom(100); setPan({ x: 0, y: 0 }); }}>{zoom}%</button><button className="icon-button" aria-label="放大预览" disabled={!page} onClick={() => setZoom(v => Math.min(500, v + 20))}><ZoomIn size={16} /></button></div></div>
    </div>
    <div className="canvas-footer"><span><ShieldCheck size={13} />{page ? '实际图纸 · 网络与封装尚未检查' : '无图纸 · 网络与封装尚未检查'}</span><span>{snapshot ? `R${String(snapshot.revision).padStart(2, '0')} · ${new Date(snapshot.capturedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}` : '实际工程回读'}</span></div>
  </div>;
}
