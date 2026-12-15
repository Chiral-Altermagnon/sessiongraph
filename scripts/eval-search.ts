import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { adapters } from '../server/adapters';
import { evaluationInput, runAgentSearch } from '../server/agent-queries';
import { databasePath } from '../server/config';
import { LibraryService } from '../server/library-service';
import { SessionGraphStore } from '../server/store';
import { parseQuery } from '../src/search/engine';

const judgment = z.strictObject({
  input: evaluationInput,
  expected: z.string().trim().min(1),
  top: z.number().int().min(1).max(10).default(5),
  group: z.string().regex(/^[\w-]{1,40}$/).default('feedback'),
}).refine(c => c.input.query.trim() && !parseQuery(c.input.query).error, 'Invalid search query');
type Judgment = z.infer<typeof judgment>;
const usage = `pnpm eval:search add 'query' 'source:full-id' [--filters '{"source":"codex"}'] [--top 3]
pnpm eval:search [--case N] [--keyword] [--check] [--verbose]
pnpm eval:search --list`;

function metrics(ranks: number[]) {
  const hits = (k: number) => ranks.filter(n => n > 0 && n <= k).length;
  const mrr = ranks.reduce((sum, n) => sum + (n ? 1 / n : 0), 0) / ranks.length;
  return `n=${ranks.length}  top1=${hits(1)}  top5=${hits(5)}  top10=${hits(10)}  MRR@10=${mrr.toFixed(3)}`;
}

function readCases(file: string) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim()).map((line, i) => {
    try { return judgment.parse(JSON.parse(line)); }
    catch { throw new Error(`Invalid judgment #${i + 1} in ${file}`); }
  });
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    top: { type: 'string' }, filters: { type: 'string' }, case: { type: 'string' },
    check: { type: 'boolean' }, verbose: { type: 'boolean' }, keyword: { type: 'boolean' },
    list: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const path = databasePath(), file = join(dirname(path), 'search-evals.jsonl');
  const cases = readCases(file);
  if (positionals.length && (positionals[0] !== 'add' || positionals.length !== 3)) throw new Error(usage);
  if (positionals.length && (values.case || values.list || values.verbose || values.check || values.keyword)) throw new Error(usage);
  if (!positionals.length && (values.top || values.filters || !cases.length)) throw new Error(usage);
  if (values.list) {
    console.log(file);
    cases.forEach((c, i) => console.log(`#${i + 1}`, JSON.stringify(c.input), '→', c.expected, `top ${c.top}`));
    return;
  }
  const library = new LibraryService(new SessionGraphStore(path, { readOnly: true }), adapters);
  try {
    if (positionals.length) {
      const [, query, expected] = positionals;
      const filters = z.record(z.string(), z.unknown()).parse(JSON.parse(values.filters ?? '{}'));
      const item = judgment.parse({ input: { ...filters, query }, expected, top: Number(values.top ?? 5) });
      library.getSession(item.expected);
      if (cases.some(c => c.expected === item.expected && JSON.stringify(c.input) === JSON.stringify(item.input))) {
        throw new Error('Already recorded. Edit the existing judgment in ' + file);
      }
      // Validate the actual request, including date ranges and source IDs, before persisting it.
      await runAgentSearch(library, item.input);
      const newline = cases.length && !readFileSync(file, 'utf8').endsWith('\n') ? '\n' : '';
      appendFileSync(file, newline + JSON.stringify(item) + '\n', { mode: 0o600 });
      console.log(`Added #${cases.length + 1} to ${file}. Replay: pnpm eval:search --case ${cases.length + 1}`);
      return;
    }
    const only = values.case === undefined ? undefined : Number(values.case);
    if (only !== undefined && (!Number.isInteger(only) || !cases[only - 1])) throw new Error('Unknown case number.');
    const grouped = new Map<string, number[]>(), all: number[] = [];
    let misses = 0;
    const status = library.store.derivedStatus();
    console.log(`Keyword coverage ${status.indexed}/${status.total}; semantic search ${library.semantic.ready() ? 'ready' : 'unavailable'}`);
    for (const [index, item] of cases.entries()) {
      if (only !== undefined && index + 1 !== only) continue;
      const input: Judgment['input'] = { ...item.input, limit: 10 };
      if (values.keyword) input.mode = 'keyword';
      const result = await runAgentSearch(library, input);
      const rank = result.hits.findIndex(hit => hit.session.id === item.expected) + 1;
      const missed = !rank || rank > item.top;
      if (missed) misses++;
      all.push(rank);
      if (!grouped.has(item.group)) grouped.set(item.group, []);
      grouped.get(item.group)!.push(rank);
      const mode = 'mode' in result ? result.mode : 'recent';
      console.log(`#${index + 1} ${item.group} ${mode} rank=${rank || '>10'} goal=${item.top}${missed ? ' MISS' : ''}`);
      if (values.verbose) {
        console.log(input.query, '→ expected:', item.expected, library.store.getSession(item.expected)?.title ?? '(missing)');
        console.log('First three:', result.hits.slice(0, 3).map(h => h.session.title));
      }
    }
    for (const [group, ranks] of grouped) console.log(group, metrics(ranks));
    console.log('All', metrics(all), `missed goals=${misses}`);
    if (values.check && misses) process.exitCode = 1;
  } finally { library.close(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
