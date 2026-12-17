import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { updateCli } from '../server/cli-update';
import { runCli } from '../server/cli';

type Options = NonNullable<Parameters<typeof updateCli>[2]>;
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-cli-update-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const prefix = join(directory, 'prefix with spaces'), globalRoot = join(prefix, 'lib', 'node_modules'), root = join(globalRoot, 'sessiongraph');
  await mkdir(root, { recursive: true });
  return { directory, prefix, globalRoot, root };
}

test('npm update pins the latest release in the active prefix and verifies its launcher', async t => {
  const { directory, prefix, globalRoot, root } = await fixture(t);
  const npmCli = join(directory, 'npm-cli.js'), calls: string[][] = [], progress: string[] = [];
  const env = { PATH: '/fixture/bin' };
  const result = await updateCli({ root }, '1.2.3', { npmCli, env, progress: message => progress.push(message),
    run: async (file, args, options) => {
      assert.equal(file, process.execPath); assert.equal(options.env, env); calls.push(args);
      if (args[0] !== npmCli) {
        assert.deepEqual(args, [join(root, 'bin/sessiongraph.mjs'), '--version', '--json']);
        return { stdout: JSON.stringify({ data: { version: '1.3.0' } }) };
      }
      if (args[1] === 'root') return { stdout: globalRoot + '\n' };
      if (args[1] === 'prefix') return { stdout: prefix + '\n' };
      if (args[1] === 'view') return { stdout: '"1.3.0"' };
      assert.deepEqual(args.slice(1), ['install', '--global', '--prefix', prefix, 'sessiongraph@1.3.0', '--no-audit', '--no-fund']);
      return { stdout: '' };
    },
  });
  assert.deepEqual(result, { previousVersion: '1.2.3', version: '1.3.0', updated: true, method: 'npm' });
  assert.equal(calls.length, 5); assert.equal(progress.length, 2);
});

test('npm update skips current or older releases and rejects invalid metadata and failed installs', async t => {
  const { root, prefix, globalRoot } = await fixture(t);
  for (const scenario of ['current', 'older', 'invalid', 'registry', 'install', 'verification'] as const) {
    let installs = 0, verifications = 0;
    const run: Options['run'] = async (_, args) => {
      if (args[0] !== 'npm-cli.js') { verifications++; return { stdout: '{"data":{"version":"1.0.0"}}' }; }
      if (args[1] === 'root') return { stdout: globalRoot };
      if (args[1] === 'prefix') return { stdout: prefix };
      if (args[1] === 'view') {
        if (scenario === 'registry') throw new Error('network failure');
        return { stdout: JSON.stringify(scenario === 'current' ? '1.2.3' : scenario === 'older' ? '1.0.0' : scenario === 'invalid' ? 'latest' : '1.3.0') };
      }
      installs++;
      if (scenario === 'install') throw new Error('permission failure');
      return { stdout: '' };
    };
    const result = updateCli({ root }, '1.2.3', { npmCli: 'npm-cli.js', run });
    if (scenario === 'current' || scenario === 'older') {
      assert.deepEqual(await result, { previousVersion: '1.2.3', version: '1.2.3', updated: false, method: 'npm' });
    } else await assert.rejects(result, { code: 'UPDATE_FAILED' });
    assert.equal(installs, ['install', 'verification'].includes(scenario) ? 1 : 0);
    assert.equal(verifications, scenario === 'verification' ? 1 : 0);
  }
});

test('npm update rejects a local or one-off installation before checking or installing releases', async t => {
  const { directory, root, prefix, globalRoot } = await fixture(t);
  const local = join(directory, 'local'); await mkdir(local);
  for (const npmRoot of [globalRoot, join(directory, 'absent')]) {
    await assert.rejects(updateCli({ root: local }, '1.2.3', { npmCli: 'npm-cli.js', run: async (_, args) => {
      assert.ok(['root', 'prefix'].includes(args[1]));
      return { stdout: args[1] === 'root' ? npmRoot : prefix };
    } }), { code: 'UPDATE_INSTALLATION' });
  }
  await assert.rejects(updateCli({ root }, 'development'), { code: 'UPDATE_INSTALLATION' });
  await assert.rejects(updateCli({ root: 'relative' }, '1.2.3'), { code: 'UPDATE_INSTALLATION' });
});

test('npm update resolves the package root through a symlinked prefix', async t => {
  const { directory, root, prefix, globalRoot } = await fixture(t);
  const linked = join(directory, 'linked-prefix');
  await symlink(prefix, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await updateCli({ root: join(linked, 'lib', 'node_modules', 'sessiongraph') }, '1.2.3', {
    npmCli: 'npm-cli.js', run: async (_, args) => ({ stdout: args[1] === 'root' ? globalRoot : args[1] === 'prefix' ? prefix : '"1.2.3"' }),
  });
  assert.equal(result.updated, false);
});

// Match the native host's write-and-rename handoff. The CLI starts reading
// while the launcher is running, including during the very first write.
async function publishReceipt(receipt: string, contents: string) {
  await writeFile(receipt + '.tmp', contents);
  await rename(receipt + '.tmp', receipt);
}

test('desktop update waits for a completion receipt after launcher forwarding or installer exit', async t => {
  const { directory, root } = await fixture(t), desktopExecutable = join(directory, 'SessionGraph');
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    let receipt = '';
    let finishing = Promise.resolve();
    const result = updateCli({ root, desktopExecutable }, '1.2.3', { platform, timeoutMs: 5_000, run: async (file, args, options) => {
      assert.equal(file, desktopExecutable); assert.equal(args[0], '--cli-update'); receipt = args[1];
      if (platform === 'linux') assert.equal(options.env.APPIMAGE_EXTRACT_AND_RUN, '1');
      await publishReceipt(receipt, JSON.stringify({ state: 'installing', version: '1.3.0' }));
      return { stdout: '' };
    }, progress: () => {
      // The launcher has exited, but a forwarded instance or installer finishes later.
      finishing = publishReceipt(receipt, JSON.stringify({ state: 'ready', version: '1.3.0' }));
    } });
    assert.deepEqual(await result, { previousVersion: '1.2.3', version: '1.3.0', updated: true, method: 'desktop' });
    await finishing;
    await assert.rejects(access(dirname(receipt)));
  }
});

test('desktop update reports current versions and propagates failed or unverifiable completion', async t => {
  const { directory, root } = await fixture(t), desktopExecutable = join(directory, 'SessionGraph');
  for (const scenario of ['current', 'error', 'invalid', 'older', 'process', 'malformed', 'missing'] as const) {
    let receipt = '';
    const result = updateCli({ root, desktopExecutable }, '1.2.3', { timeoutMs: scenario === 'missing' ? 100 : 5_000, run: async (_, args) => {
      receipt = args[1];
      if (scenario === 'process') throw new Error('could not start');
      if (scenario !== 'missing') await publishReceipt(receipt, scenario === 'malformed' ? '{' : JSON.stringify(scenario === 'error'
        ? { state: 'error', error: 'Signature verification failed.' }
        : { state: 'ready', version: scenario === 'current' ? '1.2.3' : scenario === 'older' ? '1.0.0' : 'invalid' }));
      return { stdout: '' };
    } });
    if (scenario === 'current') assert.deepEqual(await result, { previousVersion: '1.2.3', version: '1.2.3', updated: false, method: 'desktop' });
    else await assert.rejects(result, { code: 'UPDATE_FAILED' });
    await assert.rejects(access(dirname(receipt)));
  }
});

test('CLI update routes before library access and keeps JSON output to one result', async t => {
  const { root } = await fixture(t);
  for (const json of [true, false]) {
    let out = '', err = '';
    const code = await runCli(['update', ...(json ? ['--json'] : [])], {
      version: '1.2.3', installation: { root }, stdout: text => out += text, stderr: text => err += text,
      openLibrary: () => { throw new Error('Software updates must not open a library'); },
      update: async (installation, version, progress) => {
        assert.equal(installation.root, root); assert.equal(version, '1.2.3');
        progress('Installing…');
        return { previousVersion: version, version: '1.3.0', updated: true, method: 'npm' };
      },
    });
    assert.equal(code, 0);
    if (json) { assert.equal(JSON.parse(out).data.version, '1.3.0'); assert.equal(err, ''); }
    else { assert.match(out, /Updated SessionGraph from 1.2.3 to 1.3.0/); assert.match(err, /Installing/); }
  }
  for (const args of [['update', '--json'], ['update', '--data-dir', root, '--json']]) {
    let output = '';
    assert.equal(await runCli(args, { stdout: text => output += text, openLibrary: () => { throw new Error('unexpected database access'); } }), args.includes('--data-dir') ? 2 : 1);
    assert.equal(JSON.parse(output).error.code, args.includes('--data-dir') ? 'INVALID_ARGUMENT' : 'UPDATE_INSTALLATION');
  }
});
