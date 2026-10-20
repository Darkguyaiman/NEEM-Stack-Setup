import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const tokenPattern = /\d{8,}:[A-Za-z0-9_-]{30,}/g;
const secretKey = /secret|token|password|passwd|api.?key|private.?key|credential|authorization|database.?url|dsn/i;
const knownSecrets = new Set();
export function rememberSecret(value) {
  if (typeof value === 'string' && value.length >= 4) knownSecrets.add(value);
}
export function redact(value) {
  let text = String(value ?? '').replace(tokenPattern, '[REDACTED]')
    .replace(/(\b(?:password|passwd|secret|token|api[_-]?key|authorization)\s*[=:]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/(\w+:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[REDACTED]@');
  for (const secret of [...knownSecrets].sort((a, b) => b.length - a.length)) text = text.split(secret).join('[REDACTED]');
  return text;
}
export function rememberConfig(config) {
  for (const [key, value] of Object.entries(config.env ?? {})) if (secretKey.test(key)) rememberSecret(String(value));
}
export function safeConfig(config) {
  rememberConfig(config);
  return redactValue(config);
}
export function redactValue(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, secretKey.test(key) ? '[REDACTED]' : redactValue(item)]));
  return value;
}
export function atomicWrite(file, data) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, data); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
  }
}
export class Vault {
  constructor(root, platform) { this.root = root; this.platform = platform; }
  async unlock(create = false) {
    if (this.key) return;
    const supplied = process.env.NEEM_MASTER_KEY;
    let raw = supplied || await this.platform.credentialStore.read();
    const backupDir = path.join(this.root, 'backups');
    const hasBackups = fs.existsSync(backupDir) && fs.readdirSync(backupDir).some(file => file.endsWith('.json'));
    if (!raw && create && !hasBackups) {
      raw = crypto.randomBytes(32).toString('base64');
      rememberSecret(raw);
      await this.platform.credentialStore.write(raw);
    }
    if (!raw) throw new Error('Master key unavailable. Restore the Neem service account/key; Telegram is disabled until it is available.');
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32 || key.toString('base64') !== raw) throw new Error('NEEM_MASTER_KEY must be a base64-encoded 32-byte key.');
    this.key = key;
    rememberSecret(raw);
  }
  seal(value) {
    if (!this.key) throw new Error('Vault is locked.');
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
  }
  open(blob) {
    if (!this.key) throw new Error('Vault is locked.');
    const sealed = JSON.parse(blob);
    if (sealed.v !== 1) throw new Error('Unsupported encrypted configuration version.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(sealed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8'));
  }
}
export function createLogger(root) {
  const file = path.join(root, 'events.jsonl');
  return (event, details = {}) => {
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...redactValue(details) });
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) {
        for (let i = 3; i >= 1; i--) {
          const src = i === 1 ? file : `${file}.${i - 1}`;
          if (fs.existsSync(src)) fs.renameSync(src, `${file}.${i}`);
        }
      }
      fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
    } catch { /* A full disk must not terminate the watchdog. */ }
  };
}
