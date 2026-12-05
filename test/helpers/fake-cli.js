// Installs the fake codex/claude executables into a directory and gives tests control over their behaviour (see fake-cli-lib.js).
import { mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = join(dirname(fileURLToPath(import.meta.url)), 'fake-cli-lib.js');
export function installShims(dir) {
  mkdirSync(dir, { recursive: true });
  for (const kind of ['codex', 'claude']) {
    const f = join(dir, kind);
    writeFileSync(f, `#!${process.execPath}\nimport(${JSON.stringify('file://' + LIB)}).then((m) => m.main(${JSON.stringify(kind)}, process.argv[1]));\n`);
    chmodSync(f, 0o755);
  }
  const shim = {
    dir, codex: join(dir, 'codex'), claude: join(dir, 'claude'),
    scenario(o = {}) { writeFileSync(join(dir, 'scenario.json'), JSON.stringify(o)); },
    reset() { rmSync(join(dir, 'calls.jsonl'), { force: true }); rmSync(join(dir, 'hang.pids.json'), { force: true }); shim.scenario({}); },
    calls(kind) { const f = join(dir, 'calls.jsonl'); if (!existsSync(f)) return []; return readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => !kind || c.kind === kind); },
    pids() { const f = join(dir, 'hang.pids.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null; },
  };
  shim.reset();
  return shim;
}
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
