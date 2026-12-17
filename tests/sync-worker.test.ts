import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workerManager } from '../server/sync-worker';

test('login worker uses a stable desktop launcher, isolated libraries and only its own files', async t => {
  const home = await mkdtemp(join(tmpdir(), 'sync worker & '));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agents = join(home, 'Library/LaunchAgents');
  const loaded = new Set<string>(), operations: string[] = [];
  const manage = workerManager({ root: join(home, 'cli/packages/version-one'), desktopExecutable: '/app' }, {
    platform: 'darwin', home, async run(file, [action, target, path]) {
      assert.equal(file, '/bin/launchctl');
      if (action === 'print') {
        if (!loaded.has(target)) throw Error('Not loaded');
        return;
      }
      operations.push(action);
      if (action === 'bootstrap') loaded.add(`${target}/${path.split('/').at(-1)!.replace(/\.plist$/, '')}`);
      if (action === 'bootout') assert.ok(loaded.delete(target));
      if (action === 'kickstart') assert.ok(loaded.has(path));
    },
  });
  const first = join(home, 'first/atlas.sqlite'), second = join(home, 'other/sessiongraph.sqlite');
  await manage(first, 'restart');
  await manage(first, 'enable');
  await manage(first, 'enable');
  const file = join(agents, (await readdir(agents))[0]);
  const plist = await readFile(file, 'utf8');
  assert.match(plist, /&amp; .*\/cli\/bin\/ssg<\/string>/);
  assert.match(plist, /watch<\/string><string>--data-dir<\/string><string>.*\/first<\/string>/);
  assert.doesNotMatch(plist, /version-one|TOKEN/);
  await manage(second, 'enable');
  assert.equal(loaded.size, 2);
  await manage(first, 'restart');
  await manage(second, 'disable');
  await manage(second, 'disable');
  assert.equal(loaded.size, 1);
  assert.deepEqual(operations, ['bootstrap', 'bootstrap', 'kickstart', 'bootout']);
  await writeFile(file, 'user managed');
  await assert.rejects(manage(first, 'disable'), { code: 'SYNC_WORKER' });
  await assert.rejects(manage(first, 'repair'), { code: 'SYNC_WORKER' });
  assert.equal(await readFile(file, 'utf8'), 'user managed');
});

test('systemd user unit keeps paths literal and can recover from a missing session bus', async t => {
  const home = await mkdtemp(join(tmpdir(), 'sync worker '));
  t.after(() => rm(home, { recursive: true, force: true }));
  const units = join(home, '.config/systemd/user');
  const path = join(home, '100% $test/sessiongraph.sqlite');
  let offline = true;
  const operations: string[] = [];
  const manage = workerManager({ root: join(home, 'npm') }, {
    platform: 'linux', home, async run(file, [user, action]) {
      assert.equal(file, 'systemctl');
      assert.equal(user, '--user');
      if (offline) throw Error('offline');
      operations.push(action);
    },
  });
  await assert.rejects(manage(path, 'enable'), { code: 'SYNC_WORKER' });
  offline = false;
  await manage(path, 'repair');
  const unit = await readFile(join(units, (await readdir(units))[0]), 'utf8');
  assert.match(unit, /ExecStart=:"[^"]+" ".*npm\/bin\/sessiongraph.mjs" "watch" "--data-dir" ".*100%% \$test"/);
  await manage(path, 'disable');
  assert.deepEqual(operations, ['daemon-reload', 'enable', 'restart', 'disable', 'daemon-reload']);
  assert.deepEqual(await readdir(units), []);
});
