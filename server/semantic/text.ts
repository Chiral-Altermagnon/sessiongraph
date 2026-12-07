import type { DatabaseSync } from 'node:sqlite';
import type { Session } from '@sessiongraph/core/types';
import { MODEL_KEY } from './model';
import { withoutInjected } from '../injected-text';

export const SEMANTIC_VERSION = 1;
const CHUNK_CHARACTERS = 1_800, MAX_CHUNKS = 3, FIRST_PROMPT = 1_000, PROMPT = 600;
/** Short acknowledgements carry no topic; they would make every session look alike. */
const FILLER = /^(ok(ay)?|yes|si|sí|no|go on|go ahead|continue|continua|continúa|push|commit( (n|and|y) push)?|thanks?|thank you|gracias|done\??|and now|next|dale|listo)[.!?\s]*$/i;

/** Remove injected tool, system and log blocks; keep what a person typed. */
export function cleanPrompt(text: string) {
  return withoutInjected(text)
    .replace(/<\/?[a-z][\w-]*\b[^>]*>/gi, ' ')
    .replace(/```[\s\S]{300,}?```/g, ' [code] ')
    .replace(/\s+/g, ' ').trim();
}
const usable = (text: string) => text.length >= 12 && !FILLER.test(text);

/** Title plus cleaned human prompts, in order, split into up to three chunks. */
export function chunkPrompts(title: string, prompts: string[]) {
  const texts: string[] = [];
  for (const prompt of prompts) {
    const text = cleanPrompt(prompt);
    if (usable(text)) texts.push(text.slice(0, texts.length ? PROMPT : FIRST_PROMPT));
  }
  const chunks: string[] = [];
  let current = '';
  for (const text of texts) {
    if (current && current.length + text.length > CHUNK_CHARACTERS) { chunks.push(current); current = ''; if (chunks.length === MAX_CHUNKS) break; }
    current += (current ? '\n' : '') + text;
  }
  if (current && chunks.length < MAX_CHUNKS) chunks.push(current);
  const name = title.replace(/\s+/g, ' ').trim();
  if (!chunks.length && name) chunks.push(name);
  return { chunks, prompts: texts.length };
}

/** Fast check that a session's vectors are current; on a mismatch the indexer compares the embedded text. */
export const semanticVersion = (session: Session) => JSON.stringify([SEMANTIC_VERSION, MODEL_KEY, session.historyRevision ?? session.revision ?? '', session.importVersion ?? 0, session.title]);

/** Human prompt text from saved user message payloads, in order. */
export function promptsFrom(rows: Iterable<Record<string, unknown>>) {
  const prompts: string[] = [];
  for (const row of rows) {
    const message = JSON.parse(String(row.data)) as { fragments?: { kind: string; text: string }[] };
    for (const fragment of message.fragments || []) if (fragment.kind === 'You' && typeof fragment.text === 'string') prompts.push(fragment.text);
    if (prompts.length >= 400) break;
  }
  return prompts;
}
export const sessionPrompts = (db: DatabaseSync, id: string) => promptsFrom(db.prepare('SELECT data FROM messages WHERE session_id=? AND is_user=1 ORDER BY ordinal').iterate(id));

/**
 * Saved vectors stay valid when the model, title and chunk texts they were embedded
 * from are unchanged, even if other history (replies, tools, metadata) changed.
 */
export function vectorsMatch(db: DatabaseSync, id: string, title: string, prompts: string[]) {
  const saved = db.prepare('SELECT version, model FROM semantic_sessions WHERE session_id=?').get(id);
  if (!saved || saved.model !== MODEL_KEY) return false;
  const [version, model, , , savedTitle] = JSON.parse(String(saved.version)) as unknown[];
  if (version !== SEMANTIC_VERSION || model !== MODEL_KEY || savedTitle !== title) return false;
  const texts = db.prepare('SELECT text FROM semantic_chunks WHERE session_id=? ORDER BY chunk').all(id).map((row) => String(row.text));
  const { chunks } = chunkPrompts(title, prompts);
  return texts.length === chunks.length && texts.every((text, i) => text === chunks[i]);
}
