# Manual reboot and security validation

These checks require disposable test machines/accounts on **each** target OS.
Automated tests do not establish that a real reboot succeeds on Linux, macOS or
Windows. Record OS version, Node/PM2 versions, service account, PM2_HOME, results,
and any service policy adjustments. Use only a disposable Telegram bot.

## Prepare on every OS

- [ ] Install Node.js 22.18+ and PM2; use a local checkout, including a path with spaces.
- [ ] Start a test app that reads PORT and records non-secret arguments/environment.
- [ ] Include args with spaces, cwd, interpreter args, fork/cluster, memory threshold,
      watch options, log paths, cron restart, autorestart, and secret-like env names.
- [ ] Save by name/id and by ecosystem file; verify duplicate-name errors and atomic batch rollback.
- [ ] Run restore-all twice; confirm one group with the expected instance count and identical launch settings.
- [ ] Install the service twice; confirm only one boot registration and one Neem daemon.
- [ ] Configure Telegram interactively; verify the token is never echoed, including pasted input.
- [ ] Validate a bad token fails without exposing it or changing existing settings.
- [ ] Send /start from the intended private chat; explicitly allowlist it and confirm the test.
- [ ] Add the bot to an unallowlisted chat and send commands; confirm no replies/delivery there.
- [ ] Confirm ordinary CLI operation does not request elevated privileges unnecessarily.

## Linux boot

- [ ] Verify the generated systemd user unit, enabled lingering and correct PM2 owner/home.
- [ ] Reboot without logging in; confirm app restoration and one reboot summary.
- [ ] Repeat with libsecret unlocked/available, and on a headless host using a 0600 key file.
- [ ] On a system without systemd, verify the current user's cron @reboot entry and supervisor.
- [ ] Test denied lingering permissions: actionable message, no duplicate registration.
- [ ] Uninstall; verify the service/cron entry stops and is removed, while unrelated entries remain.

## macOS boot/login

- [ ] As an ordinary user, verify LaunchAgent registration and restoration at login after reboot.
- [ ] Confirm/document that the ordinary-user agent does not run before login.
- [ ] In a disposable root-managed setup, verify LaunchDaemon restoration at machine boot.
- [ ] For a dedicated non-root pre-login deployment, validate the separately provisioned LaunchDaemon.
- [ ] Verify service-session Keychain access; test a locked/unavailable keychain and later unlock.
- [ ] Uninstall; confirm only Neem's registered job/plist is removed.

## Windows boot

- [ ] Install from an elevated terminal as the PM2-owning user; inspect AtStartup,
      S4U, limited privilege, IgnoreNew and restart settings in Task Scheduler.
- [ ] Reboot without logging in; verify task starts, DPAPI key decrypts and app restores.
- [ ] Verify owner/SYSTEM-only ACL inheritance for SQLite, WAL, key, credentials and backups.
- [ ] Try another account: state/configuration access must be denied.
- [ ] Test a policy that denies task registration: actionable same-account/admin error.
- [ ] Uninstall; task stops/disappears and unrelated scheduled tasks remain.

## Recovery, notifications and security on every OS

- [ ] Delete the app with PM2; verify one down alert and one recovered alert within the configured interval.
- [ ] Kill the PM2 daemon; verify bounded reconnect/backoff and recovery from Neem's DB.
- [ ] Corrupt PM2's dump while retaining a copy; verify Neem does not use it.
- [ ] Crash/restart an app repeatedly; verify the five-in-sixty-second circuit stops
      both Neem retries and PM2 autorestarts, survives Neem restart, and needs resume.
- [ ] Pause an app through Neem, reboot, and confirm it stays stopped with no down notification.
- [ ] Disable an app; remove it from PM2 and confirm it is not recreated.
- [ ] Remove a script; verify errored state, a redacted failure and continued restoration of other apps.
- [ ] Occupy the app port; verify failure/circuit behavior without blocking other apps.
- [ ] Change live settings; inspect drift, update saved config, then test revert of only that app.
- [ ] Trigger a mass outage; confirm grouped summaries, five-minute dedupe and thirty-minute reminders.
- [ ] Block outbound Telegram HTTPS; verify restoration continues and the bounded queue persists across restart.
- [ ] Restore networking; verify delayed messages retain original server-local timestamps.
- [ ] Test simulated HTTP 429 retry_after, clock/timezone changes and maintenance expiry.
- [ ] Enable opt-in log tails containing synthetic secrets; verify redaction and ten-line limit.
- [ ] Inspect process listings, terminal history, runtime logs, SQLite/dumps, backups and
      exports; verify the actual bot token and secret env values are absent in plaintext.
- [ ] Remove/lock the master key after saving its recovery copy, restart Neem, and
      confirm clear error, no replacement key, no Telegram sends, and recovery after key restoration.
- [ ] Rotate the bot token, verify the old credential file is gone, then remove Telegram
      and confirm channel/rules/queue/credential deletion. Revoke the disposable token via BotFather /revoke.
- [ ] Export/import both same-key and portable backups, including paused/errored states;
      verify wrong passphrase/authentication failure, conflicts roll back and no Telegram token is exported.
- [ ] Stop the service, copy the complete state, then simulate inaccessible/corrupt SQLite.
      Verify backup-only boot restore, clear degraded-state logging, and normal mode after repair.
- [ ] Upgrade Neem with running apps; verify ignored state, service paths and process configs survive.
- [ ] Observe idle CPU and disk activity; target under 1% watchdog CPU on the test host.
