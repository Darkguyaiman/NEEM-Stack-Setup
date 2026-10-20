import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from './security.mjs';

// All external processes use argument arrays; secrets travel only through stdin.
export function execute(file, args = [], input = '', timeout = 20000) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${path.basename(file)} timed out.`)); }, timeout);
    child.stdout.on('data', data => { if (out.length < 1024 * 1024) out += data; });
    child.stderr.on('data', data => { if (err.length < 8192) err += data; });
    child.stdin.on('error', () => {});
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`${path.basename(file)} failed (${code}). ${err.slice(-1000)}`));
    });
    child.stdin.end(input);
  });
}
export function findExecutable(name, platform = process.platform) {
  const suffixes = platform === 'win32' ? ['', '.exe', '.cmd', '.ps1'] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) for (const suffix of suffixes) {
    const file = path.join(dir.replace(/^"|"$/g, ''), name + suffix);
    try { fs.accessSync(file, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); return file; } catch {}
  }
  return null;
}
const psQuote = value => `'${String(value).replaceAll("'", "''")}'`;
const shQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const unitQuote = value => `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$').replaceAll('\n', '\\n')}"`;

export class PlatformAdapter {
  constructor(root, { run = execute, platform = process.platform, home = os.homedir(), uid = process.getuid?.(), which = findExecutable } = {}) {
    this.root = root; this.run = run; this.platform = platform; this.home = home;
    this.uid = uid; this.which = which;
    this.identity = crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 12);
    this.name = `neem-${this.identity}`;
    this.entry = fileURLToPath(new URL('./cli.mjs', import.meta.url));
    this.credentialStore = new CredentialStore(this);
  }
  resolveShell() { return this.platform === 'win32' ? (process.env.ComSpec || findExecutable('cmd', this.platform)) : findExecutable('bash'); }
  normalizePath(value) { return (this.platform === 'win32' ? path.win32 : path.posix).normalize(value); }
  async bootId() {
    if (this.platform === 'linux') return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (this.platform === 'darwin') return this.run('sysctl', ['-n', 'kern.bootsessionuuid']);
    return this.powershell('(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks.ToString()');
  }
  async powershell(script) {
    const guarded = `$ErrorActionPreference='Stop'\n$ProgressPreference='SilentlyContinue'\ntry {\n${script}\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
    return this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(guarded, 'utf16le').toString('base64')]);
  }
  async protectDirectory({ initialize = false } = {}) {
    if (this.platform !== 'win32') {
      const stat = fs.lstatSync(this.root);
      if (stat.isSymbolicLink() || stat.uid !== process.getuid()) throw new Error('Neem state must be owned by the current service account, and must not be a symlink.');
      fs.chmodSync(this.root, 0o700); return;
    }
    await this.powershell(`$ErrorActionPreference='Stop'
$p=${psQuote(this.root)}
$dir=New-Object IO.DirectoryInfo($p)
if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Neem state cannot be a junction or symlink.' }
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$sections=[Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner
$acl=$dir.GetAccessControl($sections)
$owner=$acl.GetOwner([Security.Principal.SecurityIdentifier])
if ($owner.Value -ne $sid.Value -and -not ${initialize ? '$true' : '$false'}) { throw 'Neem state belongs to a different account. Run as the PM2 service owner.' }
if ($owner.Value -ne $sid.Value) { $acl.SetOwner($sid) }
$acl.SetAccessRuleProtection($true,$false)
foreach ($rule in $acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])) { $acl.RemoveAccessRuleSpecific($rule) }
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
$systemSid=New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($systemSid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
$dir.SetAccessControl($acl)
`);
  }
  context() {
    return { PATH: process.env.PATH, HOME: this.home, PM2_HOME: process.env.PM2_HOME || path.join(this.home, '.pm2'), owner: os.userInfo().username };
  }
  saveContext() { atomicWrite(path.join(this.root, 'service-context.json'), JSON.stringify(this.context())); }
  async installBootService() { throw new Error('Unsupported OS.'); }
  async uninstallBootService() { throw new Error('Unsupported OS.'); }
  async isBootServiceInstalled() { throw new Error('Unsupported OS.'); }
}

class CredentialStore {
  constructor(adapter) { this.adapter = adapter; this.file = path.join(adapter.root, 'master-key'); }
  async read() {
    const a = this.adapter;
    if (a.platform === 'win32') {
      if (!fs.existsSync(this.file)) return null;
      return a.powershell(`$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$b=[IO.File]::ReadAllBytes(${psQuote(this.file)})
[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'LocalMachine'))
`);
    }
    if (a.platform === 'darwin') {
      try { return await a.run('security', ['find-generic-password', '-a', os.userInfo().username, '-s', a.name, '-w']); }
      catch { return null; }
    }
    if (fs.existsSync(this.file)) {
      const stat = fs.lstatSync(this.file);
      if (stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Master key must be an owner-only regular file (chmod 600).');
      return fs.readFileSync(this.file, 'utf8').trim();
    }
    if (findExecutable('secret-tool')) {
      try { return await a.run('secret-tool', ['lookup', 'application', 'neem', 'instance', a.identity]); } catch {}
    }
    return null;
  }
  async write(value) {
    const a = this.adapter;
    if (a.platform === 'win32') {
      // Machine-scope DPAPI supports the passwordless startup task. The directory
      // ACL limits access to the service user and SYSTEM.
      const protectedValue = await a.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "Add-Type -AssemblyName System.Security; $v=[Console]::In.ReadToEnd(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v),$null,'LocalMachine'))"], value);
      atomicWrite(this.file, Buffer.from(protectedValue, 'base64')); return;
    }
    if (a.platform === 'darwin') {
      // security's interactive command parser accepts stdin; no key in argv.
      const quote = x => `"${x.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
      await a.run('security', ['-i'], `add-generic-password -U -a ${quote(os.userInfo().username)} -s ${quote(a.name)} -w ${quote(value)}\n`);
      if (await this.read() !== value) throw new Error('Keychain did not retain the Neem key. Unlock the service account keychain.');
      return;
    }
    if (findExecutable('secret-tool')) {
      try {
        await a.run('secret-tool', ['store', '--label=Neem runtime key', 'application', 'neem', 'instance', a.identity], `${value}\n`);
        if (await this.read() === value) return;
      } catch {}
    }
    atomicWrite(this.file, value);
  }
}

export class LinuxAdapter extends PlatformAdapter {
  get unitFile() { return path.join(this.home, '.config', 'systemd', 'user', `${this.name}.service`); }
  async installBootService() {
    this.saveContext();
    if (this.which('systemctl')) {
      fs.mkdirSync(path.dirname(this.unitFile), { recursive: true, mode: 0o700 });
      const context = this.context();
      const env = Object.entries(context).filter(([key]) => key !== 'owner').map(([key, value]) => `Environment=${unitQuote(`${key}=${value}`)}`).join('\n');
      atomicWrite(this.unitFile, `[Unit]\nDescription=Neem persistent process watchdog\n[Service]\nType=simple\nExecStart=${unitQuote(process.execPath)} ${unitQuote(this.entry)} daemon\nWorkingDirectory=${unitQuote(path.dirname(this.root))}\n${env}\nRestart=always\nRestartSec=10\nUMask=0077\n[Install]\nWantedBy=default.target\n`);
      try {
        await this.run('loginctl', ['enable-linger', os.userInfo().username]);
        await this.run('systemctl', ['--user', 'daemon-reload']);
        await this.run('systemctl', ['--user', 'enable', '--now', `${this.name}.service`]);
      } catch { throw new Error('User boot service needs a working systemd user session and lingering. Ask an administrator to run loginctl enable-linger for your account, then retry service install as that account.'); }
      return;
    }
    let current = '';
    try { current = await this.run('crontab', ['-l']); } catch {}
    const marker = `# ${this.name}`;
    const launcher = path.join(this.root, 'cron-service.sh');
    const enabled = path.join(this.root, 'cron-enabled');
    atomicWrite(enabled, 'enabled');
    atomicWrite(launcher, `#!/bin/sh\nwhile test -f ${shQuote(enabled)}; do\n  ${shQuote(process.execPath)} ${shQuote(this.entry)} daemon\n  sleep 10\ndone\n`);
    fs.chmodSync(launcher, 0o700);
    const command = `${shQuote(this.resolveShell() || 'sh')} ${shQuote(launcher)}`;
    if (/[\n\r%]/.test(command)) throw new Error('Cron fallback cannot represent this project path. Use systemd.');
    const lines = current.split('\n').filter(line => !line.endsWith(marker));
    await this.run('crontab', ['-'], `${lines.join('\n')}\n@reboot ${command} ${marker}\n`);
  }
  async uninstallBootService() {
    if (fs.existsSync(this.unitFile)) {
      await this.run('systemctl', ['--user', 'disable', '--now', `${this.name}.service`]);
      fs.unlinkSync(this.unitFile); await this.run('systemctl', ['--user', 'daemon-reload']);
    } else {
      fs.rmSync(path.join(this.root, 'cron-enabled'), { force: true });
      let current = ''; try { current = await this.run('crontab', ['-l']); } catch { return; }
      await this.run('crontab', ['-'], `${current.split('\n').filter(line => !line.endsWith(`# ${this.name}`)).join('\n')}\n`);
      const lock = path.join(this.root, 'daemon.lock');
      if (fs.existsSync(lock)) {
        const { pid } = JSON.parse(fs.readFileSync(lock, 'utf8'));
        if (Number.isInteger(pid) && pid > 0) {
          let command = ''; try { command = await this.run('ps', ['-p', String(pid), '-o', 'args=']); } catch {}
          if (command.includes(this.entry) && command.includes('daemon')) process.kill(pid, 'SIGTERM');
        }
      }
    }
  }
  async isBootServiceInstalled() {
    if (fs.existsSync(this.unitFile)) {
      let state = 'inactive'; try { state = await this.run('systemctl', ['--user', 'is-active', `${this.name}.service`]); } catch {}
      return { installed: true, backend: 'systemd-user', state };
    }
    let current = ''; try { current = await this.run('crontab', ['-l']); } catch {}
    return { installed: current.includes(`# ${this.name}`), backend: 'cron', state: 'check daemon logs' };
  }
}

export class MacOSAdapter extends PlatformAdapter {
  get system() { return this.uid === 0; }
  get plistFile() { return path.join(this.system ? path.join(path.parse(this.home).root, 'Library', 'LaunchDaemons') : path.join(this.home, 'Library', 'LaunchAgents'), `${this.name}.plist`); }
  get domain() { return this.system ? 'system' : `gui/${this.uid}`; }
  async installBootService() {
    this.saveContext(); fs.mkdirSync(path.dirname(this.plistFile), { recursive: true });
    const env = Object.entries(this.context()).filter(([key]) => key !== 'owner').map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join('');
    atomicWrite(this.plistFile, `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${this.name}</string><key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(this.entry)}</string><string>daemon</string></array><key>EnvironmentVariables</key><dict>${env}</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer><key>Umask</key><integer>63</integer></dict></plist>`);
    try { await this.run('launchctl', ['bootstrap', this.domain, this.plistFile]); }
    catch (error) { try { await this.run('launchctl', ['print', `${this.domain}/${this.name}`]); } catch { throw error; } }
  }
  async uninstallBootService() {
    if (!fs.existsSync(this.plistFile)) return;
    await this.run('launchctl', ['bootout', this.domain, this.plistFile]); fs.unlinkSync(this.plistFile);
  }
  async isBootServiceInstalled() {
    let state = 'unloaded'; try { await this.run('launchctl', ['print', `${this.domain}/${this.name}`]); state = 'loaded'; } catch {}
    return { installed: fs.existsSync(this.plistFile), backend: this.system ? 'LaunchDaemon' : 'LaunchAgent (starts at login)', state };
  }
}

export class WindowsAdapter extends PlatformAdapter {
  taskScript(action) {
    const name = psQuote(this.name);
    const taskArgs = psQuote(`"${this.entry}" daemon`);
    const common = `$ErrorActionPreference='Stop'\n$name=${name}\n`;
    if (action === 'status') return common + `$t=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue; if ($t) { @{installed=$true;backend='TaskScheduler';state=[string]$t.State}|ConvertTo-Json -Compress } else { '{"installed":false,"backend":"TaskScheduler","state":"absent"}' }`;
    if (action === 'uninstall') return common + `if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $name; Unregister-ScheduledTask -TaskName $name -Confirm:$false }`;
    return common + `$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$existing=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($existing -and $existing.Principal.UserId -ne $user -and $existing.Principal.UserId -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'Task belongs to another account.' }
$action=New-ScheduledTaskAction -Execute ${psQuote(process.execPath)} -Argument ${taskArgs} -WorkingDirectory ${psQuote(path.dirname(this.root))}
$trigger=New-ScheduledTaskTrigger -AtStartup
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name
`;
  }
  async installBootService() {
    this.saveContext();
    try { await this.powershell(this.taskScript('install')); }
    catch { throw new Error('Task Scheduler startup registration needs administrator rights for the SAME account that owns PM2. Open an elevated terminal as that account and retry.'); }
  }
  async uninstallBootService() { await this.powershell(this.taskScript('uninstall')); }
  async isBootServiceInstalled() { return JSON.parse(await this.powershell(this.taskScript('status'))); }
}
export function createPlatform(root, options = {}) {
  const platform = options.platform || process.platform;
  const Adapter = { linux: LinuxAdapter, darwin: MacOSAdapter, win32: WindowsAdapter }[platform];
  if (!Adapter) throw new Error(`Unsupported platform: ${platform}`);
  return new Adapter(root, options);
}
