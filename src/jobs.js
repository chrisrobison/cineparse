// One active job per project; async execution with cancellation; progress via project events (SSE).
import { randomUUID } from 'node:crypto';
import { StudioError, isAbort } from './util/errors.js';

export class JobManager {
  constructor() { this.active = new Map(); this.history = new Map(); }
  current(slug) { return this.active.get(slug) ?? null; }
  start(project, kind, fn) {
    if (this.active.has(project.slug)) throw new StudioError(`A job is already running for this project (${this.active.get(project.slug).kind}); cancel it first`, { code: 'BUSY', status: 409 });
    const ac = new AbortController();
    const job = { id: randomUUID().slice(0, 8), kind, status: 'running', started_at: new Date().toISOString(), finished_at: null, results: null, error: null, ac };
    this.active.set(project.slug, job);
    project.emit('job.started', this.view(job));
    Promise.resolve().then(() => fn({ signal: ac.signal })).then((results) => {
      job.status = 'finished'; job.results = results ?? null;
      if (Array.isArray(results) && results.some((r) => r.status === 'failed')) job.status = 'finished_with_errors';
    }).catch((e) => {
      if (isAbort(e) || ac.signal.aborted) job.status = 'cancelled'; else { job.status = 'failed'; job.error = e.message; project.log('error', `job ${job.kind} failed: ${e.message}`); }
    }).finally(() => {
      job.finished_at = new Date().toISOString();
      this.active.delete(project.slug);
      const h = this.history.get(project.slug) ?? []; h.unshift(this.view(job)); this.history.set(project.slug, h.slice(0, 20));
      project.emit(job.status === 'cancelled' ? 'job.cancelled' : job.status === 'failed' ? 'job.failed' : 'job.finished', this.view(job));
    });
    return this.view(job);
  }
  cancel(slug) {
    const job = this.active.get(slug);
    if (!job) throw new StudioError('No running job', { code: 'NO_JOB', status: 404 });
    job.ac.abort();
    return this.view(job);
  }
  view(job) { const { ac, ...rest } = job; return rest; }
  status(slug) { return { running: this.active.has(slug), job: this.active.has(slug) ? this.view(this.active.get(slug)) : null, history: this.history.get(slug) ?? [] }; }
}
