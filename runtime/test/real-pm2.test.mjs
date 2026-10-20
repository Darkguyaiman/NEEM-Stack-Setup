import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('real isolated PM2 restores after deletion and ignores a corrupted dump', {
  timeout: 45000,
  skip: process.platform === 'win32' ? 'PM2 uses shared Windows named pipes even with a different PM2_HOME; daemon mutation tests cannot be isolated safely.' : false
}, async t => {
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./real-pm2.worker.mjs', import.meta.url))], { timeout: 40000, windowsHide: true });
  if (stdout.includes('SKIP: PM2 unavailable')) t.skip('Global PM2 is not installed.');
  else assert.match(stdout, /isolated PM2 integration passed/);
});
