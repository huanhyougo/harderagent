import { z } from 'zod';
import { ModelError } from './errors.js';

type Call = { id: string; type: 'function'; function: { name: string; arguments: string } };
const invalid = () => new ModelError('model_invalid_stream', '模型流式响应无效或提前中断，请重试');

async function readEvents(response: Response, consume: (event: string, data: string) => boolean) {
  if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
    await response.body?.cancel();
    throw new ModelError('model_stream_required', '模型服务未返回 SSE 流式响应，请检查服务商的流式支持');
  }
  const reader = response.body?.getReader();
  if (!reader) throw invalid();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '', event = '', data: string[] = [], bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      bytes += chunk.value?.byteLength ?? 0;
      if (bytes > 12_000_000) throw new ModelError('model_invalid_stream', '模型流式响应超出大小限制');
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      if (buffer.length > 1_000_000) throw new ModelError('model_invalid_stream', '模型流式响应超出大小限制');
      let end: number;
      while ((end = buffer.search(/[\r\n]/)) !== -1) {
        if (!chunk.done && buffer[end] === '\r' && end === buffer.length - 1) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (buffer.slice(end, end + 2) === '\r\n' ? 2 : 1));
        if (!line) {
          if (data.length && consume(event, data.join('\n'))) return;
          event = ''; data = []; continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':'), field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        if (field === 'data') data.push(value);
      }
      if (chunk.done) throw invalid();
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

const OpenAIChunk = z.object({
  choices: z.array(z.object({ index: z.number().int().nonnegative(),
    delta: z.object({ content: z.string().nullable().optional(), tool_calls: z.array(z.object({
      index: z.number().int().min(0).max(7), id: z.string().optional(), type: z.literal('function').optional(),
      function: z.object({ name: z.string().optional(), arguments: z.string().optional() }).optional(),
    })).max(8).optional() }), finish_reason: z.string().nullable().optional(),
  })),
});
export async function streamedMessage(response: Response, anthropic: boolean, onText?: (text: string) => void) {
  let content = '', finished = false;
  const calls = new Map<number, Call>();
  const blocks = new Map<number, { type: string; open: boolean; json: string; input: unknown }>();
  const append = (value: string) => { content += value; onText?.(value); };
  const parse = (data: string): any => { try { return JSON.parse(data); } catch { throw invalid(); } };
  const reason = (value: unknown) => {
    if (value === 'length' || value === 'max_tokens') throw new ModelError('model_truncated', '模型回复达到输出限制，请在模型设置中提高输出 token 上限后重试');
    if (value === 'content_filter') throw new ModelError('model_filtered', '模型服务过滤了此次回复');
    if (typeof value !== 'string' || !value) throw invalid();
    finished = true;
  };
  let started = false;
  await readEvents(response, (event, data) => {
    if (!anthropic && data === '[DONE]') { if (!finished) throw invalid(); return true; }
    const raw = parse(data);
    if (event === 'error' || raw.error || raw.type === 'error') throw new ModelError('model_stream_error', '模型服务在流式生成期间返回错误，请重试');
    if (!anthropic) {
      const chunk = OpenAIChunk.safeParse(raw);
      if (!chunk.success) throw invalid();
      for (const choice of chunk.data.choices) {
        if (choice.index !== 0) continue;
        if (finished) throw invalid();
        if (choice.delta.content) append(choice.delta.content);
        for (const delta of choice.delta.tool_calls ?? []) {
          const call = calls.get(delta.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (delta.id) { if (call.id && call.id !== delta.id) throw invalid(); call.id = delta.id; }
          call.function.name += delta.function?.name ?? '';
          call.function.arguments += delta.function?.arguments ?? '';
          if (call.function.arguments.length > 120000) throw invalid();
          calls.set(delta.index, call);
        }
        if (choice.finish_reason != null) reason(choice.finish_reason);
      }
    } else {
      const type = raw.type ?? event;
      if (type === 'message_start') { if (started) throw invalid(); started = true; }
      else if (type === 'content_block_start') {
        if (!started || !Number.isInteger(raw.index) || raw.index < 0 || blocks.has(raw.index) || blocks.size >= 32) throw invalid();
        const block = raw.content_block;
        if (!block || typeof block.type !== 'string') throw invalid();
        blocks.set(raw.index, { type: block.type, open: true, json: '', input: block.input });
        if (block.type === 'text') { if (typeof block.text !== 'string') throw invalid(); if (block.text) append(block.text); }
        if (block.type === 'tool_use') {
          if (calls.size >= 8 || typeof block.id !== 'string' || typeof block.name !== 'string') throw invalid();
          calls.set(raw.index, { id: block.id, type: 'function', function: { name: block.name, arguments: '' } });
        }
      } else if (type === 'content_block_delta') {
        const block = blocks.get(raw.index);
        if (!block?.open) throw invalid();
        if (raw.delta?.type === 'text_delta') {
          if (block.type !== 'text' || typeof raw.delta.text !== 'string') throw invalid(); append(raw.delta.text);
        } else if (raw.delta?.type === 'input_json_delta') {
          if (block.type !== 'tool_use' || typeof raw.delta.partial_json !== 'string') throw invalid();
          block.json += raw.delta.partial_json;
          if (block.json.length > 120000) throw invalid();
        }
      } else if (type === 'content_block_stop') {
        const block = blocks.get(raw.index);
        if (!block?.open) throw invalid();
        block.open = false;
        if (block.type === 'tool_use') {
          const input = block.json ? parse(block.json) : block.input;
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
          calls.get(raw.index)!.function.arguments = JSON.stringify(input);
        }
      } else if (type === 'message_delta') reason(raw.delta?.stop_reason);
      else if (type === 'message_stop') {
        if (!started || !finished || [...blocks.values()].some(block => block.open)) throw invalid();
        return true;
      }
    }
    return false;
  });
  const tool_calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  if (new Set(tool_calls.map(call => call.id)).size !== tool_calls.length) throw invalid();
  for (const call of tool_calls) {
    const args = parse(call.function.arguments);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid();
  }
  return { content: content || null, ...(tool_calls.length ? { tool_calls } : {}) };
}
