import { spawn } from 'node:child_process';
import { AbortedError, StudioError } from './errors.js';

function lineSplitter(cb) {
  let buf = '';
  return {
    push(chunk) {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.search(/[\r\n]/)) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line) cb(line);
      }
    },
    end() { if (buf) cb(buf); buf = ''; },
  };
}

/**
 * Spawn a process with an ARGUMENT ARRAY (never a shell). Streams both pipes.
 * opts: signal, cwd, onStdout(Buffer), onStdoutLine, onStderrLine, collectStdout, stdin(Buffer|string)
 */
export function runProcess(cmd, args, opts = {}) {
  const { signal, cwd, onStdout, onStdoutLine, onStderrLine, collectStdout = false } = opts;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    let child;
    try {
      child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    } catch (e) { return reject(e); }
    const out = onStdoutLine ? lineSplitter(onStdoutLine) : null;
    const err = onStderrLine ? lineSplitter(onStderrLine) : null;
    const chunks = [];
    const tail = [];
    const errTailPush = lineSplitter((l) => { tail.push(l); if (tail.length > 30) tail.shift(); });
    let aborted = false, killTimer = null;
    const onAbort = () => {
      aborted = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (c) => { out?.push(c); onStdout?.(c); if (collectStdout) chunks.push(c); });
    child.stderr.on('data', (c) => { err?.push(c); errTailPush.push(c); });
    child.stdout.on('error', () => {});
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(killTimer);
      reject(e.code === 'ENOENT' ? new StudioError(`Executable not found: ${cmd}`, { code: 'EXEC_NOT_FOUND', status: 500 }) : e);
    });
    child.on('close', (code, sig) => {
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(killTimer);
      out?.end(); err?.end(); errTailPush.end();
      if (aborted) return reject(new AbortedError());
      if (code !== 0) {
        return reject(new StudioError(`${cmd} exited with ${code ?? sig}: ${tail.slice(-6).join(' | ')}`, {
          code: 'PROCESS_FAILED', status: 500, details: { cmd, args, code, stderr: tail.slice() },
        }));
      }
      resolve({ code, stdout: collectStdout ? Buffer.concat(chunks) : undefined, stderrTail: tail });
    });
  });
}

/** Simple promise pool: run fn over items with at most `limit` in flight; stops scheduling on abort. */
export async function pool(items, limit, fn, { signal } = {}) {
  const results = new Array(items.length);
  let next = 0;
  const errors = [];
  async function worker() {
    while (next < items.length) {
      if (signal?.aborted) return;
      const i = next++;
      try { results[i] = await fn(items[i], i); } catch (e) {
        if (e.name === 'AbortError') throw e;
        errors.push({ item: items[i], error: e });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (signal?.aborted) throw new AbortedError();
  return { results, errors };
}
