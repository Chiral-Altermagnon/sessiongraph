import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { blankSession } from '../server/adapters/common';
import { SessionGraphStore } from '../server/store';

test('agent search feedback replays saved filters, scores misses, and leaves the library read-only', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sessiongraph-evals-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sessiongraph.sqlite');
  const store = new SessionGraphStore(path);
  for (const source of ['cursor', 'codex']) {
    store.upsert({ session: { ...blankSession(source, 'demo'), title: 'Planet orbit simulator' }, revision: '1', locator: {} });
  }
  store.close();
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/eval-search.ts', ...args],
    { encoding: 'utf8', env: { ...process.env, SESSIONGRAPH_DATA_DIR: dir } });
  const add = (source: string) => run('add', 'plante orbit simulator', 'cursor:demo', '--top', '1',
    '--filters', JSON.stringify({ source, mode: 'keyword' }));
  assert.equal(add('cursor').status, 0);
  assert.equal(add('cursor').status, 1, 'reject duplicate judgments');
  assert.equal(add('codex').status, 0);
  assert.equal(readFileSync(join(dir, 'search-evals.jsonl'), 'utf8').trim().split('\n').length, 2);
  const replay = run('--check');
  assert.equal(replay.status, 1);
  assert.match(replay.stdout, /top1=1 .*MRR@10=0\.500 missed goals=1/);
  assert.doesNotMatch(replay.stdout, /cursor:demo|plante orbit/);
  assert.equal(run('--case', '1', '--check').status, 0);
  const reader = new SessionGraphStore(path, { readOnly: true });
  try { assert.throws(() => reader.setting('selected', []), /readonly/i); }
  finally { reader.close(); }
});
