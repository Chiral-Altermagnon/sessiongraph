import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

test('launcher enforces the Node 22.15.0 minimum before loading the backend', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sessiongraph-launcher-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'bin'));
  await mkdir(join(root, 'dist-server'));
  await cp('bin/sessiongraph.mjs', join(root, 'bin', 'sessiongraph.mjs'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'sessiongraph', version: '1.0.0', type: 'module' }));
  await writeFile(join(root, 'dist-server', 'cli.mjs'), 'export const runCli = async () => { console.log("backend loaded"); return 0; };');
  const exec = promisify(execFile);
  const run = (version: string) => exec(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(`Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)} });`)}`,
    join(root, 'bin', 'sessiongraph.mjs'), 'commands', '--json',
  ]);
  for (const version of ['20.19.0', '22.0.0', '22.13.0', '22.14.99']) {
    await assert.rejects(run(version), (error: any) => {
      assert.equal(error.code, 1, version);
      assert.equal(error.stdout, '', version);
      assert.match(error.stderr, /requires Node\.js 22\.15\.0 or later/, version);
      return true;
    });
  }
  for (const version of ['22.15.0', '22.15.1', '23.11.0', '24.0.0', '26.0.0']) {
    const result = await run(version);
    assert.equal(result.stdout, 'backend loaded\n', version);
    assert.equal(result.stderr, '', version);
  }
});
