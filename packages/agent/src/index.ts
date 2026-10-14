import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ModelListSchema, type ProjectDetail, type Settings } from '@harderagent/contracts';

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

export function modelBaseUrl(base: string): string {
  const url = new URL(base);
  if (url.pathname === '/' || !url.pathname) url.pathname = '/v1';
  return url.href.replace(/\/+$/, '');
}
type Connection = Pick<Settings, 'modelProtocol' | 'modelBaseUrl'>;
export function modelProfile(settings: Connection): string { return `${settings.modelProtocol}:${modelBaseUrl(settings.modelBaseUrl)}`; }
function headers(settings: Connection, apiKey: string): Record<string, string> {
  return settings.modelProtocol === 'anthropic'
    ? { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
}
async function requestJson(settings: Connection, apiKey: string, path: string, init: RequestInit, timeoutMs = 45000, signal?: AbortSignal): Promise<unknown> {
  try {
    const response = await fetch(`${modelBaseUrl(settings.modelBaseUrl)}${path}`, {
      ...init, redirect: 'error', headers: headers(settings, apiKey),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) { await response.body?.cancel(); throw new ModelError('model_http_error', `模型服务返回 HTTP ${response.status}，请检查协议、模型名称与 API Key`); }
    // Read with a byte budget rather than buffering an unbounded upstream response.
    const reader = response.body?.getReader();
    if (!reader) throw new ModelError('model_invalid_response', '模型返回空响应');
    const chunks: Uint8Array[] = []; let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1_000_000) { await reader.cancel(); throw new ModelError('model_invalid_response', '模型返回内容超出限制'); }
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new ModelError('model_invalid_response', '模型响应不是有效 JSON'); }
  } catch (error) {
    if (error instanceof ModelError) throw error;
    if (signal?.aborted) throw new ModelError('cancelled', '运行已取消');
    throw new ModelError('model_unreachable', '模型请求超时或连接失败，请检查服务地址与网络');
  }
}
function anthropicBody(options: ModelOptions, messages: ChatMessage[], tools: unknown[], choice: unknown) {
  const converted: { role: 'assistant' | 'user'; content: Record<string, unknown>[] }[] = [];
  for (const message of messages.filter(m => m.role !== 'system')) {
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const content: Record<string, unknown>[] = [];
    if (message.role === 'tool') content.push({ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content ?? '' });
    else {
      if (message.content) content.push({ type: 'text', text: message.content });
      for (const call of message.tool_calls ?? []) {
        let input: unknown;
        try { input = JSON.parse(call.function.arguments); }
        catch { throw new ModelError('tools_invalid', '模型工具调用参数不是有效 JSON'); }
        content.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
      }
    }
    if (!content.length) continue;
    if (converted.at(-1)?.role === role) converted.at(-1)!.content.push(...content);
    else converted.push({ role, content });
  }
  const definitions = z.array(z.object({ function: z.object({ name: z.string(), description: z.string().optional(), parameters: z.unknown() }) })).parse(tools);
  const forced = z.object({ type: z.literal('function'), function: z.object({ name: z.string() }) }).safeParse(choice);
  return {
    model: options.settings.modelName, max_tokens: 4096, stream: false,
    system: messages.filter(m => m.role === 'system').map(m => m.content ?? '').join('\n\n'), messages: converted,
    ...(definitions.length ? { tools: definitions.map(t => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters })),
      tool_choice: forced.success ? { type: 'tool', name: forced.data.function.name } : { type: choice === 'none' ? 'none' : choice === 'required' ? 'any' : 'auto' } } : {}),
  };
}
const AnthropicResponse = z.object({ content: z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('tool_use'), id: z.string().min(1).max(200), name: z.string(), input: z.record(z.string(), z.unknown()) }),
])).max(32), stop_reason: z.string().nullable().optional() });
export async function completion(options: ModelOptions, messages: ChatMessage[], tools: unknown[], toolChoice: unknown = 'auto') {
  const anthropic = options.settings.modelProtocol === 'anthropic';
  const body = anthropic ? anthropicBody(options, messages, tools, toolChoice) : { model: options.settings.modelName, messages, tools, tool_choice: toolChoice, stream: false };
  const raw = await requestJson(options.settings, options.apiKey, anthropic ? '/messages' : '/chat/completions', { method: 'POST', body: JSON.stringify(body) }, options.timeoutMs, options.signal);
  try {
    if (!anthropic) return Response.parse(raw).choices[0].message;
    const response = AnthropicResponse.parse(raw);
    if (response.stop_reason === 'max_tokens') throw new ModelError('model_truncated', '模型回复达到输出限制，请缩小任务范围');
    return Response.parse({ choices: [{ message: {
      content: response.content.filter(b => b.type === 'text').map(b => b.text).join('\n') || null,
      tool_calls: response.content.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input) } })),
    } }] }).choices[0].message;
  } catch (error) {
    if (error instanceof ModelError) throw error;
    throw new ModelError('model_invalid_response', `模型响应不符合 ${anthropic ? 'Anthropic Messages' : 'Chat Completions'} 契约`);
  }
}

export async function listModels(options: { settings: Connection; apiKey: string; timeoutMs?: number }) {
  const models: { id: string; name: string }[] = []; let cursor = ''; let truncated = false;
  const deadline = Date.now() + (options.timeoutMs ?? 15000);
  try {
    for (let page = 0; page < 10; page++) {
      const anthropic = options.settings.modelProtocol === 'anthropic';
      const path = anthropic ? `/models?limit=100${cursor ? `&after_id=${encodeURIComponent(cursor)}` : ''}` : '/models';
      const raw = await requestJson(options.settings, options.apiKey, path, { method: 'GET' }, Math.max(1, deadline - Date.now()));
      const response = z.object({ data: z.array(z.object({ id: z.string(), display_name: z.string().optional() })).max(10000), has_more: z.boolean().optional(), last_id: z.string().nullable().optional() }).parse(raw);
      for (const model of response.data) {
        const row = ModelListSchema.shape.models.element.safeParse({ id: redact(model.id, options.apiKey), name: redact(model.display_name ?? model.id, options.apiKey) });
        if (row.success && !models.some(m => m.id === row.data.id)) models.push(row.data);
        if (models.length === 2000) { truncated = true; break; }
      }
      if (truncated || !anthropic || !response.has_more) break;
      if (!response.last_id || response.last_id === cursor) throw new ModelError('models_invalid', '模型列表分页响应无效，可手动填写模型名称');
      cursor = response.last_id; truncated = page === 9;
    }
    return ModelListSchema.parse({ models, truncated });
  } catch (error) {
    if (error instanceof ModelError) throw error;
    throw new ModelError('models_invalid', '服务未返回有效模型列表，可手动填写模型名称');
  }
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

export type ConversationResult = { content: string; researchRequested: boolean };
export async function converse(options: ModelOptions, detail: ProjectDetail, onTool: (name: string) => void, initialResearchRequested = false): Promise<ConversationResult> {
  const tools = [
    { type: 'function', function: { name: 'read_project', description: 'Read the saved project requirements and current integration capabilities. Read only.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
    { type: 'function', function: { name: 'request_research', description: 'Request one module research batch for the current saved revision. Dispatch occurs only after this conversation completes; no confirmation or EDA writes.', parameters: { type: 'object', properties: { revision: { type: 'integer', minimum: 0 } }, required: ['revision'], additionalProperties: false } } },
  ];
  let researchRequested = initialResearchRequested;
  const messages: ChatMessage[] = [{ role: 'system', content: `你是硬件工作台主 Agent，使用简体中文。当前支持 P2 模块研究和器件选型，已有原理图可以只读预览；新电路绘图、封装映射核验和电路检查尚未实现。当前需求修订为 ${detail.project.revision}。用户要求设计、选型、研究或调整硬件需求时，通过 request_research 请求当前修订的模块研究；缺少关键指标也先研究建议，不要求用户逐项批准分发。普通问答不必请求研究。read_project 只读取数据。request_research 仅登记请求，对话成功结束后服务端才启动独立规划与模块研究，重复请求会合并。收到登记结果后告知即将启动研究并结束回复，不能宣称研究已经完成。用户指定型号保持锁定；无证据参数保持待查证；建议不得当作确认。不得确认器件、执行宿主写入或宣称绘图及检查通过。不要输出密钥或服务端凭据。` },
    ...detail.messages.filter(m => m.role !== 'system').slice(-30).map(m => ({ role: m.role, content: m.content }))];
  if (initialResearchRequested) messages.push({ role: 'system', content: '本次对话此前已登记当前修订的研究请求，尚未派发。恢复后该请求仍有效；完成回复后后端会交接，无需重复登记。' });
  for (let round = 0; round < 4; round++) {
    const result = await completion(options, messages, tools);
    if (!result.tool_calls?.length) {
      if (!result.content?.trim()) throw new ModelError('model_empty', '模型没有返回可用回复');
      return { content: redact(result.content, options.apiKey), researchRequested };
    }
    messages.push({ role: 'assistant', content: result.content ?? null, tool_calls: result.tool_calls });
    for (const call of result.tool_calls) {
      let payload: unknown = { error: 'tool_not_allowed' };
      if (call.function.name === 'read_project') {
        try {
          z.object({}).strict().parse(JSON.parse(call.function.arguments));
          payload = { project: detail.project, integration: { phase: 'P2', research: 'dispatch_supported', eda: 'read_only_preview', mapping: 'unverified', drawing: 'not_implemented' } };
          onTool('read_project');
        } catch { payload = { error: 'invalid_arguments' }; }
      } else if (call.function.name === 'request_research') {
        try {
          z.object({ revision: z.literal(detail.project.revision) }).strict().parse(JSON.parse(call.function.arguments));
          if (!researchRequested) onTool('request_research');
          researchRequested = true;
          payload = { accepted: true, revision: detail.project.revision, status: 'pending_conversation_completion', duplicateRequests: 'coalesced' };
        } catch { payload = { error: 'invalid_arguments', reason: '研究请求必须绑定当前保存的需求修订' }; }
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(payload) });
    }
  }
  throw new ModelError('model_budget', '已达到本次需求对话的工具调用预算，请缩小问题范围后重试');
}
export * from './research.js';
