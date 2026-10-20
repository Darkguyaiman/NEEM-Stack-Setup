import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { formatResult, createPresenter } from '../output.mjs';
import { token } from './helpers.mjs';

const processRow = { name: 'my-app', live: ['online'], enabled: true, paused: false, saved_status: 'online', last_restored_at: null, last_error: null };
const telegram = { configured: true, enabled: true, operational: true, token: '1234…wxyz', chat_ids: ['123', '-456'], queued: 3, include_logs: false, last_success_at: null, last_error: null };
const plain = text => text.replace(/\x1b\[[0-9;]*m/g, '');

test('empty process and Telegram screens explain what to do next without JSON', () => {
  const apps = formatResult('processes', { processes: [] });
  assert.match(apps, /NO SAVED APPS/); assert.match(apps, /Save a PM2 app/); assert.doesNotMatch(apps, /"processes"|\{\s*"/);
  const alerts = formatResult('telegram', { configured: false });
  assert.match(alerts, /NOT SET UP/); assert.match(alerts, /Set up alerts/); assert.doesNotMatch(alerts, /false|configured/);
});
test('saved apps distinguish runtime status from recovery policy, including paused apps still online', () => {
  const result = formatResult('processes', { processes: [processRow, { ...processRow, name: 'paused-app', paused: true }, { ...processRow, name: 'cluster', live: ['online', 'stopped'] }, { ...processRow, name: 'disabled', enabled: false, live: [] }, { ...processRow, name: 'broken', saved_status: 'errored', last_error: 'Missing script', live: [] }] });
  assert.match(result, /APP\s+LIVE STATUS\s+RECOVERY/);
  assert.match(result, /paused-app\s+Online\s+Paused/);
  assert.match(result, /cluster\s+Partly online\s+Enabled/);
  assert.match(result, /disabled\s+Missing\s+Disabled/);
  assert.match(result, /Needs attention/); assert.match(result, /Missing script/);
});
test('PM2 unreachable does not misreport app status as missing', () => {
  const result = formatResult('processes', { processes: [processRow], pm2_error: 'PM2 connection timed out.' });
  assert.match(result, /my-app\s+Unknown/); assert.match(result, /PM2 unavailable/);
});
test('service status labels native backend and avoids claiming loaded or scheduled services are running', () => {
  const running = formatResult('service', { backend: 'TaskScheduler', installed: true, state: 'Running' });
  assert.match(running, /\[RUNNING\]/); assert.match(running, /Windows Task Scheduler/); assert.doesNotMatch(running, /"installed"|true/);
  const absent = formatResult('service', { backend: 'systemd-user', installed: false, state: 'absent' });
  assert.match(absent, /NOT INSTALLED/); assert.match(absent, /Install boot service/);
  for (const backend of ['cron', 'LaunchAgent (starts at login)', 'LaunchDaemon']) {
    const result = formatResult('service', { backend, installed: true, state: 'loaded' });
    assert.match(result, /INSTALLED/); assert.doesNotMatch(result, /\[RUNNING\]/);
  }
});
test('Telegram status formats masked credentials, destinations, queue and delivery errors safely', () => {
  const result = formatResult('telegram', telegram);
  assert.match(result, /ENABLED/); assert.match(result, /1234…wxyz/); assert.match(result, /123, -456/); assert.match(result, /Pending alerts\s+3/); assert.match(result, /Last delivered\s+Never/);
  assert.match(formatResult('telegram', { ...telegram, enabled: false }), /DISABLED/);
  assert.match(formatResult('telegram', { ...telegram, operational: false, token: 'unavailable' }), /NEEDS ATTENTION/);
  const failed = formatResult('telegram', { ...telegram, last_error: `Telegram request failed: ${token}` });
  assert.match(failed, /DELIVERY ISSUE/); assert.ok(!failed.includes(token));
  assert.ok(!formatResult('telegram', { ...telegram, token }).includes(token));
});
test('status screens wrap long names and errors within narrow terminal widths', () => {
  const cases = [
    ['processes', { processes: [{ ...processRow, name: 'application-with-a-very-long-name-'.repeat(3), last_error: 'missing-script-without-spaces-'.repeat(8), last_restored_at: '2026-10-20T12:00:00Z' }] }],
    ['service', { installed: true, backend: 'TaskScheduler', state: 'Running' }],
    ['telegram', { ...telegram, last_error: 'Temporary network issue. '.repeat(15) }],
    ['rules', [{ app_name: null, event_types: ['down','recovered','restore_failed'], cooldown_seconds: 300 }]],
    ['drift', { name: 'my-app', changes: [{ field: 'env', saved: { PORT: '3000' }, live: { PORT: '4000' } }] }]
  ];
  for (const width of [32, 48, 64, 80, 120]) for (const [view, data] of cases) {
    const output = plain(formatResult(view, data, { width, color: true }));
    for (const line of output.split('\n')) assert.ok(Array.from(line).length <= Math.min(width, 100), `${view}: ${line}`);
  }
});
test('restore, drift, maintenance and rules use readable summaries and next steps', () => {
  const restored = formatResult('reconcile', { restored: 2, online: 1, failed: 1 });
  assert.match(restored, /Restored\s+2/); assert.match(restored, /Failed\s+1/); assert.match(restored, /review errors/);
  assert.match(formatResult('drift', { name: 'my-app', changes: [] }), /IN SYNC/);
  const changed = formatResult('drift', { name: 'my-app', changes: [{ field: 'env', saved: { PORT: '3000' }, live: { PORT: '4000' } }] });
  assert.match(changed, /Saved\s+PORT: 3000/); assert.match(changed, /Live\s+PORT: 4000/);
  assert.match(formatResult('rules', [{ app_name: null, event_types: ['down','recovered'], cooldown_seconds: 300 }]), /App down, Recovered/);
  assert.match(formatResult('maintenance', { active: true, until: '2026-10-20T12:00:00Z' }), /suspended/);
});
test('JSON mode stays machine-readable and preserves only the masked credential', () => {
  let output = '';
  const present = createPresenter({ json: true, stream: { write: value => { output += value; } } });
  present('telegram', telegram);
  assert.equal(JSON.parse(output).token, '1234…wxyz');
  output = ''; present('telegram', { ...telegram, token }); assert.ok(!output.includes(token));
  output = ''; present('processes', { processes: [] }); assert.deepEqual(JSON.parse(output), { processes: [] });
});
test('plain output and terminal control characters do not allow application data to color the screen', () => {
  const result = formatResult('processes', { processes: [{ ...processRow, name: '\x1b[31mmy-app', last_error: `failure ${token}` }] });
  assert.ok(!result.includes('\x1b')); assert.ok(!result.includes(token)); assert.match(result, /my-app/);
});
test('only SQLite startup advisory is suppressed; other warnings are still emitted', async () => {
  const module = new URL('../sqlite.mjs', import.meta.url).href;
  const { stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(module)}); process.emitWarning('An important operational warning'); process.emitWarning('Another experimental warning', 'ExperimentalWarning');`], { windowsHide: true });
  assert.doesNotMatch(stderr, /SQLite is an experimental feature/);
  assert.match(stderr, /An important operational warning/); assert.match(stderr, /Another experimental warning/);
});
