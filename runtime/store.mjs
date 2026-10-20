import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from './sqlite.mjs';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from './security.mjs';

export class Store {
  constructor(root) {
    this.root = root;
    this.db = new DatabaseSync(path.join(root, 'neem.sqlite'));
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000;');
      fs.chmodSync(path.join(root, 'neem.sqlite'), 0o600);
      this.db.exec('CREATE TABLE IF NOT EXISTS migrations (version TEXT PRIMARY KEY)');
      const dir = fileURLToPath(new URL('./migrations/', import.meta.url));
      for (const file of fs.readdirSync(dir).sort()) {
        if (!this.get('SELECT version FROM migrations WHERE version=?', file)) this.transaction(() => {
          if (this.get('SELECT version FROM migrations WHERE version=?', file)) return;
          this.db.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
          this.run('INSERT INTO migrations VALUES (?)', file);
        });
      }
    } catch (error) { this.db.close(); throw error; }
  }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  audit(action, target = null) {
    this.run('INSERT INTO audit_log(actor,action,target,created_at) VALUES(?,?,?,?)', os.userInfo().username, action, target, new Date().toISOString());
  }
  setting(key, fallback = null) { const row = this.get('SELECT value FROM settings WHERE key=?', key); return row ? JSON.parse(row.value) : fallback; }
  set(key, value) { this.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value)); }
  processes() { return this.all('SELECT * FROM persistent_processes ORDER BY name'); }
  backup() {
    const dir = path.join(this.root, 'backups'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({ version: 1, created_at: new Date().toISOString(), processes: this.processes() }, null, 2);
    const latest = fs.readdirSync(dir).filter(x => x.endsWith('.json')).sort().reverse()[0];
    // Avoid rotating an identical list on each idle watchdog tick.
    if (latest) {
      try { if (JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, latest))).processes) === JSON.stringify(this.processes())) return; } catch {}
    }
    // A transactional monotonic sequence orders snapshots even within the same
    // millisecond, across CLI processes, or after a wall-clock adjustment.
    const sequence = this.transaction(() => {
      const value = Math.max(Date.now(), this.setting('backup_sequence', 0) + 1);
      this.set('backup_sequence', value); return value;
    });
    atomicWrite(path.join(dir, `snapshot-${String(sequence).padStart(20, '0')}.json`), payload);
    for (const file of fs.readdirSync(dir).filter(x => x.endsWith('.json')).sort().reverse().slice(5)) fs.unlinkSync(path.join(dir, file));
  }
  async lease(name, fn) {
    const owner = crypto.randomUUID();
    const claim = this.run('INSERT INTO leases VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE leases.expires_at < ?', name, owner, Date.now() + 60000, Date.now());
    if (!claim.changes) throw new Error(`Another Neem operation holds ${name}. Retry shortly.`);
    let leaseError;
    const timer = setInterval(() => {
      try {
        if (!this.run('UPDATE leases SET expires_at=? WHERE name=? AND owner=?', Date.now() + 60000, name, owner).changes) leaseError = new Error(`Lost Neem lease: ${name}`);
      } catch (error) { leaseError = error; }
    }, 10000);
    try { const result = await fn(); if (leaseError) throw leaseError; return result; }
    finally { clearInterval(timer); this.run('DELETE FROM leases WHERE name=? AND owner=?', name, owner); }
  }
  close() { this.db.close(); }
}
