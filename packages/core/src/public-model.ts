// Recognize model families and a closed vocabulary of public variants, never
// arbitrary suffixes: deployment names, URLs, and customer labels stay private.
const patterns = [
  /^gpt-[3-6](?:\.[0-9])?(?:-(?:turbo|mini|nano|pro|codex|astra|sol|terra|luna|instant|thinking|chat|latest|preview|fast|ultrafast|max|spark|[0-9]{4,8}))*$/,
  /^o[1-4](?:-(?:mini|pro|preview|[0-9]{4,8}))*$/,
  /^claude-(?:(?:sonnet|opus|haiku|fable)-[3-5](?:[.-][0-9])?|[3-5](?:[.-][0-9])?-(?:sonnet|opus|haiku))(?:-(?:latest|thinking|low|medium|high|max|[0-9]{8}))*$/,
  /^gemini-[1-4](?:\.[0-9])?-(?:pro|flash)(?:-(?:lite|preview|exp|latest|[0-9]{2,4}))*$/,
  /^deepseek-(?:chat|reasoner|v[3-4](?:\.[0-9])?|r1)(?:-(?:flash|pro|free))*$/,
  /^grok-(?:[2-5](?:\.[0-9])?|code)(?:-(?:fast|code|reasoning|non-reasoning|[0-9]))*$/,
  /^kimi-k[1-3](?:\.[0-9])?(?:-(?:thinking|free))*$/,
  /^minimax-m[1-3](?:\.[0-9])?$/,
  /^composer-[1-3](?:\.[0-9])?(?:-fast)?$/,
  /^qwen[2-4](?:\.[0-9])?-(?:plus|coder)(?:-free)?$/,
];

// Public selection aliases remain aliases; do not invent a resolved model or
// version for an underspecified name such as "opus".
const aliases = new Set([
  'opus', 'sonic', 'big-pickle', 'space-bunny-free', 'codex-auto-review',
  'gpt-daybreak-blue', 'gpt-daybreak-blue-latest', 'muse-spark-1.3-contributor-free',
]);
const canonicalAliases: Record<string, string> = {
  'gpt5.4-mini': 'gpt-5.4-mini',
  'opus-4.6': 'claude-opus-4-6',
};

/** Drop provider prefixes, normalize known aliases, and validate every model in
 * a multi-model selection. Never publish the unrecognized portion of a label. */
export function publicModel(value: string): string | null {
  if (value.length > 1000) return null;
  const parts = value.split(',');
  if (parts.length > 4) return null;
  const models: string[] = [];
  for (const part of parts) {
    const raw = (part.trim().split('/').at(-1) || '').toLowerCase();
    const name = Object.hasOwn(canonicalAliases, raw) ? canonicalAliases[raw] : raw;
    if (!aliases.has(name) && !patterns.some(pattern => pattern.test(name))) return null;
    if (!models.includes(name)) models.push(name);
  }
  const result = models.join(',');
  return result.length <= 100 ? result : null;
}

export type PublicModelStatus = 'not-recorded' | 'not-recognized';
export function unavailableModelStatus(value: string): PublicModelStatus {
  const name = value.trim().split('/').at(-1) || '';
  return /^(?:|unknown(?: model)?|default|auto|<synthetic>)$/i.test(name) ? 'not-recorded' : 'not-recognized';
}

export function publicModelLabel(session: { model?: string | null; modelStatus?: PublicModelStatus }): string {
  return session.model ?? (session.modelStatus === 'not-recorded' ? 'Not recorded'
    : session.modelStatus === 'not-recognized' ? 'Not shared (unrecognized model)' : 'Unavailable');
}
