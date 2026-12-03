import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { newerVersion } from '../src/update-controller';
import { LibraryError } from './library-query';

export interface CLIInstallation { root: string; desktopExecutable?: string }
export interface CLIUpdateResult { previousVersion: string; version: string; updated: boolean; method: 'npm' | 'desktop' }
type Run = (file: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number }) => Promise<{ stdout: string }>;
interface UpdateOptions {
  progress?: (message: string) => void;
  run?: Run;
  npmCli?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}
const run: Run = (file, args, options) => promisify(execFile)(file, args, { ...options, windowsHide: true, maxBuffer: 4_000_000 });
const releaseVersion = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value);
const failure = (message: string) => new LibraryError('UPDATE_FAILED', message);

/** Run npm's JS entry with this Node, including Windows, without a command shell. */
async function findNpm(root: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const candidates = [
    ...(env.npm_execpath && isAbsolute(env.npm_execpath) && env.npm_execpath.endsWith('npm-cli.js') ? [env.npm_execpath] : []),
    join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    join(dirname(root), 'npm/bin/npm-cli.js'),
    ...(env.PATH || '').split(delimiter).filter(Boolean).map(path => join(path, platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : 'npm')),
  ];
  for (const path of candidates) {
    try { const resolved = await realpath(path); if (resolved.endsWith('npm-cli.js') && (await stat(resolved)).isFile()) return resolved; }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) throw error; }
  }
  throw new LibraryError('UPDATE_INSTALLATION', 'npm was not found. Install npm alongside Node.js, then run ssg update again.');
}

async function updateNpm(root: string, previousVersion: string, options: Required<Pick<UpdateOptions, 'run' | 'env' | 'platform'>> & UpdateOptions): Promise<CLIUpdateResult> {
  const npm = options.npmCli || await findNpm(root, options.env, options.platform);
  const invoke = (args: string[], timeout = 60_000) => options.run(process.execPath, [npm, ...args], { env: options.env, timeout });
  let phase = 'locate the npm installation';
  try {
    const globalRoot = (await invoke(['root', '--global'])).stdout.trim();
    const prefix = (await invoke(['prefix', '--global'])).stdout.trim();
    const globalPackage = isAbsolute(globalRoot) ? await realpath(join(globalRoot, 'sessiongraph')).catch(() => undefined) : undefined;
    if (!isAbsolute(prefix) || globalPackage !== await realpath(root)) {
      throw new LibraryError('UPDATE_INSTALLATION', 'This copy is not the global npm installation. Use your package manager to update it, or run npx sessiongraph@latest.');
    }
    options.progress?.('Checking for the latest SessionGraph release…');
    phase = 'check the latest npm release';
    const version: unknown = JSON.parse((await invoke(['view', 'sessiongraph', 'dist-tags.latest', '--json'])).stdout);
    if (!releaseVersion(version)) throw failure('npm returned an invalid SessionGraph release version.');
    if (!newerVersion(version, previousVersion)) return { previousVersion, version: previousVersion, updated: false, method: 'npm' };
    options.progress?.(`Installing SessionGraph ${version}…`);
    phase = 'install the npm update; check npm permissions and retry';
    await invoke(['install', '--global', '--prefix', prefix, `sessiongraph@${version}`, '--no-audit', '--no-fund'], 15 * 60_000);
    phase = 'verify the installed npm update';
    const installed = JSON.parse((await options.run(process.execPath, [join(root, 'bin/sessiongraph.mjs'), '--version', '--json'], { env: options.env, timeout: 30_000 })).stdout);
    if (installed?.data?.version !== version) throw failure('The installed SessionGraph version does not match the requested update.');
    return { previousVersion, version, updated: true, method: 'npm' };
  } catch (error) {
    if (error instanceof LibraryError) throw error;
    throw failure(`Could not ${phase}.`);
  }
}

/** The native host verifies and installs its signed update, then refreshes its bundled CLI. */
async function updateDesktop(executable: string, previousVersion: string, options: Required<Pick<UpdateOptions, 'run' | 'env' | 'platform'>> & UpdateOptions): Promise<CLIUpdateResult> {
  if (!isAbsolute(executable)) throw new LibraryError('UPDATE_INSTALLATION', 'The desktop application path is invalid. Reopen the installed app to repair its CLI.');
  const directory = await mkdtemp(join(tmpdir(), 'sessiongraph-update-')), receipt = join(directory, 'result.json');
  const timeout = options.timeoutMs ?? 15 * 60_000;
  let processFailure: unknown, phase = '';
  try {
    const running = options.run(executable, ['--cli-update', receipt], {
      env: { ...options.env, ...(options.platform === 'linux' ? { APPIMAGE_EXTRACT_AND_RUN: '1' } : {}) }, timeout,
    }).catch(error => { processFailure = error; });
    // A running desktop instance receives the request via its single-instance
    // handler. Windows also hands installation to a separate installer process.
    // The receipt is written by the updated host after CLI setup completes.
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      let state: { state?: string; version?: string; error?: string } | undefined;
      try { state = JSON.parse(await readFile(receipt, 'utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw failure('Could not read the desktop update result.'); }
      if (state?.state === 'error') throw failure(state.error || 'The desktop update failed.');
      if (state?.state === 'ready') {
        if (!releaseVersion(state.version)) throw failure('The desktop updater returned an invalid version.');
        await running;
        if (processFailure) throw failure('The desktop updater did not finish successfully.');
        if (newerVersion(previousVersion, state.version)) throw failure('The desktop updater reported an older version than this CLI.');
        return { previousVersion, version: state.version, updated: state.version !== previousVersion, method: 'desktop' };
      }
      if (processFailure) throw failure('Could not run the desktop updater. Reopen the installed app and retry.');
      if (state?.state && state.state !== phase) {
        phase = state.state;
        options.progress?.(phase === 'downloading' ? `Downloading SessionGraph ${state.version}…`
          : phase === 'installing' ? `Installing SessionGraph ${state.version}…` : 'Checking for the latest SessionGraph release…');
      }
      await sleep(500);
    }
    throw failure('The desktop update has not finished. Check the installer and run ssg --version before retrying.');
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function updateCli(installation: CLIInstallation, version: string, options: UpdateOptions = {}): Promise<CLIUpdateResult> {
  if (!releaseVersion(version) || !isAbsolute(installation.root)) throw new LibraryError('UPDATE_INSTALLATION', 'Run ssg update from an installed SessionGraph release.');
  const settings = { ...options, run: options.run || run, env: options.env || process.env, platform: options.platform || process.platform };
  return installation.desktopExecutable ? updateDesktop(installation.desktopExecutable, version, settings) : updateNpm(installation.root, version, settings);
}
