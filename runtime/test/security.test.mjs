import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { Vault, redact, safeConfig } from '../security.mjs';
import { hidden } from '../cli.mjs';
import { fixture, token, password, treeFiles } from './helpers.mjs';

test('credentials and process env never appear in SQLite/WAL, dumps, backups, structured logs or public status', async t => {
  const f = await fixture(t); f.notifications.configure(token, ['123']); f.manager.saveConfigs([f.config]);
  f.pm2.failures.add('app'); await f.manager.reconcile();
  f.log('stack', { error: `request https://api.telegram.org/bot${token}/sendMessage ${password}`, token, nested: { value: password } });
  const status = JSON.stringify(f.notifications.status()); assert.ok(!status.includes(token));
  const rows = ['persistent_processes','notification_channels','notification_queue','notification_log','audit_log'].map(table => f.store.all(`SELECT * FROM ${table}`));
  const dump = JSON.stringify(rows); assert.ok(!dump.includes(token)); assert.ok(!dump.includes(password));
  for (const file of treeFiles(f.root)) {
    const bytes = fs.readFileSync(file);
    assert.ok(!bytes.includes(Buffer.from(token)), `token in ${file}`);
    assert.ok(!bytes.includes(Buffer.from(password)), `password in ${file}`);
  }
  const preview = JSON.stringify(safeConfig(f.config)); assert.ok(!preview.includes(token)); assert.ok(!preview.includes(password));
});
test('token rotation removes old encrypted credential; remove deletes credential, queue and rules', async t => {
  const f = await fixture(t); f.notifications.configure(token, ['123']); f.notifications.send({ type: 'down', app: 'app', at: 1000000 });
  const first = f.notifications.channel().encrypted_credential_ref;
  const replacement = `987654321:${'z'.repeat(35)}`;
  f.notifications.configure(replacement, ['123']);
  assert.ok(!fs.existsSync(path.join(f.root, first))); assert.equal(f.notifications.token(), replacement);
  const second = f.notifications.channel().encrypted_credential_ref;
  await f.notifications.remove(); assert.ok(!fs.existsSync(path.join(f.root, second)));
  for (const table of ['notification_channels','notification_queue','notification_rules']) assert.equal(f.store.get(`SELECT COUNT(*) n FROM ${table}`).n, 0);
  assert.ok(f.store.get("SELECT id FROM audit_log WHERE action='telegram.remove'"));
});
test('AES GCM rejects tampering, wrong keys and absent master keys', async t => {
  const f = await fixture(t); const blob = f.vault.seal(token), parsed = JSON.parse(blob);
  const data = Buffer.from(parsed.data, 'base64'); data[0] ^= 1; parsed.data = data.toString('base64');
  assert.throws(() => f.vault.open(JSON.stringify(parsed)));
  const other = new Vault(f.root, { credentialStore: { async read() { return null; } } });
  await assert.rejects(other.unlock(false), /Master key unavailable/);
  other.key = Buffer.alloc(32, 9); assert.throws(() => other.open(blob));
});
test('redaction covers Telegram tokens in URLs, multiline stacks, known env values and credentials in URLs', async () => {
  const result = redact(`Error: https://api.telegram.org/bot${token}/getMe\n at ${token}\npostgres://admin:pass@host/db`);
  assert.ok(!result.includes(token)); assert.ok(!result.includes('admin:pass')); assert.match(result, /REDACTED/);
  assert.doesNotThrow(() => JSON.stringify(safeConfig({ env: { PASSWORD: 'line\n"quoted"\\value' } })));
});
test('hidden credential prompts reject redirected input', () => {
  if (!process.stdin.isTTY) assert.throws(() => hidden('token'), /interactive terminal/);
});
test('secrets passed through stdin are absent from the child process command line', async t => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.on("data",()=>{}); setInterval(()=>{},1000)'], { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
  t.after(() => child.kill()); child.stdin.write(token);
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  let command;
  if (process.platform === 'win32') {
    command = execFileSync('powershell.exe', ['-NoProfile','-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${child.pid}').CommandLine`], { windowsHide: true, encoding: 'utf8' });
  } else command = execFileSync('ps', ['-p', String(child.pid), '-o', 'args='], { encoding: 'utf8' });
  assert.ok(command.includes('setInterval')); assert.ok(!command.includes(token));
});
