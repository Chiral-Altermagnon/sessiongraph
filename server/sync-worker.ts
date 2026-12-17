import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CLIInstallation } from './cli-update';
import { fingerprint, LibraryError } from './library-query';

type Action = 'enable' | 'disable' | 'restart' | 'repair';
export type ManageWorker = (path: string, action: Action) => Promise<void>;
type Run = (file: string, args: string[]) => Promise<void>;
const execute: Run = async (file, args) => { await promisify(execFile)(file, args, { timeout: 20_000, windowsHide: true }); };
const xml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const systemd = (s: string) => `"${s.replace(/["\\]/g, '\\$&').replaceAll('%', '%%')}"`;
const ps = (s: string) => `'${s.replaceAll("'", "''")}'`;
const encoded = (s: string) => Buffer.from(s, 'utf16le').toString('base64');

/** One per-user login job per library. The desktop wrapper stays at the same
 * path across upgrades. Never put credentials or the invoking shell's env in a job. */
export function workerManager(installation: CLIInstallation | undefined, options: {
  platform?: NodeJS.Platform; home?: string; run?: Run;
} = {}): ManageWorker {
  const { platform = process.platform, home = homedir(), run = execute } = options;
  return async (path, action) => {
    const directory = dirname(resolve(path));
    const name = `ai.sessiongraph.watch.${fingerprint(directory).slice(0, 16)}`;
    const marker = `SessionGraph managed sync: ${name}`;
    const windows = platform === 'win32';
    const args = !installation ? [] : installation.desktopExecutable
      ? [resolve(installation.root, '../../bin', windows ? 'ssg.cmd' : 'ssg')]
      : [process.execPath, join(installation.root, 'bin/sessiongraph.mjs')];
    args.push('watch', '--data-dir', directory);
    const remove = action === 'disable', restart = action === 'restart';
    try {
      if (!remove && !installation) throw Error();
      if (args.some(s => /[\x00-\x1f]/.test(s))) throw Error();
      if (windows) {
        if (!remove && installation?.desktopExecutable && args.some(arg => /[%&|<>^!"]/.test(arg))) throw Error();
        const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
        const command = `& ${args.map(ps).join(' ')}; exit $LASTEXITCODE`;
        const script = `
$ErrorActionPreference = 'Stop'
$name = ${ps(name)}
$task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($task -and $task.Description -ne ${ps(marker)}) { throw 'Unexpected task' }
if ($task -and ${remove || restart || action === 'repair' ? '$true' : '$false'}) { Stop-ScheduledTask -TaskName $name }
${remove ? 'if ($task) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }' : `
${restart ? 'if (!$task) { exit 0 }' : `
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute ${ps(powershell)} -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded(command)}'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description ${ps(marker)} -Force | Out-Null`}
Start-ScheduledTask -TaskName $name`}`;
        await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(script)]);
        return;
      }
      const mac = platform === 'darwin';
      if (!mac && platform !== 'linux') throw Error();
      const unit = `${name}.service`;
      const file = mac ? join(home, 'Library/LaunchAgents', `${name}.plist`)
        : join(!options.home && process.env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd/user', unit);
      const info = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (!info && (remove || restart)) return;
      if (info && !info.isFile()) throw Error();
      const before = info && await readFile(file, 'utf8');
      if (before !== undefined && !before.includes(marker)) throw Error();
      const contents = mac ? `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${marker} -->
<plist version="1.0"><dict>
<key>Label</key><string>${name}</string>
<key>ProgramArguments</key><array>${args.map(a => `<string>${xml(a)}</string>`).join('')}</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>30</integer>
</dict></plist>
` : `# ${marker}
[Unit]
Description=SessionGraph synchronization
[Service]
ExecStart=:${args.map(systemd).join(' ')}
Restart=on-failure
RestartSec=30
[Install]
WantedBy=default.target
`;
      const changed = !restart && before !== contents;
      if (!remove && changed) {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const temp = `${file}.${randomUUID()}`;
        try {
          await writeFile(temp, contents, { flag: 'wx', mode: 0o600 });
          await rename(temp, file);
        } finally { await rm(temp, { force: true }); }
      }
      if (mac) {
        const domain = `gui/${process.getuid?.() ?? 0}`, target = `${domain}/${name}`;
        const launch = (...params: string[]) => run('/bin/launchctl', params);
        let loaded = await launch('print', target).then(() => true, () => false);
        if (loaded && (remove || changed || action === 'repair')) {
          await launch('bootout', target);
          loaded = false;
        }
        if (remove) await rm(file);
        else if (!loaded) await launch('bootstrap', domain, file);
        else if (restart) await launch('kickstart', '-k', target);
      } else {
        const ctl = (...params: string[]) => run('systemctl', ['--user', ...params]);
        if (remove) {
          await ctl('disable', '--now', unit);
          await rm(file);
          await ctl('daemon-reload');
        } else {
          if (!restart) {
            await ctl('daemon-reload');
            await ctl('enable', unit);
          }
          await ctl(restart || changed || action === 'repair' ? 'restart' : 'start', unit);
        }
      }
    } catch {
      throw new LibraryError('SYNC_WORKER', `Could not ${remove ? 'remove' : 'start'} the login worker. Run ssg doctor --repair or use ssg watch in the foreground.`);
    }
  };
}
