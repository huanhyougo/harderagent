import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ProjectDetail, Settings } from '@harderagent/contracts';

export class ModelError extends Error {
  constructor(public code: string, message: string) { super(message); }
}
export function redact(value: string, key?: string): string {
  return key ? value.split(key).join('[已隐藏密钥]') : value;
}
const ToolCall = z.object({ id: z.string().min(1).max(200), type: z.literal('function'), function: z.object({ name: z.string(), arguments: z.string().max(20000) }) });
const Response = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string().nullable().optional(), tool_calls: z.array(ToolCall).max(8).optional() }) })).min(1) });
export type ChatMessage = { role: string; content: string | null; tool_calls?: z.infer<typeof ToolCall>[]; tool_call_id?: string };
export type ModelOptions = { settings: Settings; apiKey: string; signal?: AbortSignal; timeoutMs?: number };

export async function completion(options: ModelOptions, messages: ChatMessage[], tools: unknown[], toolChoice: unknown = 'auto') {
  let response: globalThis.Response;
  try {
    response = await fetch(`${options.settings.modelBaseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify({ model: options.settings.modelName, messages, tools, tool_choice: toolChoice, stream: false }),
      signal: AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 45000), ...(options.signal ? [options.signal] : [])]),
    });
  } catch {
    if (options.signal?.aborted) throw new ModelError('cancelled', '运行已取消');
    throw new ModelError('model_unreachable', '模型请求超时或连接失败，请检查服务地址与网络');
  }
  if (!response.ok) throw new ModelError('model_http_error', `模型服务返回 HTTP ${response.status}，请检查模型名称与服务端凭据`);
  const raw = await response.text();
  if (raw.length > 1_000_000) throw new ModelError('model_invalid_response', '模型返回内容超出限制');
  try { return Response.parse(JSON.parse(raw)).choices[0].message; }
  catch { throw new ModelError('model_invalid_response', '模型响应不符合 Chat Completions 契约'); }
}

export async function probeModel(options: ModelOptions): Promise<void> {
  const nonce = randomUUID();
  const tool = { type: 'function', function: { name: 'capability_echo', description: 'Return the given nonce to verify tool result delivery.', parameters: { type: 'object', properties: { nonce: { type: 'string' } }, required: ['nonce'], additionalProperties: false } } };
  const messages: ChatMessage[] = [{ role: 'user', content: `Call capability_echo with nonce ${nonce}, then acknowledge its result.` }];
  const first = await completion(options, messages, [tool], { type: 'function', function: { name: 'capability_echo' } });
  const calls = first.tool_calls ?? [];
  if (calls.length !== 1 || calls[0].function.name !== 'capability_echo') throw new ModelError('tools_unsupported', '该服务未返回所要求的工具调用');
  const call = calls[0];
  try {
    const args = z.object({ nonce: z.literal(nonce) }).strict().parse(JSON.parse(call.function.arguments));
    messages.push({ role: 'assistant', content: first.content ?? null, tool_calls: calls });
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ ok: true, nonce: args.nonce }) });
  } catch { throw new ModelError('tools_invalid', '模型工具调用参数不符合要求'); }
  const second = await completion(options, messages, [tool], 'none');
  if (second.tool_calls?.length || !second.content?.trim()) throw new ModelError('tool_result_failed', '服务未完成工具结果回传验证');
}

export async function converse(options: ModelOptions, detail: ProjectDetail, onTool: (name: string) => void): Promise<string> {
  const tools = [{ type: 'function', function: { name: 'read_project', description: 'Read the saved project requirements and current integration state. Read only.', parameters: { type: 'object', properties: {}, additionalProperties: false } } }];
  const messages: ChatMessage[] = [{ role: 'system', content: '你是硬件工作台的需求助手，使用简体中文。当前仅实现 P1 的需求对话与工程存储。研究选型、器件封装核验、绘图和检查尚未实现。明确用户已提供的条件、缺失的关键指标与下一步建议，建议不得当作确认。不得宣称已经研究、派发代理、确认型号、绘图或通过检查。read_project 只读取数据。用户指定型号保持锁定；无证据参数保持待查证。不要输出密钥或服务端凭据。' },
    ...detail.messages.filter(m => m.role !== 'system').slice(-30).map(m => ({ role: m.role, content: m.content }))];
  for (let round = 0; round < 4; round++) {
    const result = await completion(options, messages, tools);
    if (!result.tool_calls?.length) {
      if (!result.content?.trim()) throw new ModelError('model_empty', '模型没有返回可用回复');
      return redact(result.content, options.apiKey);
    }
    messages.push({ role: 'assistant', content: result.content ?? null, tool_calls: result.tool_calls });
    for (const call of result.tool_calls) {
      let payload: unknown = { error: 'tool_not_allowed' };
      if (call.function.name === 'read_project') {
        try {
          z.object({}).strict().parse(JSON.parse(call.function.arguments));
          payload = { project: detail.project, integration: { phase: 'P1', research: 'not_implemented', eda: 'unverified' } };
          onTool('read_project');
        } catch { payload = { error: 'invalid_arguments' }; }
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(payload) });
    }
  }
  throw new ModelError('model_budget', '已达到本次需求对话的工具调用预算，请缩小问题范围后重试');
}
export * from './research.js';
