# Persistent processes and Telegram alerts

Neem's Bash and PowerShell modules call `runtime/cli.mjs`. The runtime uses
Node.js 22.18+ built-in SQLite and the globally installed PM2 JavaScript API.
It has no web server, HTTP API, or remote command endpoint. OS account permissions
authorize local administration; changes are audited with the OS username and UTC
timestamp. There are no application roles in this CLI-only release.

## Start here

Run these as the same account and with the same `PM2_HOME` that runs your apps:

```text
neem persist add my-app
neem persist restore-all
neem service install
neem notify telegram setup
neem notify telegram status
```

Saving does not automatically register a service. `service run` runs in the
foreground for troubleshooting; keep that terminal open until finished.
`service install` registers the native boot mechanism. Do not install a second
watchdog for the same project. A project-local lock also prevents duplicate daemons.

Both terminal submenus use Up/Down to move, Enter to select and Escape to return
to the main menu. A visible **Return to main menu** item is also available. After
an action, press Enter to read the result and return to the same highlighted
option; failures keep you in the submenu too. At an app-name prompt, submit an
empty name to go back without making changes.

Results open on a clean screen with readable status labels, app tables and next
steps for empty/error states. Commands use the same presentation outside the
menus. Add `--json` to a list/status/restore/drift/rules command when scripting
needs structured output, for example `neem service status --json`. This option
does not change encrypted backup file formats or secret redaction. SQLite's
startup experimental advisory is omitted; operational errors remain visible.

The existing Unix app wizard still writes PM2 ecosystem files with owner-only
permissions. Those older files and PM2's own state can contain app environment
values in plaintext. The new persistence database, process backups, notification
queue and Telegram credential files are encrypted. Telegram credentials are
never written into ecosystem files. Applications should receive secrets through
environment values rather than command arguments, which the OS can expose.

## Command reference

All commands below use the same syntax on Windows, Linux and macOS. For an
uninstalled command, use `./neem.sh` on Unix or `.\neem.ps1` in PowerShell.

| Command | Behavior |
| --- | --- |
| `persist add <name-or-id>` | Capture an existing PM2 launch config. A saved name cannot be overwritten implicitly. |
| `persist add --file <file>` | Save every app from ecosystem JSON or a trusted CommonJS ecosystem file. JavaScript config files execute locally, as with PM2. Relative cwd is resolved against the config's folder. |
| `persist list` | Saved and live state, pause/enabled flags, last restore and redacted error. |
| `persist enable <name>` | Enable recovery and reconcile that app. |
| `persist disable <name>` | Disable recovery and alerts; leave the running app alone. |
| `persist pause <name>` | Commit pause state first, then stop every matching PM2 instance. |
| `persist resume <name>` | Clear pause and crash-loop history, then reconcile that app. |
| `persist remove <name>` | Remove persistence; leave the live app alone. |
| `persist restore-all` | Reconcile enabled, non-paused apps. Errored circuits require explicit resume. |
| `persist drift <name>` | Show changed launch fields with secret values redacted. |
| `persist drift <name> update` | Explicitly save the live config. |
| `persist drift <name> revert` | Explicitly recreate only this app from its saved config; it must be enabled and not paused. |
| `persist export <file.json>` | Encrypted process-only backup; excludes notification settings and credentials. Same master key required on import. Refuses overwriting a file. |
| `persist export <file.json> --portable` | Encrypt a migration backup using a hidden, confirmed passphrase (12+ characters, scrypt + AES-GCM). |
| `persist import <file.json>` | Transactional import, preserving enabled/paused and errored states. Portable imports prompt for their passphrase. Existing names cause the entire import to roll back. Review paths before restoring on another OS. |
| `service install` | Register/start native boot service. Cron fallback begins at next reboot. |
| `service uninstall` | Remove this project's service registration, without deleting saved apps or credentials. |
| `service status` | Show the native registration and available runtime state. |
| `service run [--interval 30]` | Foreground watchdog; interval 5–3600 seconds is saved for future service starts. Default is 30 seconds. |
| `notify telegram setup [--logs]` | Hidden token prompt, getMe validation, explicit chat allowlisting, test and confirmation. Optional redacted last ten stderr lines. |
| `notify telegram rotate-token [--logs]` | Validate/test replacement token against the existing allowlist before swapping encrypted credentials. Log excerpts default off unless requested. |
| `notify telegram test` | Test only the saved allowlisted destinations. |
| `notify telegram status` | Masked credential status; never returns the full token. |
| `notify telegram enable` / `disable` | Enable delivery or disable it and clear pending messages. |
| `notify telegram remove` | Delete credential file, channel, routing rules and pending queue. Keep process encryption key. |
| `notify rules` | List global/per-app notification rules. |
| `notify rules --events down,recovered --cooldown 300` | Set global defaults. |
| `notify rules --app my-app --events down,crash_loop,restore_failed,recovered` | Override events for this app. Unspecified apps inherit the global rule. |
| `notify rules --app my-app --events none` | Suppress this app's alerts. |
| `maintenance on --duration 30m` | Suppress recovery attempts and notifications until expiry (minutes or hours, maximum seven days). |
| `maintenance off` / `status` | End or inspect maintenance. |
| `logs` | Read current rotating structured runtime log. |

Use `persist pause`, rather than `pm2 stop`, for an intentional stop. A direct
PM2 stop/delete is treated as an outage and repaired. Disabled processes are not
repaired; paused processes stay stopped across reboot. A crash circuit is stored
in SQLite and survives a Neem restart. Five recovery attempts or observed PM2
restart deltas within 60 seconds stop further attempts and PM2's automatic loop.
Correct the issue and run `persist resume <name>` to retry.

Cluster instances are one saved application name. Incomplete instance groups
are rebuilt to the saved count. Multiple unrelated fork processes with the same
name cannot be captured safely; rename them uniquely before saving. Reconciliation
and CLI process mutations share a database lease. The watchdog does not silently
overwrite a live config that is already online; inspect drift and choose update
or revert. PM2 reporting online is a process-state check, not an HTTP health check.

## Storage and credentials

All runtime state lives in `<checkout>/.neem/`, which is Git-ignored. Migrations
are additive, versioned SQL under `runtime/migrations/`. SQLite uses WAL, foreign
keys, a busy timeout, full synchronization and explicit transactions. Do not keep
this state on a network filesystem. Stop Neem before moving the checkout; reinstall
the boot service after moving it or changing Node's installation path.

The complete saved launch config is encrypted using AES-256-GCM with a random
nonce per write. That also protects environment values, arguments and paths that
may contain secrets. Telegram uses a separate encrypted credential file; SQLite
holds only its reference. Process JSON backups and default exports contain
encrypted config blobs, with no Telegram channel or credential material.

The master key uses these platform mechanisms:

| OS | Key storage and boot behavior |
| --- | --- |
| Windows | DPAPI machine-scope protection of `.neem/master-key`, restricted by an owner/SYSTEM-only directory ACL. Machine scope permits a passwordless Task Scheduler S4U boot task; file permissions are part of the security boundary. No plaintext key or token is placed in subprocess arguments. |
| macOS | Service account Keychain via `security`; key creation uses stdin rather than a `-w <secret>` process argument. The account's keychain must be unlocked/accessible to its service session. |
| Linux | libsecret via `secret-tool`, when available and usable. Headless fallback is an owner-only `0600` key file inside a `0700` state directory. |

An externally supplied `NEEM_MASTER_KEY` must be a base64-encoded random 32-byte
key. Supply it through your deployment's protected environment, never commit it.
Boot-service installation securely stores that key through the platform adapter
so the registered service can retrieve it. Neem removes the key from its own
environment before connecting to PM2 so a newly started PM2 daemon does not inherit it.
Keep a recovery copy of the key using your organization's secure secret storage,
or use portable passphrase-encrypted process exports for server migration.

If a key is missing or locked, Neem stays alive, reports the problem, disables
notification operations in memory, and retries unlocking each watchdog interval.
It does not generate a replacement key over existing data/backups. Processes
cannot be restored from encrypted configs until their key becomes available.
Deleting Telegram still works without unlocking the key. Unreferenced credential
files left by an interrupted setup/rotation can be removed while the service is
stopped; referenced files must be retained. File deletion is logical removal,
not a promise of forensic erasure from an SSD or external backups.

Never send the bot token to the frontend, a command argument, a ticket, or logs.
If it is ever exposed, revoke it immediately through **BotFather `/revoke`**,
then use `notify telegram rotate-token`. Neem redacts Telegram token patterns,
known secret environment values, credential URLs and common secret assignments
from its own diagnostic output. Opt-in log excerpts can contain application data;
review your app's logging practices before enabling them.

## Delivery behavior

Default events: `down`, `crash_loop`, `recovered`, `restore_failed`, and
`server_rebooted`. `daemon_unreachable` is available through rules but off by
default. The reboot message includes restored/already-online/failed counts.
PM2 bus events detect short outages between polls; polling repairs missing apps
and reconnects to a reset PM2 daemon with bounded backoff.

Only setup reads `getUpdates`, and only to discover a fresh private `/start`.
The user explicitly selects detected chats; group/channel IDs must be entered
manually. No background polling or inbound commands are enabled. Existing bots
with webhooks can use manual IDs without changing the webhook.

Outbound requests use verified HTTPS to `api.telegram.org`, reject redirects,
time out after 12 seconds, and use plain text rather than a markup parse mode.
Messages include server hostname, app, event, server-local timezone/timestamp,
restart count, exit code when available, and a redacted summary. Optional log
excerpts include at most ten lines / 1200 characters.

The durable encrypted queue groups bursts for two seconds, limits messages to
4000 characters, batches up to fifteen events, and spaces deliveries to a chat
by at least 1.1 seconds. Larger bursts necessarily use several summaries to fit
Telegram's message limit. Default dedupe is five minutes per app/event; still-down
reminders use thirty minutes. Per-app rules override global rules. Paused and
disabled apps are filtered again before delivery; maintenance suspends delivery.

Failures use exponential retry from five seconds up to thirty minutes. HTTP 429
uses Telegram's `retry_after`. Retried/older messages are marked delayed and
retain the event's original timestamp. The queue keeps at most 1000 entries and
expires entries after seven days; the oldest are discarded when full. Delivery
logs retain 10,000 records without message bodies. Delivery runs independently
of reconciliation. Telegram does not offer an idempotency key: an ambiguous
network failure after a successful send can produce a duplicate on retry.

## Database recovery and upgrades

The last five process-list snapshots are kept in `.neem/backups/`. They contain
encrypted configs and saved state, not the master key or Telegram credentials.
If SQLite cannot open at service startup, Neem restores enabled, non-paused,
non-errored apps once from the newest valid snapshot, leaves the damaged database
untouched, disables Telegram/configuration writes, and retries opening SQLite.
This reduced mode cannot provide the normal durable crash-loop accounting; repair
the database promptly. A fallback snapshot can lag the last database commit if
the machine failed between commit and backup; review paused/maintenance state
before using a backup. Maintenance settings are not in process snapshots.

To recover manually: stop the service, make a copy of `.neem/` including any WAL,
preserve its key, investigate SQLite errors, and use a clean database plus a
verified process export if necessary. Never delete a live WAL or replace a live
database. `persist import` imports a process snapshot into an empty/working DB
without overwriting saved names. Boot services and chat allowlists are configured
again on a new server. Ordinary Git updates leave ignored `.neem/` in place.

## OS troubleshooting

### Linux

Neem installs a user systemd unit and enables account lingering with `loginctl`
so it runs before login. If policy denies this, ask an administrator to enable
lingering for the PM2 account, then run `service install` as that account. Do not
switch to a different root PM2 home. If systemd is unavailable, a per-user cron
`@reboot` entry runs a small supervisor and begins on the next reboot; cron must
be installed and running. A failed systemd user session is reported instead of
silently installing a second startup mechanism. Headless hosts without an unlocked
libsecret session use the protected key file.

### macOS

A normal account gets a LaunchAgent, which starts at login. It cannot guarantee
pre-login startup. Root gets a LaunchDaemon for machine boot, using root's own
PM2 home and Keychain. For a required dedicated non-root pre-login deployment,
provision a LaunchDaemon for that service account and an accessible Keychain
through your normal system administration workflow; the automatic installer does
not elevate or change PM2 ownership. Locked login keychains prevent decryption
until unlocked. Service installation failures should be inspected with `launchctl`.

### Windows

Task Scheduler uses an AtStartup trigger, the current account, S4U (no saved
password), limited runtime privileges, restart-on-failure and IgnoreNew instance
policy. Registration needs an elevated terminal **as the same account**. Run
routine process/Telegram commands without elevation. Domain policies or service
logon restrictions can reject S4U; inspect Task Scheduler history. S4U cannot use
network credentials for protected network shares or EFS files; apps and state
should live on local storage. A directory belonging to another user is rejected.
Native script actions use argument arrays; paths with spaces are supported.

The configured service captures PATH, HOME and PM2_HOME, never the bot token or
plaintext master key. Reinstall after moving the checkout or replacing a
version-manager Node path. A stale `.neem/daemon.lock` is reclaimed only if its
PID is no longer alive; inspect an unrelated reused PID before removing the lock.

## Automated tests

```text
node --test runtime/test/*.test.mjs
```

`tests/run.ps1` and `tests/run.sh` also run the runtime suite when Node is present.
The Bash legacy suite requires `jq`. Tests use actual temporary SQLite databases,
mock PM2/platform/Telegram boundaries, inspect encrypted files and raw database
bytes, exercise redaction and queue failures, and inspect a child process command
line to verify stdin credentials are absent. A real PM2 integration worker runs
under a temporary, isolated PM2_HOME and tests restore, pause, duplicate prevention
and corrupted dump independence on Linux/macOS. It is skipped when PM2 is
unavailable and on Windows, where PM2 shares fixed named pipes even across
different PM2_HOME folders. Windows daemon mutation checks must use a disposable
machine; the normal suite still tests Windows permissions and DPAPI. No real
Telegram messages are sent and no host boot service is installed by tests.

OS reboot, Keychain/libsecret service-session access, Task Scheduler S4U policy,
hidden-input UX and real Telegram delivery require the separate manual checklist.
