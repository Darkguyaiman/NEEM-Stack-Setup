#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createPlatform } from './platform.mjs';
import { Vault, createLogger, redact } from './security.mjs';
import { PM2Adapter, normalizeConfig, delay } from './pm2.mjs';
import { PersistentProcessManager, restoreBackup } from './persistence.mjs';
import { NotificationService, validateChats } from './notifications.mjs';
import { createPresenter } from './output.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const root = path.join(project, '.neem');
const help = `Neem persistent processes (Node.js 22.18+ and globally installed PM2)
  neem persist add <pm2-name|id>
  neem persist add --file <ecosystem.config.js|ecosystem.json>
  neem persist list
  neem persist enable|disable|pause|resume|remove <name>
  neem persist restore-all
  neem persist drift <name> [show|update|revert]
  neem persist export <file.json> [--portable]
  neem persist import <file.json>
  neem service install|uninstall|status
  neem service run [--interval <seconds>]
  neem notify telegram setup|rotate-token [--logs]
  neem notify telegram test|status|enable|disable|remove
  neem notify rules [--app <name>] [--events down,recovered,...|none] [--cooldown <seconds>]
  neem maintenance on --duration <30m|2h> | off | status
  neem logs
Append --json to status, list, restore, drift or rules commands for structured output.
Run commands as the same OS account and PM2_HOME as your applications.
Local OS permissions authorize configuration; there is no HTTP API or bot command listener.
`;
export async function ask(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(prompt)).trim(); } finally { rl.close(); }
}
export function hidden(prompt) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Secret input requires an interactive terminal. Tokens cannot be supplied as command arguments or piped input.');
  process.stdout.write(prompt);
  return new Promise((resolve, reject) => {
    let value = '', escape = false;
    const previousRaw = process.stdin.isRaw;
    const cleanup = () => { process.stdin.removeListener('data', input); process.stdin.setRawMode(previousRaw); process.stdin.pause(); process.stdout.write('\n'); };
    const input = data => {
      for (const char of data.toString('utf8')) {
        if (char === '\u0003' || char === '\u0004') { cleanup(); reject(new Error('Cancelled.')); return; }
        if (char === '\r' || char === '\n') { cleanup(); resolve(value); return; }
        if (char === '\u001b') { escape = true; continue; }
        if (escape) { if (/[A-Za-z~]/.test(char)) escape = false; continue; }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ' && value.length < 4096) value += char;
      }
    };
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.on('data', input);
  });
}
function requireCount(args, count) { if (args.length !== count) throw new Error('Invalid arguments. Run neem persist --help for command usage.'); }
function portableVault(passphrase, salt) {
  if (passphrase.length < 12) throw new Error('Backup passphrase must contain at least 12 characters.');
  const vault = new Vault(null, null); vault.key = crypto.scryptSync(passphrase, salt, 32); return vault;
}
async function telegramSetup(notifications, rotate, includeLogs, print) {
  print('notice', { title: rotate ? 'Replace bot token' : 'Set up Telegram alerts', message: rotate ? 'Enter the new token from BotFather. Your existing settings stay in place until the test succeeds.' : 'Have your BotFather token ready. Neem will validate the bot, help you choose a chat, and send a test message.' });
  const token = await hidden('Telegram bot token (hidden): ');
  const provider = notifications.provider;
  const bot = await provider.request(token, 'getMe');
  console.log(`Validated bot @${redact(bot.username)}.`);
  let chats;
  if (rotate) {
    const channel = notifications.channel(); if (!channel) throw new Error('Telegram is not configured. Use setup.');
    chats = JSON.parse(channel.chat_ids);
  } else {
    const started = Math.floor(Date.now() / 1000) - 5;
    const manual = await ask('Enter numeric chat IDs separated by commas, or press Enter to detect a private /start: ');
    if (manual) chats = validateChats(manual.split(',').map(id => id.trim()));
    else {
      await ask('Send /start to this bot now, then press Enter here: ');
      const updates = await provider.request(token, 'getUpdates', { allowed_updates: ['message'], timeout: 0, limit: 100 });
      const candidates = [...new Set(updates.filter(update => update.message?.chat.type === 'private' && update.message.date >= started && /^\/start(?:\s|$)/.test(update.message.text ?? '')).map(update => String(update.message.chat.id)))];
      if (!candidates.length) throw new Error('No recent private /start found. Retry or supply an explicit chat ID. Bots with an existing webhook require manual chat IDs.');
      console.log(`Detected private chat IDs: ${candidates.join(', ')}.`);
      chats = validateChats((await ask('Enter the exact detected chat ID(s) to allowlist: ')).split(',').map(id => id.trim()));
      if (chats.some(id => !candidates.includes(id))) throw new Error('Choose only a detected private chat, or retry with manual IDs.');
    }
  }
  for (const chat of chats) await provider.send(token, chat, `Neem test — ${os.hostname()} — ${new Date().toLocaleString('en-GB', { timeZoneName: 'short' })}`);
  if ((await ask('Did the test arrive at every intended chat? Type yes to save: ')).toLowerCase() !== 'yes') throw new Error('Cancelled; Telegram settings were not changed.');
  await notifications.store.lease('notifications', async () => notifications.configure(token, chats, { includeLogs }));
  print('notice', { title: 'Telegram alerts configured', message: 'Your bot and allowed chats are saved.', hint: 'The Neem service must be running to deliver app alerts.' });
}

async function persistence(args, manager, vault, store, print) {
  const [action, ...rest] = args;
  if (action === 'add') {
    if (rest[0] === '--file') {
      requireCount(rest, 2);
      const file = path.resolve(rest[1]);
      const doc = file.endsWith('.json') ? JSON.parse(fs.readFileSync(file, 'utf8')) : createRequire(import.meta.url)(file);
      const configs = (Array.isArray(doc) ? doc : doc.apps);
      if (!Array.isArray(configs) || !configs.length) throw new Error('Ecosystem file needs a nonempty apps array.');
      const normalized = configs.map(config => normalizeConfig({ ...config, cwd: path.resolve(path.dirname(file), config.cwd || '.') }));
      await store.lease('processes', async () => manager.saveConfigs(normalized));
    } else { requireCount(rest, 1); await manager.save(rest[0]); }
    print('notice', { title: 'App saved', message: 'Process configuration saved.', hint: 'Install the Neem boot service to enable automatic recovery.' });
  } else if (action === 'list') {
    requireCount(rest, 0);
    let live = [], error;
    const saved = store.processes();
    if (saved.length) try { live = await manager.pm2.list(); } catch (cause) { error = redact(cause.message); }
    print('processes', { processes: saved.map(({ name, enabled, paused, last_status, last_error, last_restored_at }) => ({ name, enabled: Boolean(enabled), paused: Boolean(paused), saved_status: last_status, live: live.filter(app => app.name === name).map(app => app.pm2_env.status), last_error, last_restored_at })), ...(error ? { pm2_error: error } : {}) });
  } else if (['enable','disable','pause','resume','remove'].includes(action)) {
    requireCount(rest, 1); await manager.change(rest[0], action);
    if (['resume','enable'].includes(action)) print('reconcile', await manager.reconcile({ name: rest[0] }));
    else {
      const messages = { pause: ['App paused', `${rest[0]} is stopped and will stay stopped until you resume it.`], disable: ['Recovery disabled', `${rest[0]} will no longer be restored automatically.`], remove: ['Saved app removed', `${rest[0]} is no longer saved in Neem. Its live PM2 process is unchanged.`] };
      print('notice', { title: messages[action][0], message: messages[action][1] });
    }
  } else if (action === 'restore-all') { requireCount(rest, 0); print('reconcile', await manager.reconcile()); }
  else if (action === 'drift') {
    if (rest.length < 1 || rest.length > 2) throw new Error('Use drift <name> [show|update|revert].');
    if (rest[1] === 'revert') { store.audit('persist.revert', rest[0]); print('reconcile', await manager.reconcile({ force: true, name: rest[0] })); }
    else print('drift', await manager.drift(rest[0], rest[1] ?? 'show'));
  } else if (action === 'export') {
    if (!rest[0] || rest.length > 2 || (rest[1] && rest[1] !== '--portable')) throw new Error('Use export <file.json> [--portable].');
    let doc = { version: 1, processes: store.processes().map(({ name, config, enabled, paused, last_status }) => ({ name, config, enabled, paused, last_status })) };
    if (rest[1] === '--portable') {
      const pass = await hidden('Backup passphrase (12+ characters, hidden): ');
      if (pass !== await hidden('Confirm passphrase: ')) throw new Error('Passphrases do not match.');
      const salt = crypto.randomBytes(16).toString('base64');
      const portable = portableVault(pass, salt);
      doc = { version: 1, portable: true, salt, data: portable.seal({ ...doc, processes: doc.processes.map(row => ({ ...row, config: vault.open(row.config) })) }) };
    }
    const file = path.resolve(rest[0]);
    if (fs.existsSync(file)) throw new Error('Export destination already exists. Choose a new file.');
    fs.writeFileSync(file, JSON.stringify(doc, null, 2), { flag: 'wx', mode: 0o600 });
    store.audit('persist.export'); print('notice', { title: 'Backup exported', message: `Encrypted process backup written: ${file}` });
  } else if (action === 'import') {
    requireCount(rest, 1);
    let doc = JSON.parse(fs.readFileSync(path.resolve(rest[0]), 'utf8'));
    const portable = doc.portable;
    if (portable) {
      if (typeof doc.salt !== 'string' || Buffer.from(doc.salt, 'base64').length !== 16) throw new Error('Invalid backup salt.');
      doc = portableVault(await hidden('Backup passphrase: '), doc.salt).open(doc.data);
    }
    if (doc.version !== 1 || !Array.isArray(doc.processes) || doc.processes.length > 10000) throw new Error('Unsupported backup.');
    const configs = doc.processes.map(row => {
      const config = normalizeConfig(portable ? row.config : vault.open(row.config));
      if (config.name !== row.name || ![0,1].includes(row.enabled) || ![0,1].includes(row.paused)) throw new Error('Invalid backup process state.');
      return config;
    });
    await store.lease('processes', async () => {
      store.transaction(() => {
        // Validate and insert together; imports never overwrite existing names.
        for (let i = 0; i < configs.length; i++) {
          const config = configs[i], row = doc.processes[i], at = new Date().toISOString();
          store.run('INSERT INTO persistent_processes(name,config,enabled,paused,created_at,updated_at,last_status) VALUES(?,?,?,?,?,?,?)', config.name, vault.seal(config), row.enabled, row.paused, at, at, row.last_status === 'errored' ? 'errored' : 'saved');
          store.audit('persist.import', config.name);
        }
      }); store.backup();
    });
    print('notice', { title: 'Apps imported', message: 'Imported saved configurations.', hint: 'Review paths and run neem persist restore-all.' });
  } else throw new Error('Unknown persistence command. Use neem persist --help.');
}

function daemonLock() {
  const file = path.join(root, 'daemon.lock');
  if (fs.existsSync(file)) {
    let pid; try { pid = JSON.parse(fs.readFileSync(file)).pid; } catch { throw new Error('Invalid daemon lock; inspect .neem/daemon.lock before removing it.'); }
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid daemon PID.');
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
    if (alive) throw new Error('A Neem watchdog already holds this project state.');
    fs.unlinkSync(file);
  }
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
  return () => fs.rmSync(file, { force: true });
}
async function runDaemon(manager, notifications, store, pm2, log, interval, bootId) {
  let stopping = false, ticking = false, pending, eventTimer;
  const stop = () => { stopping = true; clearTimeout(eventTimer); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const tick = async () => {
    if (ticking || stopping) return;
    ticking = true;
    try {
      if (!manager.vault.key) {
        try { await manager.vault.unlock(false); log('vault_available'); } catch { return; }
      }
      const result = await manager.reconcile();
      if (bootId && bootId !== store.setting('boot_id')) {
        manager.emit('server_rebooted', { name: 'Neem' }, { summary: `Neem started after boot; ${result.restored} restored, ${result.online} already online, ${result.failed} failed.`, restarts: result.restored });
        store.set('boot_id', bootId);
      }
      await pm2.watch(event => {
        manager.processEvent(event).catch(error => log('pm2_event_error', { error: redact(error.message) }));
        if (!eventTimer) eventTimer = setTimeout(() => { eventTimer = null; void tick(); }, 1000);
      });
    } catch (error) { log('watchdog_error', { error: redact(error.message) }); }
    finally { ticking = false; }
  };
  log('watchdog_started', { interval_seconds: interval });
  await tick();
  const timer = setInterval(() => { pending = tick(); }, interval * 1000);
  const queue = setInterval(() => { void notifications.pump(); }, 1000);
  try { while (!stopping) await delay(250); }
  finally {
    clearInterval(timer); clearInterval(queue); clearTimeout(eventTimer);
    await pending;
    while (notifications.busy || ticking) await delay(100);
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    log('watchdog_stopped');
  }
}

export async function main(args = process.argv.slice(2)) {
  if (!args.length || args.includes('--help') || args.includes('-h')) { console.log(help); return; }
  const print = createPresenter({ json: args.includes('--json') });
  args = args.filter(arg => arg !== '--json');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) throw new Error('Persistent processes require Node.js 22.18 or newer. Existing setup commands do not need Node.js.');
  const { Store } = await import('./store.mjs');
  const [command, ...rest] = args;
  if (!['persist','notify','service','maintenance','logs','daemon'].includes(command)) throw new Error('Unknown runtime command.');
  if (args.some(arg => /^--?(?:token|bot-token|password)(?:=|$)/i.test(arg))) throw new Error('Secrets are accepted only through hidden interactive prompts.');
  const daemon = command === 'daemon' || (command === 'service' && rest[0] === 'run');
  const adapter = createPlatform(root);
  const createdRoot = fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  await adapter.protectDirectory({ initialize: Boolean(createdRoot) });
  if (daemon && fs.existsSync(path.join(root, 'service-context.json'))) {
    const context = JSON.parse(fs.readFileSync(path.join(root, 'service-context.json'), 'utf8'));
    if (context.owner !== os.userInfo().username) throw new Error('Boot service belongs to a different OS account. Reinstall as the PM2 owner.');
    for (const key of ['PATH','HOME','PM2_HOME']) if (context[key]) process.env[key] = context[key];
  }
  const log = createLogger(root), vault = new Vault(root, adapter);
  let store, pm2, unlockDaemon;
  try {
    if (daemon) unlockDaemon = daemonLock();
    try { store = new Store(root); }
    catch (error) {
      if (!daemon) throw error;
      log('database_unavailable', { error: redact(error.message) });
      await vault.unlock(false); delete process.env.NEEM_MASTER_KEY;
      pm2 = new PM2Adapter();
      await restoreBackup(root, vault, pm2, log);
      console.error('SQLite unavailable: restored from the latest valid encrypted backup. Telegram and configuration writes are disabled. Repair SQLite; Neem will retry opening it.');
      for (;;) {
        await delay(30000);
        try { store = new Store(root); break; } catch (cause) { log('database_unavailable', { error: redact(cause.message) }); }
      }
    }
    if (command === 'logs') {
      requireCount(rest, 0);
      const file = path.join(root, 'events.jsonl'); console.log(fs.existsSync(file) ? redact(fs.readFileSync(file, 'utf8')) : 'No runtime events recorded.'); return;
    }
    if (command === 'service' && rest[0] !== 'run') {
      requireCount(rest, 1);
      if (rest[0] === 'status') print('service', await adapter.isBootServiceInstalled());
      else if (['install','uninstall'].includes(rest[0])) {
        if (rest[0] === 'install') {
          pm2 = new PM2Adapter();
          await vault.unlock(store.processes().length === 0 && !store.get('SELECT id FROM notification_channels LIMIT 1'));
          await adapter.credentialStore.write(vault.key.toString('base64'));
          delete process.env.NEEM_MASTER_KEY;
          await adapter.installBootService();
        } else await adapter.uninstallBootService();
        store.audit(`service.${rest[0]}`);
        print('notice', { title: rest[0] === 'install' ? 'Boot service installed' : 'Boot service removed', message: rest[0] === 'install' ? 'Neem is registered for automatic startup.' : 'Automatic startup was removed. Your saved apps and credentials are unchanged.', ...(rest[0] === 'install' ? { hint: 'Open Boot service status to check its current state.' } : {}) });
      } else throw new Error('Use service install|uninstall|status|run.');
      return;
    }
    const notifications = new NotificationService({ store, vault, root, log });
    try { await vault.unlock(store.processes().length === 0 && !notifications.channel()); }
    catch (error) {
      log('vault_unavailable', { error: redact(error.message) });
      console.error(redact(error.message));
      if (command === 'notify' && rest.join(' ') === 'telegram status') { print('telegram', notifications.status()); return; }
      if (!daemon && !(command === 'notify' && rest.join(' ') === 'telegram remove')) throw error;
    }
    delete process.env.NEEM_MASTER_KEY;
    // Re-register redaction values before reading errors or app log tails.
    if (vault.key) for (const row of store.processes()) {
      try { const { rememberConfig } = await import('./security.mjs'); rememberConfig(vault.open(row.config)); } catch {}
    }
    if (command === 'notify') {
      const [kind, action, ...options] = rest;
      if (kind === 'rules') {
        let app = null, events, cooldown = 300;
        for (let i = 1; i < rest.length; i += 2) {
          if (!rest[i + 1]) throw new Error('Missing rule option value.');
          if (rest[i] === '--app') app = rest[i + 1];
          else if (rest[i] === '--events') events = rest[i + 1] === 'none' ? [] : rest[i + 1].split(',');
          else if (rest[i] === '--cooldown') cooldown = Number(rest[i + 1]);
          else throw new Error('Unknown rule option.');
        }
        print('rules', notifications.rules(app, events, cooldown) ?? { updated: true }); return;
      }
      if (kind !== 'telegram') throw new Error('Use notify telegram or notify rules.');
      if (['setup','rotate-token'].includes(action)) {
        if (options.length && (options.length !== 1 || options[0] !== '--logs')) throw new Error('Token arguments are never accepted. Use the hidden prompt.');
        await telegramSetup(notifications, action === 'rotate-token', options.includes('--logs'), print);
      } else {
        requireCount(options, 0);
        if (action === 'status') print('telegram', notifications.status());
        else if (action === 'remove') { await notifications.remove(); print('notice', { title: 'Telegram settings removed', message: 'Telegram credential and configuration removed.', hint: 'Choose "Set up alerts" to connect a bot again.' }); }
        else if (['enable','disable'].includes(action)) { notifications.setEnabled(action === 'enable'); print('telegram', notifications.status()); }
        else if (action === 'test') {
          const channel = notifications.channel(); if (!channel) throw new Error('Telegram is not configured.');
          for (const chat of JSON.parse(channel.chat_ids)) await notifications.provider.send(notifications.token(channel), chat, `Neem test — ${os.hostname()}`);
          store.audit('telegram.test'); print('notice', { title: 'Test alert sent', message: 'Test sent to your saved Telegram chats.' });
        } else throw new Error('Unknown Telegram command.');
      }
      return;
    }
    if (command === 'maintenance') {
      if (rest[0] === 'on' && rest.length === 3 && rest[1] === '--duration' && /^\d+[mh]$/.test(rest[2])) {
        const minutes = parseInt(rest[2]) * (rest[2].endsWith('h') ? 60 : 1);
        if (minutes < 1 || minutes > 7 * 1440) throw new Error('Duration must be 1 minute to 7 days.');
        store.set('maintenance_until', Date.now() + minutes * 60000); store.audit('maintenance.on');
      } else if (rest[0] === 'off') { requireCount(rest, 1); store.set('maintenance_until', 0); store.audit('maintenance.off'); }
      else if (rest[0] !== 'status' || rest.length !== 1) throw new Error('Use maintenance on --duration 30m|off|status.');
      const until = store.setting('maintenance_until', 0); print('maintenance', { active: until > Date.now(), until: until ? new Date(until).toISOString() : null }); return;
    }
    pm2 ??= new PM2Adapter();
    const manager = new PersistentProcessManager({ store, vault, pm2, log, notify: event => notifications.send(event) });
    if (daemon) {
      const options = command === 'daemon' ? rest : rest.slice(1);
      let interval = store.setting('watchdog_interval', 30);
      if (options.length) { if (options.length !== 2 || options[0] !== '--interval') throw new Error('Use service run --interval <seconds>.'); interval = Number(options[1]); }
      if (!Number.isInteger(interval) || interval < 5 || interval > 3600) throw new Error('Watchdog interval must be 5–3600 seconds.');
      store.set('watchdog_interval', interval);
      let bootId;
      try { bootId = await adapter.bootId(); } catch { log('boot_identity_unavailable'); }
      await runDaemon(manager, notifications, store, pm2, log, interval, bootId);
    } else await persistence(rest, manager, vault, store, print);
  } finally { await pm2?.disconnect(); store?.close(); unlockDaemon?.(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`Neem: ${redact(error.message)}`); process.exitCode = 1; });
}
