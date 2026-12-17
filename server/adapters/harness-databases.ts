import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { historyFiles, object, text, time, type LocalHistory, type Raw } from './local-files';
import { conversationMessage } from './local-messages';
import { message, nativeText, recordEvent, seconds } from './harness-formats';
import { existingDatabases, optionalJSON, rows, sqliteHistoryAdapter, sqliteJSON, type DatabaseHarness } from './sqlite-histories';
import { hasTable } from './sqlite-snapshot';
import { appPath, dataPath, envHome, harnessRoots, homePath } from './harness-paths';
import { openclawRoots } from './harness-files';
import { sourcePath } from '../source-paths';
import { anthropicUsage, messageMetadata, recordedCost, recordedUsage, sessionUsage, sumTokens, sumUsage } from '../usage';

// Hermes encodes structured content with a reserved marker. Ordinary strings,
// including valid JSON examples and bracket-prefixed notices, stay verbatim.
function hermesContent(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('\0json:')) return { content: value };
  try { return { content: JSON.parse(value.slice(6)) }; } catch { return { content: value, malformed: true }; }
}
const millisOrSeconds = (v: unknown) => typeof v === 'number' && v > 0 && v < 10_000_000_000 ? seconds(v) : time(v);
const usageColumns = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'actual_cost_usd', 'estimated_cost_usd'];
function hermesUsage(row: Raw) {
  const actual = recordedCost(row.actual_cost_usd);
  return recordedUsage({ input: row.input_tokens, output: row.output_tokens, cacheRead: row.cache_read_tokens, cacheWrite: row.cache_write_tokens,
    reasoning: row.reasoning_tokens, total: sumTokens([row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens]),
    inputIncludesCache: false, outputIncludesReasoning: true, cost: actual ?? recordedCost(row.estimated_cost_usd),
    costEstimated: actual === null && recordedCost(row.estimated_cost_usd) !== null });
}
function usageJSON(value: unknown): Raw {
  try { return object(optionalJSON(value)); } catch { return {}; }
}
function dbPaths(id: string, defaults: () => string[], match: (path: string) => boolean) {
  return async () => {
    const override = sourcePath(id) || process.env[`SESSIONGRAPH_${id.replace(/-/g, '_').toUpperCase()}_HISTORY_DIR`];
    return override ? (await historyFiles([override], match)).files : existingDatabases(defaults());
  };
}
function sessionHistory(r: Raw, messages: LocalHistory['messages'], note?: string): LocalHistory {
  return { nativeID: nativeText(r.id), messages, partial: true,
    session: { title: text(r.title || r.name), directory: text(r.directory || r.cwd || r.working_directory || r.working_dir), created: time(r.created_at), updated: time(r.updated_at), model: text(r.model) || 'Unknown model', provider: text(r.provider || r.provider_name) }, note };
}

const hermes: DatabaseHarness = {
  id: 'hermes', name: 'Hermes Agent', version: 4,
  paths: async () => (await historyFiles(harnessRoots('hermes', () => [envHome('HERMES_HOME', '.hermes')])(), p => p === 'state.db' || /^profiles\/[^/]+\/state\.db$/.test(p),
    dir => dir === 'profiles' || /^profiles\/[^/]+$/.test(dir))).files,
  table: 'sessions', key: 'id', fields: ['id', 'title', 'cwd', 'model', 'billing_provider', 'started_at', 'last_activity_at', 'parent_session_id', 'source', 'model_config', 'archived', 'message_count', ...usageColumns],
  parse(db, r) {
    const messages = rows(db, 'messages', ['id', 'message_uid', 'role', 'content', 'timestamp', 'tool_call_id', 'tool_calls', 'tool_name', '_compressed_summary'], ['session_id', r.id], 'id').map(m => {
      if (m._compressed_summary) return recordEvent(m, text(m.message_uid) || nativeText(m.id), 'Context summary', seconds(m.timestamp), m.content);
      const { content, malformed } = hermesContent(m.content);
      const msg = conversationMessage({ role: m.role, content, timestamp: seconds(m.timestamp), tool_call_id: m.tool_call_id, toolCalls: optionalJSON(m.tool_calls), toolName: m.tool_name }, text(m.message_uid) || nativeText(m.id));
      const unknownRole = msg.role === 'system' && !['system', 'session_meta'].includes(m.role);
      const missingText = (msg.role === 'user' || msg.role === 'assistant') && !msg.fragments.length && !msg.tools.length;
      if (malformed || unknownRole || missingText) msg.partial = true;
      return msg;
    });
    const h = sessionHistory({ ...r, created_at: seconds(r.started_at), updated_at: seconds(r.last_activity_at), provider: r.billing_provider }, messages);
    // Hermes provides individual saved rows. The SQLite adapter also checks each
    // message for unsupported content and retained compression summaries.
    h.partial = r.message_count != null && r.message_count > messages.length;
    if (h.partial) h.note = 'Hermes reports more messages than were available.';
    else if (messages.some(m => m.partial)) h.note = 'Some Hermes records are summarized or could not be fully read.';
    const perModel = hasTable(db, 'session_model_usage') ? rows(db, 'session_model_usage', usageColumns, ['session_id', r.id]).map(hermesUsage).filter(value => value !== undefined) : [];
    const aggregate = hermesUsage(r), modelTotals = sumUsage(perModel);
    const usage = modelTotals?.total != null ? modelTotals : aggregate ?? modelTotals;
    if (usage && usage.cost === null && aggregate?.cost != null) { usage.cost = aggregate.cost; usage.costEstimated = aggregate.costEstimated; }
    h.session!.usage = sessionUsage(usage);
    if (r.source === 'subagent') h.parent = text(r.parent_session_id) || undefined;
    if (r.source === 'cron' || r.source === 'subagent') h.session!.origin = 'automated';
    h.fork = text(optionalJSON(r.model_config)._branched_from) || undefined;
    h.session!.archived = r.archived === 1;
    return h;
  },
};

const goose: DatabaseHarness = {
  id: 'goose', name: 'Goose', paths: dbPaths('goose', () => process.env.GOOSE_PATH_ROOT && isAbsolute(process.env.GOOSE_PATH_ROOT) ? [join(process.env.GOOSE_PATH_ROOT, 'data/sessions/sessions.db')] : [dataPath('goose/sessions/sessions.db'), dataPath('Block/goose/sessions/sessions.db'), appPath('goose/sessions/sessions.db'), appPath('Block/goose/sessions/sessions.db'), appPath('Block/goose/data/sessions/sessions.db')], p => p.endsWith('sessions.db')),
  table: 'sessions', key: 'id', fields: ['id', 'name', 'description', 'working_dir', 'created_at', 'updated_at', 'model_config_json', 'provider_name', 'session_type', 'parent_session_id', 'archived_at',
    'total_tokens', 'input_tokens', 'output_tokens', 'accumulated_total_tokens', 'accumulated_input_tokens', 'accumulated_output_tokens'],
  parse(db, r) {
    const messages = rows(db, 'messages', ['id', 'message_id', 'role', 'content_json', 'created_timestamp'], ['session_id', r.id], 'id').map(m => {
      const content = sqliteJSON(m.content_json);
      return conversationMessage({ role: m.role, content, timestamp: millisOrSeconds(m.created_timestamp) }, text(m.message_id) || nativeText(m.id));
    });
    const h = sessionHistory({ ...r, name: r.name || r.description, model: optionalJSON(r.model_config_json).model_name }, messages);
    const input = r.accumulated_input_tokens ?? r.input_tokens, output = r.accumulated_output_tokens ?? r.output_tokens;
    h.session!.usage = sessionUsage(recordedUsage({ input, output, total: r.accumulated_total_tokens ?? r.total_tokens ?? sumTokens([input, output]),
      inputIncludesCache: true, outputIncludesReasoning: true }), r.accumulated_total_tokens == null);
    if (r.session_type === 'sub_agent') h.parent = text(r.parent_session_id) || undefined;
    if (r.session_type === 'sub_agent') h.session!.origin = 'automated';
    h.session!.archived = Boolean(r.archived_at);
    return h;
  },
};

const openclaw: DatabaseHarness = {
  id: 'openclaw', name: 'OpenClaw', paths: async () => (await historyFiles(harnessRoots('openclaw', openclawRoots)(), p => /^[^/]+\/agent\/openclaw-agent\.sqlite$/.test(p),
    dir => /^[^/]+(?:\/agent)?$/.test(dir))).files,
  table: db => hasTable(db, 'session_windows') ? 'session_windows' : 'sessions', key: 'session_id', fields: ['session_id', 'created_at', 'updated_at', 'model', 'model_provider'],
  parse(db, r) {
    const events = rows(db, 'transcript_events', ['seq', 'event_json', 'event_zstd'], ['session_id', r.session_id], 'seq');
    const messages = events.flatMap(e => {
      const raw = object(sqliteJSON(e.event_json ?? e.event_zstd));
      if (raw.type !== 'message') {
        const event = recordEvent(raw, text(raw.id) || `event:${e.seq}`, text(raw.type) || 'OpenClaw event', raw.timestamp, raw.summary ?? raw);
        for (const item of event.events || []) item.parentID = text(raw.parentId) || undefined;
        return [event];
      }
      const m = message(object(raw.message), text(raw.id) || `event:${e.seq}`, raw.timestamp ?? raw.message?.timestamp);
      return m ? [m] : [];
    });
    return sessionHistory({ ...r, id: r.session_id, provider: r.model_provider }, messages);
  },
};

function forkStore(id: string, name: string, defaultPath: () => string, desktop?: boolean): DatabaseHarness {
  return { id, name, paths: dbPaths(id, () => [defaultPath()], p => /\.(db|sqlite)$/.test(p)), table: 'session', key: 'id',
    fields: ['id', 'title', 'directory', 'time_created', 'time_updated', 'version'],
    parse(db, r) {
      if (desktop !== undefined && text(r.version).startsWith('desktop-') !== desktop) return;
      const messages = rows(db, 'message', ['id', 'data', 'time_created'], ['session_id', r.id], 'time_created').map(m => {
        const body = object(sqliteJSON(m.data));
        let content = body.parts ?? body.content;
        if (hasTable(db, 'part')) content = rows(db, 'part', ['id', 'data'], ['message_id', m.id], 'id').map(p => sqliteJSON(p.data));
        if (Array.isArray(content)) content = content.flatMap(p => {
          if (p.type === 'tool') {
            const call = { type: 'tool_use', id: p.callID, name: p.tool, input: p.state?.input };
            return p.state?.status === 'completed' || p.state?.status === 'error' ? [call, { type: 'tool_result', tool_use_id: p.callID, content: p.state.output ?? p.state.error, is_error: p.state.status === 'error' }] : [call];
          }
          return [p.type === 'reasoning' ? { type: 'thinking', thinking: p.text } : p];
        });
        return conversationMessage({ ...body, content, timestamp: body.time?.created ?? m.time_created }, text(m.id));
      });
      return sessionHistory({ ...r, created_at: r.time_created, updated_at: r.time_updated }, messages);
    },
  };
}

const zed: DatabaseHarness = {
  id: 'zed', name: 'Zed Agent', paths: dbPaths('zed', () => [process.platform === 'darwin' ? appPath('Zed/threads/threads.db') : process.platform === 'win32' ? join(process.env.LOCALAPPDATA || homePath('AppData/Local'), 'Zed/threads/threads.db') : dataPath('zed/threads/threads.db')], p => p.endsWith('threads.db')),
  table: 'threads', key: 'id', fields: ['id', 'summary', 'created_at', 'updated_at', 'data_type', 'data', 'folder_paths'],
  parse(db, r) {
    if (!['json', 'zstd'].includes(r.data_type)) throw new Error('Unsupported Zed encoding.');
    const body = object(sqliteJSON(r.data));
    if (body.imported === true) return;
    if (!Array.isArray(body.messages)) throw new Error('Unsupported Zed thread.');
    const messages = body.messages.map((raw: Raw, i: number) => {
      const user = object(raw.User), agent = object(raw.Agent), b = raw.User ? user : agent;
      if (!raw.User && !raw.Agent) return recordEvent(raw, `message:${i}`, 'Context checkpoint', 0, raw.Compaction?.Summary);
      const content = (Array.isArray(b.content) ? b.content : []).map((p: Raw) => typeof p.Text === 'string' ? { type: 'text', text: p.Text } : p.Thinking ? { type: 'thinking', thinking: p.Thinking.text } : p.ToolUse ? { type: 'tool_use', ...p.ToolUse } : { type: 'unsupported' });
      return conversationMessage({ role: raw.User ? 'user' : 'assistant', content }, text(b.id) || `message:${i}`);
    });
    const folders = optionalJSON(r.folder_paths);
    const h = sessionHistory({ ...r, title: r.summary || body.title, directory: Array.isArray(folders) && folders.length === 1 ? folders[0] : '', model: body.model?.model, provider: body.model?.provider }, messages, 'Message times unavailable.');
    const requests = body.request_token_usage;
    const values = Array.isArray(requests) ? requests : Object.values(object(requests));
    const recorded = values.map(value => anthropicUsage(value)).filter(value => value !== undefined);
    h.session!.usage = sessionUsage(anthropicUsage(body.cumulative_token_usage) ?? sumUsage(recorded), recorded.length < values.length && !body.cumulative_token_usage);
    return h;
  },
};

const devin: DatabaseHarness = {
  id: 'devin', name: 'Devin CLI', paths: dbPaths('devin', () => [dataPath('devin/cli/sessions.db')], p => p.endsWith('sessions.db')),
  table: 'sessions', key: 'id', fields: ['id', 'working_directory', 'model', 'title', 'created_at', 'last_activity_at'],
  parse(db, r) {
    const messages = rows(db, 'message_nodes', ['node_id', 'chat_message', 'created_at'], ['session_id', r.id], 'row_id').flatMap(m => {
      const raw = object(sqliteJSON(m.chat_message)), result = message(raw, nativeText(m.node_id), millisOrSeconds(m.created_at));
      return result ? [result] : [recordEvent(raw, nativeText(m.node_id), 'Devin message node', millisOrSeconds(m.created_at))];
    });
    return sessionHistory({ ...r, created_at: millisOrSeconds(r.created_at), updated_at: millisOrSeconds(r.last_activity_at) }, messages);
  },
};

const crushDirectories = new Map<string, string>();
const crush: DatabaseHarness = {
  id: 'crush', name: 'Crush', table: 'sessions', key: 'id', fields: ['id', 'title', 'created_at', 'updated_at', 'cost'],
  paths: async () => {
    const override = sourcePath('crush') || process.env.SESSIONGRAPH_CRUSH_HISTORY_DIR;
    if (override) return (await historyFiles([override], p => p.endsWith('crush.db'))).files;
    const registry = join(process.env.CRUSH_GLOBAL_DATA || dataPath('crush'), 'projects.json');
    try {
      const stat = await lstat(registry); if (!stat.isFile() || stat.size > 2_000_000) throw new Error('Unsupported Crush registry.');
      const raw = JSON.parse(await readFile(registry, 'utf8'));
      const paths: string[] = [];
      for (const p of Array.isArray(raw.projects) ? raw.projects : []) {
        if (!isAbsolute(text(p.path)) || !text(p.data_dir)) continue;
        const path = join(isAbsolute(p.data_dir) ? p.data_dir : join(p.path, p.data_dir), 'crush.db');
        paths.push(path); crushDirectories.set(path, p.path);
      }
      return existingDatabases(paths);
    } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
  },
  parse(db, r, path) {
    const messages = rows(db, 'messages', ['id', 'role', 'parts', 'created_at', 'is_summary_message'], ['session_id', r.id], 'created_at').map(m => {
      const parts = sqliteJSON(m.parts);
      const content = Array.isArray(parts) ? parts.map(p => p.data && typeof p.data === 'object' ? { type: p.type, ...p.data } : p) : [];
      if (m.is_summary_message) return recordEvent(m, text(m.id), 'Context summary', millisOrSeconds(m.created_at), content);
      return conversationMessage({ role: m.role, content, timestamp: millisOrSeconds(m.created_at) }, text(m.id));
    });
    const h = sessionHistory({ ...r, directory: crushDirectories.get(path) || '', created_at: millisOrSeconds(r.created_at), updated_at: millisOrSeconds(r.updated_at) }, messages);
    h.session!.cost = typeof r.cost === 'number' && r.cost >= 0 ? r.cost : null;
    return h;
  },
};

const octofriend: DatabaseHarness = {
  id: 'octofriend', name: 'Octofriend', paths: dbPaths('octofriend', () => [homePath('.local/share/octofriend/sqlite.db')], p => p.endsWith('sqlite.db')),
  table: 'trees', key: 'id', fields: ['id', 'name', 'cwd', 'updated_at'],
  parse(db, r) {
    const nodes = rows(db, 'tree_nodes', ['id', 'history_item_id', 'parent_id', 'created_at'], ['tree_id', r.id], 'id');
    const messages: LocalHistory['messages'] = [];
    for (const node of nodes) {
      const item = rows(db, 'history_items', ['llm_ir_id'], ['id', node.history_item_id], undefined, 1)[0];
      if (!item?.llm_ir_id) continue;
      const row = rows(db, 'llm_irs', ['json'], ['id', item.llm_ir_id], undefined, 1)[0];
      const payload = object(sqliteJSON(row?.json));
      if (payload.version !== 'octo-llm-ir/v1') throw new Error('Unsupported Octofriend IR version.');
      const ir = object(payload.ir), content = Array.isArray(ir.content) ? ir.content.map((p: Raw) => p.type === 'text' ? { type: 'text', text: p.content } : p) : ir.content;
      const m = message({ ...ir, content, role: ir.role === 'tool-output' ? 'tool' : ir.role }, nativeText(node.id), node.created_at);
      messages.push(m || recordEvent(ir, nativeText(node.id), text(ir.role), node.created_at));
    }
    const h = sessionHistory({ ...r, created_at: nodes[0]?.created_at }, messages, 'Some subagent history may be missing.');
    return h;
  },
};

const unsloth: DatabaseHarness = {
  id: 'unsloth', name: 'Unsloth Studio', paths: dbPaths('unsloth', () => [envHome('UNSLOTH_STUDIO_HOME', '.unsloth/studio', 'studio.db')], p => p.endsWith('studio.db')),
  table: 'chat_threads', key: 'id', fields: ['id', 'title', 'model_id', 'created_at', 'updated_at', 'archived', 'forked_from_thread_id'],
  parse(db, r) {
    const messages = rows(db, 'chat_messages', ['id', 'role', 'content_json', 'created_at', 'metadata_json'], ['thread_id', r.id], 'created_at').flatMap(row => {
      const metadata = usageJSON(row.metadata_json), usage = object(metadata.contextUsage);
      const m = message({ role: row.role, content: sqliteJSON(row.content_json) }, text(row.id), seconds(row.created_at));
      if (m?.role === 'assistant') {
        m.usage = recordedUsage({ input: usage.promptTokens, output: usage.completionTokens, total: usage.totalTokens ?? sumTokens([usage.promptTokens, usage.completionTokens]),
          cacheRead: usage.cachedTokens, cacheWrite: usage.cacheWriteTokens, reasoning: usage.reasoningTokens, inputIncludesCache: true, outputIncludesReasoning: true }, 'message', row.id);
        m.metadata = messageMetadata({ model: metadata.responseDetails?.responseModelId || usage.modelId, provider: metadata.responseDetails?.providerType });
      }
      return m ? [m] : [];
    });
    const h = sessionHistory({ ...r, model: r.model_id, created_at: seconds(r.created_at), updated_at: seconds(r.updated_at) }, messages);
    h.fork = text(r.forked_from_thread_id) || undefined; h.session!.archived = r.archived === 1;
    return h;
  },
};

const kiro: DatabaseHarness = {
  id: 'kiro', name: 'Kiro', paths: dbPaths('kiro', () => [appPath('kiro-cli/data.sqlite3'), dataPath('kiro-cli/data.sqlite3')], p => p.endsWith('data.sqlite3')),
  table: 'conversations_v2', key: 'conversation_id', fields: ['key', 'conversation_id', 'value'],
  parse(db, r) {
    const body = object(sqliteJSON(r.value));
    if (!Array.isArray(body.history)) throw new Error('Unsupported Kiro conversation.');
    const messages = body.history.flatMap((turn: Raw, i: number) => {
      const result: LocalHistory['messages'] = [], input = object(turn.user?.content), output = object(turn.assistant?.Response || turn.assistant?.ToolUse);
      if (typeof input.Prompt?.prompt === 'string') result.push(conversationMessage({ role: 'user', content: input.Prompt.prompt }, `turn:${i}:user`));
      if (input.ToolUseResults) result.push(conversationMessage({ role: 'tool', content: input.ToolUseResults }, `turn:${i}:tool`));
      if (typeof output.content === 'string') result.push(conversationMessage({ role: 'assistant', content: output.content, timestamp: turn.request_metadata?.stream_end_timestamp_ms }, `turn:${i}:assistant`));
      return result;
    });
    const created = body.history.map((t: Raw) => time(t.request_metadata?.request_start_timestamp_ms)).find(Boolean);
    return { nativeID: text(r.conversation_id), messages, partial: true, session: { directory: text(r.key), created, model: text(body.model_info?.model_id) || 'Unknown model' }, note: 'Earlier messages and some tool details may be missing.' };
  },
};

export const databaseHarnessAdapters = [hermes, goose, openclaw, zed, devin, crush, octofriend, unsloth, kiro,
  forkStore('kilo-cli', 'Kilo CLI', () => dataPath('kilo/kilo.db')),
  forkStore('mimo-code', 'MiMo Code', () => dataPath('mimocode/mimocode.db'), false),
  forkStore('mimo-desktop', 'Xiaomi MiMo AI', () => dataPath('mimocode/mimocode.db'), true),
].map(sqliteHistoryAdapter);
