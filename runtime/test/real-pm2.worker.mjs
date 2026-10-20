import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../store.mjs';
import { Vault } from '../security.mjs';
import { PM2Adapter, loadPM2 } from '../pm2.mjs';
import { PersistentProcessManager } from '../persistence.mjs';
import { NotificationService } from '../notifications.mjs';

async function run() {
  // PM2_HOME does not isolate PM2's hardcoded Windows RPC/PUB named pipes.
  // Never run destructive daemon tests against the host's live Windows PM2.
  if (process.platform === 'win32') { console.log('SKIP: PM2 unavailable for safe Windows isolation'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neem integration '));
  // PM2 loads its paths at require-time. This worker owns only its temp daemon.
  process.env.PM2_HOME = path.join(root, 'isolated-pm2');
  let api;
  try { api = loadPM2(); } catch { fs.rmSync(root, { recursive: true, force: true }); console.log('SKIP: PM2 unavailable'); return; }
  const store = new Store(root), pm2 = new PM2Adapter(api);
  try {
    const vault = new Vault(root, { credentialStore: { async read() { return Buffer.alloc(32, 5).toString('base64'); } } }); await vault.unlock();
    const sent = [];
    const notifications = new NotificationService({ root, store, vault, provider: { async send(...args) { sent.push(args); } } });
    notifications.configure(`123456789:${'b'.repeat(35)}`, ['123']);
    const manager = new PersistentProcessManager({ store, vault, pm2, notify: event => notifications.send(event) });
    const script = path.join(root, 'app with spaces.js'); fs.writeFileSync(script, 'setInterval(()=>{},1000)');
    manager.saveConfigs([{ name: 'isolated-app', script, cwd: root, env: { PORT: '3077' }, args: ['two words'], autorestart: true, exec_mode: 'fork', instances: 1 }]);
    assert.equal((await manager.reconcile()).restored, 1);
    assert.equal((await manager.reconcile()).online, 1);
    const app = (await pm2.list())[0]; assert.equal(app.pm2_env.env.PORT, '3077'); assert.deepEqual(app.pm2_env.args, ['two words']);
    fs.writeFileSync(path.join(process.env.PM2_HOME, 'dump.pm2'), '{corrupted dump');
    await pm2.delete(app.pm_id); assert.equal((await manager.reconcile()).restored, 1);
    assert.equal((await pm2.list()).length, 1);
    await pm2.call('killDaemon');
    delete process.env.PM2_STATUS;
    assert.equal((await manager.reconcile()).restored, 1);
    assert.equal((await pm2.list()).length, 1);
    store.run('UPDATE notification_queue SET next_attempt=0'); await notifications.pump();
    assert.equal(sent.length, 1); assert.match(sent[0][2], /recovered/);
    await manager.change('isolated-app', 'pause'); await manager.reconcile(); assert.equal((await pm2.list())[0].pm2_env.status, 'stopped');
    console.log('isolated PM2 integration passed');
  } finally {
    try { await pm2.call('killDaemon'); }
    finally { await pm2.disconnect(); store.close(); fs.rmSync(root, { recursive: true, force: true }); }
  }
}
// PM2's killDaemon API leaves RPC retry timers alive. Its own CLI exits explicitly
// after shutdown; keep that behavior confined to this disposable test worker.
run().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
