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
    { from: 'power', to: 'mcu', label: '主控供电', voltage: 3.3, source: 'proposed' },
    { from: 'power', to: 'sensor', label: '传感器供电', voltage: 3.3, source: 'proposed' },
    { from: 'mcu', to: 'sensor', label: 'I²C', voltage: 3.3, source: 'proposed' },
    { from: 'mcu', to: 'uart', label: 'UART', voltage: 3.3, source: 'proposed' },
  ],
  questions: [{ question: '温度范围和供电输入是多少？', recommendation: '先确定使用场景，再选择对应量程与供电方案。', basis: '当前用户需求未给出范围；没有把建议当作已确认指标。' }],
};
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
        parameters: [{ name: '测试供电范围', value: '1.7–3.6 V', source: 'library' }, { name: '测试 Flash', value: mpn.includes('RBT6') ? '128 KB' : '512 KB', source: 'library' }],
        datasheetUrl: 'https://example.com/test-source', stock: null, price: null, fetchedAt: new Date().toISOString(), source: 'test',
      }));
      return structuredClone(cached.get(mpn)!);
    });
  },
  async inspect(candidate) { return structuredClone(candidate); },
};

export function modelReply(body: any) {
  if (body.tools.some((tool: any) => tool.function.name === 'submit_plan')) return call('submit_plan', samplePlan);
  const input = JSON.parse(body.messages[1].content);
  const last = body.messages.at(-1);
  if (last.role !== 'tool') return call('parts_search', { query: input.module.queries[0].startsWith('STM32') ? 'STM32G474' : input.module.queries[0] });
  const candidates = body.messages.filter((message: any) => message.role === 'tool').map((message: any) => {
    try { return JSON.parse(message.content); } catch { return null; }
  }).find((payload: any) => Array.isArray(payload) && payload[0]?.mpn) ?? [];
  return call('proposal_submit', {
    taskId: input.taskId, revision: input.revision, summary: `测试替身：${input.module.title}已完成比较，实际资料与映射仍待核验。`,
    candidateIds: candidates.map((c: any) => c.id), recommendedId: candidates[0]?.id ?? null,
    reasons: ['测试夹具推荐理由：优先保留用户指定的完整型号。'], risks: ['缺少原厂资料核验，封装映射未核验。'], pending: ['采购库存与报价未查询。'], citations: [],
    electrical: { supplyMin: 1.7, supplyMax: 3.6, logicVoltage: 3.3, demandMa: null, capacityMa: null },
  });
}
export function call(name: string, args: unknown) { return { choices: [{ message: { content: null, tool_calls: [{ id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }; }
