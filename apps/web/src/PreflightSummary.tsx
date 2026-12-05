import { useEffect, useState } from 'react';
import { DrawingPreflightReportSchema } from '@harderagent/contracts';
import { z } from 'zod';
import { api } from './api';

export function PreflightSummary({ projectId, revision, updatedAt }: { projectId: string; revision: number; updatedAt?: string }) {
  const [report, setReport] = useState<z.infer<typeof DrawingPreflightReportSchema> | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true; setReport(null); setError('');
    api(`/projects/${projectId}/drawing-preflight`, DrawingPreflightReportSchema).then(r => { if (active) setReport(r); }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [projectId, revision, updatedAt]);
  if (error) return <p className="research-warning">前置检查暂不可用：{error}</p>;
  if (!report) return null;
  const gaps = report.checks.filter(c => c.status !== 'passed' && c.status !== 'not_applicable');
  return <div className="preflight-summary"><div className="preflight-states" aria-label="设计确认状态"><span>需求：{report.requirementsConfirmed ? '已确认' : '待确认'}</span><span>选型：{report.selectionConfirmed ? '已确认' : '待确认'}</span><strong>{report.drawingReady ? '绘图条件满足' : '暂不能生成原理图'}</strong></div>
    {!!gaps.length && <details><summary>还需处理 {gaps.length} 项</summary>{gaps.map(c => <div key={c.id}><p>{c.reason}</p>{c.nextStep && <small>{c.nextStep}</small>}</div>)}</details>}
  </div>;
}
