import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPlatform, LinuxAdapter, MacOSAdapter, WindowsAdapter } from '../platform.mjs';

function adapterFixture(t, platform, handler = async () => '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neem-platform-'));
  const calls = [];
  const adapter = createPlatform(root, { platform, home: root, run: async (...args) => { calls.push(args); return handler(...args); } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { adapter, calls, root };
}
test('platform dispatch and native path normalization work independently of host OS', t => {
  const { adapter: win } = adapterFixture(t, 'win32'); assert.ok(win instanceof WindowsAdapter);
  assert.equal(win.normalizePath('D:/app/../server/file.js'), 'D:\\server\\file.js');
  assert.ok(adapterFixture(t, 'linux').adapter instanceof LinuxAdapter);
  assert.ok(adapterFixture(t, 'darwin').adapter instanceof MacOSAdapter);
  assert.throws(() => createPlatform('state', { platform: 'other' }), /Unsupported/);
});
test('Windows boot service uses current user, startup trigger, limited S4U and duplicate suppression', async t => {
  const { adapter, calls } = adapterFixture(t, 'win32');
  await adapter.installBootService(); await adapter.installBootService();
  const script = Buffer.from(calls[0][1].at(-1), 'base64').toString('utf16le');
  assert.match(script, /-AtStartup/); assert.match(script, /-LogonType S4U -RunLevel Limited/);
  assert.match(script, /-MultipleInstances IgnoreNew/); assert.match(script, /Task belongs to another account/);
  assert.match(script, /-Force/); assert.match(script, /catch .*exit 1/s);
  assert.ok(!script.includes('NEEM_MASTER_KEY'));
});
test('macOS plist uses XML-safe argument arrays and boot environment; install twice is idempotent', async t => {
  const { adapter } = adapterFixture(t, 'darwin');
  adapter.entry = '/Applications/Some & Project/neem/cli.mjs';
  // Exercise only a per-user plist even on root-run CI.
  Object.defineProperty(adapter, 'system', { value: false });
  adapter.uid = 501;
  await adapter.installBootService(); await adapter.installBootService();
  const plist = fs.readFileSync(adapter.plistFile, 'utf8');
  assert.match(plist, /Some &amp; Project/); assert.match(plist, /<key>ProgramArguments<\/key><array>/);
  assert.match(plist, /KeepAlive/); assert.match(plist, /PM2_HOME/);
  await adapter.uninstallBootService(); assert.ok(!fs.existsSync(adapter.plistFile));
});
test('Linux user systemd service enables lingering and uses escaped native argument lists', async t => {
  const { adapter, calls } = adapterFixture(t, 'linux');
  adapter.which = name => name === 'systemctl' ? '/some/prefix/systemctl' : null;
  adapter.entry = '/opt/project with spaces/cli.mjs';
  await adapter.installBootService(); await adapter.installBootService();
  const unit = fs.readFileSync(adapter.unitFile, 'utf8');
  assert.match(unit, /project with spaces/); assert.match(unit, /Restart=always/); assert.match(unit, /UMask=0077/);
  assert.ok(calls.some(call => call[0] === 'loginctl' && call[1][0] === 'enable-linger'));
  assert.ok(calls.some(call => call[0] === 'systemctl' && call[1].includes('--now')));
  await adapter.uninstallBootService(); assert.ok(!fs.existsSync(adapter.unitFile));
});
test('Linux cron fallback replaces only its own entry and safely handles percent signs in app paths', async t => {
  let content = '0 1 * * * unrelated-job';
  const { adapter } = adapterFixture(t, 'linux', async (file, args, input) => {
    if (file === 'crontab' && args[0] === '-l') return content;
    if (file === 'crontab') content = input;
    return '';
  });
  adapter.which = () => null;
  await adapter.installBootService(); await adapter.installBootService();
  assert.equal(content.split('\n').filter(line => line.startsWith('@reboot')).length, 1);
  assert.ok(content.includes('unrelated-job'));
  await adapter.uninstallBootService(); assert.ok(!content.includes('@reboot')); assert.ok(content.includes('unrelated-job'));
  adapter.entry = '/opt/path%with-expansion/cli.mjs'; await adapter.installBootService();
  assert.ok(!content.includes('path%with-expansion'));
  assert.ok(fs.readFileSync(path.join(adapter.root, 'cron-service.sh'), 'utf8').includes('path%with-expansion'));
});
test('Windows master key uses DPAPI; plaintext travels through stdin and never argv', async t => {
  const { adapter, calls } = adapterFixture(t, 'win32', async () => Buffer.from('ciphertext').toString('base64'));
  const secret = Buffer.alloc(32, 11).toString('base64');
  await adapter.credentialStore.write(secret);
  assert.equal(calls[0][2], secret); assert.ok(!JSON.stringify(calls[0][1]).includes(secret));
  assert.match(calls[0][1].at(-1), /ProtectedData.*Protect/); assert.equal(fs.readFileSync(adapter.credentialStore.file, 'utf8'), 'ciphertext');
});
test('macOS Keychain receives secret on stdin and checks successful round trip', async t => {
  const secret = Buffer.alloc(32, 12).toString('base64');
  const { adapter, calls } = adapterFixture(t, 'darwin', async (file, args) => args.includes('find-generic-password') ? secret : '');
  await adapter.credentialStore.write(secret);
  assert.deepEqual(calls[0][1], ['-i']); assert.ok(calls[0][2].includes(secret));
  assert.ok(!JSON.stringify(calls.map(call => call.slice(0, 2))).includes(secret));
});
test('native Windows ACL enforcement is repeatable and DPAPI round trips without plaintext storage', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neem native windows '));
  const adapter = createPlatform(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await adapter.protectDirectory({ initialize: true }); await adapter.protectDirectory();
  const secret = Buffer.alloc(32, 17).toString('base64');
  await adapter.credentialStore.write(secret); assert.equal(await adapter.credentialStore.read(), secret);
  assert.ok(!fs.readFileSync(adapter.credentialStore.file).includes(Buffer.from(secret)));
});
