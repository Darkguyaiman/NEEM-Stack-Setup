import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Store } from '../store.mjs';
import { Vault } from '../security.mjs';
import { createPlatform } from '../platform.mjs';
import { NotificationService } from '../notifications.mjs';
import { token } from './helpers.mjs';

async function cliFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neem CLI '));
  const source = fileURLToPath(new URL('../', import.meta.url));
  fs.cpSync(source, path.join(root, 'runtime'), { recursive: true, filter: file => {
    const relative = path.relative(source, file); return relative !== 'test' && !relative.startsWith(`test${path.sep}`);
  } });
  const state = path.join(root, '.neem'); fs.mkdirSync(state, { mode: 0o700 });
  await createPlatform(state).protectDirectory({ initialize: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const key = Buffer.alloc(32, 27).toString('base64'), vault = new Vault(state, null); vault.key = Buffer.from(key, 'base64');
  const run = (args, master = key) => {
    const env = { ...process.env, PM2_HOME: path.join(root, 'never-start-pm2') };
    if (master) env.NEEM_MASTER_KEY = master; else delete env.NEEM_MASTER_KEY;
    return promisify(execFile)(process.execPath, [path.join(root, 'runtime','cli.mjs'), ...args], { env, windowsHide: true, timeout: 30000 });
  };
  return { root, state, vault, run };
}
test('CLI same-key import/export preserves paused state, excludes credentials and rolls back conflicts without starting PM2', async t => {
  const f = await cliFixture(t);
  const config = { name: 'cli-app', script: path.join(f.root, 'missing.js'), cwd: f.root, env: { API_TOKEN: token }, exec_mode: 'fork', instances: 1 };
  const input = path.join(f.root, 'input backup.json'), output = path.join(f.root, 'output backup.json');
  fs.writeFileSync(input, JSON.stringify({ version: 1, processes: [{ name: 'cli-app', config: f.vault.seal(config), enabled: 1, paused: 1, last_status: 'saved' }] }));
  await f.run(['persist','import',input]); await f.run(['persist','export',output]);
  assert.ok(!fs.readFileSync(output, 'utf8').includes(token));
  assert.equal(JSON.parse(fs.readFileSync(output)).processes[0].paused, 1);
  await assert.rejects(f.run(['persist','import',input]), /UNIQUE constraint failed/);
  const store = new Store(f.state); try { assert.equal(store.processes().length, 1); } finally { store.close(); }
  assert.ok(!fs.existsSync(path.join(f.root, 'never-start-pm2')));
});
test('CLI can delete the Telegram credential without a master key and never replaces a missing key', async t => {
  const f = await cliFixture(t), store = new Store(f.state);
  const notifications = new NotificationService({ root: f.state, store, vault: f.vault });
  notifications.configure(token, ['123']); const ref = notifications.channel().encrypted_credential_ref; store.close();
  const result = await f.run(['notify','telegram','remove'], null);
  assert.match(result.stdout, /removed/); assert.ok(!fs.existsSync(path.join(f.state, ref)));
  assert.ok(!fs.existsSync(path.join(f.state, 'master-key')));
  assert.ok(!result.stdout.includes(token)); assert.ok(!result.stderr.includes(token));
});
test('CLI empty list and Telegram status are readable and quiet, with explicit JSON available', async t => {
  const f = await cliFixture(t);
  const list = await f.run(['persist','list']); assert.match(list.stdout, /NO SAVED APPS/); assert.equal(list.stderr, '');
  const status = await f.run(['notify','telegram','status']); assert.match(status.stdout, /NOT SET UP/); assert.equal(status.stderr, '');
  const json = await f.run(['persist','list','--json']); assert.deepEqual(JSON.parse(json.stdout), { processes: [] }); assert.equal(json.stderr, '');
  assert.ok(!fs.existsSync(path.join(f.root, 'never-start-pm2')));
});
