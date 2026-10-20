import { redact, redactValue } from './security.mjs';

// Keep terminal control sequences from app names, log errors and config values
// out of the display. Coloring belongs to this renderer, not to application data.
const text = value => redact(String(value ?? '')).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
const oneLine = value => text(value).replace(/\s+/g, ' ').trim();
const shorten = (value, width) => {
  const chars = Array.from(oneLine(value));
  return chars.length > width ? `${chars.slice(0, width - 3).join('')}...` : chars.join('');
};
const date = value => {
  if (!value) return 'Never';
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? 'Unknown' : at.toLocaleString('en-GB', { timeZoneName: 'short' });
};
const credential = value => /^.{4}….{4}$/u.test(String(value)) ? text(value) : 'Unavailable';
const eventNames = { down: 'App down', recovered: 'Recovered', crash_loop: 'Crash loop', restore_failed: 'Restore failed', server_rebooted: 'Server rebooted', daemon_unreachable: 'PM2 unreachable' };
const words = value => oneLine(value).replaceAll('_', ' ');
const capitalize = value => { const label = words(value); return label.charAt(0).toUpperCase() + label.slice(1); };

export function formatResult(view, data, { width = 80, color = false } = {}) {
  width = Math.max(32, Math.min(100, Number(width) || 80));
  const lines = [];
  const style = (value, role = 'primary') => color ? `\x1b[${{ primary: '38;2;253;251;247', muted: '38;2;128;128;128', accent: '38;2;197;29;52', selected: '38;2;253;251;247;48;2;46;46;48' }[role]}m${value}\x1b[0m` : value;
  const line = (value = '', role) => lines.push(style(value, role));
  const wrap = (value, prefix = '  ', role) => {
    const available = width - prefix.length;
    for (const paragraph of text(value).split(/\r?\n/)) {
      let rest = paragraph.trim();
      do {
        let end = available;
        if (rest.length > available) {
          const space = rest.lastIndexOf(' ', available);
          if (space > 0) end = space;
        }
        line(prefix + rest.slice(0, end), role);
        rest = rest.slice(end).trimStart();
      } while (rest);
    }
  };
  const heading = title => {
    const label = `-- ${oneLine(title).toUpperCase()} `;
    if (label.length > width) wrap(oneLine(title).toUpperCase(), '  ', 'muted');
    else line(label + '-'.repeat(Math.max(0, Math.min(68, width) - label.length)), 'muted');
    line();
  };
  const field = (label, value) => {
    if (width < 56) { wrap(label, '  ', 'muted'); wrap(value, '    '); }
    else wrap(value, `  ${label.padEnd(18)} `);
  };
  const badge = (label, note = '', warning = false) => {
    line(`  [${label}]`, warning ? 'accent' : 'primary');
    if (note) wrap(note, '  ', 'muted');
    line();
  };
  const hint = value => { line(); wrap(value, '  ', 'muted'); };
  const status = app => {
    if (data.pm2_error) return 'Unknown';
    if (!app.live.length) return 'Missing';
    if (app.live.every(state => state === 'online')) return app.live.length > 1 ? `Online (${app.live.length})` : 'Online';
    if (app.live.some(state => state === 'online')) return 'Partly online';
    return capitalize(app.live[0]);
  };
  const recovery = app => !app.enabled ? 'Disabled' : app.paused ? 'Paused' : app.saved_status === 'errored' ? 'Needs attention' : 'Enabled';

  if (view === 'processes') {
    heading('Saved apps');
    if (!data.processes.length) {
      badge('NO SAVED APPS', 'Save a PM2 app to keep its launch settings in Neem.');
      wrap('Choose "Save a PM2 app" from Persistent processes.', '  ', 'muted');
      hint('Command: neem persist add <app-name>');
    } else {
      const count = data.processes.length;
      wrap(`${count} saved ${count === 1 ? 'app' : 'apps'}  |  ${data.processes.filter(app => app.enabled && !app.paused).length} enabled for recovery`);
      line();
      if (width >= 64) {
        const nameWidth = Math.min(36, width - 42);
        line(`  ${'APP'.padEnd(nameWidth)}  ${'LIVE STATUS'.padEnd(16)}  RECOVERY`, 'selected');
        for (const app of data.processes) {
          line(`  ${shorten(app.name, nameWidth).padEnd(nameWidth)}  ${shorten(status(app), 16).padEnd(16)}  ${recovery(app)}`);
          if (Array.from(app.name).length > nameWidth) field('Full name', app.name);
          if (app.last_restored_at) field('Last restored', date(app.last_restored_at));
          if (app.last_error) field('Last error', app.last_error);
        }
      } else for (const app of data.processes) {
        wrap(app.name);
        field('Live status', status(app)); field('Recovery', recovery(app));
        if (app.last_restored_at) field('Last restored', date(app.last_restored_at));
        if (app.last_error) field('Last error', app.last_error);
        line();
      }
      hint('Pause an app through Neem to keep it stopped.');
    }
    if (data.pm2_error) { line(); field('PM2 unavailable', data.pm2_error); }
  } else if (view === 'service') {
    heading('Boot service');
    const backend = { TaskScheduler: 'Windows Task Scheduler', 'systemd-user': 'Linux systemd (user service)', cron: 'Cron at reboot', LaunchDaemon: 'macOS LaunchDaemon', 'LaunchAgent (starts at login)': 'macOS LaunchAgent' }[data.backend] ?? data.backend;
    const state = String(data.state || '').toLowerCase();
    if (!data.installed) badge('NOT INSTALLED', 'Neem is not registered for automatic startup.');
    else if (['running','active'].includes(state)) badge('RUNNING', 'The Neem watchdog is running.');
    else badge('INSTALLED', 'Automatic startup is registered.');
    field('Startup method', backend || 'Unknown');
    if (data.installed) field('Service state', capitalize(data.state || 'Unknown'));
    if (!data.installed) hint('Choose "Install boot service" to enable automatic startup.');
    else if (data.backend === 'cron') hint('Starts at the next reboot. Check Neem logs for watchdog activity.');
    else if (data.backend?.startsWith('LaunchAgent')) hint('This account starts Neem at login.');
    else if (state === 'loaded') hint('Loaded by launchd. Check Neem logs for watchdog activity.');
    else if (!['running','active'].includes(state)) hint('If the service stays stopped, check neem logs and your OS service manager.');
  } else if (view === 'telegram') {
    heading('Telegram alerts');
    if (!data.configured) {
      badge('NOT SET UP', 'Connect a Telegram bot to receive app failure and recovery alerts.');
      wrap('Choose "Set up alerts" from Telegram alerts.', '  ', 'muted');
      hint('Your token is entered privately and stored encrypted.');
    } else {
      if (!data.enabled) badge('DISABLED', 'Notifications are turned off.');
      else if (!data.operational || data.token === 'unavailable') badge('NEEDS ATTENTION', 'The saved bot credential is unavailable.', true);
      else if (data.last_error) badge('DELIVERY ISSUE', 'The last delivery attempt failed. Pending alerts will be retried.', true);
      else badge('ENABLED', 'Notifications are enabled for your saved chats.');
      field('Bot token', credential(data.token));
      field('Allowed chats', data.chat_ids?.length ? data.chat_ids.join(', ') : 'None');
      field('Pending alerts', String(data.queued ?? 0));
      field('Last delivered', date(data.last_success_at));
      field('App log excerpts', data.include_logs ? 'On - up to 10 redacted lines' : 'Off');
      if (data.last_error) field('Last error', data.last_error);
      hint(!data.enabled ? 'Choose "Enable alerts" to resume notifications.' : !data.operational || data.token === 'unavailable' ? 'Restore the Neem key or replace the bot token.' : 'The Neem boot service must be running to deliver alerts.');
    }
  } else if (view === 'reconcile') {
    heading('Restore saved apps');
    badge(data.failed ? 'NEEDS ATTENTION' : 'RESTORE CHECK COMPLETE', '', Boolean(data.failed));
    field('Restored', String(data.restored)); field('Already online', String(data.online)); field('Failed', String(data.failed));
    if (!data.restored && !data.online && !data.failed) hint('No apps needed recovery. Paused and disabled apps stay as they are.');
    if (data.failed) hint('Open "List saved apps" to review errors before trying again.');
  } else if (view === 'drift') {
    heading('Compare live and saved config');
    if (data.updated) { badge('SAVED CONFIG UPDATED'); field('App', data.updated); }
    else {
      field('App', data.name); line();
      if (!data.changes.length) badge('IN SYNC', 'The live launch settings match the saved configuration.');
      else {
        const display = value => value === undefined ? '(not set)' : value !== null && typeof value === 'object' ? Object.entries(value).map(([key, item]) => `${key}: ${display(item)}`).join(', ') : String(value);
        for (const change of data.changes) {
          wrap(change.field);
          field('Saved', display(change.saved)); field('Live', display(change.live)); line();
        }
        hint(`Keep live settings: neem persist drift ${data.name} update`);
        wrap(`Restore saved settings: neem persist drift ${data.name} revert`, '  ', 'muted');
      }
    }
  } else if (view === 'rules') {
    heading('Telegram alert rules');
    if (!Array.isArray(data)) badge('RULES UPDATED');
    else if (!data.length) badge('NO ALERT RULES');
    else for (const rule of data) {
      wrap(rule.app_name || 'All apps (default)');
      field('Events', rule.event_types.length ? rule.event_types.map(event => eventNames[event] || capitalize(event)).join(', ') : 'None - alerts suppressed');
      field('Cooldown', `${rule.cooldown_seconds} seconds`); line();
    }
  } else if (view === 'maintenance') {
    heading('Maintenance'); badge(data.active ? 'ON' : 'OFF');
    if (data.active) { field('Ends', date(data.until)); hint('Recovery and notifications are suspended until maintenance ends.'); }
    else wrap('Recovery and notifications follow your saved settings.', '  ', 'muted');
  } else if (view === 'notice') {
    heading(data.title); wrap(data.message);
    if (data.hint) hint(data.hint);
  } else throw new Error(`Unknown result view: ${view}`);
  lines.push('');
  return lines.join('\n');
}

export function createPresenter({ json = false, stream = process.stdout } = {}) {
  return (view, value) => {
    if (json) {
      const safe = redactValue(value);
      if (view === 'telegram' && safe.configured) safe.token = credential(value.token);
      stream.write(`${JSON.stringify(safe, null, 2)}\n`);
    } else stream.write(formatResult(view, value, { width: stream.columns || 80, color: Boolean(stream.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb') }) + '\n');
  };
}
