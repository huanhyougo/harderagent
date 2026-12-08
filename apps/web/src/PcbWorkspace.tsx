import { useEffect, useMemo, useRef, useState, type PointerEvent, type WheelEvent } from 'react';
import {
  CheckCircle2, AlertTriangle, CircuitBoard, Download, Layers, LoaderCircle,
  Maximize2, Play, Ruler, ShieldCheck, ZoomIn, ZoomOut, FileSpreadsheet, X, Eye,
} from 'lucide-react';
import {
  ArtifactSchema,
  ManufacturingReportSchema,
  PcbSnapshotSchema,
  type ManufacturingReport,
  type PcbSnapshot,
  type Project,
} from '@harderagent/contracts';
import { z } from 'zod';
import { api } from './api';

export type EdaCrossProbe = { refdes?: string | null; net?: string | null };

type LayerState = {
  pour: boolean;
  bottom: boolean;
  top: boolean;
  pads: boolean;
  vias: boolean;
  silk: boolean;
  rats: boolean;
};

const ExportManufacturingResultSchema = z.object({
  report: ManufacturingReportSchema,
  bomArtifact: ArtifactSchema.nullable(),
  cplArtifact: ArtifactSchema.nullable(),
});

export function PcbWorkspace({
  project,
  refreshToken = 0,
  focusTarget,
  onFocusChange,
  onRefresh,
}: {
  project?: Project;
  refreshToken?: number;
  focusTarget?: EdaCrossProbe;
  onFocusChange?: (next: EdaCrossProbe) => void;
  onRefresh: () => Promise<void>;
}) {
  const [snapshot, setSnapshot] = useState<PcbSnapshot | null>(null);
  const [mfg, setMfg] = useState<ManufacturingReport | null>(null);
  const [boardWidthMm, setBoardWidthMm] = useState('50');
  const [boardHeightMm, setBoardHeightMm] = useState('40');
  const [powerTrackWidthMil, setPowerTrackWidthMil] = useState('16');
  const [autoRoute, setAutoRoute] = useState(true);
  const [copperPour, setCopperPour] = useState(true);
  const [pending, setPending] = useState(false);
  const [exportingMfg, setExportingMfg] = useState(false);
  const [notice, setNotice] = useState('');
  const [zoom, setZoom] = useState(100);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [size, setSize] = useState({ width: 700, height: 500 });
  const [inspectorTab, setInspectorTab] = useState<'comps' | 'nets' | 'mfg'>('comps');
  const [selectedRefdes, setSelectedRefdes] = useState<string | null>(focusTarget?.refdes ?? null);
  const [selectedNet, setSelectedNet] = useState<string | null>(focusTarget?.net ?? null);
  const [layers, setLayers] = useState<LayerState>({
    pour: true,
    bottom: true,
    top: true,
    pads: true,
    vias: true,
    silk: true,
    rats: true,
  });

  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; panX: number; panY: number; moved: boolean } | null>(null);

  useEffect(() => {
    if (focusTarget?.refdes !== undefined) setSelectedRefdes(focusTarget.refdes ?? null);
    if (focusTarget?.net !== undefined) setSelectedNet(focusTarget.net ?? null);
  }, [focusTarget?.refdes, focusTarget?.net]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedRefdes(null);
        setSelectedNet(null);
        onFocusChange?.({ refdes: null, net: null });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onFocusChange]);

  useEffect(() => {
    let disposed = false;
    if (!project) { setSnapshot(null); setMfg(null); return; }
    Promise.all([
      api(`/projects/${project.id}/pcb`, PcbSnapshotSchema.nullable()),
      api(`/projects/${project.id}/manufacturing`, ManufacturingReportSchema).catch(() => null),
    ]).then(([res, mfgRes]) => {
      if (disposed) return;
      setSnapshot(res);
      setMfg(mfgRes);
      if (res) {
        setBoardWidthMm(String(res.boardWidthMm));
        setBoardHeightMm(String(res.boardHeightMm));
      }
    }).catch(err => { if (!disposed) setNotice((err as Error).message); });
    return () => { disposed = true; };
  }, [project?.id, project?.revision, refreshToken]);

  useEffect(() => {
    if (!canvasRef.current) return;
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      setSize({ width, height });
    });
    observer.observe(canvasRef.current);
    return () => observer.disconnect();
  }, []);

  async function runLayout() {
    if (!project || pending) return;
    setPending(true);
    setNotice('');
    try {
      const w = Math.max(15, Math.min(400, Number(boardWidthMm) || 50));
      const h = Math.max(15, Math.min(400, Number(boardHeightMm) || 40));
      const pwrMil = Math.max(8, Math.min(80, Number(powerTrackWidthMil) || 16));
      const next = await api(`/projects/${project.id}/pcb/layout`, PcbSnapshotSchema, 'POST', {
        baseRevision: project.revision,
        boardWidthMm: w,
        boardHeightMm: h,
        autoLayout: false,
        autoRoute,
        powerTrackWidthMil: pwrMil,
        copperPour,
      }, 220_000);
      setSnapshot(next);
      setZoom(100);
      setPan({ x: 0, y: 0 });
      const mfgNext = await api(`/projects/${project.id}/manufacturing`, ManufacturingReportSchema).catch(() => null);
      setMfg(mfgNext);
      const pourDesc = next.pours.length ? `，双面 ${next.pours[0].net} 覆铜已写入` : '';
      setNotice(`已完成嘉立创 PCB 同步与排板：${next.components.length} 颗器件，${next.trackCount} 段铜皮走线${pourDesc}，剩余飞线 ${next.ratlineCount} 条，DRC ${next.drc.passed ? '通过' : `${next.drc.categoryCount} 类违规`}。`);
      await onRefresh();
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setPending(false);
    }
  }

  async function exportManufacturing() {
    if (!project || exportingMfg) return;
    setExportingMfg(true);
    setNotice('');
    try {
      const res = await api(`/projects/${project.id}/manufacturing/export`, ExportManufacturingResultSchema, 'POST', {});
      setMfg(res.report);
      for (const art of [res.bomArtifact, res.cplArtifact]) {
        if (art) {
          const a = document.createElement('a');
          a.href = `/api/projects/${project.id}/artifacts/${art.id}`;
          a.download = art.name;
          a.click();
        }
      }
      setNotice(`已导出嘉立创 SMT 制造文件：BOM ${res.report.bomRows.length} 行，贴片坐标 CPL ${res.report.cplRows.length} 颗器件。`);
      await onRefresh();
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setExportingMfg(false);
    }
  }

  function updateFocus(nextRefdes: string | null, nextNet: string | null) {
    setSelectedRefdes(nextRefdes);
    setSelectedNet(nextNet);
    onFocusChange?.({ refdes: nextRefdes, net: nextNet });
  }

  const pxPerMm = 18;
  const padX = 56;
  const padY = 52;
  const svgWidth = snapshot ? Math.round(snapshot.boardWidthMm * pxPerMm + padX * 2) : 800;
  const svgHeight = snapshot ? Math.round(snapshot.boardHeightMm * pxPerMm + padY * 2 + 28) : 600;
  const fitScale = snapshot
    ? Math.max(0.05, Math.min((size.width - 40) / svgWidth, (size.height - 40) / svgHeight))
    : 1;
  const scale = fitScale * (zoom / 100);
  const svgUrl = snapshot && project ? `/api/projects/${project.id}/pcb/svg/${snapshot.svgArtifactId}` : '';

  function handleWheel(e: WheelEvent<HTMLDivElement>) {
    if (!snapshot || !canvasRef.current) return;
    e.preventDefault();
    const rect = canvasRef.current.getBoundingClientRect();
    const cursorX = e.clientX - rect.left - rect.width / 2;
    const cursorY = e.clientY - rect.top - rect.height / 2;
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextZoom = Math.max(25, Math.min(600, Math.round(zoom * factor)));
    const ratio = nextZoom / zoom;
    setZoom(nextZoom);
    setPan(prev => ({
      x: cursorX - (cursorX - prev.x) * ratio,
      y: cursorY - (cursorY - prev.y) * ratio,
    }));
  }

  function startPan(e: PointerEvent<HTMLDivElement>) {
    if (!snapshot || e.button !== 0 || (e.target as HTMLElement).closest('button, a')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y, moved: false };
  }

  const netStats = useMemo(() => {
    if (!snapshot) return [];
    const map = new Map<string, { net: string; padCount: number; trackCount: number; viaCount: number }>();
    const ensure = (n: string) => {
      let item = map.get(n);
      if (!item) { item = { net: n, padCount: 0, trackCount: 0, viaCount: 0 }; map.set(n, item); }
      return item;
    };
    for (const p of snapshot.pads) if (p.net) ensure(p.net).padCount++;
    for (const t of snapshot.tracks) if (t.net) ensure(t.net).trackCount++;
    for (const v of snapshot.vias) if (v.net) ensure(v.net).viaCount++;
    return [...map.values()].sort((a, b) => (b.padCount + b.trackCount) - (a.padCount + a.trackCount) || a.net.localeCompare(b.net));
  }, [snapshot]);

  const padsByRefdes = useMemo(() => {
    const map = new Map<string, PcbSnapshot['pads']>();
    if (!snapshot) return map;
    for (const p of snapshot.pads) {
      if (!p.refdes) continue;
      const arr = map.get(p.refdes) ?? [];
      arr.push(p);
      map.set(p.refdes, arr);
    }
    return map;
  }, [snapshot]);

  const hasHighlight = Boolean(selectedNet || selectedRefdes);
  const sx = (xMm: number) => padX + xMm * pxPerMm;
  const sy = (yMm: number) => padY + ((snapshot?.boardHeightMm ?? 40) - yMm) * pxPerMm;

  function centerOnComponent(comp: PcbSnapshot['components'][number]) {
    if (!snapshot) return;
    const dxPx = (svgWidth / 2 - sx(comp.xMm)) * scale;
    const dyPx = (svgHeight / 2 - sy(comp.yMm)) * scale;
    setPan({ x: dxPx, y: dyPx });
  }

  return (
    <div className="pcb-workspace">
      <div className="pcb-toolbar">
        <div className="pcb-toolbar-title">
          <Layers size={15} />
          <strong>PCB 画板</strong>
          <span className={`muted-tag ${snapshot?.drc.passed ? 'success' : ''}`}>
            {snapshot ? (snapshot.drc.passed && snapshot.ratlineCount === 0 ? 'DRC 通过 · 全连通' : '已生成版图') : '待同步'}
          </span>
        </div>
        <div className="pcb-controls">
          <label>
            <span>宽(mm)</span>
            <input type="number" min={15} max={400} value={boardWidthMm} disabled={!project || pending} onChange={e => setBoardWidthMm(e.target.value)} aria-label="PCB 板宽 mm" />
          </label>
          <label>
            <span>高(mm)</span>
            <input type="number" min={15} max={400} value={boardHeightMm} disabled={!project || pending} onChange={e => setBoardHeightMm(e.target.value)} aria-label="PCB 板高 mm" />
          </label>
          <label>
            <span>电源线(mil)</span>
            <input type="number" min={8} max={80} value={powerTrackWidthMil} disabled={!project || pending} onChange={e => setPowerTrackWidthMil(e.target.value)} aria-label="电源线宽 mil" />
          </label>
          <label className="pcb-toggle">
            <input type="checkbox" checked={autoRoute} disabled={!project || pending} onChange={e => setAutoRoute(e.target.checked)} />
            <span>自动布线</span>
          </label>
          <label className="pcb-toggle">
            <input type="checkbox" checked={copperPour} disabled={!project || pending} onChange={e => setCopperPour(e.target.checked)} />
            <span>双面GND覆铜</span>
          </label>
          <button className="button primary small" disabled={!project || pending} onClick={runLayout}>
            {pending ? <LoaderCircle size={13} className="spin" /> : <Play size={13} />}
            同步原理图并自动排板
          </button>
          {snapshot && (
            <>
              <button className="button subtle small" disabled={exportingMfg} onClick={exportManufacturing}>
                {exportingMfg ? <LoaderCircle size={13} className="spin" /> : <FileSpreadsheet size={13} />}
                导出 BOM & CPL
              </button>
              <a className="button subtle small" href={`${svgUrl}?download=1`} download>
                <Download size={13} />下载 PCB SVG
              </a>
            </>
          )}
          <button className="icon-button" aria-label="适配板框" disabled={!snapshot} onClick={() => { setZoom(100); setPan({ x: 0, y: 0 }); }}>
            <Maximize2 size={15} />
          </button>
        </div>
      </div>

      {notice && <div className="pcb-notice" role="status">{notice}</div>}

      {snapshot && (
        <>
          <div className="pcb-telemetry-strip">
            <div className="pcb-metric">
              <span>板框尺寸</span>
              <strong><Ruler size={12} /> {snapshot.boardWidthMm} × {snapshot.boardHeightMm} mm</strong>
            </div>
            <div className="pcb-metric">
              <span>贴装器件 / 焊盘</span>
              <strong>{snapshot.components.length} 颗 / {snapshot.pads.length} 焊盘</strong>
            </div>
            <div className="pcb-metric">
              <span>铜皮走线 / 覆铜</span>
              <strong>
                {snapshot.trackCount} 段 / {snapshot.pours?.length ? `${snapshot.pours[0].net}(${snapshot.pours.length}层)` : `${snapshot.vias.length} 过孔`}
              </strong>
            </div>
            <div className={`pcb-metric ${snapshot.ratlineCount === 0 ? 'ok' : 'warn'}`}>
              <span>剩余飞线</span>
              <strong>{snapshot.ratlineCount} 条 ({snapshot.routeState})</strong>
            </div>
            <div className={`pcb-metric ${snapshot.drc.passed ? 'ok' : 'warn'}`}>
              <span>嘉立创 PCB DRC</span>
              <strong>
                {snapshot.drc.passed ? <><CheckCircle2 size={12} /> 0 违规 (PASS)</> : <><AlertTriangle size={12} /> {snapshot.drc.categoryCount} 类违规</>}
              </strong>
            </div>
          </div>

          <div className="pcb-layer-bar" role="toolbar" aria-label="PCB 图层与高亮开关">
            <span className="layer-bar-label"><Eye size={12} /> 图层</span>
            {([
              ['top', '顶层走线', '#ef4444'],
              ['bottom', '底层走线', '#3b82f6'],
              ['pour', 'GND 覆铜', '#10b981'],
              ['pads', '焊盘', '#eab308'],
              ['vias', '过孔', '#94a3b8'],
              ['silk', '丝印位号', '#71717a'],
              ['rats', '飞线', '#0284c7'],
            ] as const).map(([key, label, dotColor]) => (
              <button
                key={key}
                type="button"
                className={`layer-pill ${layers[key] ? 'active' : ''}`}
                aria-pressed={layers[key]}
                onClick={() => setLayers(prev => ({ ...prev, [key]: !prev[key] }))}
              >
                <i style={{ background: dotColor }} />
                {label}
              </button>
            ))}
            {hasHighlight && (
              <button
                type="button"
                className="layer-pill clear-focus"
                onClick={() => updateFocus(null, null)}
              >
                高亮：{selectedRefdes ? `器件 ${selectedRefdes}` : ''}{selectedRefdes && selectedNet ? ' · ' : ''}{selectedNet ? `网络 ${selectedNet}` : ''}
                <X size={11} />
              </button>
            )}
          </div>
        </>
      )}

      <div className="pcb-main-grid">
        <div
          className={`drawing-canvas pcb-canvas ${snapshot ? 'has-schematic' : ''}`}
          ref={canvasRef}
          onWheel={handleWheel}
          onDoubleClick={() => { if (snapshot) { setZoom(100); setPan({ x: 0, y: 0 }); } }}
          onPointerDown={startPan}
          onPointerMove={e => {
            if (dragRef.current) {
              const dx = e.clientX - dragRef.current.x;
              const dy = e.clientY - dragRef.current.y;
              if (Math.hypot(dx, dy) > 3) dragRef.current.moved = true;
              setPan({
                x: dragRef.current.panX + dx,
                y: dragRef.current.panY + dy,
              });
            }
          }}
          onPointerUp={e => {
            const wasMoved = dragRef.current?.moved ?? false;
            dragRef.current = null;
            if (!wasMoved && snapshot && (e.target as Element).getAttribute('data-pcb-bg') === '1') {
              updateFocus(null, null);
            }
          }}
          onPointerCancel={() => { dragRef.current = null; }}
        >
          {snapshot ? (
            <svg
              className="pcb-vector-svg"
              viewBox={`0 0 ${svgWidth} ${svgHeight}`}
              width={svgWidth}
              height={svgHeight}
              aria-label={`PCB 版图 ${snapshot.boardWidthMm}x${snapshot.boardHeightMm}mm`}
              style={{
                transform: `translate3d(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px), 0) scale(${scale})`,
              }}
            >
              {layers.pour && (snapshot.pours?.length ?? 0) > 0 && (
                <defs>
                  {snapshot.pours.map(pour => {
                    const clearancePx = 0.28 * pxPerMm;
                    return (
                      <mask id={`ui-pour-mask-${pour.layer}`} key={pour.layer}>
                        <rect x={0} y={0} width={svgWidth} height={svgHeight} fill="white" />
                        {snapshot.tracks.filter(t => t.layer === pour.layer && t.net !== pour.net).map((t, idx) => (
                          <line
                            key={`mt-${idx}`}
                            x1={sx(t.x1Mm)}
                            y1={sy(t.y1Mm)}
                            x2={sx(t.x2Mm)}
                            y2={sy(t.y2Mm)}
                            stroke="black"
                            strokeWidth={t.widthMm * pxPerMm + clearancePx * 2}
                            strokeLinecap="round"
                          />
                        ))}
                        {snapshot.pads.filter(p => (p.layer === pour.layer || p.layer === 'multi') && p.net !== pour.net).map((p, idx) => {
                          const w = Math.max(2.4, p.widthMm * pxPerMm) + clearancePx * 2;
                          const h = Math.max(2.4, p.heightMm * pxPerMm) + clearancePx * 2;
                          return (
                            <g key={`mp-${idx}`} transform={`translate(${sx(p.xMm)},${sy(p.yMm)}) rotate(${-p.rotation})`}>
                              <rect x={-w / 2} y={-h / 2} width={w} height={h} rx={2.5} fill="black" />
                            </g>
                          );
                        })}
                        {snapshot.vias.filter(v => v.net !== pour.net).map((v, idx) => (
                          <circle key={`mv-${idx}`} cx={sx(v.xMm)} cy={sy(v.yMm)} r={Math.max(2.6, (v.outerDiameterMm * pxPerMm) / 2) + clearancePx} fill="black" />
                        ))}
                      </mask>
                    );
                  })}
                </defs>
              )}

              <rect data-pcb-bg="1" x={0} y={0} width={svgWidth} height={svgHeight} fill="#050b14" />
              <rect
                data-pcb-bg="1"
                x={padX}
                y={padY}
                width={snapshot.boardWidthMm * pxPerMm}
                height={snapshot.boardHeightMm * pxPerMm}
                rx={6}
                fill="#072319"
                stroke="#eab308"
                strokeWidth={2.2}
              />

              <g pointerEvents="none">
                {Array.from({ length: Math.floor(snapshot.boardWidthMm / 5) + 1 }, (_, i) => i * 5).map(gx => (
                  <line key={`gx-${gx}`} x1={sx(gx)} y1={padY} x2={sx(gx)} y2={padY + snapshot.boardHeightMm * pxPerMm} stroke="#133a2c" strokeWidth={gx % 10 === 0 ? 0.9 : 0.45} />
                ))}
                {Array.from({ length: Math.floor(snapshot.boardHeightMm / 5) + 1 }, (_, i) => i * 5).map(gy => (
                  <line key={`gy-${gy}`} x1={padX} y1={sy(gy)} x2={padX + snapshot.boardWidthMm * pxPerMm} y2={sy(gy)} stroke="#133a2c" strokeWidth={gy % 10 === 0 ? 0.9 : 0.45} />
                ))}
              </g>

              {layers.pour && snapshot.pours?.map(pour => {
                const insetPx = pour.insetMm * pxPerMm;
                const active = !hasHighlight || selectedNet === pour.net;
                const color = pour.layer === 'bottom' ? '#1d4ed8' : '#b91c1c';
                return (
                  <rect
                    key={`pour-${pour.layer}`}
                    x={padX + insetPx}
                    y={padY + insetPx}
                    width={snapshot.boardWidthMm * pxPerMm - insetPx * 2}
                    height={snapshot.boardHeightMm * pxPerMm - insetPx * 2}
                    rx={4}
                    fill={color}
                    fillOpacity={active ? 0.19 : 0.05}
                    stroke={color}
                    strokeOpacity={active ? 0.5 : 0.15}
                    strokeWidth={0.9}
                    strokeDasharray="5 3"
                    mask={`url(#ui-pour-mask-${pour.layer})`}
                    pointerEvents="none"
                  />
                );
              })}

              {layers.bottom && (
                <g data-layer="bottom">
                  {snapshot.tracks.filter(t => t.layer === 'bottom').map((t, idx) => {
                    const hit = selectedNet && t.net === selectedNet;
                    const dimmed = hasHighlight && !hit;
                    return (
                      <line
                        key={`bt-${idx}`}
                        x1={sx(t.x1Mm)}
                        y1={sy(t.y1Mm)}
                        x2={sx(t.x2Mm)}
                        y2={sy(t.y2Mm)}
                        stroke={hit ? '#60a5fa' : '#3b82f6'}
                        strokeOpacity={dimmed ? 0.14 : 0.88}
                        strokeWidth={Math.max(1.5, t.widthMm * pxPerMm) + (hit ? 1.1 : 0)}
                        strokeLinecap="round"
                        style={{ cursor: t.net ? 'pointer' : 'default' }}
                        onClick={ev => { ev.stopPropagation(); if (t.net) updateFocus(null, t.net); }}
                      />
                    );
                  })}
                </g>
              )}

              {layers.top && (
                <g data-layer="top">
                  {snapshot.tracks.filter(t => t.layer !== 'bottom').map((t, idx) => {
                    const hit = selectedNet && t.net === selectedNet;
                    const dimmed = hasHighlight && !hit;
                    const baseStroke = t.layer === 'other' ? '#a855f7' : '#ef4444';
                    return (
                      <line
                        key={`tt-${idx}`}
                        x1={sx(t.x1Mm)}
                        y1={sy(t.y1Mm)}
                        x2={sx(t.x2Mm)}
                        y2={sy(t.y2Mm)}
                        stroke={hit ? '#fde047' : baseStroke}
                        strokeOpacity={dimmed ? 0.14 : 0.92}
                        strokeWidth={Math.max(1.5, t.widthMm * pxPerMm) + (hit ? 1.1 : 0)}
                        strokeLinecap="round"
                        style={{ cursor: t.net ? 'pointer' : 'default' }}
                        onClick={ev => { ev.stopPropagation(); if (t.net) updateFocus(null, t.net); }}
                      />
                    );
                  })}
                </g>
              )}

              {layers.vias && (
                <g data-layer="vias">
                  {snapshot.vias.map((v, idx) => {
                    const hit = selectedNet && v.net === selectedNet;
                    const dimmed = hasHighlight && !hit;
                    const ro = Math.max(2.6, (v.outerDiameterMm * pxPerMm) / 2);
                    const ri = Math.max(1.2, (v.holeDiameterMm * pxPerMm) / 2);
                    return (
                      <g
                        key={`via-${idx}`}
                        opacity={dimmed ? 0.18 : 1}
                        style={{ cursor: v.net ? 'pointer' : 'default' }}
                        onClick={ev => { ev.stopPropagation(); if (v.net) updateFocus(null, v.net); }}
                      >
                        <circle cx={sx(v.xMm)} cy={sy(v.yMm)} r={ro} fill="#cbd5e1" stroke={hit ? '#fde047' : '#38bdf8'} strokeWidth={hit ? 1.4 : 0.6} />
                        <circle cx={sx(v.xMm)} cy={sy(v.yMm)} r={ri} fill="#060c16" />
                      </g>
                    );
                  })}
                </g>
              )}

              {layers.pads && (
                <g data-layer="pads">
                  {snapshot.pads.map((p, idx) => {
                    const cx = sx(p.xMm);
                    const cy = sy(p.yMm);
                    const w = Math.max(2.4, p.widthMm * pxPerMm);
                    const h = Math.max(2.4, p.heightMm * pxPerMm);
                    const hit = (selectedNet && p.net === selectedNet) || (selectedRefdes && p.refdes === selectedRefdes);
                    const dimmed = hasHighlight && !hit;
                    const fill = p.layer === 'bottom' ? '#60a5fa' : p.layer === 'multi' ? '#fbbf24' : '#f87171';
                    const rx = /OVAL|ELLIPSE|CIRCLE|ROUND/i.test(p.shape) ? Math.min(w, h) / 2 : 1.5;
                    const canFitLabel = p.net && w >= 14 && h >= 8;
                    const textRot = ((p.rotation % 360) + 360) % 360;
                    const flipText = textRot > 90 && textRot < 270 ? 'rotate(180)' : undefined;
                    return (
                      <g
                        key={`pad-${idx}`}
                        transform={`translate(${cx},${cy}) rotate(${-p.rotation})`}
                        opacity={dimmed ? 0.18 : 1}
                        style={{ cursor: 'pointer' }}
                        onClick={ev => {
                          ev.stopPropagation();
                          updateFocus(p.refdes ?? null, p.net || null);
                        }}
                      >
                        <rect
                          x={-w / 2}
                          y={-h / 2}
                          width={w}
                          height={h}
                          rx={rx}
                          fill={fill}
                          stroke={hit ? '#22d3ee' : '#fee2e2'}
                          strokeWidth={hit ? 1.5 : 0.45}
                        />
                        {p.isThroughHole && (
                          <circle cx={0} cy={0} r={Math.max(1.2, Math.min(w, h) * 0.28)} fill="#060c16" stroke="#fde68a" strokeWidth={0.7} />
                        )}
                        {canFitLabel && (
                          <text x={0} y={2.1} textAnchor="middle" fontSize={5.8} fontFamily="monospace" fill="#060c16" fontWeight={700} transform={flipText}>
                            {p.net.slice(0, 6)}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </g>
              )}

              {layers.rats && (
                <g data-layer="ratlines">
                  {snapshot.ratlines.map((r, idx) => (
                    <line
                      key={`rat-${idx}`}
                      x1={sx(r.x1Mm)}
                      y1={sy(r.y1Mm)}
                      x2={sx(r.x2Mm)}
                      y2={sy(r.y2Mm)}
                      stroke="#38bdf8"
                      strokeWidth={1.2}
                      strokeDasharray="4 3"
                      opacity={hasHighlight && selectedNet !== r.net ? 0.2 : 0.9}
                    />
                  ))}
                </g>
              )}

              {layers.silk && (
                <g data-layer="silk">
                  {snapshot.components.map(c => {
                    const cx = sx(c.xMm);
                    const cy = sy(c.yMm);
                    const memberPads = padsByRefdes.get(c.refdes) ?? [];
                    let boxX = cx - 18, boxY = cy - 11, boxW = 36, boxH = 22;
                    if (memberPads.length > 0) {
                      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
                      for (const mp of memberPads) {
                        const px = sx(mp.xMm);
                        const py = sy(mp.yMm);
                        const half = (Math.max(mp.widthMm, mp.heightMm) * pxPerMm) / 2 + 3.5;
                        minX = Math.min(minX, px - half);
                        maxX = Math.max(maxX, px + half);
                        minY = Math.min(minY, py - half);
                        maxY = Math.max(maxY, py + half);
                      }
                      boxX = minX;
                      boxY = minY;
                      boxW = Math.max(16, maxX - minX);
                      boxH = Math.max(12, maxY - minY);
                    }
                    const pin1 = memberPads.find(mp => mp.padNumber === '1' || mp.padNumber.toUpperCase() === 'A1');
                    const hit = selectedRefdes === c.refdes;
                    const dimmed = hasHighlight && !hit && !memberPads.some(mp => mp.net && mp.net === selectedNet);
                    const stroke = hit ? '#22d3ee' : c.layer === 'bottom' ? '#93c5fd' : '#f8fafc';
                    return (
                      <g
                        key={c.refdes}
                        opacity={dimmed ? 0.24 : 1}
                        style={{ cursor: 'pointer' }}
                        onClick={ev => { ev.stopPropagation(); updateFocus(c.refdes, null); }}
                      >
                        <rect
                          x={boxX}
                          y={boxY}
                          width={boxW}
                          height={boxH}
                          rx={3}
                          fill={hit ? 'rgba(34, 211, 238, 0.12)' : 'transparent'}
                          stroke={stroke}
                          strokeOpacity={hit ? 0.95 : 0.48}
                          strokeWidth={hit ? 1.6 : 0.95}
                          strokeDasharray={hit ? undefined : '3 2'}
                        />
                        {pin1 && <circle cx={sx(pin1.xMm) - 3} cy={sy(pin1.yMm) - 3} r={2.1} fill="#fde047" />}
                        <circle cx={cx} cy={cy} r={1.9} fill="#22d3ee" opacity={0.85} />
                        <text x={boxX + boxW / 2} y={boxY - 4} textAnchor="middle" fontSize={10} fontFamily="'JetBrains Mono', Consolas, monospace" fontWeight={700} fill={hit ? '#67e8f9' : '#f8fafc'}>
                          {c.refdes}
                        </text>
                        {c.packageName && (
                          <text x={boxX + boxW / 2} y={boxY + boxH + 10} textAnchor="middle" fontSize={7.2} fontFamily="monospace" fill="#94a3b8">
                            {c.packageName.slice(0, 14)}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </g>
              )}

              <g pointerEvents="none">
                <line x1={padX} y1={padY - 16} x2={padX + snapshot.boardWidthMm * pxPerMm} y2={padY - 16} stroke="#38bdf8" strokeWidth={1} />
                <text x={padX + (snapshot.boardWidthMm * pxPerMm) / 2} y={padY - 22} textAnchor="middle" fontSize={10.5} fontFamily="monospace" fill="#38bdf8">
                  {snapshot.boardWidthMm.toFixed(1)} mm
                </text>
                <line x1={padX - 16} y1={padY} x2={padX - 16} y2={padY + snapshot.boardHeightMm * pxPerMm} stroke="#38bdf8" strokeWidth={1} />
                <text x={padX - 24} y={padY + (snapshot.boardHeightMm * pxPerMm) / 2} textAnchor="middle" fontSize={10.5} fontFamily="monospace" fill="#38bdf8" transform={`rotate(-90 ${padX - 24} ${padY + (snapshot.boardHeightMm * pxPerMm) / 2})`}>
                  {snapshot.boardHeightMm.toFixed(1)} mm
                </text>
              </g>
            </svg>
          ) : (
            <div className="canvas-empty">
              <div className="sheet-placeholder"><CircuitBoard size={40} strokeWidth={1} /><span>PCB / LAYOUT</span></div>
              <h3>PCB 版图将在这里展开</h3>
              <p>先通过对话让 AI 绘制嘉立创 .eprj3 原理图，再点击上方「同步原理图并自动排板」或直接让 AI 自动画板。</p>
              {!project && <span className="muted-tag">请先新建或打开工作台工程</span>}
            </div>
          )}
          <div className="canvas-scale">
            <span>{snapshot ? '滚轮缩放 · 点击焊盘/走线高亮网络 · 双击复位' : 'PCB 预览'}</span>
            <div>
              <button className="icon-button" aria-label="缩小 PCB" disabled={!snapshot} onClick={() => setZoom(v => Math.max(25, v - 20))}><ZoomOut size={16} /></button>
              <button className="zoom-label" aria-label="重置 PCB 缩放" disabled={!snapshot} onClick={() => { setZoom(100); setPan({ x: 0, y: 0 }); }}>{zoom}%</button>
              <button className="icon-button" aria-label="放大 PCB" disabled={!snapshot} onClick={() => setZoom(v => Math.min(600, v + 20))}><ZoomIn size={16} /></button>
            </div>
          </div>
        </div>

        {snapshot && (
          <aside className="pcb-inspector" aria-label="PCB 器件坐标与制造检查面板">
            <div className="pcb-inspector-tabs">
              <button type="button" className={inspectorTab === 'comps' ? 'active' : ''} onClick={() => setInspectorTab('comps')}>
                器件 ({snapshot.components.length})
              </button>
              <button type="button" className={inspectorTab === 'nets' ? 'active' : ''} onClick={() => setInspectorTab('nets')}>
                网络 ({netStats.length})
              </button>
              <button type="button" className={inspectorTab === 'mfg' ? 'active' : ''} onClick={() => setInspectorTab('mfg')}>
                BOM/贴片
              </button>
            </div>

            {inspectorTab === 'comps' && (
              <div className="pcb-comp-list">
                {snapshot.components.map(comp => {
                  const active = selectedRefdes === comp.refdes;
                  return (
                    <button
                      type="button"
                      className={`pcb-comp-row ${active ? 'selected' : ''}`}
                      key={comp.refdes}
                      onClick={() => updateFocus(active ? null : comp.refdes, null)}
                      onDoubleClick={() => centerOnComponent(comp)}
                    >
                      <div>
                        <strong>{comp.refdes}</strong>
                        <small>{comp.packageName || comp.name || '封装已导入'}</small>
                      </div>
                      <div className="pcb-comp-coords">
                        <span>({comp.xMm.toFixed(1)}, {comp.yMm.toFixed(1)})</span>
                        <small>{comp.layer === 'top' ? 'Top' : 'Bot'} · {comp.rotation}°</small>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {inspectorTab === 'nets' && (
              <div className="pcb-comp-list">
                {netStats.map(item => {
                  const active = selectedNet === item.net;
                  return (
                    <button
                      type="button"
                      className={`pcb-comp-row ${active ? 'selected' : ''}`}
                      key={item.net}
                      onClick={() => updateFocus(null, active ? null : item.net)}
                    >
                      <div>
                        <strong>{item.net}</strong>
                        <small>{item.padCount} 焊盘 · {item.viaCount} 过孔</small>
                      </div>
                      <div className="pcb-comp-coords">
                        <span>{item.trackCount} 段铜线</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {inspectorTab === 'mfg' && (
              <div className="pcb-mfg-panel">
                <div className="pcb-mfg-actions">
                  <button type="button" className="button primary small full" disabled={exportingMfg} onClick={exportManufacturing}>
                    {exportingMfg ? <LoaderCircle size={13} className="spin" /> : <Download size={13} />}
                    一键导出嘉立创 BOM & CPL CSV
                  </button>
                </div>
                {mfg?.dfmWarnings.length ? (
                  <div className="pcb-dfm-warnings">
                    {mfg.dfmWarnings.map((w, i) => <p key={i}><AlertTriangle size={11} /> {w}</p>)}
                  </div>
                ) : (
                  <div className="pcb-dfm-ok"><CheckCircle2 size={12} /> JLCPCB 打样贴片数据齐套</div>
                )}
                <div className="pcb-bom-list">
                  {(mfg?.bomRows ?? []).map((row, idx) => (
                    <div className="pcb-bom-row" key={idx}>
                      <div>
                        <strong>{row.designators.join(', ')}</strong>
                        <small>{row.comment} · {row.footprint || '标准封装'}</small>
                      </div>
                      <div className="pcb-bom-meta">
                        <span className={row.lcsc ? 'lcsc-badge ok' : 'lcsc-badge warn'}>
                          {row.lcsc ?? '待补C号'}
                        </span>
                        <small>×{row.quantity}</small>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {snapshot.drc.items.length > 0 && (
              <div className="pcb-drc-box">
                <strong>DRC 详情</strong>
                <ul>
                  {snapshot.drc.items.slice(0, 8).map((item, idx) => <li key={idx}>{item}</li>)}
                </ul>
              </div>
            )}
          </aside>
        )}
      </div>

      <div className="canvas-footer">
        <span>
          <ShieldCheck size={13} />
          {snapshot
            ? `嘉立创真实 PCB 回读 · 飞线 ${snapshot.ratlineCount} · DRC ${snapshot.drc.passed ? '通过' : '存在告警'}`
            : '尚未执行嘉立创 PCB 同步与 DRC 检查'}
        </span>
        <span>
          {snapshot
            ? `R${String(snapshot.revision).padStart(2, '0')} · ${new Date(snapshot.capturedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`
            : '等待原理图同步'}
        </span>
      </div>
    </div>
  );
}
