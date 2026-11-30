import { homedir } from 'node:os';
import { sourcePath } from '../source-paths';
import { join } from 'node:path';
import { blankMessage } from './common';
import { eventFor, eventText } from '../events';
import { jsonLines, localFileAdapter, text, time, type LocalHistory } from './local-files';
import { conversationMessage, successfulEdits } from './local-messages';

export function piHistory(value: string): LocalHistory {
  const { rows, partial } = jsonLines(value);
  const header = rows[0]; if (header?.type !== 'session' || !text(header.id)) throw new Error('Unsupported Pi session.');
  const messages = rows.slice(1).map((raw, index) => {
    const id = text(raw.id) || `record:${index}`;
    if (raw.type === 'message' && raw.message) {
      const message = conversationMessage({ ...raw.message, id, timestamp: raw.message.timestamp ?? raw.timestamp }, id);
      for (const event of message.events || []) event.parentID = text(raw.parentId) || undefined;
      return message;
    }
    const message = blankMessage(id, time(raw.timestamp), 'system');
    message.events = [eventFor(message, 'entry', ['compaction', 'branch_summary'].includes(raw.type) ? 'compaction' : 'event', text(raw.type) || 'Pi entry', text(raw.summary) || eventText(raw), { nativeType: text(raw.type), parentID: text(raw.parentId) || undefined })];
    return message;
  });
  successfulEdits(messages, ['write', 'edit']);
  const lastModel = [...rows].reverse().find(r => r.type === 'model_change' || r.message?.model);
  return { nativeID: header.id, messages, partial,
    session: { directory: text(header.cwd), created: time(header.timestamp), title: text([...rows].reverse().find(r => r.type === 'session_info' && text(r.name).trim())?.name).trim(), model: text(lastModel?.modelId || lastModel?.message?.model) || 'Unknown model', provider: text(lastModel?.provider || lastModel?.message?.provider) },
    note: 'Includes all saved branches in this transcript.' };
}

export const piAdapter = localFileAdapter({
  id: 'pi', name: 'Pi', description: 'Local JSONL sessions · messages, tools, compaction, and branch entries',
  capabilities: { history: true, forks: false, children: false, files: true },
  roots: () => [sourcePath('pi') || process.env.SESSIONGRAPH_PI_SESSIONS_DIR || join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'sessions')],
  match: path => path.endsWith('.jsonl'),
  parse(path, files) {
    const history = piHistory(files.get(path)!);
    history.session!.nativeResume = Boolean(history.session!.directory) && !sourcePath('pi') && !process.env.SESSIONGRAPH_PI_SESSIONS_DIR;
    return history;
  },
});
