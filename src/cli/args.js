// Hand-rolled argument parser. Boolean flags are declared so they never swallow positionals.
const REPEATABLE = new Set(['model', 'price', 'allowed-tool']);   // may be given several times; collected into an array
const BOOLEAN = new Set(['copy', 'symlink', 'fast-hash', 'force', 'audio', 'proxy', 'previews', 'json', 'help', 'prev', 'next', 'hidden', 'no-color', 'persist', 'all', 'history', 'retry', 'dry-run', 'ai', 'allow-unpriced', 'update', 'llm', 'with-refs', 'unlock', 'no-assets', 'no-dialogue', 'prompts', 'verbose', 'primary', 'needs-review', 'live', 'refresh', 'no-start-frame', 'no-ai', 'no-loudnorm']);
export function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = (eq > 0 ? a.slice(2, eq) : a.slice(2));
      const put = (v) => { if (REPEATABLE.has(name)) (out.flags[name] ??= []).push(v); else out.flags[name] = v; };
      if (eq > 0) put(a.slice(eq + 1));
      else if (BOOLEAN.has(name)) out.flags[name] = true;
      else {
        const v = argv[i + 1];
        if (v === undefined || (v.startsWith('--') && !/^-\d/.test(v))) throw new Error(`option --${name} needs a value`);
        put(v); i++;
      }
    } else if (a === '-p') { out.flags.project = argv[++i]; }
    else if (a === '-h') out.flags.help = true;
    else out._.push(a);
  }
  return out;
}
export const num = (v, name) => { const n = Number(v); if (v === undefined || Number.isNaN(n)) throw new Error(`--${name} must be a number (got "${v}")`); return n; };
