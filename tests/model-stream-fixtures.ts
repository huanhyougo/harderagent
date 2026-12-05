import type { ServerResponse } from 'node:http';

export const sse = (data: unknown, event?: string) => `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
export function modelFrames(value: any): string[] {
  if (Array.isArray(value?.content)) {
    const frames = [sse({ type: 'message_start', message: { role: 'assistant', content: [] } }, 'message_start')];
    for (const [index, block] of value.content.entries()) {
      frames.push(sse({ type: 'content_block_start', index, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } }, 'content_block_start'));
      const text = block.type === 'text' ? block.text : JSON.stringify(block.input), midpoint = Math.max(1, Math.floor(text.length / 2));
      for (const part of [text.slice(0, midpoint), text.slice(midpoint)]) frames.push(sse({ type: 'content_block_delta', index,
        delta: block.type === 'text' ? { type: 'text_delta', text: part } : { type: 'input_json_delta', partial_json: part } }, 'content_block_delta'));
      frames.push(sse({ type: 'content_block_stop', index }, 'content_block_stop'));
    }
    frames.push(sse({ type: 'message_delta', delta: { stop_reason: value.stop_reason ?? (value.content.some((block: any) => block.type === 'tool_use') ? 'tool_use' : 'end_turn') } }, 'message_delta'));
    frames.push(sse({ type: 'message_stop' }, 'message_stop'));
    return frames;
  }
  const message = value?.choices?.[0]?.message;
  if (!message) return [sse(value), sse('[DONE]')];
  const chunk = (delta: unknown, finish_reason: string | null = null) => sse({ choices: [{ index: 0, delta, finish_reason }] });
  const frames: string[] = [];
  if (message.content) {
    const midpoint = Math.max(1, Math.floor(message.content.length / 2));
    for (const part of [message.content.slice(0, midpoint), message.content.slice(midpoint)]) frames.push(chunk({ content: part }));
  }
  for (const [index, call] of (message.tool_calls ?? []).entries()) {
    const midpoint = Math.floor(call.function.arguments.length / 2);
    frames.push(chunk({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.function.name, arguments: call.function.arguments.slice(0, midpoint) } }] }));
    frames.push(chunk({ tool_calls: [{ index, function: { arguments: call.function.arguments.slice(midpoint) } }] }));
  }
  frames.push(chunk({}, message.tool_calls?.length ? 'tool_calls' : 'stop'), sse('[DONE]'));
  return frames;
}
export function sendModel(res: ServerResponse, value: unknown) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.end(modelFrames(value).join(''));
}
