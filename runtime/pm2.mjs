import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { findExecutable } from './platform.mjs';

const require = createRequire(import.meta.url);
export function loadPM2() {
  const launcher = findExecutable('pm2');
  const locations = ['pm2', path.join(path.dirname(process.execPath), 'node_modules', 'pm2'),
    path.join(os.homedir(), '.npm-global', 'lib', 'node_modules', 'pm2')];
  if (process.env.APPDATA) locations.push(path.join(process.env.APPDATA, 'npm', 'node_modules', 'pm2'));
  if (launcher) {
    locations.push(path.join(path.dirname(launcher), 'node_modules', 'pm2'));
    try { locations.push(path.dirname(path.dirname(fs.realpathSync(launcher)))); } catch {}
  }
  for (const location of locations) {
    try { const pm2 = require(location); if (typeof pm2.connect === 'function') return pm2; } catch {}
  }
  throw new Error('PM2 runtime not found. Install PM2 through Neem, then reopen this terminal.');
}
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export class PM2Adapter {
  constructor(api) { this._api = api; this.connected = false; }
  get api() { return this._api ??= loadPM2(); }
  call(method, ...args) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.disconnect(); reject(new Error(`PM2 ${method} timed out.`)); }, 15000);
      this.api[method](...args, (error, value) => { clearTimeout(timer); error ? reject(error) : resolve(value); });
    });
  }
  async connect() {
    if (this.connected) return;
    for (let attempt = 0; attempt < 4; attempt++) {
      try { await this.call('connect'); this.connected = true; return; }
      catch (error) { await this.disconnect(); if (attempt === 3) throw error; await delay(500 * 2 ** attempt); }
    }
  }
  async list() {
    if (this.connected) {
      // Avoid waiting on a stale RPC socket after pm2 kill or a daemon crash.
      const pidFile = path.join(process.env.PM2_HOME || path.join(os.homedir(), '.pm2'), 'pm2.pid');
      let alive = false;
      try {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 0) { process.kill(pid, 0); alive = true; }
      } catch (error) { if (error.code === 'EPERM') alive = true; }
      if (!alive) await this.disconnect();
    }
    await this.connect();
    try { return await this.call('list'); }
    catch { await this.disconnect(); await this.connect(); return this.call('list'); }
  }
  async start(config) { await this.connect(); return this.call('start', config); }
  async stop(id) { await this.connect(); return this.call('stop', id); }
  async delete(id) { await this.connect(); return this.call('delete', id); }
  async watch(callback) {
    if (this.bus) return;
    await this.connect();
    this.bus = await this.call('launchBus');
    this.bus.on('process:event', event => callback(event));
  }
  disconnect() {
    if (!this._api) return Promise.resolve();
    try { this.bus?.close(); } catch {}
    this.bus = null;
    this.connected = false;
    return new Promise(resolve => {
      const timer = setTimeout(resolve, 1000);
      try { this.api.disconnect(() => { clearTimeout(timer); resolve(); }); }
      catch { clearTimeout(timer); resolve(); }
    });
  }
}

// Capture declarative launch options, never PM2's inherited daemon environment,
// status, counters, sockets or credentials belonging to Neem itself.
const options = [
  'name','script','args','cwd','interpreter','interpreter_args','node_args','env','instances','exec_mode',
  'autorestart','max_memory_restart','watch','ignore_watch','watch_options','watch_delay','out_file','error_file',
  'log_file','log_date_format','merge_logs','time','cron_restart','restart_delay','exp_backoff_restart_delay',
  'min_uptime','max_restarts','kill_timeout','listen_timeout','wait_ready','shutdown_with_message',
  'namespace','instance_var','increment_var','filter_env','source_map_support','disable_source_map_support',
  'treekill','windowsHide','uid','gid','automation','vizion'
];
export function normalizeConfig(input) {
  const config = {};
  for (const key of options) if (input[key] !== undefined) config[key] = input[key];
  config.script = input.script ?? input.pm_exec_path;
  config.cwd = input.cwd ?? input.pm_cwd ?? process.cwd();
  config.interpreter = input.interpreter ?? input.exec_interpreter ?? 'node';
  config.exec_mode = String(input.exec_mode ?? 'fork').replace('_mode', '');
  config.instances = input.instances ?? 1;
  config.out_file = input.out_file ?? input.pm_out_log_path;
  config.error_file = input.error_file ?? input.pm_err_log_path;
  if (typeof config.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(config.name)) throw new Error('Process names must start with a letter and contain only letters, numbers, dots, underscores or hyphens (128 characters maximum).');
  if (typeof config.script !== 'string' || !config.script || config.script.includes('\0')) throw new Error(`Missing script for ${config.name}.`);
  if (typeof config.cwd !== 'string' || !path.isAbsolute(config.cwd)) throw new Error(`cwd must be an absolute path for ${config.name}.`);
  if (!['fork', 'cluster'].includes(config.exec_mode)) throw new Error('exec_mode must be fork or cluster.');
  if (config.instances !== 'max' && (!Number.isInteger(config.instances) || config.instances < 1 || config.instances > 1024)) throw new Error('instances must be 1–1024 or max.');
  if (config.env !== undefined && (!config.env || typeof config.env !== 'object' || Array.isArray(config.env))) throw new Error('env must be an object.');
  config.env = Object.fromEntries(Object.entries(config.env ?? {}).filter(([key]) => !['NEEM_MASTER_KEY','NEEM_RUNTIME_ROOT'].includes(key)));
  return JSON.parse(JSON.stringify(config));
}
export function captureProcess(app, all = [app]) {
  const env = app.pm2_env;
  const config = normalizeConfig({ ...env, name: app.name });
  if (config.exec_mode === 'cluster') config.instances = all.filter(row => row.name === app.name).length;
  return config;
}
export function expectedInstances(config) {
  return config.instances === 'max' ? Math.max(1, os.cpus().length) : config.instances;
}
