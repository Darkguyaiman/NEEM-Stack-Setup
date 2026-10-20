import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramProvider } from '../notifications.mjs';
import { fixture, token } from './helpers.mjs';

const event = { type: 'down', app: 'app', at: 1000000, restarts: 1, summary: 'App missing' };
test('reconcile queues grouped down and recovery alerts and dedupes across queue restarts', async t => {
  const f = await fixture(t); f.notifications.configure(token, ['123']); f.manager.saveConfigs([f.config, { ...f.config, name: 'second' }]);
  await f.manager.reconcile(); assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 4);
  f.notifications.send(event); assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 4);
  f.advance(2100); await f.notifications.pump(); assert.equal(f.sends.length, 1);
  assert.match(f.sends[0][2], /app \| down/); assert.match(f.sends[0][2], /second \| recovered/);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 0);
});
test('offline delivery uses durable retry, delayed labeling and never blocks restoration', async t => {
  const f = await fixture(t); f.notifications.configure(token, ['123']);
  f.provider.send = async () => { throw new Error(`offline ${token}`); };
  f.notifications.send(event); f.advance(2100); await f.notifications.pump();
  assert.equal(f.store.get('SELECT attempts FROM notification_queue').attempts, 1);
  f.manager.saveConfigs([f.config]); await f.manager.reconcile(); assert.equal(f.pm2.starts.length, 1);
  f.provider.send = async (...args) => f.sends.push(args);
  f.advance(6000); await f.notifications.pump(); assert.match(f.sends[0][2], /\(delayed\)/);
  assert.match(f.sends[0][2], /1970/);
});
test('429 retry_after persists per-chat throttling and successful sends observe one second spacing', async t => {
  const f = await fixture(t); f.notifications.configure(token, ['123']);
  f.provider.send = async () => { const error = new Error('429'); error.rateLimited = true; error.retryAfter = 45; throw error; };
  f.notifications.send(event); f.advance(2100); await f.notifications.pump();
  const row = f.store.get('SELECT * FROM notification_queue'); assert.equal(row.next_attempt, 1047100);
  f.provider.send = async (...args) => f.sends.push(args);
  f.advance(44000); await f.notifications.pump(); assert.equal(f.sends.length, 0);
  f.advance(1000); await f.notifications.pump(); assert.equal(f.sends.length, 1);
});
test('per-app overrides, disabled channels, paused apps, and maintenance suppress alerts', async t => {
  const f = await fixture(t); f.notifications.configure(token, ['123']); f.manager.saveConfigs([f.config]);
  f.notifications.rules('app', ['recovered'], 300); f.notifications.send(event);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 0);
  f.notifications.rules('app', ['down'], 300); await f.manager.change('app','pause'); f.notifications.send(event);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 0);
  await f.manager.change('app','resume'); f.store.set('maintenance_until', 1100000); f.notifications.send(event);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 0);
  f.store.set('maintenance_until', 0); f.notifications.setEnabled(false); f.notifications.send(event);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 0);
});
test('queue is bounded; unknown chat ids are dropped and never contacted', async t => {
  const f = await fixture(t, { maxQueue: 3 }); f.notifications.configure(token, ['123']);
  for (let i = 0; i < 8; i++) f.notifications.send({ ...event, app: `app${i}` });
  assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 3);
  f.store.run("UPDATE notification_queue SET chat_id='999'"); f.advance(2100); await f.notifications.pump(); assert.equal(f.sends.length, 0);
});
test('still-down reminders use thirty minute spacing and persist dedupe', async t => {
  const f = await fixture(t); f.notifications.configure(token, ['123']); f.notifications.send(event);
  f.advance(300001); f.notifications.send({ ...event, reminder: true }); assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 1);
  f.advance(1500000); f.notifications.send({ ...event, reminder: true }); assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 2);
});
test('queued down alerts are dropped when an app is paused before delivery', async t => {
  const f = await fixture(t); f.notifications.configure(token, ['123']); f.manager.saveConfigs([f.config]);
  f.notifications.send(event); await f.manager.change('app', 'pause'); f.advance(2100); await f.notifications.pump();
  assert.equal(f.sends.length, 0); assert.equal(f.store.get('SELECT COUNT(*) n FROM notification_queue').n, 0);
});
test('Telegram uses only verified HTTPS endpoint, bounded timeout and plain text messages', async () => {
  const calls = [];
  const provider = new TelegramProvider({ fetchImpl: async (...args) => { calls.push(args); return { ok: true, json: async () => ({ ok: true, result: {} }) }; } });
  await provider.send(token, '123', '<script>_*[] & safe');
  assert.equal(calls[0][0], `https://api.telegram.org/bot${token}/sendMessage`);
  assert.equal(calls[0][1].redirect, 'error'); assert.ok(calls[0][1].signal);
  const body = JSON.parse(calls[0][1].body); assert.equal(body.parse_mode, undefined); assert.match(body.text, /<script>/);
  await assert.rejects(provider.request(token, 'getFile'), /Unsupported/);
});
test('Telegram API errors redact credential URLs and expose retry_after safely', async () => {
  const provider = new TelegramProvider({ fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ description: `https://api.telegram.org/bot${token}/sendMessage`, parameters: { retry_after: 18 } }) }) });
  await assert.rejects(provider.send(token, '123', 'test'), error => { assert.equal(error.retryAfter, 18); assert.equal(error.rateLimited, true); assert.ok(!error.message.includes(token)); return true; });
});
