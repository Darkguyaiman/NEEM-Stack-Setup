import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../store.mjs';
import { Vault, createLogger } from '../security.mjs';
import { PersistentProcessManager } from '../persistence.mjs';
import { NotificationService } from '../notifications.mjs';

export const token = `123456789:${'a'.repeat(35)}`;
export const password = 'database-secret-with-"quotes"-and-\\slashes';
export class FakePM2 {
  constructor() { this.apps = []; this.starts = []; this.failures = new Set(); this.sequence = 0; }
  async list() { if (this.unreachable) throw new Error('daemon offline'); return structuredClone(this.apps); }
  async start(config) {
    this.starts.push(structuredClone(config));
    if (this.failures.has(config.name)) throw new Error(`Port in use; password=${password}; ${token}`);
    const count = config.instances ?? 1;
    for (let i = 0; i < count; i++) this.apps.push({ pm_id: ++this.sequence, name: config.name, pm2_env: { ...structuredClone(config), pm_exec_path: config.script, pm_cwd: config.cwd, exec_interpreter: config.interpreter ?? 'node', exec_mode: `${config.exec_mode ?? 'fork'}_mode`, status: 'online', restart_time: 0, created_at: 100 + this.sequence } });
  }
  async delete(id) { this.apps = this.apps.filter(app => app.pm_id !== id); }
  async stop(id) { const app = this.apps.find(app => app.pm_id === id); if (app) app.pm2_env.status = 'stopped'; }
}
export async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'neem-test-'));
  const store = new Store(root), platform = { credentialStore: { async read() { return Buffer.alloc(32, 7).toString('base64'); } } };
  const vault = new Vault(root, platform); await vault.unlock();
  const pm2 = new FakePM2(), events = [], sends = [], log = createLogger(root);
  let time = 1000000;
  const provider = { async send(...args) { sends.push(args); }, async request() { return {}; } };
  const notifications = new NotificationService({ store, vault, root, provider, log, now: () => time, ...options });
  const manager = new PersistentProcessManager({ store, vault, pm2, log, now: () => time, notify: event => { events.push(event); notifications.send(event); } });
  const script = path.join(root, 'app.js'); fs.writeFileSync(script, 'setInterval(()=>{}, 1000)');
  const config = { name: 'app', script, cwd: root, args: ['--label','a b'], interpreter: 'node', env: { API_TOKEN: token, DATABASE_PASSWORD: password, PORT: '3000' }, instances: 1, exec_mode: 'fork', autorestart: true, max_memory_restart: '512M', watch: false, out_file: path.join(root, 'out.log'), error_file: path.join(root, 'error.log'), cron_restart: '0 0 * * *' };
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, store, vault, pm2, events, manager, notifications, sends, provider, log, config, advance: ms => { time += ms; } };
}
export function treeFiles(root) {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? treeFiles(path.join(root, entry.name)) : [path.join(root, entry.name)]);
}
