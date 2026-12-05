// node:sqlite loader that silences the ExperimentalWarning (and only that warning).
const orig = process.emitWarning;
process.emitWarning = function (w, ...rest) {
  const msg = typeof w === 'string' ? w : w?.message || '';
  if (/SQLite is an experimental feature/i.test(msg)) return;
  return orig.call(process, w, ...rest);
};
const mod = await import('node:sqlite');
process.emitWarning = orig;
export const DatabaseSync = mod.DatabaseSync;
