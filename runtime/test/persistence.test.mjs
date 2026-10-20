import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PersistentProcessManager, restoreBackup } from '../persistence.mjs';
import { normalizeConfig, captureProcess } from '../pm2.mjs';
import { fixture } from './helpers.mjs';

test('encrypted config restores identically and reconcile is idempotent after a PM2 reset', async t => {
  const f = await fixture(t);
  f.manager.saveConfigs([f.config]);
  assert.deepEqual(await f.manager.reconcile(), { restored: 1, failed: 0, online: 0 });
  assert.deepEqual(f.pm2.starts[0], f.config);
  await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 1);
  f.pm2.apps = []; await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 2);
  assert.deepEqual(f.events.map(event => event.type), ['down','recovered','down','recovered']);
  assert.notEqual(f.store.processes()[0].config, JSON.stringify(f.config));
});
test('pausing is durable, stops all instances, suppresses events and survives a new manager', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]); await f.manager.reconcile();
  await f.manager.change('app','pause'); f.events.length = 0; f.pm2.apps = [];
  const restarted = new PersistentProcessManager({ ...f, notify: event => f.events.push(event) });
  await restarted.reconcile(); assert.equal(f.pm2.starts.length, 1); assert.equal(f.events.length, 0);
  await restarted.processEvent({ event: 'exit', process: { name: 'app' } }); assert.equal(f.events.length, 0);
  await restarted.change('app','resume'); await restarted.reconcile(); assert.equal(f.pm2.starts.length, 2);
});
test('disabled and removed configurations are never restored', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]);
  await f.manager.change('app','disable'); await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 0);
  await f.manager.change('app','enable'); await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 1);
  await f.manager.change('app','remove'); f.pm2.apps = []; await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 1);
});
test('paused state wins when an independent legacy PM2 startup resurrects an old dump', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]); await f.manager.change('app','pause');
  await f.pm2.start(f.config); await f.manager.reconcile();
  assert.equal(f.pm2.apps[0].pm2_env.status, 'stopped'); assert.equal(f.events.length, 0);
});
test('one failing app does not prevent other apps restoring; missing scripts enter a circuit', async t => {
  const f = await fixture(t);
  f.manager.saveConfigs([{ ...f.config, name: 'a-broken', script: path.join(f.root, 'missing.js') }, { ...f.config, name: 'b-good' }]);
  const result = await f.manager.reconcile(); assert.equal(result.failed, 1); assert.equal(result.restored, 1);
  assert.equal(f.store.processes()[0].last_status, 'errored');
  await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 1);
});
test('five restore failures in sixty seconds trip a circuit across manager restarts', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]); f.pm2.failures.add('app');
  for (let i = 0; i < 5; i++) { await f.manager.reconcile(); f.advance(1000); }
  const restarted = new PersistentProcessManager({ ...f, now: () => 1005000, notify: event => f.events.push(event) });
  await restarted.reconcile(); assert.equal(f.pm2.starts.length, 5); assert.equal(f.store.processes()[0].last_status, 'errored');
  assert.ok(f.events.some(event => event.type === 'crash_loop'));
});
test('PM2 internal restart deltas trip the same circuit and stop its autorestart loop', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]); await f.manager.reconcile();
  f.pm2.apps[0].pm2_env.restart_time = 5;
  await f.manager.reconcile(); assert.equal(f.store.processes()[0].last_status, 'errored'); assert.equal(f.pm2.apps[0].pm2_env.status, 'stopped');
});
test('partial cluster restore rebuilds the saved instance count without duplicates', async t => {
  const f = await fixture(t); f.manager.saveConfigs([{ ...f.config, exec_mode: 'cluster', instances: 3 }]);
  await f.manager.reconcile(); f.pm2.apps.pop(); await f.manager.reconcile();
  assert.equal(f.pm2.apps.length, 3); await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 2);
});
test('leases prevent overlapping cross-manager reconciliation', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]);
  let release; f.pm2.list = () => new Promise(resolve => { release = () => resolve([]); });
  const running = f.manager.reconcile();
  await assert.rejects(f.manager.reconcile(), /Another Neem operation/);
  release(); f.pm2.list = async () => f.pm2.apps; await running;
});
test('backup fallback reads encrypted configs and respects paused and errored flags', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config, { ...f.config, name: 'paused' }, { ...f.config, name: 'errored' }]);
  await f.manager.change('paused','pause'); f.store.run("UPDATE persistent_processes SET last_status='errored' WHERE name='errored'"); f.store.backup();
  await restoreBackup(f.root, f.vault, f.pm2, f.log); await restoreBackup(f.root, f.vault, f.pm2, f.log);
  assert.deepEqual(f.pm2.starts.map(c => c.name), ['app']);
  assert.ok(fs.readdirSync(path.join(f.root, 'backups')).length <= 5);
});
test('backups retain the latest committed pause even when wall clock is fixed or goes backwards', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]);
  const original = Date.now;
  try {
    Date.now = () => 42;
    await f.manager.change('app','pause');
    f.store.run("UPDATE persistent_processes SET last_error='latest marker' WHERE name='app'"); f.store.backup();
  } finally { Date.now = original; }
  await restoreBackup(f.root, f.vault, f.pm2, f.log); assert.equal(f.pm2.starts.length, 0);
  const files = fs.readdirSync(path.join(f.root, 'backups')).sort();
  const latest = JSON.parse(fs.readFileSync(path.join(f.root, 'backups', files.at(-1)), 'utf8'));
  assert.equal(latest.processes[0].paused, 1); assert.equal(latest.processes[0].last_error, 'latest marker');
});
test('save batch is transactional and cannot overwrite a duplicate name', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]);
  assert.throws(() => f.manager.saveConfigs([{ ...f.config, name: 'another' }, f.config]), /already saved/);
  assert.equal(f.store.processes().length, 1);
});
test('drift exposes changed fields with secret values redacted; update requires explicit action', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]); await f.manager.reconcile();
  f.pm2.apps[0].pm2_env.env.PORT = '4000';
  const diff = await f.manager.drift('app'); assert.ok(diff.changes.some(item => item.field === 'env'));
  assert.equal(diff.changes.find(item => item.field === 'env').saved.API_TOKEN, '[REDACTED]');
  assert.equal(f.vault.open(f.store.processes()[0].config).env.PORT, '3000');
  await f.manager.drift('app','update'); assert.equal(f.vault.open(f.store.processes()[0].config).env.PORT, '4000');
});
test('maintenance suppresses down alerts and restoration until maintenance ends', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]); f.store.set('maintenance_until', 1100000);
  await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 0); assert.equal(f.events.length, 0);
  f.advance(100001); await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 1);
});
test('saving by PM2 id detects ambiguous name/id collisions and preserves cluster count', async t => {
  const f = await fixture(t); await f.pm2.start({ ...f.config, exec_mode: 'cluster', instances: 2 });
  await f.manager.save('1'); assert.equal(f.vault.open(f.store.processes()[0].config).instances, 2);
  assert.deepEqual(normalizeConfig(captureProcess(f.pm2.apps[0], f.pm2.apps)).args, f.config.args);
});
test('a quick crash recovered by PM2 before the next poll still emits a recovered event', async t => {
  const f = await fixture(t); f.manager.saveConfigs([f.config]); await f.manager.reconcile(); f.events.length = 0;
  await f.manager.processEvent({ event: 'exit', process: { name: 'app', restart_time: 1, exit_code: 1 } });
  f.pm2.apps[0].pm2_env.restart_time = 1;
  await f.manager.reconcile(); assert.deepEqual(f.events.map(event => event.type), ['down','recovered']);
  assert.equal(f.pm2.starts.length, 1);
});
