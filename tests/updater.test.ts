import test from 'node:test';
import assert from 'node:assert/strict';
import { UpdateController, type DesktopRelease, type UpdateState } from '../src/update-controller';
import { updateButtonState } from '../src/updater';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(overrides: Partial<DesktopRelease> = {}, restart = async () => {}) {
  const calls = { download: 0, install: 0, close: 0, restart: 0 }, states: UpdateState[] = [];
  const release: DesktopRelease = { version: '0.1.9', async download() { calls.download++; }, async install() { calls.install++; }, async close() { calls.close++; }, ...overrides };
  const controller = new UpdateController({ check: async () => release, async restart() { calls.restart++; await restart(); } }, (s) => states.push(s));
  return { calls, states, controller };
}

test('checks automatically stage verified downloads; one Update click installs and restarts', async () => {
  const downloaded = deferred<void>(), started = deferred<void>(); let count = 0;
  const { controller, calls } = fixture({ async download(progress) {
    count++; progress({ event: 'Started', data: { contentLength: 10 } });
    progress({ event: 'Progress', data: { chunkLength: 10 } }); progress({ event: 'Finished' });
    started.resolve();
    await downloaded.promise;
  } });
  const checking = controller.check(); await started.promise;
  await controller.check(); await controller.activate();
  assert.equal(count, 1); assert.deepEqual(controller.state, { phase: 'downloading', version: '0.1.9', progress: 99 });
  assert.equal(calls.install, 0);
  downloaded.resolve(); await checking;
  assert.equal(controller.state.phase, 'ready'); assert.equal(calls.restart, 0);
  await controller.activate(); assert.equal(calls.install, 1); assert.equal(calls.restart, 1);
  controller.dispose(); assert.equal(calls.close, 1);
});

test('transport completion cannot bypass signature failure; one retry click downloads, verifies, installs and restarts', async () => {
  let attempts = 0;
  const { controller, calls } = fixture({ async download(progress) { attempts++; progress({ event: 'Finished' }); if (attempts === 1) throw Error('Invalid signature'); } });
  await controller.check();
  assert.equal(controller.state.retry, 'download'); assert.equal(calls.install, 0);
  assert.equal(calls.restart, 0); assert.match(controller.state.error!, /Invalid signature/);
  await controller.activate(); assert.equal(attempts, 2);
  assert.equal(calls.install, 1); assert.equal(calls.restart, 1);
  controller.dispose();
});

test('failed install retries installation; failed restart never installs a second time', async () => {
  let installs = 0, restarts = 0;
  const { controller, calls } = fixture({ async install() { if (++installs === 1) throw Error('Permission denied'); } }, async () => { if (++restarts === 1) throw Error('Restart failed'); });
  await controller.check(); await controller.activate();
  assert.equal(controller.state.retry, 'install');
  assert.equal(controller.state.error, 'Permission denied');
  await controller.activate(); assert.equal(controller.state.retry, 'restart');
  await controller.activate(); assert.equal(installs, 2); assert.equal(restarts, 2); assert.equal(calls.download, 1);
  controller.dispose();
});

test('offline checks remain silent, coalesce, and throttle without disabling later checks', async () => {
  let time = 0, checks = 0;
  const pending = deferred<null>(); const states: UpdateState[] = [];
  const controller = new UpdateController({ check() { checks++; return pending.promise; }, async restart() {} }, (s) => states.push(s), () => time);
  const first = controller.check(); await controller.check(); pending.reject(Error('Offline')); await first;
  await controller.check(); assert.equal(checks, 1); assert.deepEqual(states, []);
  time = 300_000; await controller.check(); assert.equal(checks, 2); controller.dispose();
});

test('disposal during an automatic check or download closes resources only after outstanding work', async () => {
  const pending = deferred<DesktopRelease>(); let closed = 0, changes = 0;
  const release = { version: '2.0.0', async download() {}, async install() {}, async close() { closed++; } };
  const controller = new UpdateController({ check: () => pending.promise, async restart() {} }, () => changes++);
  const checking = controller.check(); controller.dispose(); pending.resolve(release); await checking;
  assert.equal(closed, 1); assert.equal(changes, 0);
  const download = deferred<void>(), started = deferred<void>();
  const f = fixture({ download: () => { started.resolve(); return download.promise; } });
  const downloading = f.controller.check(); await started.promise;
  f.controller.dispose(); assert.equal(f.calls.close, 0);
  const before = f.states.length; download.resolve(); await downloading;
  assert.equal(f.calls.close, 1); assert.equal(f.calls.install, 0); assert.equal(f.states.length, before);
});

test('duplicate Update clicks do not overlap installation or relaunch', async () => {
  const installed = deferred<void>(), started = deferred<void>(); let installs = 0;
  const f = fixture({ install: () => { installs++; started.resolve(); return installed.promise; } });
  await f.controller.check();
  const updating = f.controller.activate(); await started.promise;
  await f.controller.activate(); await f.controller.check();
  assert.equal(installs, 1); assert.equal(f.calls.restart, 0);
  installed.resolve(); await updating;
  assert.equal(f.calls.restart, 1); f.controller.dispose();
});

test('disposal during a staged refresh releases each native resource exactly once', async () => {
  for (const reuse of [true, false]) {
    let time = 0, checks = 0, closes = 0, changes = 0;
    const pending = deferred<DesktopRelease | null>();
    const release: DesktopRelease = { version: '1.0.9', async download() {}, async install() {}, async close() { closes++; } };
    const controller = new UpdateController({ check: () => ++checks === 1 ? Promise.resolve(release) : pending.promise,
      async restart() {} }, () => changes++, () => time);
    await controller.check(); time = 300_000;
    const checking = controller.check(); controller.dispose();
    assert.equal(closes, 0);
    const before = changes;
    pending.resolve(reuse ? release : { ...release, version: '1.0.10' });
    await checking;
    assert.equal(changes, before); assert.equal(closes, reuse ? 1 : 2);
  }
});

test('scheduled checks retry failed downloads automatically without installing', async () => {
  let time = 0, downloads = 0, closes = 0, installs = 0, checks = 0;
  const controller = new UpdateController({
    async check() { checks++; return { version: '1.0.9',
      async download() { if (++downloads === 1) throw new Error('Offline'); },
      async install() { installs++; }, async close() { closes++; } }; },
    async restart() { throw new Error('Background checks must not restart'); },
  }, () => {}, () => time);
  await controller.check(); assert.equal(controller.state.retry, 'download');
  await controller.check(); assert.equal(checks, 1);
  time = 300_000; await controller.check();
  assert.equal(checks, 2); assert.equal(downloads, 2);
  assert.equal(closes, 1, 'fresh duplicate check resources are released');
  assert.equal(installs, 0); assert.equal(controller.state.phase, 'ready');
  controller.dispose(); assert.equal(closes, 2);
});

test('newer releases replace staged downloads; duplicates, older versions and offline checks preserve the ready update', async () => {
  let time = 0, version: string | null = '1.0.9', offline = false;
  const downloads: string[] = [], closes: string[] = [], installs: string[] = [];
  const controller = new UpdateController({
    async check() {
      if (offline) throw new Error('Offline');
      if (version === null) return null;
      const current = version;
      return { version: current, async download() { downloads.push(current); },
        async install() { installs.push(current); }, async close() { closes.push(current); } };
    },
    async restart() {},
  }, () => {}, () => time);
  const check = () => { time += 300_000; return controller.check(); };
  await check(); await check();
  version = '1.0.8'; await check();
  assert.deepEqual(downloads, ['1.0.9']); assert.deepEqual(closes, ['1.0.9', '1.0.8']);
  version = '1.0.10'; await check();
  assert.deepEqual(downloads, ['1.0.9', '1.0.10']);
  assert.equal(controller.state.version, '1.0.10'); assert.equal(controller.state.phase, 'ready');
  assert.equal(closes.filter(value => value === '1.0.9').length, 2, 'the superseded verified package is released');
  version = null; await check();
  offline = true; await check();
  assert.deepEqual(controller.state, { phase: 'ready', version: '1.0.10' });
  assert.deepEqual(installs, []);
  await controller.activate(); assert.deepEqual(installs, ['1.0.10']);
  controller.dispose();
});

test('staged update comparisons handle SemVer prereleases and ignore build labels', async () => {
  for (const [current, candidate, newer] of [
    ['1.0.9', '1.0.10', true], ['1.0.10', '1.0.9', false], ['1.9.0', '2.0.0', true],
    ['1.0.0-rc.2', '1.0.0-rc.10', true], ['1.0.0-rc.10', '1.0.0-rc.2', false],
    ['1.0.0-rc', '1.0.0', true], ['1.0.0', '1.0.0-rc', false],
    ['1.0.0-alpha.1', '1.0.0-alpha.beta', true], ['1.0.0-alpha', '1.0.0-alpha.1', true],
    ['1.0.0+one', '1.0.0+two', false],
  ] as const) {
    let time = 0, version: string = current, downloads = 0;
    const controller = new UpdateController({ async check() {
      return { version, async download() { downloads++; }, async install() {}, async close() {} };
    }, async restart() {} }, () => {}, () => time);
    await controller.check(); version = candidate; time = 300_000;
    await controller.check();
    assert.equal(downloads, newer ? 2 : 1, `${current} → ${candidate}`);
    assert.equal(controller.state.version, newer ? candidate : current);
    controller.dispose();
  }
});

test('staged-update refreshes disable the button during the check and restore it on failure', async () => {
  let time = 0, checks = 0;
  const pending = deferred<DesktopRelease | null>();
  const release: DesktopRelease = { version: '1.0.9', async download() {}, async install() {}, async close() {} };
  const controller = new UpdateController({ check: () => ++checks === 1 ? Promise.resolve(release) : pending.promise,
    async restart() { throw new Error('No click was accepted'); } }, () => {}, () => time);
  await controller.check(); time = 300_000;
  const checking = controller.check();
  assert.equal(controller.state.phase, 'checking'); assert.equal(updateButtonState(controller.state).busy, true);
  await controller.activate(); pending.reject(Error('Offline')); await checking;
  assert.deepEqual(controller.state, { phase: 'ready', version: '1.0.9' });
  controller.dispose();
});

test('an installed update awaiting a restart retry is never replaced or reinstalled', async () => {
  let time = 0, checks = 0, installs = 0, restarts = 0;
  const controller = new UpdateController({ async check() {
    checks++; return { version: '1.0.9', async download() {}, async install() { installs++; }, async close() {} };
  }, async restart() { if (++restarts === 1) throw Error('Restart failed'); } }, () => {}, () => time);
  await controller.check(); await controller.activate();
  assert.equal(controller.state.retry, 'restart'); time = 300_000;
  await controller.check(); assert.equal(checks, 1);
  await controller.activate(); assert.equal(installs, 1); assert.equal(restarts, 2);
  controller.dispose();
});

test('disposal during installation never initiates a later restart', async () => {
  const installed = deferred<void>(), started = deferred<void>();
  const f = fixture({ install: () => { started.resolve(); return installed.promise; } });
  await f.controller.check();
  const updating = f.controller.activate(); await started.promise;
  f.controller.dispose(); assert.equal(f.calls.close, 0);
  installed.resolve(); await updating;
  assert.equal(f.calls.restart, 0); assert.equal(f.calls.close, 1);
});

test('the verified-update action says Update and makes its restart behavior accessible', () => {
  const ready = updateButtonState({ phase: 'ready', version: '1.0.9' });
  assert.equal(ready.label, 'Update'); assert.equal(ready.busy, false);
  assert.match(ready.title, /Update to SessionGraph 1\.0\.9 and restart/);
  assert.equal(updateButtonState({ phase: 'downloading', version: '1.0.9', progress: 99 }).busy, true);
  assert.equal(updateButtonState({ phase: 'installing', version: '1.0.9' }).label, 'Installing');
  assert.equal(updateButtonState({ phase: 'restarting', version: '1.0.9' }).label, 'Restarting');
  assert.equal(updateButtonState({ phase: 'error', retry: 'download', error: 'Invalid signature' }).label, 'Update verification failed · Retry');
});
