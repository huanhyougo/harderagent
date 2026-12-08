import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { z } from 'zod';
import {
  PowerWorkspaceSchema, PowerDesignSchema, AnalysisRunSchema, OptimizationRunSchema, MeasurementRecordSchema,
  EngineAvailabilitySchema, ApplyProposalResponseSchema, UndoChangeResponseSchema, PowerExportResponseSchema,
  EdaContextSchema, ClosedLoopTemplateRecordSchema, LocalEdaDiscoverySchema,
  type PowerWorkspace as PowerWorkspaceData, type PowerDesign, type AnalysisRun, type OptimizationRun,
  type MeasurementRecord, type EngineAvailability, type MeasurementConditions, type ClosedLoopTemplateRecord,
  type ClosedLoopConfig, type LocalEdaDiscovery,
} from '@harderagent/contracts';
import {
  Activity, AlertCircle, ArrowDownUp, CheckCircle2, Cpu, Download, FileJson, FolderOpen, Gauge, GitBranch,
  LoaderCircle, Maximize2, Network, Play, Plus, RefreshCw, RotateCcw, Save, Search, ShieldAlert, SlidersHorizontal, Square,
  Upload, X, Zap,
} from 'lucide-react';
import { api } from './api';

type Selection = { kind: 'stage' | 'rail' | 'cap' | 'load' | 'part' | 'unknown'; id: string } | null;
const statLabel: Record<string, string> = { pass: '通过', fail: '失败', unknown: '未知', not_applicable: '不适用', unstable: '不稳定' };
const proposalLabel: Record<string, string> = { applicable: '可应用', rejected: '已拒绝', unverified: '未验证' };
const engineFields = (engines: EngineAvailability[]) => engines.length ? engines : [
  { engine: 'ngspice', available: false, capability: 'unsupported_v1', version: null, reason: '待检查', checkedAt: new Date().toISOString(), products: [], fidelity: '未检查' } as EngineAvailability,
  { engine: 'matlab', available: false, capability: 'unsupported_v1', version: null, reason: '待检查', checkedAt: new Date().toISOString(), products: [], fidelity: '未检查' } as EngineAvailability,
];

function baseConditions(design: PowerDesign | null, analysis: AnalysisRun | undefined): MeasurementConditions {
  return {
    testPoint: '输出测量点', probe: '', bandwidthHz: null, voltageRangeV: null, currentRangeA: null,
    ambientC: 25, loadDescription: '', environment: '', timeAlignmentS: 0,
    designRevision: design?.revision ?? 0, scenarioHash: analysis?.scenarioHash ?? null, inputVoltageV: null, notes: '',
  };
}

export function PowerWorkspace({ project, onError, onRefresh, onExpand }: { project: { id: string; name: string; revision: number }; onError: (message: string) => void; onRefresh: () => Promise<void>; onExpand: () => void }) {
  const [data, setData] = useState<PowerWorkspaceData | null>(null);
  const [draft, setDraft] = useState<PowerDesign | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [jsonText, setJsonText] = useState('');
  const [engineReport, setEngineReport] = useState<EngineAvailability[]>([]);
  const [activeScenario, setActiveScenario] = useState<string>('');
  const [measurementConditions, setMeasurementConditions] = useState<MeasurementConditions>(baseConditions(null, undefined));
  const [csvText, setCsvText] = useState('');
  const [candidate, setCandidate] = useState({ mpn: '', capacitanceF: 0, esrOhm: 0, eslH: 0, ratedVoltageV: 0, tolerancePct: 0, tempDeratingPct: 0, biasDeratingPct: 0, conditions: '', evidence: '' });
  const [candidateActionKind, setCandidateActionKind] = useState<'change_value' | 'add_parallel_capacitor'>('change_value');
  const [parallelSpec, setParallelSpec] = useState({ libraryUuid: '', deviceUuid: '', symbolUuid: '', footprintUuid: '', name: '', manufacturer: '', supplierPart: '', supplierFootprint: 'C0603', refdes: '' });
  const [candidateCapId, setCandidateCapId] = useState('');
  const [requireStable, setRequireStable] = useState(false);
  const [runEngines, setRunEngines] = useState(false);
  const [closedLoopEnabled, setClosedLoopEnabled] = useState(false);
  const [closedLoopOpen, setClosedLoopOpen] = useState(false);
  const [closedLoopEngine, setClosedLoopEngine] = useState<'ngspice' | 'matlab'>('ngspice');
  const [closedLoopMode, setClosedLoopMode] = useState<'analog' | 'digital'>('analog');
  const [templateId, setTemplateId] = useState('');
  const [templateName, setTemplateName] = useState('闭环模板');
  const [templateJson, setTemplateJson] = useState('');
  const [optimizationId, setOptimizationId] = useState('');
  const [allowHostWrite, setAllowHostWrite] = useState(false);
  const [edaImportPath, setEdaImportPath] = useState('');
  const [edaSessionId, setEdaSessionId] = useState('');
  const [edaProjectPath, setEdaProjectPath] = useState('');
  const [edaPageUuids, setEdaPageUuids] = useState('');
  const [edaExpectedHash, setEdaExpectedHash] = useState('');
  const [edaPreview, setEdaPreview] = useState<{ proposalId: string; previewId: string; status: string; actions: Array<{ actionId: string; kind: string; changes: Array<{ field: string; before: unknown; after: unknown }> }>; blockedReasons: string[] } | null>(null);
  const [edaDiscovery, setEdaDiscovery] = useState<LocalEdaDiscovery | null>(null);
  const [projectFilter, setProjectFilter] = useState('');
  const [reimportOpen, setReimportOpen] = useState(false);
  const [template, setTemplate] = useState<'analog-power-ic' | 'mcu-digital-control'>('analog-power-ic');
  const [graphDirty, setGraphDirty] = useState(false);
  const [scenarioDirty, setScenarioDirty] = useState(false);
  const graphDirtyRef = useRef(false);
  const scenarioDirtyRef = useRef(false);
  const dirty = graphDirty || scenarioDirty;
  const dirtyRef = useRef(false);
  const loadTicket = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const [localError, setLocalError] = useState('');
  // Power workbench errors are reported only in the in-workspace feedback strip:
  // one consistent channel that stays visible while scrolled, is dismissible, and
  // is cleared by the next successful action. The global banner remains for
  // app-level (non-Power) errors such as connectivity loss.
  const fail = useCallback((message: string) => { setLocalError(message); setNotice(''); }, []);
  const markDirty = (value = true, category: 'graph' | 'scenarios' = 'graph') => {
    if (category === 'graph') { graphDirtyRef.current = value; setGraphDirty(value); }
    else { scenarioDirtyRef.current = value; setScenarioDirty(value); }
    dirtyRef.current = graphDirtyRef.current || scenarioDirtyRef.current;
  };
  const blockCrossCategory = (category: 'graph' | 'scenarios') => {
    if (category === 'graph' && scenarioDirtyRef.current) { fail('有未保存的负载/场景编辑；请先保存场景，再编辑电源图（当前编辑未应用）'); return true; }
    if (category === 'scenarios' && graphDirtyRef.current) { fail('有未保存的电源图编辑；请先保存图，再编辑负载/场景（当前编辑未应用）'); return true; }
    return false;
  };
  const load = useCallback(async (forceDraft = false) => {
    const ticket = ++loadTicket.current;
    try {
      const next = await api(`/projects/${project.id}/power`, PowerWorkspaceSchema);
      if (ticket !== loadTicket.current) return;
      setData(next);
      // 轮询/刷新不能覆盖用户尚未保存的草稿。
      if (forceDraft || !dirtyRef.current) {
        setDraft(next.design ? structuredClone(next.design) : null);
        markDirty(false, 'graph'); markDirty(false, 'scenarios');
      }
      setEngineReport(next.engines);
      setActiveScenario(current => current && next.design?.scenarios.some(item => item.id === current) ? current : next.design?.scenarios[0]?.id || '');
      setMeasurementConditions(current => ({ ...current, designRevision: next.design?.revision ?? 0, inputVoltageV: next.design?.scenarios[0]?.environment.inputVoltageV ?? current.inputVoltageV, scenarioHash: next.analyses.find(item => item.designId === next.design?.id && item.status === 'completed')?.scenarioHash ?? null, testPoint: current.testPoint || `${next.design?.template ?? '电源'}输出测量点` }));
    } catch (error) { if (ticket === loadTicket.current) fail((error as Error).message); }
  }, [project.id, fail]);
  const refreshLocalProjects = useCallback(async (silent = false) => {
    try {
      const found = await api('/eda/local-projects', LocalEdaDiscoverySchema, 'GET');
      setEdaDiscovery(found);
      const liveWithProject = found.sessions.find(s => s.status === 'alive' && s.path);
      if (liveWithProject) {
        setEdaSessionId(curr => curr || liveWithProject.sessionId);
        setEdaImportPath(curr => curr || (liveWithProject.path ?? ''));
      }
    } catch (error) {
      if (!silent) fail((error as Error).message);
    }
  }, [fail]);
  useEffect(() => { setData(null); setDraft(null); setSelection(null); setNotice(''); markDirty(false, 'graph'); markDirty(false, 'scenarios'); load(true); void refreshLocalProjects(true); }, [load, refreshLocalProjects]);
  async function refreshRun(runId: string) {
    try {
      const run = await api(`/projects/${project.id}/power/analyses/${runId}`, AnalysisRunSchema);
      setData(previous => previous ? { ...previous, analyses: [run, ...previous.analyses.filter(item => item.id !== run.id)] } : previous);
    } catch { /* polling is best effort; explicit refresh reports errors */ }
  }
  const runningRuns = data?.analyses.filter(run => ['queued', 'running', 'cancelling'].includes(run.status) && run.designId === draft?.id) ?? [];
  const running = runningRuns.length > 0;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => { for (const run of runningRuns) refreshRun(run.id).catch(() => {}); }, 900);
    return () => clearInterval(timer);
  }, [running, runningRuns.map(run => run.id).join(','), project.id]);
  const active = activeScenario ? draft?.scenarios.find(item => item.id === activeScenario) : draft?.scenarios[0];
  useEffect(() => {
    if (!optimizationId) return;
    let stopped = false;
    const tick = async () => {
      try {
        const run = await api(`/projects/${project.id}/power/optimizations/${optimizationId}`, OptimizationRunSchema);
        if (stopped) return;
        setData(previous => previous ? { ...previous, optimizationRuns: [run, ...previous.optimizationRuns.filter(item => item.id !== run.id)] } : previous);
        if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)) stopped = true;
      } catch (error) { if (!stopped) fail((error as Error).message); stopped = true; }
    };
    void tick();
    const timer = setInterval(() => { if (!stopped) void tick(); }, 900);
    return () => { stopped = true; clearInterval(timer); };
  }, [optimizationId, project.id, fail]);
  const latestAnalysis = dirty ? undefined : data?.analyses.find(run => run.result && run.status === 'completed' && run.designId === draft?.id && run.scenarioId === (active?.id ?? null) && run.result.baseline.requirementRevision === project.revision && run.result.evaluatedGraphHash === draft.graphHash && run.result.evaluatedSequenceHash === draft.sequenceHash);
  const latestClosedLoopAnalysis = data?.analyses.find(run => run.closedLoop && run.designId === draft?.id && run.scenarioId === (active?.id ?? null) && run.closedLoopConfig?.engine === closedLoopEngine && run.closedLoopConfig?.mode === closedLoopMode);
  const activeCapability = data?.closedLoopCapabilities.find(item => item.engine === closedLoopEngine && item.mode === closedLoopMode);
  const activeOptimization = optimizationId ? data?.optimizationRuns.find(run => run.id === optimizationId) : undefined;
  function applyTemplateRecord(record: ClosedLoopTemplateRecord) {
    setTemplateId(record.id); setTemplateName(record.name); setClosedLoopEngine(record.engine); setClosedLoopMode(record.mode);
    setTemplateJson(JSON.stringify({ template: record.template, limits: record.limits }, null, 2));
  }
  useEffect(() => {
    if (templateId || !data?.closedLoopTemplates.length) return;
    applyTemplateRecord(data.closedLoopTemplates[0]);
  }, [data?.closedLoopTemplates, templateId]);
  const selected = useMemo(() => {
    if (!draft || !selection) return null;
    if (selection.kind === 'stage') return { kind: 'stage', item: draft.graph.stages.find(item => item.id === selection.id) };
    if (selection.kind === 'rail') return { kind: 'rail', item: draft.graph.rails.find(item => item.id === selection.id) };
    if (selection.kind === 'cap') return { kind: 'cap', item: draft.graph.decoupling.find(item => item.id === selection.id) };
    if (selection.kind === 'load') return { kind: 'load', item: draft.graph.loads.find(item => item.id === selection.id) };
    if (selection.kind === 'part') return { kind: 'part', item: draft.graph.parts.find(item => item.id === selection.id) };
    return { kind: 'unknown', item: draft.graph.unknowns.find(item => item.id === selection.id) };
  }, [draft, selection]);

  async function withBusy(label: string, action: () => Promise<void>) {
    setBusy(label); setNotice(''); setLocalError('');
    try { await action(); }
    catch (error) { fail((error as Error).message); }
    finally { setBusy(''); }
  }
  async function importJson() {
    if (dirtyRef.current) { fail('存在未保存编辑；导入会丢弃草稿，已拒绝。请先保存或放弃编辑'); return; }
    await withBusy('import', async () => {
      if (!jsonText.trim()) throw new Error('请选择或粘贴 harderagent-eda-connectivity-v1 JSON');
      const snapshot = JSON.parse(jsonText);
      if (snapshot.source === 'eda_live') throw new Error('文件导入不能声称实时嘉立创读取；请使用只读 EDA 导入');
      const design = await api(`/projects/${project.id}/power/import`, PowerDesignSchema, 'POST', { baseRevision: project.revision, template, snapshot });
      setDraft(design); markDirty(false, 'graph'); markDirty(false, 'scenarios'); setNotice('已导入显式连接 JSON；来源状态为文件导入，不是 EDA 实时验证。'); await load(true); await onRefresh();
    });
  }
  async function importEda(overridePath?: string, overrideSessionId?: string) {
    if (dirtyRef.current) { fail('存在未保存编辑；读取新连接会丢弃草稿，已拒绝。请先保存或放弃编辑'); return; }
    const targetPath = (overridePath ?? edaImportPath).trim();
    const targetSession = (overrideSessionId ?? edaSessionId).trim();
    if (!targetPath) { fail('请填写当前嘉立创工程的本地 .eprj3 绝对路径；写桥需要它冻结宿主基线'); return; }
    await withBusy('eda', async () => {
      const query = targetSession ? `?sessionId=${encodeURIComponent(targetSession)}` : '';
      const context = await api(`/eda/power-context${query}`, EdaContextSchema);
      if (!context.pages.length) throw new Error('当前嘉立创工程没有图页');
      const design = await api(`/projects/${project.id}/power/import-eda`, PowerDesignSchema, 'POST', {
        baseRevision: project.revision, template, sessionId: context.sessionId, hostProjectUuid: context.hostProjectUuid,
        hostProjectPath: targetPath, pageUuids: context.pages.map(page => page.uuid),
      });
      setDraft(design); markDirty(false, 'graph'); markDirty(false, 'scenarios'); setReimportOpen(false);
      setNotice(`已读取 ${context.hostProjectName} 的 ${context.pages.length} 个图页并冻结写桥基线；宿主写入仍需独立 preview。`);
      await load(true); await onRefresh();
    });
  }
  async function importArchiveProject(archivePath: string) {
    if (dirtyRef.current) { fail('存在未保存编辑；导入新工程会丢弃草稿，已拒绝。请先保存或放弃编辑'); return; }
    if (!archivePath.trim()) { fail('请选择或填写本机 .eprj / .eprj2 工程路径'); return; }
    await withBusy('archive', async () => {
      const design = await api(`/projects/${project.id}/power/import-archive`, PowerDesignSchema, 'POST', {
        baseRevision: project.revision, template, filePath: archivePath.trim(),
      });
      setDraft(design); markDirty(false, 'graph'); markDirty(false, 'scenarios'); setReimportOpen(false);
      setNotice(`已直读本机工程 ${design.graph.source.originLabel}（${design.graph.parts.length} 器件 / ${design.graph.rails.length} 网络 / ${design.graph.decoupling.length} 去耦）。`);
      await load(true); await onRefresh();
    });
  }
  async function saveGraph() {
    if (!draft) return;
    if (scenarioDirtyRef.current) { fail('有未保存的负载/场景编辑；请先保存场景，或放弃这些编辑后再保存图，避免互相覆盖'); return; }
    await withBusy('graph', async () => {
      const design = await api(`/projects/${project.id}/power/graph`, PowerDesignSchema, 'PUT', { baseDesignRevision: draft.revision, baseGraphHash: draft.graphHash, graph: draft.graph, requestId: crypto.randomUUID() });
      setDraft(design); markDirty(false, 'graph');
      setData(previous => previous ? { ...previous, design, analyses: [], optimizationRuns: [] } : previous);
      setNotice(`已保存设计副本 D${design.revision}；旧分析结果已从当前视图移除，需重新分析。`);
      await onRefresh();
    });
  }
  async function saveScenarios() {
    if (!draft) return;
    if (graphDirtyRef.current) { fail('有未保存的电源图编辑；请先保存图，或放弃这些编辑后再保存场景，避免互相覆盖'); return; }
    await withBusy('scenario', async () => {
      const design = await api(`/projects/${project.id}/power/scenarios`, PowerDesignSchema, 'PUT', { baseDesignRevision: draft.revision, profiles: draft.profiles, scenarios: draft.scenarios, requestId: crypto.randomUUID() });
      setDraft(design); markDirty(false, 'scenarios');
      setData(previous => previous ? { ...previous, design, analyses: [], optimizationRuns: [] } : previous);
      setNotice(`场景已保存到 D${design.revision}；旧分析结果已从当前视图移除，需重新分析。`);
    });
  }
  function currentClosedLoopConfig(): ClosedLoopConfig | null {
    if (!closedLoopEnabled) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(templateJson); } catch { throw new Error('闭环模板 JSON 无法解析'); }
    if (!parsed || typeof parsed !== 'object') throw new Error('闭环模板必须包含 template 与 limits');
    const value = parsed as { template?: unknown; limits?: unknown };
    if (!value.template || typeof value.template !== 'object') throw new Error('闭环模板缺少 template 对象');
    if (!value.limits || typeof value.limits !== 'object') throw new Error('闭环模板缺少明确的 limits；不会放宽或生成默认阈值');
    return { engine: closedLoopEngine, mode: closedLoopMode, template: value.template as Record<string, unknown>, limits: value.limits as ClosedLoopConfig['limits'], templateName: templateName || null };
  }
  async function saveClosedLoopTemplate() {
    if (!draft) { fail('请先建立电源设计'); return; }
    await withBusy('template', async () => {
      const config = currentClosedLoopConfig();
      if (!config) throw new Error('请先勾选闭环模板');
      const record = await api(`/projects/${project.id}/power/closed-loop-templates`, ClosedLoopTemplateRecordSchema, 'PUT', { id: templateId || null, name: templateName, engine: config.engine, mode: config.mode, template: config.template, limits: config.limits });
      setTemplateId(record.id); setTemplateJson(JSON.stringify({ template: record.template, limits: record.limits }, null, 2));
      setNotice(`闭环模板已保存（${record.engine}/${record.mode}），hash ${record.hash.slice(0, 10)}…`); await load();
    });
  }
  async function runAnalysis() {
    if (!draft) return;
    if (dirtyRef.current) { fail('存在未保存的编辑；请先保存设计副本，再运行分析'); return; }
    try {
      const closedLoop = currentClosedLoopConfig();
      await withBusy('analysis', async () => {
        const engines = runEngines ? engineReport.filter(item => item.available).map(item => item.engine) : [];
        const run = await api(`/projects/${project.id}/power/analyses`, AnalysisRunSchema, 'POST', { baseDesignRevision: draft.revision, scenarioId: active?.id ?? null, engines, thresholdProfile: 'strict', closedLoop, requestId: crypto.randomUUID() });
        setNotice(`分析已排队（${run.id.slice(0, 8)}）；解析结果与 solver 证据会分开显示。`);
        await load();
      });
    } catch (error) { fail((error as Error).message); }
  }
  async function cancelAnalysis() {
    const run = data?.analyses.find(item => ['queued', 'running', 'cancelling'].includes(item.status));
    if (!run) return;
    await withBusy('cancel', async () => { await api(`/projects/${project.id}/power/analyses/${run.id}/cancel`, AnalysisRunSchema, 'POST', {}); await load(); });
  }
  async function optimize() {
    try {
    if (!draft || !latestAnalysis || !latestAnalysis.result) return;
    if (dirtyRef.current) { fail('存在未保存的编辑；请先保存设计副本，再筛选候选'); return; }
    const unlocked = draft.graph.decoupling.filter(cap => cap.unlocked && !cap.locked);
    if (!unlocked.length) throw new Error('没有开放调优的候选电容；请先在电容详情中显式解锁');
    const cap = unlocked.find(item => item.id === candidateCapId) ?? unlocked[0];
    if (!candidate.mpn.trim() || candidate.capacitanceF <= 0 || candidate.ratedVoltageV <= 0 || !candidate.conditions.trim()) {
      throw new Error('请填写候选实物 MPN、容量、耐压和制造条件；数值扫描不能直接应用');
    }
    if (candidateActionKind === 'add_parallel_capacitor' && (!parallelSpec.libraryUuid.trim() || !parallelSpec.deviceUuid.trim() || !parallelSpec.name.trim() || !parallelSpec.supplierFootprint.trim())) {
      throw new Error('新增并联电容必须填写真实库器件 libraryUuid、deviceUuid、器件名与 Supplier Footprint');
    }
    const closedLoop = currentClosedLoopConfig();
    await withBusy('optimize', async () => {
      const run = await api(`/projects/${project.id}/power/optimizations`, OptimizationRunSchema, 'POST', {
        baseDesignRevision: draft.revision, baselineAnalysisId: latestAnalysis.id,
        constraints: {
          unlockedCapacitorIds: unlocked.map(item => item.id), candidateCapacitors: [{
            id: `candidate-${crypto.randomUUID()}`, capacitorId: cap.id, actionKind: candidateActionKind, ...candidate,
            parallelDevice: candidateActionKind === 'add_parallel_capacitor' ? {
              libraryUuid: parallelSpec.libraryUuid.trim(),
              deviceUuid: parallelSpec.deviceUuid.trim(),
              symbolUuid: parallelSpec.symbolUuid.trim() || null,
              footprintUuid: parallelSpec.footprintUuid.trim() || null,
              name: parallelSpec.name.trim(),
              mpn: candidate.mpn.trim(),
              manufacturer: parallelSpec.manufacturer.trim() || null,
              supplierPart: parallelSpec.supplierPart.trim() || null,
              supplierFootprint: parallelSpec.supplierFootprint.trim(),
              refdes: parallelSpec.refdes.trim() || null,
            } : null,
          }], candidateCapacitanceF: [], candidateVoltageRatingV: [], allowPinChangeSubstitution: false, maxRounds: 3, requireStableBeforeApply: requireStable,
        }, closedLoop, requestId: crypto.randomUUID(),
      });
      setOptimizationId(run.id);
      setNotice(run.status === 'queued' ? `闭环优化已排队（${run.id.slice(0, 8)}）；将冻结模板并依次运行 baseline/candidate。` : run.proposals.length ? `已生成 ${run.proposals.length} 个候选。` : '没有生成候选。');
      await load();
    });
    } catch (error) { fail((error as Error).message); }
  }
  async function previewHost(proposalId: string) {
    if (!draft) return;
    if (!edaSessionId || !edaProjectPath || !edaExpectedHash) { fail('宿主预览需要显式 session、工程路径和写桥 baseline hash（从工作区 writebackBaseline 读取）'); return; }
    await withBusy('preview', async () => {
      const preview = await api(`/projects/${project.id}/power/apply/preview`, z.record(z.string(), z.unknown()), 'POST', {
        baseDesignRevision: draft.revision, baseDesignId: draft.id, baseGraphHash: draft.graphHash, proposalId,
        edaTarget: { sessionId: edaSessionId, hostProjectUuid: draft.graph.source.host.hostProjectUuid ?? '', hostProjectPath: edaProjectPath, pageUuids: edaPageUuids.split(',').map(value => value.trim()).filter(Boolean), expectedSourceHash: edaExpectedHash },
      });
      const value = preview as { previewId: string; status: string; actions: Array<{ actionId: string; kind: string; changes: Array<{ field: string; before: unknown; after: unknown }> }>; blockedReasons: string[] };
      setEdaPreview({ proposalId, ...value });
      setNotice(value.status === 'ready' ? `宿主预览已生成（${value.previewId.slice(0, 10)}…）；确认差异后再应用。` : `宿主预览未通过：${value.blockedReasons.join('；')}`);
    });
  }
  async function applyProposal(proposalId: string) {
    if (!draft) return;
    if (dirtyRef.current) { fail('存在未保存编辑；应用候选会替换当前草稿，已拒绝。请先保存或放弃编辑'); return; }
    if (allowHostWrite && (!edaPreview || edaPreview.proposalId !== proposalId || edaPreview.status !== 'ready')) { fail('宿主写入前必须先生成并审阅该候选的 preview；不存在或不是 ready'); return; }
    await withBusy('apply', async () => {
      const response = await api(`/projects/${project.id}/power/apply`, ApplyProposalResponseSchema, 'POST', {
        baseDesignRevision: draft.revision, baseDesignId: draft.id, baseGraphHash: draft.graphHash,
        proposalId, requestId: crypto.randomUUID(), allowEdaWrite: allowHostWrite,
        edaTarget: allowHostWrite ? { sessionId: edaSessionId, hostProjectUuid: draft.graph.source.host.hostProjectUuid ?? '', hostProjectPath: edaProjectPath, pageUuids: edaPageUuids.split(',').map(value => value.trim()).filter(Boolean), expectedSourceHash: edaExpectedHash } : null,
        edaPreviewId: allowHostWrite ? edaPreview?.previewId ?? null : null,
      });
      setDraft(response.design); markDirty(false, 'graph'); markDirty(false, 'scenarios');
      setNotice(`候选已应用到设计副本 D${response.design.revision}；${allowHostWrite ? '已请求宿主回写，需查看回写证据' : '仅设计副本，宿主未修改'}${response.verificationRunId ? '；闭环复验已排队' : response.analysis ? '；复验为解析估计' : '；闭环复验未排队，请刷新核对'}`);
      await load(true); await onRefresh();
    });
  }
  async function undo() {
    if (!draft) return;
    if (dirtyRef.current) { fail('存在未保存编辑；撤回会替换当前草稿，已拒绝。请先保存或放弃编辑'); return; }
    await withBusy('undo', async () => {
      const response = await api(`/projects/${project.id}/power/undo`, UndoChangeResponseSchema, 'POST', { baseDesignRevision: draft.revision, expectedAfterGraphHash: draft.graphHash, requestId: crypto.randomUUID() });
      setDraft(response.design); markDirty(false, 'graph'); markDirty(false, 'scenarios'); setNotice(`已撤回本应用变更；当前设计 D${response.design.revision}。`); await load(true);
    });
  }
  async function checkEngines() {
    await withBusy('engines', async () => {
      const engines = await api('/power/engines?force=1', z.array(EngineAvailabilitySchema), 'GET');
      setEngineReport(engines); setNotice('引擎状态来自实际版本/启动检查；不可用不会用解析估计替代。');
    });
  }
  async function importMeasurement() {
    if (!draft) return;
    if (!csvText.trim()) { fail('请选择 CSV 文件'); return; }
    await withBusy('measurement', async () => {
      const record = await api(`/projects/${project.id}/power/measurements`, MeasurementRecordSchema, 'POST', { fileName: 'measurement.csv', csvText, conditions: { ...measurementConditions, designRevision: draft.revision } });
      setNotice(`测量导入完成：${record.rows} 行，${record.comparison.match === 'matched' ? '条件匹配，已计算差值' : record.comparison.match === 'no_baseline' ? '无基线，仅并排查看' : '条件不匹配，仅并排查看'}`); await load();
    });
  }
  async function exportPower() {
    await withBusy('export', async () => {
      const response = await api(`/projects/${project.id}/power/exports`, PowerExportResponseSchema, 'POST', {});
      const first = response.artifacts[0];
      if (first) { const link = document.createElement('a'); link.href = `/api/projects/${project.id}/artifacts/${first.id}`; link.download = first.name; link.click(); }
      setNotice('已导出电源设计 JSON / Markdown；引擎实际产物在分析记录中单独保留。'); await load(); await onRefresh();
    });
  }
  function onCsvFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; if (!file) return;
    const reader = new FileReader(); reader.onload = () => setCsvText(String(reader.result ?? '')); reader.readAsText(file);
  }
  function onJsonFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; if (!file) return;
    const reader = new FileReader(); reader.onload = () => setJsonText(String(reader.result ?? '')); reader.readAsText(file);
  }
  function updateStage(patch: (stage: PowerDesign['graph']['stages'][number]) => void) {
    if (!draft || busy || blockCrossCategory('graph') || selection?.kind !== 'stage') return;
    const next = structuredClone(draft);
    const stage = next.graph.stages.find(item => item.id === selection.id);
    if (stage) { patch(stage); setDraft(next); markDirty(); }
  }
  function updateRail(patch: (rail: PowerDesign['graph']['rails'][number]) => void) {
    if (!draft || busy || blockCrossCategory('graph') || selection?.kind !== 'rail') return;
    const next = structuredClone(draft);
    const rail = next.graph.rails.find(item => item.id === selection.id);
    if (rail) { patch(rail); setDraft(next); markDirty(); }
  }
  function updateCap(patch: (cap: PowerDesign['graph']['decoupling'][number]) => void) {
    if (!draft || busy || blockCrossCategory('graph') || selection?.kind !== 'cap') return;
    const next = structuredClone(draft);
    const cap = next.graph.decoupling.find(item => item.id === selection.id);
    if (cap) { patch(cap); setDraft(next); markDirty(); }
  }
  function updateLoad(patch: (load: PowerDesign['graph']['loads'][number]) => void) {
    if (!draft || busy || blockCrossCategory('graph') || selection?.kind !== 'load') return;
    const next = structuredClone(draft);
    const load = next.graph.loads.find(item => item.id === selection.id);
    if (load) { patch(load); setDraft(next); markDirty(); }
  }
  function updatePart(patch: (part: PowerDesign['graph']['parts'][number]) => void) {
    if (!draft || busy || blockCrossCategory('graph') || selection?.kind !== 'part') return;
    const next = structuredClone(draft);
    const part = next.graph.parts.find(item => item.id === selection.id);
    if (part) { patch(part); setDraft(next); markDirty(); }
  }
  function syncPartToTopology() {
    if (!draft || busy || blockCrossCategory('graph') || selection?.kind !== 'part') return;
    const next = structuredClone(draft);
    const part = next.graph.parts.find(item => item.id === selection.id);
    if (!part) return;
    const groundNets = new Set(next.graph.rails.filter(r => r.kind === 'ground').map(r => r.net));
    for (const p of part.pins) if (p.role === 'gnd' && p.net) groundNets.add(p.net);
    for (const r of next.graph.rails) if (groundNets.has(r.net)) { r.kind = 'ground'; r.provenance = 'source_pin'; }

    const stageId = `stage:${part.refdes}`;
    const loadId = `load:${part.refdes}`;
    const isStageKind = ['external_source', 'buck', 'ldo', 'load_switch'].includes(part.kind);
    if (isStageKind) {
      const sKind = part.kind === 'external_source' ? 'external_input' as const : part.kind as 'buck' | 'ldo' | 'load_switch';
      const pinNet = (role: string) => part.pins.find(p => p.role === role)?.net ?? null;
      const vinNet = pinNet('vin');
      let outNet = sKind === 'external_input' ? (pinNet('vout') ?? pinNet('output')) : pinNet('vout');
      let indPartId: string | null = null;
      const swNet = pinNet('sw');
      if (sKind === 'buck' && swNet) {
        const cands = next.graph.parts.filter(c => c.kind === 'inductor' && c.pins.some(p => p.net === swNet));
        if (cands.length === 1) {
          indPartId = cands[0].id;
          outNet = cands[0].pins.find(p => p.net && p.net !== swNet)?.net ?? null;
        }
      }
      const inRail = vinNet ? next.graph.rails.find(r => r.net === vinNet) : undefined;
      const outRail = outNet ? next.graph.rails.find(r => r.net === outNet) : undefined;
      if (outRail) {
        outRail.kind = sKind === 'external_input' ? 'source' : 'converted';
        outRail.provenance = sKind === 'external_input' ? 'source_pin' : 'stage_output';
        if (outRail.voltageTypicalV == null && part.model.voutTypicalV != null) outRail.voltageTypicalV = part.model.voutTypicalV;
      }
      const existingStage = next.graph.stages.find(s => s.id === stageId);
      const pinRolesResolved = !part.pins.some(p => p.role === 'unknown' && p.net);
      const unknownFields: string[] = [];
      if (!inRail && sKind !== 'external_input') unknownFields.push('inputRailId');
      if (!outRail) unknownFields.push('outputRailId');
      if (!pinRolesResolved) unknownFields.push('pinRoles');
      if (part.model.voutTypicalV == null) unknownFields.push('voutTypicalV');
      if (part.model.ioutMaxA == null) unknownFields.push('ioutMaxA');
      if (existingStage && !existingStage.locked) {
        existingStage.kind = sKind;
        existingStage.inputRailId = inRail?.id ?? null;
        existingStage.outputRailId = outRail?.id ?? null;
        existingStage.inductorPartId = indPartId;
        existingStage.pinRolesResolved = pinRolesResolved;
        existingStage.unknownFields = unknownFields;
      } else if (!existingStage) {
        next.graph.stages.push({
          id: stageId, partId: part.id, refdes: part.refdes, kind: sKind,
          inputRailId: inRail?.id ?? null, outputRailId: outRail?.id ?? null,
          switchRailId: swNet ? next.graph.rails.find(r => r.net === swNet)?.id ?? null : null,
          feedbackRailId: pinNet('fb') ? next.graph.rails.find(r => r.net === pinNet('fb'))?.id ?? null : null,
          pinNets: { vin: vinNet, vout: pinNet('vout'), en: pinNet('en'), pgood: pinNet('pgood'), fb: pinNet('fb'), sw: swNet, gnd: pinNet('gnd') },
          pinRolesResolved, model: structuredClone(part.model),
          constraints: { voutMinV: null, voutMaxV: null, droopMaxV: null, rippleMaxV: null, overshootMaxV: null, recoveryMaxMs: null, maxInputCurrentA: null, maxInrushA: null, maxStartupMs: null, minPhaseMarginDeg: null, minGainMarginDb: null, maxJunctionC: null },
          loopResponse: null, inductorPartId: indPartId, inputCapacitorPartIds: [], outputCapacitorPartIds: [],
          powerGoodDelayMs: null, enableDelayMs: null, riseTimeMs: null, fallTimeMs: null, locked: false, unknownFields,
        });
      }
    } else {
      next.graph.stages = next.graph.stages.filter(s => s.id !== stageId || s.locked);
    }

    if (part.kind === 'load') {
      const lPin = part.pins.find(p => p.role === 'input' || p.role === 'vin') ?? part.pins.find(p => p.role !== 'gnd' && p.net);
      const lRail = lPin?.net ? next.graph.rails.find(r => r.net === lPin.net) : undefined;
      if (lRail && lRail.kind === 'unknown') { lRail.kind = 'load'; lRail.provenance = 'load_pin'; }
      if (lRail && !next.graph.loads.some(l => l.id === loadId)) {
        next.graph.loads.push({ id: loadId, name: part.mpn || part.name || part.refdes, railId: lRail.id, partId: part.id, profileIds: [], currentA: null, powerW: null, unknownReason: '原理图不能推断实际工作负载电流或功率', locked: false });
      }
    } else {
      next.graph.loads = next.graph.loads.filter(l => l.id !== loadId || l.locked);
    }

    // Recompute driven rail kinds & promote newly valid decoupling caps
    for (const rail of next.graph.rails) {
      if (rail.locked || rail.kind === 'ground') continue;
      const outStages = next.graph.stages.filter(s => s.outputRailId === rail.id);
      if (outStages.some(s => s.kind === 'external_input')) { rail.kind = 'source'; rail.provenance = 'source_pin'; }
      else if (outStages.length > 0) { rail.kind = 'converted'; rail.provenance = 'stage_output'; }
    }
    for (const capPart of next.graph.parts.filter(p => p.kind === 'capacitor')) {
      if (next.graph.decoupling.some(c => c.partId === capPart.id)) continue;
      const nets = capPart.pins.map(p => p.net).filter((n): n is string => !!n);
      const nonGnd = [...new Set(nets.filter(n => !groundNets.has(n)))];
      const retNet = nets.find(n => groundNets.has(n));
      const rail = nonGnd.length === 1 ? next.graph.rails.find(r => r.net === nonGnd[0]) : undefined;
      const retRail = retNet ? next.graph.rails.find(r => r.net === retNet) : undefined;
      if (rail && retRail && ['source', 'converted', 'load'].includes(rail.kind) && capPart.model.capacitanceF != null) {
        next.graph.decoupling.push({
          id: `cap:${capPart.refdes}`, partId: capPart.id, refdes: capPart.refdes, railId: rail.id, returnRailId: retRail.id,
          nominalF: capPart.model.capacitanceF, quantity: 1, tolerancePct: capPart.model.tolerancePct, tempDeratingPct: capPart.model.tempDeratingPct,
          biasDeratingPct: capPart.model.biasDeratingPct, esrOhm: capPart.model.esrOhm, eslH: capPart.model.eslH, ratedVoltageV: capPart.model.ratedVoltageV,
          manufacturerConditions: capPart.model.conditions, unlocked: false, locked: true,
        });
      }
    }
    for (const st of next.graph.stages) {
      st.outputCapacitorPartIds = st.outputRailId ? next.graph.decoupling.filter(c => c.railId === st.outputRailId).map(c => c.partId) : [];
      st.inputCapacitorPartIds = st.inputRailId ? next.graph.decoupling.filter(c => c.railId === st.inputRailId).map(c => c.partId) : [];
    }
    const resolvedPartKind = part.kind !== 'unknown';
    const resolvedPins = !part.pins.some(p => p.role === 'unknown' && p.net);
    const hasSource = next.graph.rails.some(r => r.kind === 'source');
    const validNodeIds = new Set<string>([
      ...next.graph.parts.map(i => i.id),
      ...next.graph.rails.map(i => i.id),
      ...next.graph.stages.map(i => i.id),
      ...next.graph.loads.map(i => i.id),
      ...next.graph.decoupling.map(i => i.id),
      ...next.graph.supplyPaths.map(i => i.id),
    ]);
    next.graph.unknowns = next.graph.unknowns.filter(u => {
      if (!validNodeIds.has(u.nodeId)) return false;
      if (u.nodeId === part.id && u.field === 'partKind' && resolvedPartKind) return false;
      if (u.nodeId === part.id && u.field === 'pinRoles' && resolvedPins) return false;
      if (u.field === 'externalSource' && hasSource) return false;
      if (u.field === 'railRole') {
        const r = next.graph.rails.find(item => item.id === u.nodeId);
        if (r && r.kind !== 'unknown') return false;
      }
      if (u.field === 'multiSource') {
        const drivers = next.graph.stages.filter(s => s.outputRailId === u.nodeId);
        if (drivers.length <= 1) return false;
      }
      return true;
    });
    setDraft(next);
    markDirty(true, 'graph');
    setNotice(`已按 ${part.refdes}（${part.kind}）同步拓扑关系；请检查节点参数并点击“保存电源图副本”。`);
  }
  function openUnknownNode(nodeId: string) {
    if (!draft) return;
    if (draft.graph.parts.some(item => item.id === nodeId)) setSelection({ kind: 'part', id: nodeId });
    else if (draft.graph.stages.some(item => item.id === nodeId)) setSelection({ kind: 'stage', id: nodeId });
    else if (draft.graph.rails.some(item => item.id === nodeId)) setSelection({ kind: 'rail', id: nodeId });
    else fail('该未知项关联的节点不在当前图中；请重新导入或编辑源事实');
  }
  function newProfile() {
    if (!draft || busy || blockCrossCategory('scenarios')) return;
    const rail = draft.graph.rails.find(item => item.kind === 'converted') ?? draft.graph.rails.find(item => item.kind === 'source');
    if (!rail) { fail('没有可用电源轨'); return; }
    const profile = {
      id: crypto.randomUUID(), name: '新脉冲负载', railId: rail.id, loadId: null, kind: 'pulses' as const,
      states: [], pulses: [{ id: `p-${crypto.randomUUID()}`, startS: 0.0001, endS: 0.0002, startCurrentA: 0.1, endCurrentA: 0.6, slewAps: 500_000, triggerProfileId: null, note: '有限斜率阶跃' }],
      samples: [], origin: 'user' as const, holdPolicy: 'last' as const, sourceNote: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const next = structuredClone(draft); next.profiles.push(profile);
    if (next.scenarios[0]) next.scenarios[0].bindings.push({ profileId: profile.id, railId: rail.id, startOffsetS: 0, durationS: 0.01, enabled: true });
    setDraft(next); markDirty(true, 'scenarios');
  }
  function newScenario() {
    if (busy || blockCrossCategory('scenarios')) return;
    if (!draft || !draft.profiles.length) { fail('请先创建负载配置'); return; }
    const scenario = {
      id: crypto.randomUUID(), name: `场景 ${draft.scenarios.length + 1}`, mode: 'simultaneous' as const,
      bindings: draft.profiles.map(profile => ({ profileId: profile.id, railId: profile.railId, startOffsetS: 0, durationS: 0.01, enabled: true })),
      triggers: [], durationS: 0.01, environment: { ambientC: 25, inputVoltageV: null, airflow: 'still' as const, testPointNote: '' },
      thresholds: { measurementBandwidthHz: null, measurementWindowStartS: null, measurementWindowEndS: null, measurementPoint: '' },
      source: 'user' as const, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const next = structuredClone(draft); next.scenarios.push(scenario); setDraft(next); markDirty(true, 'scenarios'); setActiveScenario(scenario.id);
  }
  function generateModes() {
    if (busy || blockCrossCategory('scenarios')) return;
    if (!draft || !draft.profiles.length) { fail('请先创建负载配置'); return; }
    const next = structuredClone(draft);
    const duration = Math.max(0.01, ...draft.profiles.map(profile => Math.max(0.01, ...profile.pulses.map(pulse => pulse.endS), ...profile.samples.map(sample => sample.timeS))));
    const base = { environment: { ambientC: 25, inputVoltageV: null, airflow: 'still' as const, testPointNote: '' }, thresholds: { measurementBandwidthHz: null, measurementWindowStartS: null, measurementWindowEndS: null, measurementPoint: '' }, source: 'generated' as const, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), triggers: [] as any[], durationS: duration };
    const modes = ['independent', 'simultaneous', 'staggered'] as const;
    for (const mode of modes) {
      let offset = 0;
      const bindings = draft.profiles.map(profile => {
        const startOffsetS = mode === 'staggered' ? offset : 0;
        const entry = { profileId: profile.id, railId: profile.railId, startOffsetS, durationS: Math.max(0.01, ...profile.pulses.map(pulse => pulse.endS), ...profile.samples.map(sample => sample.timeS)), enabled: true };
        if (mode === 'staggered') offset += 0.002;
        return entry;
      });
      next.scenarios.push({ ...base, id: crypto.randomUUID(), name: mode === 'independent' ? '独立负载工况' : mode === 'simultaneous' ? '同时启动/脉冲' : '错峰启动/脉冲', mode, bindings, triggers: [], durationS: Math.max(duration, ...bindings.map(item => item.startOffsetS + item.durationS)) });
    }
    setDraft(next); markDirty(true, 'scenarios'); setNotice('已生成独立、同时、错峰三种场景；保存后可分析。');
  }
  function setProfile(index: number, patch: (profile: PowerDesign['profiles'][number]) => void) {
    if (!draft || busy || blockCrossCategory('scenarios')) return; const next = structuredClone(draft); patch(next.profiles[index]); setDraft(next); markDirty(true, 'scenarios');
  }
  function setActiveScenarioField(patch: (scenario: PowerDesign['scenarios'][number]) => void) {
    if (!draft || busy || blockCrossCategory('scenarios') || !active) return; const next = structuredClone(draft); const scenario = next.scenarios.find(item => item.id === active.id); if (scenario) { patch(scenario); setDraft(next); markDirty(true, 'scenarios'); }
  }

  const design = draft;
  const graph = design?.graph;
  const proposals = data?.optimizationRuns.filter(run => run.designId === design?.id).flatMap(run => run.proposals) ?? [];
  const selectedAnalysis = latestAnalysis;
  return <div className="power-workspace">
    <header className="power-heading">
      <div><span className="eyebrow">POWER TREE & TUNING WORKBENCH</span><h2>Harder Power / 电源树</h2><p>从真实连接建立整板直流供电路径，先解决未知项，再在同一场景下比较候选。解析估计不冒充仿真或实测。</p></div>
      <div className="power-heading-actions"><button className="button small" disabled={!!busy} onClick={onExpand}><Maximize2 size={14} />展开电源树</button><button className="button small" disabled={!!busy} onClick={() => load()}><RefreshCw size={14} />刷新</button><button className="button small" disabled={!!busy || !design} onClick={exportPower}><Download size={14} />导出证据</button></div>
    </header>
    {(notice || localError) && (localError
      ? <div className="power-feedback error" role="alert"><AlertCircle size={15} /><span>{localError}</span><button type="button" className="power-feedback-dismiss" aria-label="关闭错误提示" onClick={() => setLocalError('')}><X size={13} /></button></div>
      : <div className="power-notice" role="status"><CheckCircle2 size={15} />{notice}</div>)}
    {!design ? <section className="power-empty">
      <div className="power-empty-mark"><Network size={32} /></div><h3>先导入真实电源连接</h3><p>从嘉立创只读读取会保留宿主对象 ID、位号、引脚网络和源哈希；支持一键直读本机专业版 `.eprj2` / `.eprj` 工程或绑定 `.eprj3` 实时会话。未知类型不会被网络名猜测替代。</p>
      <div className="power-import-grid">
        <div>
          <label className="field">模板<select value={template} onChange={e => setTemplate(e.target.value as typeof template)}><option value="analog-power-ic">模拟电源 IC 模板</option><option value="mcu-digital-control">MCU 数字控制模板</option></select></label>
          <label className="field">当前工程绝对路径<input value={edaImportPath} onChange={e => setEdaImportPath(e.target.value)} placeholder="C:/.../project.eprj3 或 .eprj2" /></label>
          <div className="power-action-row">
            <button className="button primary small" disabled={!!busy} onClick={() => /\.eprj2?$/i.test(edaImportPath.trim()) ? importArchiveProject(edaImportPath) : importEda()}><Zap size={14} />{/\.eprj2?$/i.test(edaImportPath.trim()) ? '直读该本机工程' : '读取嘉立创全部图页'}</button>
            <button className="button subtle small" disabled={!!busy} onClick={() => fileRef.current?.click()}><Upload size={14} />选择 JSON</button>
          </div>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={onJsonFile} />
          <p className="quiet-label">JSON 与 `.eprj2` 归档直读不会冒充嘉立创实时会话写桥状态；宿主回写需 `.eprj3` 活动会话。</p>
        </div>
        <div><label className="field">显式连接 JSON<textarea rows={7} value={jsonText} onChange={e => setJsonText(e.target.value)} placeholder="粘贴 harderagent-eda-connectivity-v1；source 必须是 json_import" /></label><button className="button small" disabled={!!busy || !jsonText.trim()} onClick={importJson}><FileJson size={14} />导入显式连接</button></div>
      </div>
      <LocalEdaExplorer discovery={edaDiscovery} filter={projectFilter} onFilter={setProjectFilter} busy={!!busy} onRefresh={() => refreshLocalProjects(false)} onImportArchive={importArchiveProject} onSelectLive={(sessionId, path) => { setEdaSessionId(sessionId); if (path) { setEdaImportPath(path); void importEda(path, sessionId); } }} onFillEprj3={path => setEdaImportPath(path)} />
    </section> : <>
      <section className="power-summary-bar">
        <span className={`power-verdict ${selectedAnalysis?.result?.status ?? 'unknown'}`}>{selectedAnalysis?.result ? statLabel[selectedAnalysis.result.status] : '未分析'}</span>
        <span>D{design.revision} · {design.template === 'analog-power-ic' ? '模拟电源 IC' : 'MCU 数字控制'}</span>
        <span>{graph!.stages.length} 级 · {graph!.rails.length} 轨 · {graph!.loads.length} 负载 · {graph!.decoupling.length} 去耦</span>
        <span className="quiet-label">源哈希 {design.graph.source.sourceHash.slice(0, 10)}…</span>
        {design.graph.unknowns.length > 0 && <span className="power-warning"><AlertCircle size={13} />{design.graph.unknowns.length} 个未知项</span>}
        {dirty && <span className="power-warning"><Save size={13} />未保存编辑</span>}
        {data?.designStale && <span className="power-warning"><AlertCircle size={13} />需求修订已变化，设计需重导</span>}
        <span className="power-summary-spacer" />
        <button className="button subtle small" disabled={!!busy} onClick={() => { setReimportOpen(v => !v); if (!reimportOpen) void refreshLocalProjects(true); }}><FolderOpen size={13} />{reimportOpen ? '收起工程选择' : '切换本机工程'}</button>
        <button className="button small" disabled={!!busy} onClick={() => setJsonText(JSON.stringify(design.graph, null, 2))}>查看原始电源图 JSON</button>
      </section>
      {reimportOpen && <div className="power-reimport-drawer"><LocalEdaExplorer discovery={edaDiscovery} filter={projectFilter} onFilter={setProjectFilter} busy={!!busy} onRefresh={() => refreshLocalProjects(false)} onImportArchive={importArchiveProject} onSelectLive={(sessionId, path) => { setEdaSessionId(sessionId); if (path) { setEdaImportPath(path); void importEda(path, sessionId); } }} onFillEprj3={path => { setEdaImportPath(path); void importEda(path); }} /></div>}
      <section className="power-grid">
        <div className="power-graph-card">
          <div className="power-card-heading"><div><h3>整板电源图</h3><small>点击轨、级、负载或未知项查看详情</small></div><span className="quiet-label">交互图，非 PCB 布局</span></div>
          <PowerGraphSvg design={design} selection={selection} onSelect={setSelection} />
          <div className="power-stage-list" aria-label="变换级列表">{design.graph.stages.map(stage => <button key={stage.id} className={selection?.kind === 'stage' && selection.id === stage.id ? 'active' : ''} onClick={() => setSelection({ kind: 'stage', id: stage.id })}><GitBranch size={12} /><span>{stage.refdes}</span><small>{stage.kind}</small></button>)}</div>
          <div className="power-legend"><span><i className="legend source" />输入</span><span><i className="legend converted" />变换</span><span><i className="legend load" />负载</span><span><i className="legend unknown" />未知</span></div>
          <div className="power-unknown-strip"><div><ShieldAlert size={15} /><strong>未知项 {design.graph.unknowns.length}</strong></div>{[...design.graph.unknowns].sort((a, b) => Number(b.blocking) - Number(a.blocking)).slice(0, 8).map(unknown => <button key={unknown.id} className="power-unknown-chip" onClick={() => setSelection({ kind: 'unknown', id: unknown.id })}>{unknown.field} · {unknown.reason}</button>)}</div>
          {design.graph.parts.some(part => part.kind === 'unknown') && <div className="power-unknown-strip"><div><Cpu size={15} /><strong>未识别器件</strong></div>{design.graph.parts.filter(part => part.kind === 'unknown').slice(0, 8).map(part => <button key={part.id} className="power-unknown-chip" onClick={() => setSelection({ kind: 'part', id: part.id })}>{part.refdes} · {part.mpn ?? part.name}</button>)}</div>}
        </div>
        <aside className="power-detail-card">
          <div className="power-card-heading"><div><h3>选中节点</h3><small>编辑支持字段；保存创建新的设计副本</small></div></div>
          {!selected ? <div className="power-detail-empty"><SlidersHorizontal size={24} /><p>点击图中的元素。锁定字段必须先单独解锁，不能在同一请求中解锁并改值。</p></div> : <SelectedDetail selected={selected} onStage={updateStage} onRail={updateRail} onCap={updateCap} onLoad={updateLoad} onPart={updatePart} onSyncPart={syncPartToTopology} onOpenNode={openUnknownNode} />}
          {!selected && !graphDirty && <p className="power-save-hint">先在图中选择节点并编辑字段，才会出现保存操作；保存会创建新的设计副本。</p>}
          {(selected || graphDirty) && <button className="button primary full small" disabled={!!busy || !design} onClick={saveGraph}><Save size={14} />{graphDirty || selected ? '保存电源图副本' : ''}</button>}
        </aside>
      </section>
      <section className="power-two-col">
        <div className="power-card">
          <div className="power-card-heading"><div><h3>负载配置与场景</h3><small>动态负载不能从原理图推断；必须由用户或测量提供</small></div><div className="power-action-row"><button className="button subtle small" onClick={newProfile}><Plus size={13} />负载配置</button><button className="button subtle small" onClick={generateModes}>生成三种场景</button></div></div>
          <div className="power-profile-list">
            {design.profiles.map((profile, index) => <div className="power-profile" key={profile.id}>
              <div className="power-profile-title"><strong>{profile.name}</strong><span>{profile.kind === 'pulses' ? '有限斜率脉冲' : profile.kind}</span><button className="icon-button" aria-label="删除负载配置" onClick={() => { if (busy || blockCrossCategory('scenarios')) return; const next = structuredClone(draft!); next.profiles.splice(index, 1); next.scenarios.forEach(scenario => { scenario.bindings = scenario.bindings.filter(binding => binding.profileId !== profile.id); }); setDraft(next); markDirty(true, 'scenarios'); }}><X size={14} /></button></div>
              {profile.pulses.map((pulse, pulseIndex) => <div className="power-inline-fields" key={pulse.id}>
                <label>起点 s<input type="number" step="any" value={pulse.startS} onChange={e => setProfile(index, p => { p.pulses[pulseIndex].startS = Number(e.target.value); })} /></label>
                <label>终点 s<input type="number" step="any" value={pulse.endS} onChange={e => setProfile(index, p => { p.pulses[pulseIndex].endS = Number(e.target.value); })} /></label>
                <label>起始 A<input type="number" step="any" value={pulse.startCurrentA} onChange={e => setProfile(index, p => { p.pulses[pulseIndex].startCurrentA = Number(e.target.value); })} /></label>
                <label>结束 A<input type="number" step="any" value={pulse.endCurrentA} onChange={e => setProfile(index, p => { p.pulses[pulseIndex].endCurrentA = Number(e.target.value); })} /></label>
                <label>斜率 A/s<input type="number" step="any" value={pulse.slewAps} onChange={e => setProfile(index, p => { p.pulses[pulseIndex].slewAps = Number(e.target.value); })} /></label>
              </div>)}
            </div>)}
            {!design.profiles.length && <div className="power-detail-empty"><Gauge size={24} /><p>还没有负载配置。按负载创建工作状态、有限斜率脉冲或测量采样。</p></div>}
          </div>
          <div className="power-scenario-head"><strong>场景</strong><button className="button subtle small" onClick={newScenario}><Plus size={13} />场景</button></div>
          <div className="power-scenario-tabs">{design.scenarios.map(scenario => <button key={scenario.id} className={active?.id === scenario.id ? 'active' : ''} onClick={() => setActiveScenario(scenario.id)}>{scenario.name}<small>{scenario.mode}</small></button>)}</div>
          {active && <div className="power-scenario-form">
            <div className="power-inline-fields"><label>时长 s<input type="number" step="any" value={active.durationS} onChange={e => setActiveScenarioField(s => { s.durationS = Number(e.target.value); })} /></label><label>环境 °C<input type="number" step="any" value={active.environment.ambientC ?? ''} onChange={e => setActiveScenarioField(s => { s.environment.ambientC = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>输入 V<input type="number" step="any" value={active.environment.inputVoltageV ?? ''} onChange={e => setActiveScenarioField(s => { s.environment.inputVoltageV = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>窗口起点 s<input type="number" step="any" value={active.thresholds.measurementWindowStartS ?? ''} onChange={e => setActiveScenarioField(s => { s.thresholds.measurementWindowStartS = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>窗口终点 s<input type="number" step="any" value={active.thresholds.measurementWindowEndS ?? ''} onChange={e => setActiveScenarioField(s => { s.thresholds.measurementWindowEndS = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>带宽 Hz<input type="number" step="any" value={active.thresholds.measurementBandwidthHz ?? ''} onChange={e => setActiveScenarioField(s => { s.thresholds.measurementBandwidthHz = e.target.value === '' ? null : Number(e.target.value); })} /></label></div>
            <label className="field">测量点<input value={active.thresholds.measurementPoint} onChange={e => setActiveScenarioField(s => { s.thresholds.measurementPoint = e.target.value; })} placeholder="例如 C1 焊盘 / 负载端" /></label>
          </div>}
          <button className="button full small" disabled={!!busy} onClick={saveScenarios}><Save size={14} />保存负载与场景</button>
        </div>
        <div className="power-card">
          <div className="power-card-heading"><div><h3>全链分析</h3><small>冻结需求/设计/场景/模型版本；未知项不会被隐藏</small></div>{running ? <button className="button subtle small" disabled={!!busy} onClick={cancelAnalysis}><Square size={12} />取消</button> : <button className="button primary small" disabled={!!busy || !design || dirty || !!data?.designStale} onClick={runAnalysis}><Play size={14} />运行分析</button>}</div>
          <label className="power-check"><input type="checkbox" checked={runEngines} onChange={e => setRunEngines(e.target.checked)} />同时运行 legacy 单级开环实验（与闭环证据分开；默认不自动启动）</label>
          {closedLoopOpen ? <div className="closed-loop-editor">
            <div className="power-action-row"><label className="power-check"><input type="checkbox" checked={closedLoopEnabled} onChange={e => setClosedLoopEnabled(e.target.checked)} />使用闭环模板</label><select value={templateId} onChange={e => { const record = data?.closedLoopTemplates.find(item => item.id === e.target.value); if (record) applyTemplateRecord(record); }}><option value="">新建/选择模板</option>{data?.closedLoopTemplates.map(item => <option key={item.id} value={item.id}>{item.name} · {item.engine}/{item.mode}</option>)}</select><select value={closedLoopEngine} onChange={e => setClosedLoopEngine(e.target.value as typeof closedLoopEngine)}><option value="ngspice">ngspice</option><option value="matlab">MATLAB/Simulink</option></select><select value={closedLoopMode} onChange={e => setClosedLoopMode(e.target.value as typeof closedLoopMode)}><option value="analog">analog</option><option value="digital">digital</option></select><input value={templateName} onChange={e => setTemplateName(e.target.value)} aria-label="模板名称" /></div>
            <textarea rows={5} value={templateJson} onChange={e => { setTemplateJson(e.target.value); setClosedLoopEnabled(true); }} placeholder='{"template": {...}, "limits": {...}}' aria-label="闭环模板与阈值 JSON" />
            <div className="power-action-row"><button className="button subtle small" disabled={!!busy || !templateJson.trim()} onClick={saveClosedLoopTemplate}><Save size={13} />保存闭环模板</button>{data?.closedLoopCapabilities.map(item => <span key={`${item.engine}:${item.mode}`} className={`engine-chip ${item.status !== 'unsupported' ? 'ok' : 'missing'}`}>{item.engine}/{item.mode} · {item.status === 'supported' ? '支持' : item.status === 'supported_approximate' ? '近似支持' : '未支持'}</span>)}</div>
            {data?.closedLoopCapabilities.filter(item => item.engine === closedLoopEngine && item.mode === closedLoopMode).map(item => <p className="quiet-label" key={item.reason}>{item.reason}</p>)}
            <p className="quiet-label">引擎路径必须由部署环境显式设置 NGSPICE_PATH / MATLAB_PATH；安装检测（legacy 单级）不会让未经矩阵验证的组合变成主闭环可用。</p>
            <button type="button" className="link-button" onClick={() => setClosedLoopOpen(false)}>收起高级编辑</button>
          </div> : <div className="closed-loop-collapsed">
            <label className="power-check"><input type="checkbox" checked={closedLoopEnabled} onChange={e => setClosedLoopEnabled(e.target.checked)} />使用闭环模板</label>
            <button type="button" className="link-button" onClick={() => setClosedLoopOpen(true)}>展开模板与阈值编辑</button>
            <small>需要显式 JSON 模板与阈值；不勾选时本次分析为解析估计。</small>
            {data?.closedLoopCapabilities.map(item => <span key={`col-${item.engine}:${item.mode}`} className={`engine-chip ${item.status !== 'unsupported' ? 'ok' : 'missing'}`} title={item.reason}>{item.engine}/{item.mode} · {item.status === 'supported' ? '支持' : item.status === 'supported_approximate' ? '近似支持' : '未支持'}</span>)}
            {activeCapability && <small className="closed-loop-reason">{activeCapability.reason}</small>}
            {latestClosedLoopAnalysis && <small>最近一次该组合运行状态：{latestClosedLoopAnalysis.closedLoop?.status ?? '未提供'}（历史记录，不代表本次结果）。</small>}
          </div>}
          <div className="engine-row">{engineFields(engineReport).map(engine => { const unchecked = !engineReport.length; return <div className={`engine-chip ${engine.available ? 'ok' : unchecked ? 'neutral' : 'missing'}`} key={engine.engine}><strong>{engine.engine}</strong><span>{engine.available ? '可执行 · 实验性' : unchecked ? '待检查' : '不可用'}</span><small>{unchecked ? '按需点击检查' : engine.capability}</small></div>; })}<button className="button subtle small" disabled={!!busy} onClick={checkEngines}><Activity size={13} />检查引擎</button></div>
          {running && <div className="power-running"><LoaderCircle className="spin" size={16} />分析进行中；SSE/轮询会更新状态，取消不会把未完成标成完成。</div>}
          {selectedAnalysis?.result ? <div className="analysis-result">
            <div className={`power-verdict large ${selectedAnalysis.result.status}`}>{statLabel[selectedAnalysis.result.status]}<small>{selectedAnalysis.result.verified ? '已验证' : '解析估计 · 未验证'}</small></div>
            {selectedAnalysis.closedLoop && <div className={`closed-loop-evidence ${selectedAnalysis.closedLoop.status}`}>
              <div><strong>闭环证据 · {selectedAnalysis.closedLoop.engine}/{selectedAnalysis.closedLoop.mode}</strong><span className={`status-pill ${selectedAnalysis.closedLoop.status === 'completed' ? 'pass' : selectedAnalysis.closedLoop.status === 'unsupported' || selectedAnalysis.closedLoop.status === 'failed' ? 'fail' : 'unknown'}`}>{selectedAnalysis.closedLoop.status}</span></div>
              <p>{selectedAnalysis.closedLoop.unsupportedReason ?? selectedAnalysis.closedLoop.error ?? selectedAnalysis.closedLoop.fidelity}</p>
              <small>scope {selectedAnalysis.closedLoop.scope ?? '—'} · v{selectedAnalysis.closedLoop.version ?? '—'} · {selectedAnalysis.closedLoop.durationMs ?? '—'} ms · hash {Object.entries(selectedAnalysis.closedLoop.inputHashes).slice(0, 2).map(([key, value]) => `${key}:${String(value).slice(0, 8)}`).join(' ')}</small>
              {selectedAnalysis.closedLoop.metrics && <ClosedLoopTelemetry metrics={selectedAnalysis.closedLoop.metrics as Record<string, any>} graphRails={design.graph.rails} />}
              {selectedAnalysis.closedLoop.metrics && <details><summary>solver 指标 / 控制与拓扑</summary><pre>{JSON.stringify(selectedAnalysis.closedLoop.metrics, null, 2)}</pre><pre>{JSON.stringify(selectedAnalysis.closedLoop.raw?.control ?? selectedAnalysis.closedLoop.raw?.topology ?? {}, null, 2)}</pre></details>}
              <div className="power-action-row">{selectedAnalysis.closedLoop.artifacts.map(artifact => <a key={artifact.path} className="button subtle small" href={`/api/projects/${project.id}/power/closed-loop-artifact?analysisId=${selectedAnalysis.id}&path=${encodeURIComponent(artifact.path)}`} download>{artifact.name}</a>)}</div>
            </div>}
            <div className="domain-grid">{Object.entries(selectedAnalysis.result.domains).map(([name, domain]) => <div key={name} className={`domain-card ${domain.status}`}><strong>{name}</strong><span>{statLabel[domain.status]}</span><small>{domain.summary}</small></div>)}</div>
            <div className="rail-budget-table"><div className="table-row table-head"><span>轨</span><span>电压 V</span><span>已知电流 A</span><span>限值 A</span><span>状态</span></div>{selectedAnalysis.result.railBudgets.map(rail => <div className="table-row" key={rail.railId}><span>{rail.name}</span><span>{rail.voltageV ?? '—'}</span><span>{rail.knownCurrentA ?? '—'}</span><span>{rail.limitA ?? '—'}</span><span className={`status-pill ${rail.status}`}>{statLabel[rail.status]}</span></div>)}</div>
            <details className="power-details"><summary>节点证据与边界</summary>{selectedAnalysis.result.nodes.slice(0, 80).map(node => <div className="node-evidence" key={node.id}><span className={`status-dot ${node.status}`} /><strong>{node.refdes ?? node.id}</strong><span>{node.metric}</span><em>{node.measuredOrEstimated == null ? '—' : node.measuredOrEstimated} {node.unit ?? ''}</em><small>{node.evidence.join('；')}</small></div>)}</details>
            {selectedAnalysis.result.blockingUnknowns.length > 0 && <details className="power-details warning" open><summary>阻塞项 {selectedAnalysis.result.blockingUnknowns.length}</summary>{selectedAnalysis.result.blockingUnknowns.slice(0, 30).map((item, index) => <p key={index}>{item}</p>)}</details>}
            {selectedAnalysis.result.engineRuns.length > 0 && <div className="engine-runs">{selectedAnalysis.result.engineRuns.map(run => <div key={run.id}><strong>{run.engine}</strong><span>{run.status}</span><small>{run.error ?? run.fidelity}</small>{run.artifactNames.map(name => <a key={name} href={`/api/projects/${project.id}/power/analyses/${selectedAnalysis.id}/artifact?path=${encodeURIComponent(name)}`} download>{name.split('/').at(-1)}</a>)}</div>)}</div>}
          </div> : <div className="power-detail-empty"><GitBranch size={24} /><p>分析会按同一场景计算各轨预算、稳压器、电感、去耦、序列、环稳与热。结果永远标注解析估计，除非有适用的真实引擎/测量证据。</p></div>}
        </div>
      </section>
      <section className="power-two-col">
        <div className="power-card">
          <div className="power-card-heading"><div><h3>约束优化</h3><small>锁定值不变；显式闭环模板 baseline/candidate 同工况；最多 3 个候选</small></div><div className="power-action-row">{activeOptimization && ['queued', 'running', 'cancelling'].includes(activeOptimization.status) && <button className="button subtle small" onClick={async () => { await api(`/projects/${project.id}/power/optimizations/${activeOptimization.id}/cancel`, OptimizationRunSchema, 'POST', {}); setNotice('已请求取消闭环优化'); }}><Square size={12} />取消优化</button>}<button className="button primary small" disabled={!!busy || !latestAnalysis?.result || dirty || !!data?.designStale} onClick={optimize}><ArrowDownUp size={14} />筛选候选</button></div></div>
          {activeOptimization && <div className="optimization-status"><strong>{activeOptimization.status}</strong><span>{activeOptimization.progress ? `${activeOptimization.progress.phase} ${activeOptimization.progress.completed}/${activeOptimization.progress.total}` : ''}</span><small>{activeOptimization.error ?? activeOptimization.progress?.message ?? activeOptimization.termination.detail}</small>{activeOptimization.closedLoopBaseline && <em>baseline {activeOptimization.closedLoopBaseline.engine}/{activeOptimization.closedLoopBaseline.mode} · {activeOptimization.closedLoopBaseline.status} · {activeOptimization.closedLoopBaseline.durationMs ?? '—'} ms</em>}</div>}
          <label className="power-check"><input type="checkbox" checked={allowHostWrite} onChange={e => { setAllowHostWrite(e.target.checked); if (e.target.checked && draft) { setEdaSessionId(data?.writebackBaseline?.sessionId ?? ''); setEdaProjectPath(data?.writebackBaseline?.hostProjectPath ?? ''); setEdaPageUuids(data?.writebackBaseline?.pageUuids.join(',') ?? draft.graph.source.host.pages.map(page => page.uuid).join(',')); setEdaExpectedHash(data?.writebackBaseline?.writebackHash ?? ''); } }} />应用时允许宿主嘉立创写入（需安全桥与显式 session/path/page；会保存、重开、回读验证，不会只写副本却报成功）</label>
          {allowHostWrite && <div className="power-inline-fields"><label>EDA session<input value={edaSessionId} onChange={e => setEdaSessionId(e.target.value)} placeholder="alive CLI session UUID" /></label><label>工程路径<input value={edaProjectPath} onChange={e => setEdaProjectPath(e.target.value)} placeholder="绝对 .eprj3 路径" /></label><label>图页 UUID<input value={edaPageUuids} onChange={e => setEdaPageUuids(e.target.value)} /></label><label>设计源哈希<input value={edaExpectedHash} onChange={e => setEdaExpectedHash(e.target.value)} /></label></div>}
          <div className="power-inline-fields"><label>目标电容<select value={candidateCapId} onChange={e => setCandidateCapId(e.target.value)}><option value="">第一个显式解锁电容</option>{draft?.graph.decoupling.filter(cap => cap.unlocked && !cap.locked).map(cap => <option key={cap.id} value={cap.id}>{cap.refdes}</option>)}</select></label><label>候选动作<select value={candidateActionKind} onChange={e => setCandidateActionKind(e.target.value as 'change_value' | 'add_parallel_capacitor')}><option value="change_value">改值/换参</option><option value="add_parallel_capacitor">新增并联库电容</option></select></label><label>候选 MPN<input value={candidate.mpn} onChange={e => setCandidate({ ...candidate, mpn: e.target.value })} placeholder="必填，来自用户/数据表" /></label><label>容量 F<input type="number" step="any" value={candidate.capacitanceF || ''} onChange={e => setCandidate({ ...candidate, capacitanceF: Number(e.target.value), evidence: '用户填写的候选物料参数；需按实际数据表/测量复核' })} /></label><label>ESR Ω<input type="number" step="any" value={candidate.esrOhm || ''} onChange={e => setCandidate({ ...candidate, esrOhm: Number(e.target.value) })} /></label><label>ESL H<input type="number" step="any" value={candidate.eslH || ''} onChange={e => setCandidate({ ...candidate, eslH: Number(e.target.value) })} /></label><label>耐压 V<input type="number" step="any" value={candidate.ratedVoltageV || ''} onChange={e => setCandidate({ ...candidate, ratedVoltageV: Number(e.target.value) })} /></label><label>容差 %<input type="number" step="any" value={candidate.tolerancePct || ''} onChange={e => setCandidate({ ...candidate, tolerancePct: Number(e.target.value) })} /></label><label>温度降额 %<input type="number" step="any" value={candidate.tempDeratingPct || ''} onChange={e => setCandidate({ ...candidate, tempDeratingPct: Number(e.target.value) })} /></label><label>偏压降额 %<input type="number" step="any" value={candidate.biasDeratingPct || ''} onChange={e => setCandidate({ ...candidate, biasDeratingPct: Number(e.target.value) })} /></label></div>
          {candidateActionKind === 'add_parallel_capacitor' && <div className="power-inline-fields"><label>库 UUID<input value={parallelSpec.libraryUuid} onChange={e => setParallelSpec({ ...parallelSpec, libraryUuid: e.target.value })} placeholder="LCEDA libraryUuid" /></label><label>器件 UUID<input value={parallelSpec.deviceUuid} onChange={e => setParallelSpec({ ...parallelSpec, deviceUuid: e.target.value })} placeholder="LCEDA deviceUuid" /></label><label>器件名称<input value={parallelSpec.name} onChange={e => setParallelSpec({ ...parallelSpec, name: e.target.value })} placeholder="如 22UF/25V/0603" /></label><label>封装标识<input value={parallelSpec.supplierFootprint} onChange={e => setParallelSpec({ ...parallelSpec, supplierFootprint: e.target.value })} placeholder="如 C0603" /></label><label>新位号<input value={parallelSpec.refdes} onChange={e => setParallelSpec({ ...parallelSpec, refdes: e.target.value })} placeholder="留空自动分配" /></label><label>立创编号<input value={parallelSpec.supplierPart} onChange={e => setParallelSpec({ ...parallelSpec, supplierPart: e.target.value })} placeholder="可选 Cxxxxx" /></label></div>}
          <label className="field">候选制造条件<input value={candidate.conditions} onChange={e => setCandidate({ ...candidate, conditions: e.target.value })} placeholder="例如数据表测试温度/偏压/容差条件" /></label>
          <label className="power-check"><input type="checkbox" checked={requireStable} onChange={e => setRequireStable(e.target.checked)} />要求环路稳定性证据后才允许应用（没有适用频响时候选标为未验证）</label>
          <p className="quiet-label">默认候选为空，不预填真实型号或数值。应用前必须提供完整 MPN/容量/ESR/ESL/耐压/降额条件；纯数值扫描不能应用。</p>
          <div className="proposal-list">{[...proposals].sort((a, b) => a.rank - b.rank).map(proposal => <article className={`proposal ${proposal.status}`} key={proposal.id}><div className="proposal-title"><strong>#{proposal.rank} {proposal.name}</strong><span className={`status-pill ${proposal.status === 'applicable' ? 'pass' : proposal.status === 'rejected' ? 'fail' : 'unknown'}`}>{proposalLabel[proposal.status]}</span></div><p>{proposal.summary}</p><div className="proposal-metrics"><span>跌落 {proposal.improvement.worstDroopBeforeV ?? '—'} → {proposal.improvement.worstDroopAfterV ?? '—'} V</span><span>上游 {proposal.improvement.upstreamCurrentBeforeA ?? '—'} → {proposal.improvement.upstreamCurrentAfterA ?? '—'} A</span><span>修改 {proposal.improvement.changeCount}</span></div>{proposal.hardLimitViolations.length > 0 && <div className="power-warning">{proposal.hardLimitViolations.join('；')}</div>}{allowHostWrite && <div className="power-action-row"><button className="button subtle small" disabled={!!busy} onClick={() => previewHost(proposal.id)}><ShieldAlert size={13} />预览宿主差异</button>{edaPreview?.proposalId === proposal.id && <span className={`status-pill ${edaPreview.status === 'ready' ? 'pass' : 'fail'}`}>{edaPreview.status}</span>}</div>}{edaPreview?.proposalId === proposal.id && <div className="closed-loop-comparison"><strong>宿主 preview {edaPreview.previewId.slice(0, 12)}…</strong>{edaPreview.actions.map(action => <small key={action.actionId}>{action.kind} · {action.changes.map(change => `${change.field}: ${String(change.before)} → ${String(change.after)}`).join('；')}</small>)}</div>}{proposal.closedLoopComparison && <div className={`closed-loop-comparison ${proposal.closedLoopComparison.averagedTransientPass ? 'pass' : 'unknown'}`}><strong>闭环比较 {proposal.closedLoopComparison.baselineStatus} → {proposal.closedLoopComparison.candidateStatus}</strong><span>{proposal.closedLoopComparison.averagedTransientPass ? 'averaged transient 通过（非整板）' : '未通过/覆盖不足'}</span><small>绝对差值 {Object.entries(proposal.closedLoopComparison.absolute).slice(0, 6).map(([key, value]) => `${key}: ${value}`).join('；')}</small>{proposal.missingCoverage.length > 0 && <small>缺覆盖：{proposal.missingCoverage.join('；')}</small>}{proposal.closedLoopBaseline?.artifacts.map(a => <a key={a.path} href={`/api/projects/${project.id}/power/optimizations/${data?.optimizationRuns.find(run => run.proposals.some(item => item.id === proposal.id))?.id ?? ''}/artifact?path=${encodeURIComponent(a.path)}`} download>{a.name}</a>)}{proposal.closedLoopCandidate?.artifacts.map(a => <a key={`c-${a.path}`} href={`/api/projects/${project.id}/power/optimizations/${data?.optimizationRuns.find(run => run.proposals.some(item => item.id === proposal.id))?.id ?? ''}/artifact?path=${encodeURIComponent(a.path)}`} download>候选 {a.name}</a>)}</div>}{proposal.status === 'applicable' && <button className="button small" disabled={!!busy} onClick={() => applyProposal(proposal.id)}>应用到设计副本并复验</button>}{proposal.status === 'unverified' && <p className="power-warning">未验证候选：在要求稳定性证据的策略下不能应用。</p>}</article>)}</div>
          {data?.changes.some(change => change.status === 'applied') && <button className="button subtle full small" disabled={!!busy} onClick={undo}><RotateCcw size={13} />撤回最近一次本应用变更</button>}
        </div>
        <div className="power-card">
          <div className="power-card-heading"><div><h3>测量导入</h3><small>只接受 CSV；记录测试点、探头、带宽、负载、环境和时间对齐</small></div><Upload size={18} /></div>
          <input type="file" accept=".csv,text/csv" onChange={onCsvFile} />
          <div className="power-inline-fields"><label>测试点<input value={measurementConditions.testPoint} onChange={e => setMeasurementConditions({ ...measurementConditions, testPoint: e.target.value })} /></label><label>探头<input value={measurementConditions.probe} onChange={e => setMeasurementConditions({ ...measurementConditions, probe: e.target.value })} /></label><label>带宽 Hz<input type="number" step="any" value={measurementConditions.bandwidthHz ?? ''} onChange={e => setMeasurementConditions({ ...measurementConditions, bandwidthHz: e.target.value === '' ? null : Number(e.target.value) })} /></label><label>环境 °C<input type="number" step="any" value={measurementConditions.ambientC ?? ''} onChange={e => setMeasurementConditions({ ...measurementConditions, ambientC: e.target.value === '' ? null : Number(e.target.value) })} /></label><label>输入电压 V<input type="number" step="any" value={measurementConditions.inputVoltageV ?? ''} onChange={e => setMeasurementConditions({ ...measurementConditions, inputVoltageV: e.target.value === '' ? null : Number(e.target.value) })} /></label><label>负载<input value={measurementConditions.loadDescription} onChange={e => setMeasurementConditions({ ...measurementConditions, loadDescription: e.target.value })} /></label><label>环境<input value={measurementConditions.environment} onChange={e => setMeasurementConditions({ ...measurementConditions, environment: e.target.value })} /></label></div>
          <p className="quiet-label">CSV 列名携带单位，例如 time_ms、vout_mV、iout_A；缺失单元格不会当作 0。条件不匹配只能并排查看。</p>
          <button className="button full small" disabled={!!busy || !csvText.trim()} onClick={() => withBusy('measurement', importMeasurement)}><Upload size={14} />导入测量并比较</button>
          <div className="measurement-list">{data?.measurements.slice(0, 6).map(record => <div key={record.id} className={`measurement ${record.comparison.match}`}><strong>{record.conditions.testPoint}</strong><span>{record.rows} 行 · {record.comparison.match === 'matched' ? '条件匹配' : record.comparison.match === 'mismatch' ? '条件不匹配' : '无基线'}</span><small>{record.comparison.reasons.join('；')}</small>{record.comparison.zeroBaseline && <em>零基线：相对差值未定义</em>}{record.comparison.match === 'matched' && <em>绝对值 {Object.entries(record.comparison.absolute).slice(0, 3).map(([key, value]) => `${key}: ${value} ${record.comparison.absoluteUnits[key] ?? ''}`).join('；')}{record.comparison.relative && ` · 相对 ${Object.entries(record.comparison.relative).slice(0, 2).map(([key, value]) => `${key}: ${value}%`).join('；')}`}</em>}</div>)}</div>
        </div>
      </section>
    </>}
  </div>;
}

function SelectedDetail({ selected, onStage, onRail, onCap, onLoad, onPart, onSyncPart, onOpenNode }: {
  selected: { kind: string; item: any };
  onStage: (patch: (stage: PowerDesign['graph']['stages'][number]) => void) => void;
  onRail: (patch: (rail: PowerDesign['graph']['rails'][number]) => void) => void;
  onCap: (patch: (cap: PowerDesign['graph']['decoupling'][number]) => void) => void;
  onLoad: (patch: (load: PowerDesign['graph']['loads'][number]) => void) => void;
  onPart: (patch: (part: PowerDesign['graph']['parts'][number]) => void) => void;
  onSyncPart: () => void;
  onOpenNode: (id: string) => void;
}) {
  const item = selected.item;
  if (!item) return <div className="power-detail-empty"><AlertCircle size={22} /><p>节点不存在，可能已被编辑。</p></div>;
  if (selected.kind === 'part') return <div className="power-form"><h4>{item.refdes} · 器件类型与引脚角色</h4><div className="power-inline-fields"><label>类型<select value={item.kind} onChange={e => { const kind = e.target.value; onPart(part => { part.kind = kind as typeof part.kind; part.kindSource = kind === 'unknown' ? 'unresolved' : 'user_edit'; }); }}><option value="unknown">未知（未解决）</option>{(['external_source', 'buck', 'ldo', 'load_switch', 'inductor', 'capacitor', 'resistor', 'load', 'connector', 'test_point', 'other'] as const).map(kind => <option key={kind} value={kind}>{kind}</option>)}</select></label><label>MPN<input value={item.mpn ?? ''} onChange={e => onPart(part => { part.mpn = e.target.value || null; })} /></label></div>{item.pins.map((pin: PowerDesign['graph']['parts'][number]['pins'][number], index: number) => <div className="power-inline-fields" key={pin.number}><label>引脚 {pin.number} / {pin.name}<input value={pin.net ?? ''} readOnly /></label><label>角色<select value={pin.role} onChange={e => { const role = e.target.value; onPart(part => { part.pins[index].role = role as typeof pin.role; part.pins[index].roleSource = 'user_edit'; part.pins[index].evidence = '用户确认的器件类型与引脚角色'; }); }}><option value="unknown">未知</option>{['vin', 'vout', 'en', 'pgood', 'fb', 'sw', 'gnd', 'input', 'output', 'passive'].map(role => <option key={role} value={role}>{role}</option>)}</select></label></div>)}<button type="button" className="button subtle small" onClick={onSyncPart}><GitBranch size={13} />同步该器件到电源拓扑</button><p className="quiet-label">只改角色解析，不改真实网络。确认类型与引脚后可同步拓扑节点，再保存设计副本并重新分析。</p></div>;
  if (selected.kind === 'stage') return <div className="power-form"><h4>{item.refdes} · {item.kind}</h4><div className="power-inline-fields"><label>Vout V<input type="number" step="any" value={item.model.voutTypicalV ?? ''} onChange={e => onStage(stage => { stage.model.voutTypicalV = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>Iout max A<input type="number" step="any" value={item.model.ioutMaxA ?? ''} onChange={e => onStage(stage => { stage.model.ioutMaxA = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>效率<input type="number" step="any" value={item.model.efficiency ?? ''} onChange={e => onStage(stage => { stage.model.efficiency = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>静态电流 A<input type="number" step="any" value={item.model.quiescentCurrentA ?? ''} onChange={e => onStage(stage => { stage.model.quiescentCurrentA = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>空闲损耗 W<input type="number" step="any" value={item.model.idleLossW ?? ''} onChange={e => onStage(stage => { stage.model.idleLossW = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>响应 s<input type="number" step="any" value={item.model.controllerResponseTimeS ?? ''} onChange={e => onStage(stage => { stage.model.controllerResponseTimeS = e.target.value === '' ? null : Number(e.target.value); stage.model.controllerResponseSource = e.target.value === '' ? 'unknown' : 'user'; })} /></label></div><div className="power-inline-fields"><label>droop 限值 V<input type="number" step="any" value={item.constraints.droopMaxV ?? ''} onChange={e => onStage(stage => { stage.constraints.droopMaxV = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>max inrush A<input type="number" step="any" value={item.constraints.maxInrushA ?? ''} onChange={e => onStage(stage => { stage.constraints.maxInrushA = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>PM 限值 °<input type="number" step="any" value={item.constraints.minPhaseMarginDeg ?? ''} onChange={e => onStage(stage => { stage.constraints.minPhaseMarginDeg = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>GM 限值 dB<input type="number" step="any" value={item.constraints.minGainMarginDb ?? ''} onChange={e => onStage(stage => { stage.constraints.minGainMarginDb = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>Tj 限值 °C<input type="number" step="any" value={item.constraints.maxJunctionC ?? ''} onChange={e => onStage(stage => { stage.constraints.maxJunctionC = e.target.value === '' ? null : Number(e.target.value); })} /></label></div><label className="field">未知字段<input value={item.unknownFields.join(', ')} readOnly /></label><p className="quiet-label">环路频响只能通过导入的适用数据进入；不支持在界面里由负载阶跃推一个数字。</p><button className="button subtle small" onClick={() => onStage(stage => { stage.locked = !stage.locked; })}>{item.locked ? '解除阶段锁定' : '锁定阶段目标与拓扑'}</button></div>;
  if (selected.kind === 'rail') return <div className="power-form"><h4>{item.name} · {item.kind}</h4><div className="power-inline-fields"><label>典型 V<input type="number" step="any" value={item.voltageTypicalV ?? ''} onChange={e => onRail(rail => { rail.voltageTypicalV = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>最小 V<input type="number" step="any" value={item.voltageMinV ?? ''} onChange={e => onRail(rail => { rail.voltageMinV = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>最大 V<input type="number" step="any" value={item.voltageMaxV ?? ''} onChange={e => onRail(rail => { rail.voltageMaxV = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>限流 A<input type="number" step="any" value={item.currentMaxA ?? ''} onChange={e => onRail(rail => { rail.currentMaxA = e.target.value === '' ? null : Number(e.target.value); })} /></label></div><p className="quiet-label">网络 {item.net}；来源 {item.provenance}</p><button className="button subtle small" onClick={() => onRail(rail => { rail.locked = !rail.locked; })}>{item.locked ? '解除轨锁定' : '锁定标称电压'}</button></div>;
  if (selected.kind === 'cap') return <div className="power-form"><h4>{item.refdes} · 去耦</h4><div className="power-inline-fields"><label>容量 F<input type="number" step="any" value={item.nominalF} onChange={e => onCap(cap => { cap.nominalF = Number(e.target.value); })} /></label><label>ESR Ω<input type="number" step="any" value={item.esrOhm ?? ''} onChange={e => onCap(cap => { cap.esrOhm = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>ESL H<input type="number" step="any" value={item.eslH ?? ''} onChange={e => onCap(cap => { cap.eslH = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>容差 %<input type="number" step="any" value={item.tolerancePct ?? ''} onChange={e => onCap(cap => { cap.tolerancePct = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>温度降额 %<input type="number" step="any" value={item.tempDeratingPct ?? ''} onChange={e => onCap(cap => { cap.tempDeratingPct = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>偏压降额 %<input type="number" step="any" value={item.biasDeratingPct ?? ''} onChange={e => onCap(cap => { cap.biasDeratingPct = e.target.value === '' ? null : Number(e.target.value); })} /></label><label>耐压 V<input type="number" step="any" value={item.ratedVoltageV ?? ''} onChange={e => onCap(cap => { cap.ratedVoltageV = e.target.value === '' ? null : Number(e.target.value); })} /></label></div><div className="power-action-row"><button className="button subtle small" onClick={() => onCap(cap => { cap.locked = !cap.locked; if (cap.locked) cap.unlocked = false; })}>{item.locked ? '解除锁定' : '锁定物料参数'}</button><button className="button subtle small" onClick={() => onCap(cap => { cap.unlocked = !cap.unlocked; if (cap.unlocked) cap.locked = false; })}>{item.unlocked ? '关闭调优' : '开放候选调优'}</button></div><p className="quiet-label">候选调优只接受实物 MPN/ESR/ESL/耐压/降额数据；修改后旧环路频响失效。</p></div>;
  if (selected.kind === 'load') return <div className="power-form"><h4>{item.name} · 负载</h4><div className="power-inline-fields"><label>电流 A<input type="number" step="any" value={item.currentA ?? ''} onChange={e => onLoad(load => { load.currentA = e.target.value === '' ? null : Number(e.target.value); load.unknownReason = e.target.value === '' ? load.unknownReason : null; })} /></label><label>功率 W<input type="number" step="any" value={item.powerW ?? ''} onChange={e => onLoad(load => { load.powerW = e.target.value === '' ? null : Number(e.target.value); load.unknownReason = e.target.value === '' ? load.unknownReason : null; })} /></label></div><label className="field">未知原因<input value={item.unknownReason ?? ''} onChange={e => onLoad(load => { load.unknownReason = e.target.value || null; })} /></label><button className="button subtle small" onClick={() => onLoad(load => { load.locked = !load.locked; })}>{item.locked ? '解除负载锁定' : '锁定负载'}</button></div>;
  return <div className="power-form"><h4>未知项</h4><p>{item.reason}</p><p className="quiet-label">字段 {item.field} · 节点 {item.nodeId} · {item.blocking ? '阻塞验证' : '保留为不完整信息'}</p><p className="quiet-label">未知行不能单独删除来解除阻塞；必须修正关联器件的类型/引脚或对应模型事实。保存时服务端会重新核对源派生未知项。</p><button className="button subtle small" onClick={() => onOpenNode(item.nodeId)}><SlidersHorizontal size={13} />打开关联节点修正事实</button></div>;
}

function LocalEdaExplorer({ discovery, filter, onFilter, busy, onRefresh, onImportArchive, onSelectLive, onFillEprj3 }: {
  discovery: LocalEdaDiscovery | null;
  filter: string;
  onFilter: (v: string) => void;
  busy: boolean;
  onRefresh: () => void;
  onImportArchive: (path: string) => void;
  onSelectLive: (sessionId: string, path: string | null) => void;
  onFillEprj3: (path: string) => void;
}) {
  if (!discovery) return null;
  const aliveSessions = discovery.sessions.filter(s => s.status === 'alive');
  const q = filter.trim().toLowerCase();
  const filtered = discovery.projects.filter(p => !q || p.name.toLowerCase().includes(q) || p.format.includes(q)).slice(0, 12);
  if (!aliveSessions.length && !discovery.projects.length) return null;
  return <div className="local-eda-panel">
    <div className="local-eda-header">
      <div><strong><FolderOpen size={14} />本机嘉立创专业版工程与活动会话联调</strong><small>自动扫描 Documents/LCEDA-Pro/projects 与运行态会话；只读提取不改动原工程文件</small></div>
      <div className="power-action-row">
        <div className="local-eda-search"><Search size={12} /><input value={filter} onChange={e => onFilter(e.target.value)} placeholder="筛选工程名 (如 foc / 280049 / 电赛)…" aria-label="筛选本机工程" /></div>
        <button type="button" className="button subtle small" disabled={busy} onClick={onRefresh}><RefreshCw size={12} />刷新列表</button>
      </div>
    </div>
    {aliveSessions.length > 0 && <div className="local-eda-sessions">
      {aliveSessions.map(sess => <div className="local-session-chip" key={sess.sessionId}>
        <span className={`session-dot ${sess.path ? 'ready' : 'idle'}`} />
        <strong>会话 {sess.sessionId.slice(0, 8)}</strong>
        <span>{sess.origin === 'user' ? '桌面窗口' : 'CLI 会话'} · {sess.title || (sess.path ? sess.path.split(/[\\/]/).pop() : '未打开具体工程')}</span>
        {sess.path && <button type="button" className="button primary small" disabled={busy} onClick={() => onSelectLive(sess.sessionId, sess.path ?? null)}>实时读取</button>}
      </div>)}
    </div>}
    {filtered.length > 0 && <div className="local-eda-list">
      {filtered.map(item => <div className="local-eda-item" key={item.path}>
        <span className={`format-badge ${item.format}`}>{item.format.toUpperCase()}</span>
        <div className="local-eda-meta">
          <strong title={item.path}>{item.name}</strong>
          <small>{(item.sizeBytes / 1024).toFixed(0)} KB · {item.updatedAt.slice(0, 10)}</small>
        </div>
        {item.format === 'eprj3'
          ? <button type="button" className="button subtle small" disabled={busy} onClick={() => onFillEprj3(item.path)}>填入宿主路径</button>
          : <button type="button" className="button primary small" disabled={busy} onClick={() => onImportArchive(item.path)}>直读导入</button>}
      </div>)}
    </div>}
  </div>;
}

function ClosedLoopTelemetry({ metrics, graphRails }: { metrics: Record<string, any>; graphRails: PowerDesign['graph']['rails'] }) {
  const rails = Array.isArray(metrics.rails) ? metrics.rails : [];
  const src = metrics.source as Record<string, any> | undefined;
  if (!rails.length && !src) return null;
  const railNameMap = new Map(graphRails.map(r => [r.id, r.name]));
  return <div className="closed-loop-telemetry">
    {src && <div className="telemetry-source-strip">
      <span>启动浪涌峰值 <strong>{typeof src.startupPeakCurrentA === 'number' ? `${src.startupPeakCurrentA.toFixed(3)} A` : '—'}</strong></span>
      <span>全过程峰值电流 <strong>{typeof src.peakCurrentA === 'number' ? `${src.peakCurrentA.toFixed(3)} A` : '—'}</strong></span>
      <span>源端最低电压 <strong>{typeof src.minV === 'number' ? `${src.minV.toFixed(3)} V` : '—'}</strong></span>
    </div>}
    {rails.map((r: any) => {
      const nom = Number(r.nominalV ?? 0);
      const minV = Number(r.minV ?? nom);
      const maxV = Number(r.maxV ?? nom);
      const droopMv = Math.max(0, nom - minV) * 1000;
      const overMv = Math.max(0, maxV - nom) * 1000;
      const residualMv = Number(r.steadyAveragedResidualPpV ?? 0) * 1000;
      const pct = nom > 0 ? Math.min(100, Math.max(8, (1 - (droopMv / 1000) / Math.max(nom * 0.12, 0.05)) * 100)) : 85;
      const label = railNameMap.get(r.railId) ?? r.name ?? r.railId;
      return <div className="telemetry-rail-row" key={r.railId ?? r.name}>
        <div className="telemetry-rail-head">
          <strong>{label}</strong>
          <span>标称 {nom.toFixed(2)}V · 最低 {minV.toFixed(3)}V (-{droopMv.toFixed(1)}mV) · 过冲 +{overMv.toFixed(1)}mV · 残差 {residualMv.toFixed(2)}mV</span>
        </div>
        <div className="telemetry-bar-track"><div className="telemetry-bar-fill" style={{ width: `${pct}%` }} /></div>
      </div>;
    })}
  </div>;
}

function PowerGraphSvg({ design, selection, onSelect }: { design: PowerDesign; selection: Selection; onSelect: (value: Selection) => void }) {
  const { rails, stages, loads, decoupling, unknowns } = design.graph;
  const activeStageRails = new Set<string>();
  for (const s of stages) {
    if (s.inputRailId) activeStageRails.add(s.inputRailId);
    if (s.outputRailId) activeStageRails.add(s.outputRailId);
  }
  for (const l of loads) activeStageRails.add(l.railId);
  for (const c of decoupling) activeStageRails.add(c.railId);

  const primaryRails = rails.filter(r => ['source', 'converted', 'load'].includes(r.kind) || activeStageRails.has(r.id));
  const auxUnknownRails = rails.filter(r => !['ground', 'switch_node', 'feedback'].includes(r.kind) && !primaryRails.includes(r));
  const shownAux = auxUnknownRails.slice(0, 4);
  const hiddenAuxCount = Math.max(0, auxUnknownRails.length - shownAux.length);
  const lanes = [...primaryRails, ...shownAux];

  // Compute topological column depth (left-to-right stage flow)
  const depth = new Map<string, number>();
  for (const r of primaryRails) {
    if (r.kind === 'source' || (!stages.some(s => s.outputRailId === r.id) && stages.some(s => s.inputRailId === r.id))) {
      depth.set(r.id, 0);
    }
  }
  if (depth.size === 0 && primaryRails[0]) depth.set(primaryRails[0].id, 0);
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 12) {
    changed = false;
    for (const s of stages) {
      if (!s.inputRailId || !s.outputRailId) continue;
      const dIn = depth.get(s.inputRailId);
      if (dIn != null) {
        const nextD = Math.min(4, dIn + 1);
        if ((depth.get(s.outputRailId) ?? -1) < nextD) {
          depth.set(s.outputRailId, nextD);
          changed = true;
        }
      }
    }
  }
  const maxStageCol = Math.max(0, ...depth.values());
  for (const r of primaryRails) {
    if (!depth.has(r.id)) depth.set(r.id, r.kind === 'load' ? Math.max(1, maxStageCol) : Math.min(1, maxStageCol + 1));
  }
  for (const r of shownAux) depth.set(r.id, Math.max(1, maxStageCol));

  const columns = new Map<number, typeof lanes>();
  for (const r of lanes) {
    const c = depth.get(r.id) ?? 0;
    if (!columns.has(c)) columns.set(c, []);
    columns.get(c)!.push(r);
  }
  const sortedCols = [...columns.keys()].sort((a, b) => a - b);
  const position = new Map<string, { x: number; y: number }>();
  let maxRows = 1;
  sortedCols.forEach((colKey, colIdx) => {
    const list = columns.get(colKey)!;
    maxRows = Math.max(maxRows, list.length);
    list.forEach((rail, rowIdx) => {
      position.set(rail.id, { x: 24 + colIdx * 242, y: 46 + rowIdx * 74 });
    });
  });

  const shownUnknowns = [...unknowns].sort((a, b) => Number(b.blocking) - Number(a.blocking)).slice(0, 5);
  const treeBottom = 46 + maxRows * 74;
  const diagRowY = shownUnknowns.length ? treeBottom + 26 : treeBottom;
  const totalWidth = Math.max(820, sortedCols.length * 242 + 20, shownUnknowns.length * 164 + 36);
  const totalHeight = Math.max(230, (shownUnknowns.length ? diagRowY + 56 : treeBottom + 18) + (hiddenAuxCount > 0 ? 22 : 0));

  return <div className="power-graph-wrap"><svg viewBox={`0 0 ${totalWidth} ${totalHeight}`} role="img" aria-label="整板电源图">
    <defs>
      <marker id="power-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="var(--svg-edge)" /></marker>
    </defs>
    {sortedCols.map((colKey, colIdx) => <text key={`hdr-${colKey}`} x={28 + colIdx * 242} y={24} fontSize="9" fill="var(--svg-muted)" letterSpacing="0.8">{colIdx === 0 ? 'INPUT / SOURCE BUS' : `STAGE LEVEL ${colIdx}`}</text>)}
    {stages.filter(stage => stage.inputRailId && stage.outputRailId).map(stage => {
      const a = position.get(stage.inputRailId!), b = position.get(stage.outputRailId!);
      if (!a || !b) return null;
      const x1 = a.x + 162, y1 = a.y + 24, x2 = b.x, y2 = b.y + 24, mid = (x1 + x2) / 2;
      const label = `${stage.refdes} · ${stage.kind}`;
      const pillW = Math.max(58, label.length * 5.6 + 12);
      const pillY = (y1 + y2) / 2 - 20;
      return <g key={stage.id}>
        <path d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`} fill="none" stroke="var(--svg-edge)" strokeOpacity="0.16" strokeWidth="5" />
        <path d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`} fill="none" stroke="var(--svg-edge)" strokeOpacity="0.82" strokeWidth="1.75" markerEnd="url(#power-arrow)" />
        <rect x={mid - pillW / 2} y={pillY} width={pillW} height="17" rx="8.5" fill="var(--svg-pill-bg)" stroke="var(--svg-pill-border)" strokeWidth="1" />
        <text x={mid} y={pillY + 11.5} textAnchor="middle" fontSize="9.5" fill="var(--svg-pill-text)" fontWeight="600">{label}</text>
      </g>;
    })}
    {lanes.map(rail => {
      const p = position.get(rail.id)!;
      const railLoads = loads.filter(load => load.railId === rail.id);
      const railCaps = decoupling.filter(cap => cap.railId === rail.id);
      const accent = rail.kind === 'source' ? '#0d9488' : rail.kind === 'converted' ? 'var(--svg-edge)' : rail.kind === 'load' ? '#7c3aed' : '#d97706';
      return <g key={rail.id} className={`power-node ${rail.kind}`} transform={`translate(${p.x} ${p.y})`} role="button" tabIndex={0} aria-label={`电源轨 ${rail.name}`} onClick={() => onSelect({ kind: 'rail', id: rail.id })} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect({ kind: 'rail', id: rail.id }); } }}>
        <rect width="162" height="48" rx="8" className={selection?.kind === 'rail' && selection.id === rail.id ? 'selected' : ''} />
        <line x1="3" y1="8" x2="3" y2="40" stroke={accent} strokeWidth="3" strokeLinecap="round" />
        <text x="11" y="19" fontSize="11" fontWeight="600">{rail.name.slice(0, 18)}</text>
        <text x="11" y="35" fontSize="9.5">{rail.voltageTypicalV == null ? '电压待确认' : `${rail.voltageTypicalV} V`}{rail.currentMaxA ? ` · 限 ${rail.currentMaxA}A` : ''}</text>
        {railCaps.length > 0 && <text x="154" y="18" textAnchor="end" fontSize="8.5" fill="var(--svg-sub)">C×{railCaps.length}</text>}
        {railLoads.length > 0 && <text x="154" y="35" textAnchor="end" fontSize="8.5" fill="var(--emerald-text)">负载×{railLoads.length}</text>}
      </g>;
    })}
    {shownUnknowns.length > 0 && <g>
      <line x1="24" y1={diagRowY - 12} x2={totalWidth - 24} y2={diagRowY - 12} stroke="var(--svg-divider)" strokeDasharray="4 4" />
      <text x="24" y={diagRowY - 17} fontSize="8.5" fill="var(--amber-text)" letterSpacing="0.7">UNRESOLVED DIAGNOSTICS (TOP {shownUnknowns.length})</text>
      {shownUnknowns.map((unknown, index) => <g key={unknown.id} className="power-node unknown" transform={`translate(${24 + index * 160} ${diagRowY})`} role="button" tabIndex={0} aria-label={`未知项 ${unknown.field}：${unknown.reason}`} onClick={() => onSelect({ kind: 'unknown', id: unknown.id })} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect({ kind: 'unknown', id: unknown.id }); } }}>
        <rect width="152" height="42" rx="7" className={selection?.kind === 'unknown' && selection.id === unknown.id ? 'selected' : ''} />
        <text x="9" y="17" fontSize="9.5" fontWeight="600">未知 · {unknown.field}</text>
        <text x="9" y="32" fontSize="8.5">{unknown.reason.slice(0, 19)}</text>
      </g>)}
    </g>}
    {hiddenAuxCount > 0 && <text x="24" y={totalHeight - 8} fontSize="9" fill="var(--svg-muted)">+ 已自动折叠 {hiddenAuxCount} 条非供电信号网络（GPIO / ADC / 局部连线），不计入直流主供电树</text>}
  </svg></div>;
}
