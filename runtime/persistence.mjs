import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { normalizeConfig, captureProcess, expectedInstances } from './pm2.mjs';
import { redact, rememberConfig, safeConfig } from './security.mjs';

const nowISO = () => new Date().toISOString();
export class PersistentProcessManager {
  constructor({ store, vault, pm2, log = () => {}, notify = () => {}, now = Date.now, restartLimit = 5, restartWindow = 60000 }) {
    Object.assign(this, { store, vault, pm2, log, notify, now, restartLimit, restartWindow });
  }
  emit(type, row, details = {}) {
    const event = { type, app: row.name, at: this.now(), restarts: 0, ...details };
    this.log(type, { app: row.name, ...details });
    try { this.notify(event); } catch (error) { this.log('notification_enqueue_failed', { error: redact(error.message) }); }
  }
  config(row) { const config = normalizeConfig(this.vault.open(row.config)); rememberConfig(config); return config; }
  saveConfigs(configs, { replace = false } = {}) {
    const normalized = configs.map(normalizeConfig);
    if (new Set(normalized.map(c => c.name)).size !== normalized.length) throw new Error('Duplicate process names in import.');
    this.store.transaction(() => {
      for (const config of normalized) {
        rememberConfig(config);
        const existing = this.store.get('SELECT id FROM persistent_processes WHERE name=?', config.name);
        if (existing && !replace) throw new Error(`${config.name} is already saved. Use drift update to change it.`);
        const at = nowISO();
        this.store.run(`INSERT INTO persistent_processes(name,config,created_at,updated_at) VALUES(?,?,?,?)
          ON CONFLICT(name) DO UPDATE SET config=excluded.config,updated_at=excluded.updated_at`, config.name, this.vault.seal(config), at, at);
        this.store.audit(existing ? 'persist.update' : 'persist.add', config.name);
      }
    });
    this.store.backup(); this.log('processes_saved', { names: normalized.map(c => c.name) });
  }
  async save(selector) {
    return this.store.lease('processes', async () => {
      const live = await this.pm2.list();
      const matching = live.filter(app => app.name === selector || String(app.pm_id) === selector);
      if (!matching.length) throw new Error('PM2 process was not found.');
      if (new Set(matching.map(app => app.name)).size > 1) throw new Error('Ambiguous PM2 name/id. Use the exact process name.');
      const app = matching[0];
      const siblings = live.filter(row => row.name === app.name);
      if (siblings.length > 1 && siblings.some(row => row.pm2_env.exec_mode !== 'cluster_mode')) throw new Error('Multiple fork processes share that name. Give each app a unique name in PM2 first.');
      this.saveConfigs([captureProcess(app, live)]);
    });
  }
  async change(name, action) {
    return this.store.lease('processes', async () => {
      const row = this.store.get('SELECT * FROM persistent_processes WHERE name=?', name);
      if (!row) throw new Error('Saved process was not found.');
      this.store.transaction(() => {
        if (action === 'remove') this.store.run('DELETE FROM persistent_processes WHERE name=?', name);
        else {
          const changes = { enable: ['enabled', 1], disable: ['enabled', 0], pause: ['paused', 1], resume: ['paused', 0] };
          const [column, value] = changes[action] ?? [];
          if (!column) throw new Error('Unknown persistent process action.');
          this.store.run(`UPDATE persistent_processes SET ${column}=?,updated_at=?,last_status=?,last_error=NULL,retry_history='[]',restart_snapshot='{}' WHERE name=?`, value, nowISO(), action, name);
        }
        this.store.audit(`persist.${action}`, name);
      });
      this.store.backup();
      if (action === 'pause') {
        // Durable pause precedes PM2 stop, so intentional stops never revive.
        for (const app of (await this.pm2.list()).filter(app => app.name === name)) await this.pm2.stop(app.pm_id);
      }
      this.log(`persist_${action}`, { app: name });
    });
  }
  async processEvent(event) {
    const app = event.process;
    if (!app || !['exit', 'stop', 'delete', 'errored'].includes(event.event)) return;
    const row = this.store.get('SELECT * FROM persistent_processes WHERE name=?', app.name);
    if (!row || !row.enabled || row.paused || row.last_status === 'errored' || this.maintenance()) return;
    this.store.run("UPDATE persistent_processes SET last_status='down' WHERE id=?", row.id);
    this.emit('down', row, { exit_code: app.exit_code ?? null, restarts: app.restart_time ?? 0, summary: event.event });
  }
  maintenance() { return this.store.setting('maintenance_until', 0) > this.now(); }
  async reconcile({ force = false, name = null } = {}) {
    return this.store.lease('processes', async () => {
      const result = { restored: 0, failed: 0, online: 0 };
      if (!this.vault.key) return { ...result, failed: this.store.processes().filter(row => row.enabled && !row.paused).length };
      let live;
      try { live = await this.pm2.list(); }
      catch (error) { this.log('pm2_unreachable', { error: redact(error.message) }); this.emit('daemon_unreachable', { name: 'Neem' }, { summary: 'PM2 daemon unreachable' }); return { ...result, failed: this.store.processes().filter(row => row.enabled && !row.paused).length }; }
      for (const row of this.store.processes()) {
        if (name && row.name !== name) continue;
        if (!row.enabled) continue;
        if (row.paused) {
          // A legacy PM2 startup hook may resurrect its old dump independently.
          // Neem's durable pause still wins, without generating outage alerts.
          try {
            for (const app of live.filter(app => app.name === row.name && app.pm2_env.status !== 'stopped')) await this.pm2.stop(app.pm_id);
          } catch (error) { this.log('pause_enforcement_failed', { app: row.name, error: redact(error.message) }); }
          continue;
        }
        if (row.last_status === 'errored' && !force) {
          this.emit('down', row, { reminder: true, summary: row.last_error ?? 'App remains errored.' }); continue;
        }
        try {
          const config = this.config(row);
          const matching = live.filter(app => app.name === row.name);
          const snapshot = JSON.parse(row.restart_snapshot), nextSnapshot = {};
          let history = JSON.parse(row.retry_history).filter(at => at <= this.now() && this.now() - at < this.restartWindow);
          for (const app of matching) {
            const count = app.pm2_env.restart_time ?? 0;
            const key = `${app.pm_id}:${app.pm2_env.created_at ?? ''}`;
            nextSnapshot[key] = count;
            // Persist restart deltas; a Neem restart must not reset the circuit.
            const delta = Math.min(this.restartLimit, Math.max(0, count - (snapshot[key] ?? count)));
            history.push(...Array(delta).fill(this.now()));
          }
          const online = matching.length === expectedInstances(config) && matching.every(app => app.pm2_env.status === 'online');
          if (history.length >= this.restartLimit && !force) {
            this.store.run("UPDATE persistent_processes SET last_status='errored',last_error=?,retry_history=? WHERE id=?", 'Crash-loop restart limit exceeded; resume to retry.', JSON.stringify(history), row.id);
            // Stop PM2's own autorestart loop as well as Neem retries.
            for (const app of matching) await this.pm2.stop(app.pm_id);
            this.emit('crash_loop', row, { restarts: history.length, summary: 'Restart limit exceeded; resume to retry.' }); result.failed++; continue;
          }
          if (online && !force) {
            if (['down','restore_failed'].includes(row.last_status)) this.emit('recovered', row, { restarts: history.length, summary: 'PM2 recovered the process.' });
            this.store.run("UPDATE persistent_processes SET last_status='online',last_error=NULL,retry_history=?,restart_snapshot=? WHERE id=?", JSON.stringify(history), JSON.stringify(nextSnapshot), row.id);
            result.online++; continue;
          }
          if (this.maintenance()) continue;
          this.emit('down', row, { reminder: ['down','restore_failed'].includes(row.last_status), exit_code: matching[0]?.pm2_env.exit_code ?? null, restarts: history.length, summary: matching.length ? matching.map(app => app.pm2_env.status).join(', ') : 'Missing from PM2' });
          history.push(this.now());
          this.store.run("UPDATE persistent_processes SET last_status='down',retry_history=? WHERE id=?", JSON.stringify(history), row.id);
          if (!fs.existsSync(config.cwd)) throw new Error(`Working directory is missing: ${config.cwd}`);
          const scriptPath = path.isAbsolute(config.script) ? config.script : path.resolve(config.cwd, config.script);
          if ((path.isAbsolute(config.script) || /[\\/]/.test(config.script) || /\.(?:[cm]?js|ts|py|sh|ps1)$/i.test(config.script)) && !fs.existsSync(scriptPath)) throw new Error(`Script is missing: ${scriptPath}`);
          for (const app of matching) await this.pm2.delete(app.pm_id);
          await this.pm2.start(config);
          live = await this.pm2.list();
          const restored = live.filter(app => app.name === row.name);
          if (restored.length !== expectedInstances(config) || restored.some(app => app.pm2_env.status !== 'online')) throw new Error('PM2 did not report all instances online after restore.');
          const restoredSnapshot = Object.fromEntries(restored.map(app => [`${app.pm_id}:${app.pm2_env.created_at ?? ''}`, app.pm2_env.restart_time ?? 0]));
          this.store.run("UPDATE persistent_processes SET last_status='online',last_error=NULL,last_restored_at=?,restart_snapshot=? WHERE id=?", nowISO(), JSON.stringify(restoredSnapshot), row.id);
          this.emit('recovered', row, { restarts: history.length, summary: 'Automatically restored from Neem configuration.' });
          result.restored++;
        } catch (error) {
          const message = redact(error.message);
          const terminal = /Script is missing|Working directory is missing|Unsupported encrypted|authenticate data|bad decrypt/i.test(message);
          this.store.run('UPDATE persistent_processes SET last_status=?,last_error=? WHERE id=?', terminal ? 'errored' : 'restore_failed', message, row.id);
          this.emit('restore_failed', row, { summary: message, restarts: JSON.parse(this.store.get('SELECT retry_history FROM persistent_processes WHERE id=?', row.id).retry_history).length }); result.failed++;
        }
      }
      this.store.backup(); return result;
    });
  }
  async drift(name, action = 'show') {
    return this.store.lease('processes', async () => {
      const row = this.store.get('SELECT * FROM persistent_processes WHERE name=?', name);
      if (!row) throw new Error('Saved process not found.');
      const saved = this.config(row), live = await this.pm2.list(), app = live.find(app => app.name === name);
      if (!app) throw new Error('App is missing from PM2; use restore-all.');
      const current = captureProcess(app, live);
      if (action === 'update') { this.saveConfigs([current], { replace: true }); return { updated: name }; }
      if (action !== 'show') throw new Error('Use drift <name> [show|update|revert].');
      const changes = [...new Set([...Object.keys(saved), ...Object.keys(current)])].filter(key => !isDeepStrictEqual(saved[key], current[key]));
      return { name, changes: changes.map(key => ({ field: key, saved: safeConfig({ [key]: saved[key] })[key], live: safeConfig({ [key]: current[key] })[key] })) };
    });
  }
}

export async function restoreBackup(root, vault, pm2, log) {
  const dir = path.join(root, 'backups');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().reverse() : [];
  let processes;
  for (const file of files) {
    try { const backup = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); if (backup.version !== 1 || !Array.isArray(backup.processes)) continue; processes = backup.processes; break; } catch {}
  }
  if (!processes) throw new Error('Database unavailable and no valid process backup exists.');
  // Recovery-only mode does not modify the damaged database or its WAL.
  for (const row of processes) {
    if (!row.enabled || row.paused || row.last_status === 'errored') continue;
    try {
      const config = normalizeConfig(vault.open(row.config)); rememberConfig(config);
      const matching = (await pm2.list()).filter(app => app.name === row.name);
      if (matching.length === expectedInstances(config) && matching.every(app => app.pm2_env.status === 'online')) continue;
      for (const app of matching) await pm2.delete(app.pm_id);
      await pm2.start(config); log('backup_restored', { app: row.name });
    } catch (error) { log('backup_restore_failed', { app: row.name, error: redact(error.message) }); }
  }
}
