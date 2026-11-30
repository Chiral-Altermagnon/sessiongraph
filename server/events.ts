import { digest } from './adapters/common';
import { messageTime } from './activity';
import type { ImportedMessage } from './adapters/types';
import type { TimelineEvent, TimelineItem } from '@sessiongraph/core/timeline';

/** Preserve saved text; exclude binary/credential fields from structured payloads.
 * An explicit limit is for callers rendering previews, never for ingestion. */
export function eventText(value: unknown, limit = Infinity): string {
  const bounded = (text: string) => text.length > limit ? `${text.slice(0, limit - 16)}\n[shortened]` : text;
  if (typeof value === 'string') return bounded(value);
  let remaining = limit;
  const clean = (v: unknown, depth = 0): unknown => {
    if (depth > 100 || remaining <= 0) return '[omitted]';
    if (typeof v === 'string') { const text = v.slice(0, Math.max(0, remaining)); remaining -= text.length; return text.length < v.length ? `${text}[shortened]` : text; }
    if (Array.isArray(v)) return v.map((x) => clean(x, depth + 1));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([key, x]) => [key, /base64|image|binary|credential|secret|password|authorization|api.?key/i.test(key) ? '[omitted]' : clean(x, depth + 1)]));
    return v;
  };
  try { return bounded(JSON.stringify(clean(value), null, 2) || ''); } catch { return '[unavailable]'; }
}
export function eventFor(message: ImportedMessage, id: string, kind: TimelineEvent['kind'], name: string, text = '', fields: Partial<TimelineEvent> = {}): TimelineEvent {
  const time = messageTime(message.time);
  const event = { id, kind, name, role: message.role, time, timeSource: time ? 'message' as const : 'unknown' as const, text, ...fields };
  event.partial ||= [event.text, event.input, event.output].some((value) => /\[(shortened|omitted|unavailable)\]/.test(value || ''));
  return event;
}
export function messageEvent(message: ImportedMessage, text: string, id = 'message'): TimelineEvent {
  return eventFor(message, id, 'message', message.role === 'user' ? 'User message' : message.role === 'assistant' ? 'Assistant message' : `${message.role} message`, text,
    { nativeID: message.id, timeSource: messageTime(message.time) ? 'recorded' : 'unknown', partial: message.partial });
}

/** Standard conversation blocks shared by Claude, Cursor, and similar harnesses. */
export function blockEvents(message: ImportedMessage, content: unknown, transform: (value: string) => string = (v) => v): TimelineEvent[] {
  if (typeof content === 'string') return [messageEvent(message, transform(content))];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part, i): TimelineEvent[] => {
    if (!part || typeof part !== 'object') return [eventFor(message, `unknown:${i}`, 'event', 'Unsupported content', '', { partial: true })];
    const nativeID = typeof part.id === 'string' ? part.id : undefined, id = `${part.type || 'part'}:${nativeID || i}`;
    const fields = { nativeID, nativeType: String(part.type || 'unknown') };
    if (['text', 'input_text', 'output_text'].includes(part.type)) { const event = messageEvent(message, transform(typeof part.text === 'string' ? part.text : ''), id); return [{ ...event, ...fields }]; }
    if (['tool_use', 'tool-call', 'tool_call'].includes(part.type)) return [eventFor(message, id, 'tool_call', part.name || part.toolName || 'Tool call', '', { ...fields, callID: part.id || part.toolCallId, input: eventText(part.input ?? part.args ?? part.arguments), status: 'unknown' })];
    if (['tool_result', 'tool-result'].includes(part.type)) return [eventFor(message, id, 'tool_result', part.name || part.toolName || 'Tool result', '', { ...fields, role: 'tool', callID: part.tool_use_id || part.toolCallId || part.tool_call_id, output: eventText(part.content ?? part.result ?? part.output), status: part.is_error === true || part.isError === true || part.error != null ? 'failed' : 'completed' })];
    if (['thinking', 'reasoning'].includes(part.type)) return [eventFor(message, id, 'reasoning', 'Recorded reasoning', eventText(part.thinking ?? part.text), fields)];
    return [eventFor(message, id, 'event', `${part.type || 'Unknown'} content`, 'This content type is not represented as text.', { ...fields, partial: true })];
  });
}

/** Normalize before truncation, retaining context-only blocks as source events. */
export function userBlockEvents(message: ImportedMessage, content: unknown, normalize: (value: string) => string): TimelineEvent[] {
  const context: boolean[] = [];
  return blockEvents(message, content, value => {
    const text = normalize(value);
    context.push(Boolean(value && !text));
    return text || value;
  }).map(event => event.kind === 'message' && context.shift()
    ? { ...event, kind: 'event', role: 'system', name: 'Session context', nativeType: 'user-context' } : event);
}

export function normalizedEvents(message: ImportedMessage, sessionID: string): Omit<TimelineItem, 'ordinal'>[] {
  let events = message.events;
  if (!events) {
    events = [];
    const speech = message.fragments.filter((f) => f.kind === 'You' || f.kind === 'Assistant').map((f) => f.text).join('\n\n');
    if (speech) events.push(messageEvent(message, speech));
    if (message.tools.length || message.fragments.some((f) => f.kind === 'Tool')) events.push(eventFor(message, 'legacy-tools', 'event', message.tools.length ? `Tool activity · ${message.tools.join(', ')}` : 'Recorded tool activity', message.fragments.filter((f) => f.kind === 'Tool').map((f) => f.text).join('\n\n'), { role: 'tool', partial: true, nativeType: 'legacy-tool-activity' }));
    if (!events.length && !message.files.length) events.push(eventFor(message, 'empty', message.role === 'user' || message.role === 'assistant' ? 'message' : 'event', `${message.role} record`, '', { partial: true }));
  }
  // File evidence is kept independently from requested tool calls.
  const files = message.files.map((file, i) => eventFor(message, `file:${i}`, 'file_change', file.path, `${file.source} · ${file.steps} recorded step(s)`, { nativeType: file.source }));
  return [...events, ...files].map((event) => {
    const text = String(event.text || ''), input = event.input, output = event.output;
    const time = messageTime(event.time || 0);
    return { ...event, id: digest([message.id, event.id]), sessionID, messageID: message.id, name: String(event.name || event.kind).slice(0, 300),
      nativeID: event.nativeID ? String(event.nativeID).slice(0, 512) : undefined, nativeType: event.nativeType?.slice(0, 160), callID: event.callID ? String(event.callID).slice(0, 512) : undefined, parentID: event.parentID ? String(event.parentID).slice(0, 512) : undefined,
      endTime: messageTime(event.endTime || 0),
      time, timeSource: time ? event.timeSource : 'unknown', text, input, output,
      // Explicit events own their coverage. A missing attachment/tool must not
      // turn an intact speech event in the same native message into partial text.
      partial: Boolean(event.partial || !message.events && message.partial) };
  });
}
