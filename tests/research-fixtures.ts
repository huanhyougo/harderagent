import { randomUUID } from 'node:crypto';
import { CandidateSchema, type ResearchPlan, type Candidate } from '@harderagent/contracts';
import type { PartsProvider } from '@harderagent/eda-adapter';
export const samplePlan: ResearchPlan = {
  summary: '测试替身：MCU、温度采集、辅助供电与接口模块的比较方案。所有型号仅用于流程验收。',
  modules: [
    { key: 'mcu', title: '主控最小系统', objective: '研究用户指定主控与比较候选，保留指定型号和 SWD。', queries: ['STM32G474RET6', 'STM32G474RBT6'], lockedMpns: ['STM32G474RET6'], dependencies: ['power'] },
    { key: 'sensor', title: '温度采集', objective: '研究 I²C 温度传感器候选，温度范围仍待用户确认。', queries: ['TMP117', 'TMP112'], lockedMpns: [], dependencies: ['power'] },
    { key: 'power', title: '辅助供电', objective: '研究低压供电候选，负载预算与输入范围待确认。', queries: ['TPS7A2033', 'AP2112K'], lockedMpns: [], dependencies: [] },
    { key: 'uart', title: '串口接口', objective: '研究接口器件与逻辑电平，保留用户接口约束。', queries: ['CH340C', 'CP2102N'], lockedMpns: [], dependencies: ['mcu'] },
    { key: 'connector', title: '连接器', objective: '比较连接器与实际封装关联。', queries: ['TEST-CONNECTOR-A', 'TEST-CONNECTOR-B'], lockedMpns: [], dependencies: [] },
  ],
  interfaces: [
    { from: 'power', to: 'mcu', label: '主控供电', voltage: 3.3, source: 'proposed', type: 'power' },
    { from: 'power', to: 'sensor', label: '传感器供电', voltage: 3.3, source: 'proposed', type: 'power' },
    { from: 'mcu', to: 'sensor', label: 'I²C', voltage: 3.3, source: 'proposed', type: 'digital', direction: 'bidirectional' },
    { from: 'mcu', to: 'uart', label: 'UART', voltage: 3.3, source: 'proposed', type: 'digital' },
  ],
  questions: [
    { question: '辅助供电模块输入是多少？', recommendation: '测试夹具建议 5 V。', basis: '测试用输入范围为 2–5.5 V，非真实器件证据。', validation: { kind: 'supply_voltage', moduleKey: 'power' } },
    { question: '温度范围是多少？', recommendation: '先确定使用场景，再选择对应量程。', basis: '当前用户需求未给出范围；没有把建议当作已确认指标。', validation: { kind: 'text' } },
  ],
};
export const sampleAnswers = samplePlan.questions.map(q => ({ question: q.question, answer: q.validation?.kind === 'supply_voltage' ? '5 V' : '0–50℃（测试答案）' }));
const cached = new Map<string, Candidate>();
export const testParts: PartsProvider = {
  async search(query) {
    const names = samplePlan.modules.flatMap(m => m.queries);
    const matched = names.filter(n => n.toLowerCase().includes(query.toLowerCase()));
    return matched.map((mpn, index) => {
      if (!cached.has(mpn)) cached.set(mpn, CandidateSchema.parse({
        id: `test:${mpn}`, mpn, manufacturer: '测试替身 · 非实时库数据', description: '自动化测试夹具；不得作为实际选型依据。',
        lcsc: null, packageName: mpn.startsWith('STM32') ? 'LQFP-64 · 测试夹具' : '测试封装',
        library: { libraryUuid: randomUUID().replaceAll('-', ''), deviceUuid: randomUUID().replaceAll('-', ''), symbolUuid: randomUUID().replaceAll('-', ''), footprintUuid: randomUUID().replaceAll('-', ''), mapping: 'unverified' },
        parameters: [{ name: '测试供电范围', value: mpn === 'TMP112' ? '5.0–5.5 V' : ['TPS7A2033', 'AP2112K'].includes(mpn) ? '2–5.5 V' : '1.7–3.6 V', source: 'library' }, { name: '测试 Flash', value: mpn.includes('RBT6') ? '128 KB' : '512 KB', source: 'library' }],
        datasheetUrl: 'https://example.com/test-source', stock: null, price: null, fetchedAt: new Date().toISOString(), source: 'test',
      }));
      return structuredClone(cached.get(mpn)!);
    });
  },
  async inspect(candidate) { return structuredClone(candidate); },
};

export function modelReply(body: any): any {
  if (body.tools.some((tool: any) => tool.function.name === 'request_research')) {
    const last = body.messages.at(-1);
    if (last.role !== 'tool') return call('read_project', {});
    const result = JSON.parse(last.content);
    if (result.project) {
      const input = result.requirements?.pendingInput;
      if (input) {
        const modifies = !result.requirements.items.length || input.content.includes('新增要求');
        return call('propose_requirements', { inputId: input.id, baseRevision: result.project.revision,
          classification: modifies ? 'requirement_change' : 'continue', changes: modifies ? [{ operation: 'upsert', item: {
            key: result.requirements.items.length ? 'sensor.range' : 'design.scope', name: result.requirements.items.length ? '温度量程' : '设计范围', moduleKey: null,
            category: 'scope', value: input.content, unit: null, originalText: input.content, conditions: '',
            source: { kind: 'user_message', referenceId: input.id, quote: input.content, page: null, formula: null, inputItemIds: [] },
            locked: true, acceptance: 'specified', verification: 'unverified', verificationMethod: 'unspecified',
          } }] : [] });
      }
      return call('request_research', { revision: result.project.revision });
    }
    if (result.classification) {
      const context = body.messages.filter((m: any) => m.role === 'tool').map((m: any) => JSON.parse(m.content)).find((m: any) => m.project);
      return call('request_research', { revision: context.project.revision });
    }
    return { choices: [{ message: { content: '自动化测试替身：即将按模块启动研究，尚未确认选型或绘图。' } }] };
  }
  if (body.tools.some((tool: any) => tool.function.name === 'submit_plan')) return call('submit_plan', samplePlan);
  const input = JSON.parse(body.messages[1].content);
  const last = body.messages.at(-1);
  if (last.role !== 'tool') return call('parts_search', { query: input.module.queries[0].startsWith('STM32') ? 'STM32G474' : input.module.key === 'sensor' ? 'TMP11' : input.module.queries[0] });
  const candidates = body.messages.filter((message: any) => message.role === 'tool').map((message: any) => {
    try { return JSON.parse(message.content); } catch { return null; }
  }).find((payload: any) => Array.isArray(payload) && payload[0]?.mpn) ?? [];
  return call('proposal_submit', {
    taskId: input.taskId, revision: input.revision, summary: `测试替身：${input.module.title}已完成比较，实际资料与映射仍待核验。`,
    candidateIds: candidates.map((c: any) => c.id), recommendedId: candidates[0]?.id ?? null,
    reasons: ['测试夹具推荐理由：优先保留用户指定的完整型号。'], risks: ['缺少原厂资料核验，封装映射未核验。'], pending: ['采购库存与报价未查询。'], citations: [],
    electrical: { supplyMin: 1.7, supplyMax: 3.6, logicVoltage: 3.3, demandMa: null, capacityMa: null },
    candidateElectrical: candidates.map((c: any) => ({ candidateId: c.id, electrical: { supplyMin: c.mpn === 'TMP112' ? 5 : input.module.key === 'power' ? 2 : 1.7, supplyMax: c.mpn === 'TMP112' || input.module.key === 'power' ? 5.5 : 3.6, logicVoltage: 3.3, demandMa: null, capacityMa: null } })),
  });
}
export function call(name: string, args: unknown) { return { choices: [{ message: { content: null, tool_calls: [{ id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }; }
