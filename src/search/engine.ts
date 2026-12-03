import type { Session } from '@sessiongraph/core/types';

export const normalize = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
export const words = (text: string) => normalize(text).match(/[\p{L}\p{N}]+/gu) || [];
export const phrase = (text: string) => words(text).join(' ');

export interface Plan { text: string; query: string; terms: string[]; phrases: string[]; filters: [string, string][]; fields?: string[]; error?: string }
export function parseQuery(input: string): Plan {
  const plan: Plan = { text: '', query: '', terms: [], phrases: [], filters: [] };
  const parts: string[] = [];
  for (const token of input.slice(0, 300).match(/(?:[^\s"]+|"[^"]*")+/g) || []) {
    const filter = /^(source|project|dir|model|is|after|before|in):(.+)$/i.exec(token);
    if (filter) {
      const key = filter[1].toLowerCase(), value = normalize(filter[2].replace(/^"|"$/g, ''));
      if (key === 'in') {
        const fields: Record<string, string[]> = { title: ['title'], files: ['files'], messages: ['body'], tools: ['tools'] };
        plan.fields = fields[value];
        if (!plan.fields) plan.error = 'Use in:title, in:files, in:messages, or in:tools.';
      } else if (key === 'is' && !['fork', 'child', 'root', 'archived'].includes(value)) plan.error = 'Use is:fork, is:child, is:root, or is:archived.';
      else if (['after', 'before'].includes(key) && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) plan.error = 'Use a valid date in YYYY-MM-DD format.';
      else plan.filters.push([key, value]);
      continue;
    }
    const value = token.replace(/^"|"$/g, '');
    if (token.startsWith('"') && token.endsWith('"') && phrase(value)) plan.phrases.push(phrase(value));
    parts.push(value);
  }
  plan.text = parts.join(' ');
  plan.query = plan.text.trim();
  plan.terms = words(plan.text).slice(0, 12);
  plan.text = plan.terms.join(' ');
  return plan;
}

/** EmbeddingGemma query→prompt cosine: below MIN is unrelated; at STRONG and above a match counts fully. */
export const SEMANTIC_MIN_SCORE = 0.25;
const SEMANTIC_STRONG_SCORE = 0.45;
export const semanticWeight = (score: number) => Math.max(0, Math.min(1, (score - SEMANTIC_MIN_SCORE) / (SEMANTIC_STRONG_SCORE - SEMANTIC_MIN_SCORE)));
export const SEMANTIC_RESULTS = 60, FUSION = 60;
/** Quoted phrases, field scopes and session IDs ask for exact text, so they skip meaning-based results. */
export const semanticEligible = (plan: Plan) => !plan.error && plan.terms.length > 0 && !plan.phrases.length && !plan.fields && !/^[\w-]+:[\w-]{8,}$/.test(plan.query);

export function excerpt(text: string, terms: string[], length = 220): string {
  const value = normalize(text);
  const at = terms.reduce((best, term) => { const index = value.indexOf(term); return index < 0 ? best : Math.min(best, index); }, Infinity);
  const start = Number.isFinite(at) ? Math.max(0, at - 55) : 0;
  return `${start ? '…' : ''}${text.slice(start, start + length).replace(/\s+/g, ' ').trim()}${text.length > start + length ? '…' : ''}`;
}

/** Query filters (source:, project:, dir:, model:, after:, before:, is:) against session metadata. */
export function matchesFilters(session: Session, projectName: string, plan: Plan) {
  for (const [key, value] of plan.filters) {
    if (key === 'source' && ![session.source || 'opencode', ...(session.linkedSessionIDs || []).map((id) => id.split(':')[0])].some((source) => normalize(source).includes(value))) return false;
    if (key === 'project' && !normalize(projectName).includes(value) && !normalize(session.projectID).includes(value)) return false;
    if (key === 'dir' && !normalize(session.directory).includes(value)) return false;
    if (key === 'model' && !normalize(session.model).includes(value)) return false;
    if (key === 'after' && session.created < new Date(`${value}T00:00:00`).getTime()) return false;
    if (key === 'before' && session.created > new Date(`${value}T23:59:59.999`).getTime()) return false;
    if (key === 'is') {
      if (value === 'fork' && !session.forkID) return false;
      if (value === 'child' && (!session.parentID || session.forkID)) return false;
      if (value === 'root' && (session.parentID || session.forkID)) return false;
      if (value === 'archived' && !session.archived) return false;
    }
  }
  return true;
}
