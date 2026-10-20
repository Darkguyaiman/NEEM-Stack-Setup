// Suppress only SQLite's startup advisory while loading the built-in module.
// Other experimental, deprecation and operational warnings remain visible.
const emitWarning = process.emitWarning;
let sqlite;
try {
  process.emitWarning = function (warning, ...args) {
    const type = typeof args[0] === 'string' ? args[0] : args[0]?.type ?? warning?.name;
    if (type === 'ExperimentalWarning' && /^SQLite is an experimental feature/.test(warning?.message ?? warning)) return;
    return Reflect.apply(emitWarning, this, [warning, ...args]);
  };
  sqlite = await import('node:sqlite');
} finally { process.emitWarning = emitWarning; }
export const { DatabaseSync } = sqlite;
