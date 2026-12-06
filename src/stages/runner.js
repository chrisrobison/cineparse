// Stage runner: dependency ordering, input-hash cache validation, progress, cancellation, retry, history.
import { j } from '../db/db.js';
import { configFor, configHash } from '../config.js';
import { hashObject } from '../util/stable.js';
import { AbortedError, StudioError, isAbort } from '../util/errors.js';
import { pool } from '../util/proc.js';

const now = () => new Date().toISOString();
/** an AI stage that stopped early (spend cap) reports output.partial; downstream stages of the same chain are then skipped */
const partialOf = (row) => { try { const o = JSON.parse(row.output || 'null'); return o?.partial ? (o.message || 'stopped early (partial result)') : null; } catch { return null; } };
/** why a partial run stopped: 'spend_cap' | 'usage_cap' | 'stage_budget' | 'rate_limited' (all resumable by re-running) */
const stoppedOf = (row) => { try { return JSON.parse(row.output || 'null')?.stopped ?? null; } catch { return null; } };
const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener('abort', () => { clearTimeout(t); rej(new AbortedError()); }, { once: true }); });

/**
 * Stage definition:
 *  { name, version, deps: [names], scope: 'source'|'project', configKey, modelId?,
 *    units?: true            // stage manages its own per-unit cache (frames, sheets): never skipped at stage level
 *    hashExtra?(ctx)         // extra stage-level input parts
 *    isValid?(ctx, priorRun) // verify cached outputs still exist
 *    run(ctx) -> output      // ctx: { project, source, config, signal, progress(frac,msg), log(msg), runner, extra, force }
 *  }
 */
export class StageRunner {
  constructor(project) { this.project = project; this.stages = new Map(); }
  register(def) {
    for (const d of def.deps || []) if (!this.stages.has(d)) throw new Error(`stage ${def.name}: unknown dep ${d}`);
    this.stages.set(def.name, def);
    return this;
  }
  get(name) {
    const s = this.stages.get(name);
    if (!s) throw new StudioError(`Unknown stage "${name}". Available: ${[...this.stages.keys()].join(', ')}`, { code: 'UNKNOWN_STAGE' });
    return s;
  }
  /** requested stages + transitive deps, topologically ordered */
  order(names, { autoAi = false } = {}) {
    // Stages flagged `ai: true` (they may call a paid provider) are never added implicitly as dependencies: they must be
    // requested explicitly or have run before. `softDeps` only order stages that are requested in the same call.
    const out = [], seen = new Set(), want = new Set(names);
    const visit = (n) => {
      if (seen.has(n)) return; seen.add(n);
      const def = this.get(n);
      for (const d of def.deps || []) { if (!autoAi && this.get(d).ai && !want.has(d)) continue; visit(d); }
      for (const d of def.softDeps || []) if (want.has(d)) visit(d);
      out.push(n);
    };
    names.forEach(visit);
    return out;
  }
  /** hash of a dependency's output for `def` running at `baseScope` (project stages aggregate over all sources) */
  depHash(def, dep, baseScope, soft = false) {
    const p = this.project;
    if (def.scope === 'project' && dep.scope === 'source') {
      const srcs = p.sources();
      const runs = srcs.map((s) => this.lastRun(dep.name, s.id));
      if (runs.some((r) => !r) && !soft) throw new StudioError(`Stage "${def.name}" needs "${dep.name}" to run first`, { code: 'DEP_MISSING' });
      if (soft && !runs.some(Boolean)) return null;
      return hashObject(runs.map((r) => r?.output_hash ?? null));
    }
    const r = this.lastRun(dep.name, baseScope);
    if (!r) { if (soft) return null; throw new StudioError(`Stage "${def.name}" needs "${dep.name}" to run first${baseScope ? ` for ${baseScope}` : ''}`, { code: 'DEP_MISSING' }); }
    return r.output_hash;
  }
  lastRun(stage, scope, statuses = ['succeeded', 'cached']) {
    const q = statuses.map(() => '?').join(',');
    return this.project.db.get(`SELECT * FROM stage_runs WHERE stage=? AND scope=? AND status IN (${q}) ORDER BY id DESC LIMIT 1`, stage, scope, ...statuses);
  }

  /** Run one stage for one scope. Returns the stage_runs row. */
  async run(name, { sourceId = null, force = false, overrides = {}, signal, retries = 0, extra = {}, scopeSuffix = '' } = {}) {
    const def = this.get(name);
    const p = this.project;
    const source = def.scope === 'source' ? p.sourceRow(sourceId ?? p.resolveSourceId()) : null;
    const baseScope = source?.id ?? '';
    const scope = baseScope + scopeSuffix;
    const config = configFor(p.settings(), def.configKey, overrides[def.configKey]);
    const cHash = configHash(def.configKey, config);
    const deps = {};
    for (const d of def.deps || []) deps[d] = this.depHash(def, this.get(d), baseScope);
    for (const d of def.softDeps || []) { const h = this.depHash(def, this.get(d), baseScope, true); if (h) deps[d] = h; }
    const ctx = { project: p, source, config, signal, runner: this, extra, force, scope, configHash: cHash };
    const modelId = typeof def.modelId === 'function' ? (def.modelId(ctx) ?? null) : (def.modelId ?? null);
    const inputHash = hashObject({ stage: name, version: def.version, src: source?.hash ?? null, cfg: cHash, model: modelId, deps, extra: def.hashExtra?.(ctx) ?? null });

    if (!def.units && !force && !scopeSuffix) {
      const prior = this.lastRun(name, scope);
      if (prior && prior.input_hash === inputHash && (!def.isValid || (await def.isValid(ctx, prior)))) {
        const id = p.db.run(`INSERT INTO stage_runs(stage,scope,stage_version,input_hash,config_hash,model_id,output_hash,deps,status,progress,message,output,started_at,finished_at)
          VALUES (?,?,?,?,?,?,?,?,'cached',1,'cached (inputs unchanged)',?,?,?)`, name, scope, def.version, inputHash, cHash, modelId, prior.output_hash, j(deps), prior.output, now(), now()).lastInsertRowid;
        p.emit('stage.cached', { stage: name, scope, run_id: Number(id) });
        return p.db.get('SELECT * FROM stage_runs WHERE id=?', id);
      }
    }

    let attempt = 0;
    for (;;) {
      attempt++;
      const runId = Number(p.db.run(`INSERT INTO stage_runs(stage,scope,stage_version,input_hash,config_hash,model_id,deps,status,progress,attempt,started_at)
        VALUES (?,?,?,?,?,?,?,'running',0,?,?)`, name, scope, def.version, inputHash, cHash, modelId, j(deps), attempt, now()).lastInsertRowid);
      p.emit('stage.started', { stage: name, scope, run_id: runId, attempt });
      let lastEmit = 0, lastDb = 0;
      ctx.runId = runId;
      ctx.log = (msg, meta) => p.log('info', msg, meta, name);
      ctx.progress = (frac, message) => {
        const t = Date.now();
        frac = Math.max(0, Math.min(1, frac || 0));
        if (t - lastEmit > 150 || frac >= 1) { lastEmit = t; p.emit('stage.progress', { stage: name, scope, run_id: runId, progress: frac, message: message ?? null }); }
        if (t - lastDb > 1000) { lastDb = t; p.db.run('UPDATE stage_runs SET progress=?, message=? WHERE id=?', frac, message ?? null, runId); }
      };
      try {
        signal?.throwIfAborted?.();
        const output = (await def.run(ctx)) ?? {};
        const cached = !!output.noop;
        const status = cached ? 'cached' : 'succeeded';
        p.db.run('UPDATE stage_runs SET status=?, progress=1, message=?, output=?, output_hash=?, finished_at=? WHERE id=?',
          status, output.message ?? (cached ? 'nothing to do (all units cached)' : null), j(output), hashObject(output.hashable ?? output), now(), runId);
        p.emit(cached ? 'stage.cached' : 'stage.finished', { stage: name, scope, run_id: runId, output });
        p.recordEvent(`stage.${status}`, { stage: name, scope, output }, { stage: name, runId });
        return p.db.get('SELECT * FROM stage_runs WHERE id=?', runId);
      } catch (e) {
        if (isAbort(e) || signal?.aborted) {
          p.db.run("UPDATE stage_runs SET status='cancelled', message='cancelled', finished_at=? WHERE id=?", now(), runId);
          p.emit('stage.cancelled', { stage: name, scope, run_id: runId });
          throw new AbortedError();
        }
        if (e?.code === 'PROVIDER_NOT_CONFIGURED') {   // clean, non-crashing report: the stage is skipped, not failed
          p.db.run("UPDATE stage_runs SET status='skipped', progress=0, message=?, error=?, finished_at=? WHERE id=?", e.message, e.message, now(), runId);
          p.emit('stage.skipped', { stage: name, scope, run_id: runId, reason: e.message, code: e.code });
          p.recordEvent('stage.skipped', { stage: name, scope, reason: e.message }, { level: 'warn', stage: name, runId });
          return p.db.get('SELECT * FROM stage_runs WHERE id=?', runId);
        }
        const msg = e?.message || String(e);
        p.log('error', `${name} failed (attempt ${attempt}): ${msg}`, { stack: e?.stack?.split('\n').slice(0, 4), details: e?.details }, name);
        p.db.run("UPDATE stage_runs SET status='failed', error=?, finished_at=? WHERE id=?", msg, now(), runId);
        p.emit('stage.failed', { stage: name, scope, run_id: runId, error: msg, attempt, will_retry: attempt <= retries });
        p.recordEvent('stage.failed', { stage: name, scope, error: msg }, { level: 'error', stage: name, runId });
        if (attempt > retries) { const err = new StudioError(`${name} failed: ${msg}`, { code: e.code || 'STAGE_FAILED', status: 500, details: { run_id: runId } }); err.run = p.db.get('SELECT * FROM stage_runs WHERE id=?', runId); throw err; }
        await sleep(Math.min(5000, 500 * 2 ** (attempt - 1)), signal);
      }
    }
  }

  /**
   * Run stages (with deps) for sources. One source's failure does not stop the others.
   * Returns [{stage, scope, status, run_id, error}].
   */
  async runChain(names, { sourceIds, force = false, overrides = {}, signal, retries, concurrency, onItem, extra = {}, autoAi = false } = {}) {
    const p = this.project;
    const order = this.order(names, { autoAi });
    const badAll = new Map();   // stage -> message of the first source-level failure/skip (for project stages)
    const srcs = sourceIds?.length ? sourceIds : p.sources().map((s) => s.id);
    if (order.some((n) => this.get(n).scope === 'source') && !srcs.length) throw new StudioError('Project has no sources; import a video first', { code: 'NO_SOURCES' });
    const pc = p.config('pipeline', overrides.pipeline);
    retries ??= pc.retries;
    concurrency ??= pc.concurrency;
    const results = [];
    const runOne = async (sid) => {
      const bad = new Set();
      for (const n of order) {
        const def = this.get(n);
        if (def.scope !== 'source') continue;
        if ((def.deps || []).some((d) => bad.has(d))) {
          bad.add(n); if (!badAll.has(n)) badAll.set(n, 'upstream stage failed');
          const rid = Number(p.db.run(`INSERT INTO stage_runs(stage,scope,stage_version,status,progress,message,error,started_at,finished_at) VALUES (?,?,?,'skipped',0,'upstream stage failed','skipped: an upstream stage failed',?,?)`, n, sid, def.version, now(), now()).lastInsertRowid);
          const item = { stage: n, scope: sid, status: 'skipped', run_id: rid, error: 'skipped: an upstream stage failed' };
          results.push(item); onItem?.(item);
          continue;
        }
        try {
          const ex = extra[n] ?? {};
          const r = await this.run(n, { sourceId: sid, force: force === true || (Array.isArray(force) && force.includes(n)), overrides, signal, retries, extra: ex, scopeSuffix: ex._suffix ?? '' });
          const item = { stage: n, scope: sid, status: r.status, run_id: r.id, error: r.status === 'skipped' ? r.error : null };
          if (r.status === 'skipped') { bad.add(n); if (!badAll.has(n)) badAll.set(n, r.error); }
          const part = partialOf(r); if (part) { item.partial = true; item.message = part; item.stopped = stoppedOf(r); if (item.stopped !== 'stage_budget') { bad.add(n); if (!badAll.has(n)) badAll.set(n, part); } }   // a stage that only used its share of the cap does not block later stages
          results.push(item); onItem?.(item);
        } catch (e) {
          if (isAbort(e)) throw e;
          bad.add(n); if (!badAll.has(n)) badAll.set(n, e.message);
          const item = { stage: n, scope: sid, status: 'failed', run_id: e.run?.id ?? null, error: e.message };
          results.push(item); onItem?.(item);
        }
      }
    };
    await pool(srcs, concurrency, runOne, { signal });
    for (const n of order) {
      const def = this.get(n);
      if (def.scope !== 'project') continue;
      const upstream = (def.deps || []).find((d) => badAll.has(d));
      if (upstream) {
        badAll.set(n, badAll.get(upstream));
        const msg = `skipped: upstream stage "${upstream}" did not complete (${badAll.get(upstream)})`;
        const rid = Number(p.db.run(`INSERT INTO stage_runs(stage,scope,stage_version,status,progress,message,error,started_at,finished_at) VALUES (?,?,?,'skipped',0,?,?,?,?)`, n, '', def.version, msg, msg, now(), now()).lastInsertRowid);
        const item = { stage: n, scope: '', status: 'skipped', run_id: rid, error: msg };
        results.push(item); onItem?.(item);
        continue;
      }
      try {
        const r = await this.run(n, { force: force === true || (Array.isArray(force) && force.includes(n)), overrides, signal, retries, extra: extra[n] ?? {}, scopeSuffix: extra[n]?._suffix ?? '' });
        if (r.status === 'skipped') badAll.set(n, r.error);
        const item = { stage: n, scope: '', status: r.status, run_id: r.id, error: r.status === 'skipped' ? r.error : null };
        const part = partialOf(r); if (part) { item.partial = true; item.message = part; item.stopped = stoppedOf(r); if (item.stopped !== 'stage_budget') badAll.set(n, part); }
        results.push(item);
      }
      catch (e) { if (isAbort(e)) throw e; badAll.set(n, e.message); results.push({ stage: n, scope: '', status: 'failed', run_id: e.run?.id ?? null, error: e.message }); }
    }
    return results;
  }

  /** stage runs that failed and were never followed by a success in the same scope */
  failedRuns() {
    return this.project.db.all(`SELECT * FROM stage_runs r WHERE status IN ('failed','skipped') AND NOT EXISTS
      (SELECT 1 FROM stage_runs s WHERE s.stage=r.stage AND s.scope=r.scope AND s.id>r.id AND s.status IN ('succeeded','cached'))
      AND r.id = (SELECT MAX(id) FROM stage_runs t WHERE t.stage=r.stage AND t.scope=r.scope)`);
  }

  /** Selective invalidation: drop per-unit caches for shots overlapping [from,to] (all shots of the source if no range). */
  invalidate({ sourceId, from, to, stages = ['frames', 'contact_sheets', 'previews'] } = {}) {
    const p = this.project;
    const shots = p.db.all('SELECT id FROM shots WHERE source_id=? AND end>? AND start<?', sourceId, from ?? -Infinity, to ?? Infinity).map((r) => r.id);
    for (const st of stages) {
      if (st === 'contact_sheets') p.clearUnits('contact_sheets', 'all');   // sheet keys are page based; cheap to rebuild, hash-gated per page
      else p.clearUnits(st, shots);
    }
    p.emit('shots.invalidated', { source_id: sourceId, shots, stages });
    return shots;
  }
}
