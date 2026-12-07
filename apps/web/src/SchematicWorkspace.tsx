import { useEffect, useRef, useState, type PointerEvent, type WheelEvent } from 'react';
import {
  CheckCircle2, CircuitBoard, FileText, Layers, LoaderCircle, Maximize2,
  RefreshCw, ScanLine, ShieldCheck, ZoomIn, ZoomOut, Download, PanelRightClose, PanelRightOpen, AlertTriangle, ArrowUpRight,
} from 'lucide-react';
import {
  EdaContextSchema,
  SchematicGenerationReportSchema,
  SchematicSnapshotSchema,
  type EdaContext,
  type Project,
  type SchematicGenerationReport,
  type SchematicSnapshot,
} from '@harderagent/contracts';
import { api, readLocal, writeLocal } from './api';
import type { EdaCrossProbe } from './PcbWorkspace';

export function SchematicWorkspace({
  project,
  refreshToken = 0,
  onRefresh,
  onOpenPcb,
  onCrossProbeToPcb,
}: {
  project?: Project;
  refreshToken?: number;
  onRefresh: () => Promise<void>;
  onOpenPcb?: () => void;
  onCrossProbeToPcb?: (focus: EdaCrossProbe) => void;
}) {
  const [snapshot, setSnapshot] = useState<SchematicSnapshot | null>(null);
  const [report, setReport] = useState<SchematicGenerationReport | null>(null);
  const [context, setContext] = useState<EdaContext | null>(null);
  const [hostPage, setHostPage] = useState('');
  const [artifactId, setArtifactId] = useState('');
  const [pending, setPending] = useState('');
  const [notice, setNotice] = useState('');
  const [loadedId, setLoadedId] = useState('');
  const [zoom, setZoom] = useState(100);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [size, setSize] = useState({ width: 600, height: 500 });
  const [showInspector, setShowInspector] = useState(true);
  const [inspectorMode, setInspectorMode] = useState<'nets' | 'parts'>('nets');
  const [filterText, setFilterText] = useState('');

  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const page = snapshot?.pages.find(p => p.artifactId === artifactId);
  const loaded = loadedId === artifactId;
  const stale = !!snapshot && snapshot.revision !== project?.revision;

  useEffect(() => {
    let disposed = false;
    if (project) {
      Promise.all([
        api(`/projects/${project.id}/schematic`, SchematicSnapshotSchema.nullable()),
        api(`/projects/${project.id}/schematic/report`, SchematicGenerationReportSchema.nullable()).catch(() => null),
      ]).then(([s, r]) => {
        if (disposed) return;
        setSnapshot(s);
        setReport(r);
      }).catch(e => { if (!disposed) setNotice((e as Error).message); });
    } else {
      setSnapshot(null);
      setReport(null);
    }
    return () => { disposed = true; };
  }, [project?.id, project?.revision, refreshToken]);

  useEffect(() => {
    if (!snapshot) return;
    const saved = readLocal(`harder.sheet.${snapshot.projectId}`);
    setArtifactId(
      snapshot.pages.find(p => p.artifactId === saved)?.artifactId
      ?? snapshot.pages.find(p => p.hostPageUuid === snapshot.requestedPageUuid)?.artifactId
      ?? snapshot.pages[0].artifactId,
    );
  }, [snapshot?.id]);

  useEffect(() => { setZoom(100); setPan({ x: 0, y: 0 }); }, [artifactId]);

  useEffect(() => {
    if (!canvas.current) return;
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      setSize({ width, height });
    });
    observer.observe(canvas.current);
    return () => observer.disconnect();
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
      const s = await api(`/projects/${project.id}/schematic`, SchematicSnapshotSchema, 'POST', {
        baseRevision: project.revision,
        sessionId: context.sessionId,
        hostProjectUuid: context.hostProjectUuid,
        pageUuid: hostPage,
      }, 45000);
      const target = s.pages.find(p => p.hostPageUuid === hostPage) ?? s.pages[0];
      writeLocal(`harder.sheet.${project.id}`, target.artifactId);
      setSnapshot(s); setContext(null);
      setNotice(`已读取 ${s.pages.length} 张实际 SVG 图纸。${s.focusRestored === false ? '宿主焦点发生变化，请检查当前标签页。' : ''}`);
      await onRefresh();
    } catch (e) { setNotice((e as Error).message); }
    finally { setPending(''); }
  }

  function startPan(e: PointerEvent<HTMLDivElement>) {
    if (!page || e.button !== 0 || (e.target as HTMLElement).closest('button, a')) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
  }

  function handleWheel(e: WheelEvent<HTMLDivElement>) {
    if (!page || !canvas.current) return;
    e.preventDefault();
    const rect = canvas.current.getBoundingClientRect();
    const cursorX = e.clientX - rect.left - rect.width / 2;
    const cursorY = e.clientY - rect.top - rect.height / 2;
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextZoom = Math.max(20, Math.min(500, Math.round(zoom * factor)));
    const ratio = nextZoom / zoom;
    setZoom(nextZoom);
    setPan(prev => ({
      x: cursorX - (cursorX - prev.x) * ratio,
      y: cursorY - (cursorY - prev.y) * ratio,
    }));
  }

  const fitScale = page ? Math.max(0.01, Math.min((size.width - 48) / page.width, (size.height - 48) / page.height)) : 1;
  const scale = fitScale * (zoom / 100);
  const source = page && project ? `/api/projects/${project.id}/schematic/svg/${page.artifactId}?view=clean-v1` : '';
  const q = filterText.trim().toUpperCase();

  const filteredNets = (report?.netSummary ?? []).filter(n => !q || n.net.toUpperCase().includes(q) || n.members.some(m => m.toUpperCase().includes(q)));
  const filteredParts = (report?.placedComponents ?? []).filter(c => !q || c.refdes.toUpperCase().includes(q) || c.mpn.toUpperCase().includes(q) || (c.lcsc ?? '').toUpperCase().includes(q));

  return (
    <div className="schematic-view">
      <div className="canvas-toolbar">
        <span>
          <FileText size={15} />
          {snapshot?.hostProjectName ?? project?.name ?? '设计图纸'}
          <span className={`muted-tag ${report?.netlistVerified ? 'success' : ''}`}>
            {snapshot ? (stale ? '旧修订 SVG' : report?.netlistVerified ? 'AI 生成 · 网表已核验' : '实际 SVG') : '尚未生成'}
          </span>
        </span>
        <div className="schematic-toolbar-actions">
          {report && onOpenPcb && (
            <button className="button primary small" onClick={onOpenPcb}>
              <Layers size={13} />进入 PCB 排板
            </button>
          )}
          <button className="button small" disabled={!project || !!pending} onClick={discover}>
            {pending === 'context' ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}
            读取嘉立创图页
          </button>
          {report && (
            <button
              className="icon-button"
              aria-label={showInspector ? '收起网络与器件栏' : '展开网络与器件栏'}
              onClick={() => setShowInspector(v => !v)}
            >
              {showInspector ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
            </button>
          )}
          <button className="icon-button" aria-label="适配图纸" disabled={!page} onClick={() => { setZoom(100); setPan({ x: 0, y: 0 }); }}>
            <Maximize2 size={15} />
          </button>
        </div>
      </div>

      {report && (
        <div className="schematic-report-strip">
          <span><CheckCircle2 size={13} /> 器件 <strong>{report.placedComponents.length}</strong> 颗</span>
          <span>电气网络 <strong>{report.netSummary.length}</strong> 条</span>
          <span>原理图 DRC <strong>{report.drcViolationCount}</strong> 项违规</span>
          <span>JLCEDA 网表核验：<strong>{report.netlistVerified ? '100% 匹配' : '部分待核对'}</strong></span>
          {report.powerDesignId && <span>已同步至 Harder Power</span>}
        </div>
      )}

      {context && (
        <div className="schematic-source-picker">
          <strong><CircuitBoard size={14} />{context.hostProjectName}</strong>
          <label>选择原理图页
            <select value={hostPage} onChange={e => setHostPage(e.target.value)} disabled={!!pending}>
              {context.pages.map(p => <option key={p.uuid} value={p.uuid}>{p.schematicName} / {p.name}</option>)}
            </select>
          </label>
          <button className="button primary small" onClick={capture} disabled={!!pending || !hostPage}>
            {pending === 'capture' ? <LoaderCircle size={13} className="spin" /> : <ScanLine size={13} />}读取所选图页
          </button>
          <small>显示宿主当前内容；电路与封装检查另行执行。</small>
        </div>
      )}

      {notice && <div className="schematic-notice" role="status">{notice}</div>}
      {stale && <div className="schematic-notice stale">需求修订已变化，当前图纸仅为旧修订快照，请重新读取并核对。</div>}

      {snapshot && (
        <div className="schematic-pagebar">
          <label>预览图页
            <select aria-label="预览图页" value={artifactId} onChange={e => { setArtifactId(e.target.value); writeLocal(`harder.sheet.${snapshot.projectId}`, e.target.value); }}>
              {snapshot.pages.map(p => <option key={p.artifactId} value={p.artifactId}>{p.name}</option>)}
            </select>
          </label>
          <span>{snapshot.pages.findIndex(p => p.artifactId === artifactId) + 1} / {snapshot.pages.length} 页</span>
          {page && <a className="button subtle small" href={`${source}&download=1`} download><Download size={13} />下载 SVG</a>}
        </div>
      )}

      <div className="schematic-main-grid">
        <div
          className={`drawing-canvas ${page ? 'has-schematic' : ''}`}
          ref={canvas}
          onWheel={handleWheel}
          onDoubleClick={() => { if (page) { setZoom(100); setPan({ x: 0, y: 0 }); } }}
          onPointerDown={startPan}
          onPointerMove={e => { if (drag.current) setPan({ x: drag.current.panX + e.clientX - drag.current.x, y: drag.current.panY + e.clientY - drag.current.y }); }}
          onPointerUp={() => { drag.current = null; }}
          onPointerCancel={() => { drag.current = null; }}
        >
          {page ? (
            <>
              <img
                className="schematic-svg"
                src={source}
                alt={`嘉立创原理图：${page.name}`}
                draggable={false}
                style={{
                  width: page.width,
                  height: page.height,
                  transform: `translate3d(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px), 0) scale(${scale})`,
                }}
                onLoad={() => setLoadedId(artifactId)}
                onError={() => { setLoadedId(''); setNotice('SVG 加载失败，请检查服务连接或重新读取图纸。'); }}
              />
              {!loaded && <div className="schematic-loading"><LoaderCircle size={20} className="spin" />正在加载图纸…</div>}
            </>
          ) : (
            <div className="canvas-empty">
              <div className="sheet-placeholder"><ScanLine size={40} strokeWidth={1} /><span>SCHEMATIC / 01</span></div>
              <h3>原理图将在这里展开</h3>
              <p>可在右侧对话直接让 AI 调用嘉立创专业版生成真实原理图，或读取宿主已有图纸。</p>
              {!project && <span className="muted-tag">请先新建或打开工作台工程</span>}
            </div>
          )}
          <div className="canvas-scale">
            <span>{page ? '滚轮缩放 · 拖动平移 · 双击复位' : '图纸预览'}</span>
            <div>
              <button className="icon-button" aria-label="缩小预览" disabled={!page} onClick={() => setZoom(v => Math.max(20, v - 20))}><ZoomOut size={16} /></button>
              <button className="zoom-label" aria-label="重置缩放" disabled={!page} onClick={() => { setZoom(100); setPan({ x: 0, y: 0 }); }}>{zoom}%</button>
              <button className="icon-button" aria-label="放大预览" disabled={!page} onClick={() => setZoom(v => Math.min(500, v + 20))}><ZoomIn size={16} /></button>
            </div>
          </div>
        </div>

        {report && showInspector && (
          <aside className="schematic-inspector" aria-label="原理图器件与网络检视栏">
            <div className="sch-inspector-tabs">
              <button type="button" className={inspectorMode === 'nets' ? 'active' : ''} onClick={() => setInspectorMode('nets')}>
                电气网络 ({report.netSummary.length})
              </button>
              <button type="button" className={inspectorMode === 'parts' ? 'active' : ''} onClick={() => setInspectorMode('parts')}>
                器件 BOM ({report.placedComponents.length})
              </button>
            </div>
            <div className="sch-inspector-search">
              <input
                type="search"
                placeholder="筛选位号 / 网络 / 型号…"
                value={filterText}
                onChange={e => setFilterText(e.target.value)}
                aria-label="筛选原理图网络或器件"
              />
            </div>
            {report.unmatchedRequestedPins.length > 0 && (
              <div className="sch-unmatched-box">
                <AlertTriangle size={12} />
                <span>未匹配引脚：{report.unmatchedRequestedPins.join(', ')}</span>
              </div>
            )}
            <div className="sch-inspector-list">
              {inspectorMode === 'nets'
                ? filteredNets.map(n => (
                    <button
                      type="button"
                      key={n.net}
                      className="sch-inspector-card"
                      onClick={() => onCrossProbeToPcb?.({ refdes: null, net: n.net })}
                      title="点击跳转 PCB 并高亮该网络"
                    >
                      <div className="sch-card-head">
                        <strong>{n.net}</strong>
                        <span>{n.pinCount} 引脚 <ArrowUpRight size={11} /></span>
                      </div>
                      <small>{n.members.join(', ')}</small>
                    </button>
                  ))
                : filteredParts.map(c => (
                    <button
                      type="button"
                      key={c.refdes}
                      className="sch-inspector-card"
                      onClick={() => onCrossProbeToPcb?.({ refdes: c.refdes, net: null })}
                      title="点击跳转 PCB 并定位高亮该器件"
                    >
                      <div className="sch-card-head">
                        <strong>{c.refdes} · {c.mpn}</strong>
                        <span>{c.lcsc ?? '无C号'} <ArrowUpRight size={11} /></span>
                      </div>
                      <small>{c.packageName || '标准封装'} · {c.pins.filter(p => p.net).length}/{c.pins.length} 脚已连网</small>
                    </button>
                  ))}
            </div>
          </aside>
        )}
      </div>

      <div className="canvas-footer">
        <span>
          <ShieldCheck size={13} />
          {page
            ? (report ? `嘉立创真实生成图纸 · 网表 ${report.netlistVerified ? '已核验' : '待核对'} · DRC 违规 ${report.drcViolationCount}` : '实际图纸 · 网络与封装尚未检查')
            : '无图纸 · 网络与封装尚未检查'}
        </span>
        <span>
          {snapshot ? `R${String(snapshot.revision).padStart(2, '0')} · ${new Date(snapshot.capturedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}` : '实际工程回读'}
        </span>
      </div>
    </div>
  );
}
