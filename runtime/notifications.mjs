import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { atomicWrite, redact, redactValue, rememberSecret } from './security.mjs';

export const defaultEvents = ['down','crash_loop','recovered','restore_failed','server_rebooted'];
export const allEvents = [...defaultEvents, 'daemon_unreachable'];
export function validateChats(chats) {
  const ids = [...new Set(chats.map(String))];
  if (!ids.length || ids.length > 20 || ids.some(id => !/^-?[1-9]\d{0,19}$/.test(id))) throw new Error('Supply 1–20 numeric Telegram chat IDs.');
  return ids;
}
export class TelegramProvider {
  constructor({ fetchImpl = fetch } = {}) { this.fetch = fetchImpl; }
  async request(token, method, payload = {}) {
    if (!['getMe','getUpdates','sendMessage'].includes(method)) throw new Error('Unsupported Telegram method.');
    rememberSecret(token);
    try {
      const response = await this.fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        redirect: 'error', signal: AbortSignal.timeout(12000)
      });
      const body = await response.json();
      if (!response.ok || !body.ok) {
        const error = new Error(`Telegram ${response.status}: ${redact(body.description || 'Request failed')}`);
        error.retryAfter = Math.min(86400, Math.max(1, Number(body.parameters?.retry_after) || 0));
        error.rateLimited = response.status === 429;
        throw error;
      }
      return body.result;
    } catch (error) {
      // fetch errors may contain the credential-bearing URL in nested causes.
      const safe = new Error(redact(error.message));
      safe.retryAfter = error.retryAfter; safe.rateLimited = error.rateLimited; throw safe;
    }
  }
  async send(token, chatId, text) {
    // Plain text avoids markup interpretation of arbitrary app/log content.
    return this.request(token, 'sendMessage', { chat_id: chatId, text: redact(text).slice(0, 4000), link_preview_options: { is_disabled: true } });
  }
}

export class NotificationService {
  constructor({ store, vault, root, log = () => {}, provider = new TelegramProvider(), now = Date.now, maxQueue = 1000 }) {
    Object.assign(this, { store, vault, root, log, provider, now, maxQueue });
    this.busy = false;
  }
  channel() { return this.store.get("SELECT * FROM notification_channels WHERE type='telegram'"); }
  credentialPath(ref) {
    if (!/^credentials\/[a-f0-9-]+\.enc$/.test(ref)) throw new Error('Invalid credential reference.');
    return path.join(this.root, ref);
  }
  token(channel = this.channel()) {
    if (!channel) throw new Error('Telegram is not configured.');
    const token = this.vault.open(fs.readFileSync(this.credentialPath(channel.encrypted_credential_ref), 'utf8'));
    rememberSecret(token); return token;
  }
  configure(token, chatIds, { includeLogs = false } = {}) {
    if (!/^\d{8,10}:[A-Za-z0-9_-]{35}$/.test(token)) throw new Error('Invalid Telegram bot token format.');
    const ids = validateChats(chatIds); rememberSecret(token);
    const old = this.channel();
    const ref = `credentials/${crypto.randomUUID()}.enc`;
    fs.mkdirSync(path.join(this.root, 'credentials'), { recursive: true, mode: 0o700 });
    atomicWrite(this.credentialPath(ref), this.vault.seal(token));
    try {
      this.store.transaction(() => {
        const at = new Date(this.now()).toISOString();
        this.store.run(`INSERT INTO notification_channels(type,encrypted_credential_ref,chat_ids,created_at,updated_at,include_logs) VALUES('telegram',?,?,?,?,?)
          ON CONFLICT(type) DO UPDATE SET encrypted_credential_ref=excluded.encrypted_credential_ref,chat_ids=excluded.chat_ids,updated_at=excluded.updated_at,enabled=1,last_error=NULL,include_logs=excluded.include_logs`, ref, JSON.stringify(ids), at, at, includeLogs ? 1 : 0);
        const channel = this.channel();
        if (!old) this.store.run('INSERT INTO notification_rules(channel_id,app_name,event_types) VALUES(?,NULL,?)', channel.id, JSON.stringify(defaultEvents));
        // A routing/token change invalidates pending deliveries to old recipients.
        this.store.run('DELETE FROM notification_queue WHERE channel_id=?', channel.id);
        this.store.audit(old ? 'telegram.rotate' : 'telegram.setup', String(channel.id));
      });
    } catch (error) { fs.unlinkSync(this.credentialPath(ref)); throw error; }
    if (old) fs.rmSync(this.credentialPath(old.encrypted_credential_ref), { force: true });
  }
  status() {
    const channel = this.channel();
    if (!channel) return { configured: false };
    let masked = 'unavailable';
    try { const token = this.token(channel); masked = `${token.slice(0,4)}…${token.slice(-4)}`; } catch {}
    return { configured: true, enabled: Boolean(channel.enabled), operational: Boolean(channel.enabled && this.vault.key), token: masked, chat_ids: JSON.parse(channel.chat_ids), include_logs: Boolean(channel.include_logs), last_success_at: channel.last_success_at, last_error: channel.last_error, queued: this.store.get('SELECT COUNT(*) AS n FROM notification_queue').n };
  }
  async remove() {
    await this.store.lease('notifications', async () => {
      const channel = this.channel(); if (!channel) return;
      // Destroy the credential even if a subsequent DB write fails.
      fs.rmSync(this.credentialPath(channel.encrypted_credential_ref), { force: true });
      this.store.transaction(() => {
        this.store.run('DELETE FROM notification_channels WHERE id=?', channel.id);
        this.store.run('DELETE FROM notification_dedupe'); this.store.audit('telegram.remove', String(channel.id));
      });
    });
  }
  setEnabled(enabled) {
    const channel = this.channel(); if (!channel) throw new Error('Telegram is not configured.');
    this.store.transaction(() => {
      this.store.run('UPDATE notification_channels SET enabled=?,updated_at=? WHERE id=?', enabled ? 1 : 0, new Date(this.now()).toISOString(), channel.id);
      if (!enabled) this.store.run('DELETE FROM notification_queue WHERE channel_id=?', channel.id);
      this.store.audit(enabled ? 'telegram.enable' : 'telegram.disable', String(channel.id));
    });
  }
  rules(app = null, eventTypes, cooldown = 300) {
    const channel = this.channel(); if (!channel) throw new Error('Telegram is not configured.');
    if (app !== null && !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(app)) throw new Error('Invalid app name for notification rules.');
    if (eventTypes === undefined) return this.store.all('SELECT app_name,event_types,cooldown_seconds FROM notification_rules WHERE channel_id=?', channel.id).map(row => ({ ...row, event_types: JSON.parse(row.event_types) }));
    if (!eventTypes.every(type => allEvents.includes(type)) || !Number.isInteger(cooldown) || cooldown < 0 || cooldown > 86400) throw new Error('Invalid event types or cooldown (0–86400 seconds).');
    this.store.transaction(() => {
      this.store.run('DELETE FROM notification_rules WHERE channel_id=? AND app_name IS ?', channel.id, app);
      this.store.run('INSERT INTO notification_rules(channel_id,app_name,event_types,cooldown_seconds) VALUES(?,?,?,?)', channel.id, app, JSON.stringify(eventTypes), cooldown);
      this.store.audit('telegram.rules', app ?? '*');
    });
  }
  logTail(app) {
    const row = this.store.get('SELECT config FROM persistent_processes WHERE name=?', app);
    if (!row) return '';
    const config = this.vault.open(row.config);
    const file = config.error_file;
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, 8192));
      fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
      return redact(buffer.toString('utf8').trim().split(/\r?\n/).slice(-10).join('\n')).slice(-1200);
    } finally { fs.closeSync(fd); }
  }
  send(event) {
    // Synchronous, bounded enqueue only. No network operation on this path.
    try {
      const channel = this.channel();
      if (!channel?.enabled || !this.vault.key || this.store.setting('maintenance_until', 0) > this.now()) return;
      const app = this.store.get('SELECT paused,enabled FROM persistent_processes WHERE name=?', event.app);
      if (app && (app.paused || !app.enabled)) return;
      const rule = this.store.get('SELECT * FROM notification_rules WHERE channel_id=? AND app_name=?', channel.id, event.app)
        ?? this.store.get('SELECT * FROM notification_rules WHERE channel_id=? AND app_name IS NULL', channel.id);
      if (!rule || !JSON.parse(rule.event_types).includes(event.type)) return;
      const scope = `${channel.id}:${event.app}:${event.type}`;
      const previous = this.store.get('SELECT last_at FROM notification_dedupe WHERE scope=?', scope);
      const window = (event.reminder ? 1800 : rule.cooldown_seconds) * 1000;
      if (previous && this.now() >= previous.last_at && this.now() - previous.last_at < window) return;
      const logs = channel.include_logs ? this.logTail(event.app) : '';
      const safeEvent = redactValue({ ...event, logs, hostname: os.hostname() });
      this.store.transaction(() => {
        this.store.run('INSERT INTO notification_dedupe VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET last_at=excluded.last_at', scope, this.now());
        for (const chat of JSON.parse(channel.chat_ids)) this.store.run('INSERT INTO notification_queue(channel_id,chat_id,event,next_attempt,created_at) VALUES(?,?,?,?,?)', channel.id, chat, this.vault.seal(safeEvent), this.now() + 2000, this.now());
        this.store.run('DELETE FROM notification_queue WHERE id NOT IN (SELECT id FROM notification_queue ORDER BY id DESC LIMIT ?)', this.maxQueue);
      });
      this.log('notification_queued', { app: event.app, type: event.type });
    } catch (error) { this.log('notification_enqueue_failed', { error: redact(error.message) }); }
  }
  render(events, delayed = false) {
    return `${delayed ? '(delayed) ' : ''}Neem — ${events[0].hostname}\n${events.map(event => {
      const timestamp = new Date(event.at).toLocaleString('en-GB', { timeZoneName: 'short' });
      return `${event.app} | ${event.type}${event.reminder ? ' (still down)' : ''}\n${timestamp} | restarts: ${event.restarts ?? 0}${event.exit_code !== undefined ? ` | exit: ${event.exit_code ?? 'unknown'}` : ''}\n${event.summary ?? ''}${event.logs ? `\n${event.logs}` : ''}`;
    }).join('\n\n')}`;
  }
  async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      // No writes, leases, credential-store calls or network work while idle.
      if (!this.store.get('SELECT id FROM notification_queue WHERE next_attempt<=? LIMIT 1', this.now())) return;
      await this.store.lease('notifications', async () => {
        const channel = this.channel(); if (!channel?.enabled || this.store.setting('maintenance_until', 0) > this.now()) return;
        let token;
        try { token = this.token(channel); }
        catch { this.store.run('UPDATE notification_channels SET last_error=? WHERE id=?', 'Credential unavailable; restore the Neem key/service account.', channel.id); return; }
        this.store.run('DELETE FROM notification_queue WHERE created_at<?', this.now() - 7 * 86400000);
        const ready = this.store.all('SELECT * FROM notification_queue WHERE channel_id=? AND next_attempt<=? ORDER BY id LIMIT 100', channel.id, this.now());
        for (const chat of [...new Set(ready.map(row => row.chat_id))]) {
          if (!JSON.parse(channel.chat_ids).includes(chat)) { this.store.run('DELETE FROM notification_queue WHERE chat_id=?', chat); continue; }
          if (this.now() < this.store.setting(`chat_after:${chat}`, 0)) continue;
          let rows = [], events = [];
          for (const row of ready.filter(row => row.chat_id === chat)) {
            const event = this.vault.open(row.event);
            const app = this.store.get('SELECT paused,enabled FROM persistent_processes WHERE name=?', event.app);
            if (app && (app.paused || !app.enabled)) { this.store.run('DELETE FROM notification_queue WHERE id=?', row.id); continue; }
            if (this.render([...events, event], true).length > 3900 && rows.length) break;
            rows.push(row); events.push(event);
            if (rows.length >= 15) break;
          }
          if (!rows.length) continue;
          const delayed = rows.some(row => row.attempts > 0 || this.now() - row.created_at > 60000);
          try {
            this.log('notification_attempt', { count: rows.length, channel_id: channel.id });
            await this.provider.send(token, chat, this.render(events, delayed));
            this.store.transaction(() => {
              for (const row of rows) {
                this.store.run('DELETE FROM notification_queue WHERE id=?', row.id);
                const event = this.vault.open(row.event);
                this.store.run('INSERT INTO notification_log(channel_id,event_type,app_name,status,sent_at) VALUES(?,?,?,?,?)', channel.id, event.type, event.app, 'sent', new Date(this.now()).toISOString());
              }
              this.store.run('UPDATE notification_channels SET last_success_at=?,last_error=NULL WHERE id=?', new Date(this.now()).toISOString(), channel.id);
              this.store.set(`chat_after:${chat}`, this.now() + 1100);
            });
            this.log('notification_sent', { count: rows.length, channel_id: channel.id });
          } catch (error) {
            const seconds = error.rateLimited ? (error.retryAfter || 30) : Math.min(1800, 5 * 2 ** Math.min(rows[0].attempts, 9));
            const message = redact(error.message);
            this.store.transaction(() => {
              for (const row of rows) this.store.run('UPDATE notification_queue SET attempts=attempts+1,next_attempt=? WHERE id=?', this.now() + seconds * 1000, row.id);
              this.store.set(`chat_after:${chat}`, this.now() + seconds * 1000);
              this.store.run('UPDATE notification_channels SET last_error=? WHERE id=?', message, channel.id);
              this.store.run('INSERT INTO notification_log(channel_id,event_type,status,error,sent_at) VALUES(?,?,?,?,?)', channel.id, 'delivery', 'retry', message, new Date(this.now()).toISOString());
            });
            this.log('notification_retry', { count: rows.length, error: message, retry_seconds: seconds });
          }
        }
        // Retention bounds persistent operational metadata.
        this.store.run('DELETE FROM notification_log WHERE id NOT IN (SELECT id FROM notification_log ORDER BY id DESC LIMIT 10000)');
      });
    } catch (error) { this.log('notification_worker_error', { error: redact(error.message) }); }
    finally { this.busy = false; }
  }
}
