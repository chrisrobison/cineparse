// Safe process spawning for the CLI providers: argument arrays only (never a shell), prompt written to stdin and stdin closed,
// stdout/stderr captured with size caps (head + tail kept), a hard timeout and AbortSignal, and the WHOLE process tree is killed.
import { spawn } from 'node:child_process';
import { AbortedError } from '../util/errors.js';
import { ProviderError } from './errors.js';

/** keeps the first `cap` bytes and the last `tailCap` bytes of a stream; the middle is dropped and flagged */
export class Capped {
  constructor(cap, tailCap = 64 * 1024) { this.cap = cap; this.tailCap = Math.min(tailCap, cap); this.head = []; this.headLen = 0; this.tail = Buffer.alloc(0); this.total = 0; this.truncated = false; }
  push(buf) {
    this.total += buf.length;
    if (this.headLen < this.cap) {
      const room = this.cap - this.headLen;
      this.head.push(room >= buf.length ? buf : buf.subarray(0, room));
      this.headLen += Math.min(room, buf.length);
      buf = room >= buf.length ? null : buf.subarray(room);
    }
    if (buf && buf.length) {
      this.truncated = true;
      this.tail = Buffer.concat([this.tail, buf]);
      if (this.tail.length > this.tailCap) this.tail = this.tail.subarray(this.tail.length - this.tailCap);
    }
  }
  text() {
    const h = Buffer.concat(this.head).toString('utf8');
    return this.truncated ? `${h}\n...[${this.total - this.headLen - this.tail.length} bytes omitted]...\n${this.tail.toString('utf8')}` : h;
  }
}

/** kill a child and everything it started (process group on POSIX, taskkill /T on Windows) */
export function killTree(child, sig = 'SIGTERM') {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, sig);
  } catch { try { child.kill(sig); } catch { /* already gone */ } }
}

/**
 * opts: { stdin: string|Buffer, cwd, env, signal, timeoutMs, maxStdout, maxStderr, killGraceMs }
 * Resolves { code, signal, stdout, stderr, timedOut, truncated, durationMs } (also for non-zero exits: the caller classifies).
 * Rejects AbortedError on abort, ProviderError(PROVIDER_NOT_INSTALLED) when the executable does not exist.
 */
export function spawnCapture(cmd, args, { stdin = '', cwd, env, signal, timeoutMs = 120000, maxStdout = 16 * 1024 * 1024, maxStderr = 256 * 1024, killGraceMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    const t0 = Date.now();
    let child;
    try { child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: process.platform !== 'win32' }); } catch (e) { return reject(e); }
    const out = new Capped(maxStdout), err = new Capped(maxStderr);
    let timedOut = false, aborted = false, settled = false, killTimer = null, timer = null;
    const stop = () => {
      killTree(child, 'SIGTERM');
      killTimer ??= setTimeout(() => killTree(child, 'SIGKILL'), killGraceMs);
    };
    const onAbort = () => { aborted = true; stop(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const finish = (fn) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', onAbort); fn(); };
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.stdout.on('error', () => {}); child.stderr.on('error', () => {});
    child.stdin.on('error', () => {});   // the child may exit before reading its prompt (EPIPE)
    child.on('error', (e) => finish(() => reject(e.code === 'ENOENT' ? new ProviderError(`executable not found: ${cmd}`, { code: 'PROVIDER_NOT_INSTALLED', status: 424 }) : e)));
    child.on('close', (code, sig) => finish(() => {
      if (aborted) return reject(new AbortedError());
      resolve({ code, signal: sig, stdout: out.text(), stderr: err.text(), timedOut, truncated: out.truncated, stdoutBytes: out.total, durationMs: Date.now() - t0 });
    }));
    // ALWAYS write the prompt and close stdin: a CLI left reading stdin hangs forever
    child.stdin.end(typeof stdin === 'string' ? stdin : Buffer.from(stdin));
  });
}
