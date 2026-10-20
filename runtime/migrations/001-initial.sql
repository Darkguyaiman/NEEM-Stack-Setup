CREATE TABLE IF NOT EXISTS persistent_processes (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, config TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, paused INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_restored_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'saved', last_error TEXT,
  retry_history TEXT NOT NULL DEFAULT '[]', restart_snapshot TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS notification_channels (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL UNIQUE,
  encrypted_credential_ref TEXT NOT NULL, chat_ids TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  last_success_at TEXT, last_error TEXT, include_logs INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS notification_rules (
  id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  app_name TEXT, event_types TEXT NOT NULL, cooldown_seconds INTEGER NOT NULL DEFAULT 300
);
CREATE UNIQUE INDEX IF NOT EXISTS notification_rule_scope ON notification_rules(channel_id, COALESCE(app_name, ''));
CREATE TABLE IF NOT EXISTS notification_log (
  id INTEGER PRIMARY KEY, channel_id INTEGER, event_type TEXT NOT NULL, app_name TEXT,
  status TEXT NOT NULL, error TEXT, sent_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notification_queue (
  id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL, event TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notification_dedupe (
  scope TEXT PRIMARY KEY, last_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
