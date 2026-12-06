// Phase 4 batch / season runner: a queue of source videos, one project per video, run through a list of stages with a global concurrency.
// State lives in <workspace>/.batches/<id>.json (a batch spans projects, so it cannot live in a project database). Everything is resumable:
// items that are done are skipped (stages are hash-cached anyway), interrupted items go back to "pending", failed items can be retried one by one.
// Spending stages (AI stages and `generate`) need a batch estimate and `confirm_estimate_id`: one estimate for the whole batch, confirmed once.
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, basename, extname, dirname, sep } from 'node:path';
import { hashObject } from './util/stable.js';
import { badRequest, notFound, conflict, StudioError, isAbort } from './util/errors.js';
import { importSource } from './sources.js';
import { runStages } from './pipeline.js';
import { STAGES, AI_STAGES, PRODUCTION_AI_STAGES } from './stages/index.js';
import { DEFAULT_CONFIG } from './config.js';
import { estimateStages } from './semantic/estimate.js';
import { estimateJobs, specsFromRequest, capStatus, confirmEstimate } from './production/generation.js';

const now = () => new Date().toISOString();
const VIDEO_EXT = new Set(['.mp4', '.mkv', '.mov', '.avi', '.webm', '.m4v', '.mpg', '.mpeg', '.ts', '.wmv']);
export const SPENDING_STAGES = new Set([...AI_STAGES, ...PRODUCTION_AI_STAGES, 'generate']);
const dirOf = (ws) => join(ws.root, '.batches');
const fileOf = (ws, id) => join(dirOf(ws), `${id}.json`);
const save = (ws, b) => { b.updated_at = now(); mkdirSync(dirOf(ws), { recursive: true }); const f = fileOf(ws, b.id), t = `${f}.tmp`; writeFileSync(t, JSON.stringify(b, null, 2)); renameSync(t, f); };
export function loadBatch(ws, id) { const f = fileOf(ws, id); if (!/^batch_\d+$/.test(id) || !existsSync(f)) throw notFound(`Batch ${id}`); return JSON.parse(readFileSync(f, 'utf8')); }
export function listBatches(ws) {
  if (!existsSync(dirOf(ws))) return [];
  return readdirSync(dirOf(ws)).filter((f) => /^batch_\d+\.json$/.test(f)).sort().map((f) => summaryLine(JSON.parse(readFileSync(join(dirOf(ws), f), 'utf8'))));
}
const counts = (b) => Object.fromEntries(['pending', 'running', 'done', 'failed', 'cancelled'].map((s) => [s, b.items.filter((i) => i.status === s).length]));
const summaryLine = (b) => ({ id: b.id, name: b.name, status: b.status, created_at: b.created_at, updated_at: b.updated_at, stages: b.options.stages, items: b.items.length, counts: counts(b) });

// ---------------------------------------------------------------- glob (no dependencies)
function globToRegex(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') { if (g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
function walk(dir, recurse, out = [], depth = 0) {
  if (depth > 12) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (recurse) walk(p, true, out, depth + 1); } else if (e.isFile()) out.push(p);
  }
  return out;
}
/** a directory (videos inside, recursive), a glob (`*`, `**`, `?`), or a single file -> sorted absolute video paths */
export function expandInputs(spec) {
  const paths = Array.isArray(spec) ? spec : [spec];
  const found = new Set();
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw) throw badRequest('path/glob must be a non-empty string');
    const p = resolve(raw);
    if (!/[*?]/.test(raw)) {
      if (!existsSync(p)) throw badRequest(`not found: ${raw}`);
      if (statSync(p).isDirectory()) { for (const f of walk(p, true)) if (VIDEO_EXT.has(extname(f).toLowerCase())) found.add(f); }
      else found.add(p);
      continue;
    }
    const first = p.split(sep).findIndex((s) => /[*?]/.test(s));
    const base = p.split(sep).slice(0, first).join(sep) || sep;
    if (!existsSync(base)) throw badRequest(`not found: ${base}`);
    const re = globToRegex(p.split(sep).join('/'));
    for (const f of walk(base, true)) if (re.test(f.split(sep).join('/')) && VIDEO_EXT.has(extname(f).toLowerCase())) found.add(f);
  }
  return [...found].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

// ---------------------------------------------------------------- create / edit
export function importBatch(ws, { input, name, stages, concurrency } = {}) {
  const files = expandInputs(input);
  if (!files.length) throw badRequest('no video files matched');
  const dflt = DEFAULT_CONFIG.batch;
  const options = { stages: stages ?? dflt.stages, concurrency: concurrency ?? dflt.concurrency, retries: dflt.retries };
  validateStages(options.stages);
  if (!(Number.isInteger(options.concurrency) && options.concurrency >= 1 && options.concurrency <= 8)) throw badRequest('concurrency must be an integer 1..8');
  const n = existsSync(dirOf(ws)) ? readdirSync(dirOf(ws)).filter((f) => /^batch_\d+\.json$/.test(f)).length + 1 : 1;
  const id = `batch_${String(n).padStart(3, '0')}`;
  const b = { id, name: name ?? `batch ${n}`, status: 'queued', created_at: now(), updated_at: now(), options, estimate: null, input: Array.isArray(input) ? input : [input],
    items: files.map((f, i) => ({ id: `item_${String(i + 1).padStart(3, '0')}`, path: f, name: basename(f, extname(f)), project_slug: null, imported: false, status: 'pending', stages: {}, attempts: 0, error: null, progress: 0, started_at: null, finished_at: null })) };
  save(ws, b);
  ws.bus.publish('batch.created', null, { batch: summaryLine(b) });
  return b;
}
export function validateStages(stages) {
  if (!Array.isArray(stages) || !stages.length) throw badRequest('stages must be a non-empty array');
  const known = new Set(STAGES.map((s) => s.name));
  for (const s of stages) if (!known.has(s)) throw badRequest(`unknown stage "${s}"`, { allowed: [...known] });
}
const spends = (stages) => stages.filter((s) => SPENDING_STAGES.has(s));

// ---------------------------------------------------------------- estimate (aggregated) + confirm
export async function estimateBatch(ws, id, { stages, generate, signal } = {}) {
  const b = loadBatch(ws, id);
  const st = stages ?? b.options.stages;
  validateStages(st);
  const ai = st.filter((s) => SPENDING_STAGES.has(s) && s !== 'generate');
  const per = [];
  let calls = 0, usd = 0, usdUnknown = false, credits = 0;
  for (const it of b.items) {
    const r = { item_id: it.id, name: it.name, project_slug: it.project_slug, ai: null, generate: null, note: null };
    if (!it.project_slug) { r.note = 'project not created yet: run the free stages first (batch run with probe,detect,frames), then estimate again'; per.push(r); continue; }
    const p = ws.open(it.project_slug);
    if (!p.db.get('SELECT 1 FROM shots LIMIT 1')) { r.note = 'no shots yet: run detect first'; per.push(r); continue; }
    if (ai.length) { const e = estimateStages(p, ai); r.ai = { calls: e.total.calls, cost_usd: e.total.cost_usd, billing: e.total.billing, within_caps: e.within_caps, unconfigured: e.unconfigured }; calls += e.total.calls; if (e.total.cost_usd == null) { if (e.total.calls) usdUnknown = true; } else usd += e.total.cost_usd; }
    if (st.includes('generate')) {
      const g = generate ?? b.options.generate ?? { defaults: { prompt_kind: 'text_to_video' } };
      try { const specs = specsFromRequest(p, { shots: p.db.all('SELECT id FROM shots ORDER BY source_id, start').map((x) => x.id), defaults: g.defaults ?? g }); const e = await estimateJobs(p, specs, { signal, kindLabel: 'batch' }); r.generate = { estimate_id: e.estimate_id, credits: e.credits_total, jobs: e.jobs, errors: e.errors }; credits += e.credits_total; }
      catch (err) { if (isAbort(err)) throw err; r.generate = { error: err.message }; }
    }
    per.push(r);
  }
  const cap = credits ? capStatus(ws.open(b.items.find((i) => i.project_slug)?.project_slug ?? ''), 0) : null;
  const created = now(), expires = new Date(Date.now() + 15 * 60000).toISOString();
  const est = { id: `best_${hashObject({ id, st, per, created }).slice(0, 14)}`, stages: st, created_at: created, expires_at: expires, spends: spends(st).length > 0, total: { ai_calls: calls, ai_cost_usd: usdUnknown ? null : Math.round(usd * 1e6) / 1e6, credits }, global_cap: cap ? { global_cap: cap.global_cap, global_committed: cap.global_committed } : null, items: per };
  b.estimate = est; save(ws, b);
  ws.bus.publish('batch.estimated', null, { batch_id: id, estimate: est });
  return est;
}
function gate(b, stages, confirm) {
  if (!spends(stages).length) return null;
  const e = b.estimate;
  if (!confirm) throw new StudioError(`stages ${spends(stages).join(', ')} can spend money: run POST /api/batches/${b.id}/estimate (batch estimate), then run with confirm_estimate_id`, { code: 'ESTIMATE_REQUIRED', status: 409 });
  if (!e || e.id !== confirm) throw new StudioError('confirm_estimate_id does not match the latest batch estimate', { code: 'ESTIMATE_UNKNOWN', status: 409 });
  if (Date.parse(e.expires_at) < Date.now()) throw new StudioError('the batch estimate expired; estimate again', { code: 'ESTIMATE_EXPIRED', status: 409 });
  if (hashObject(e.stages) !== hashObject(stages)) throw new StudioError('the batch estimate was made for other stages', { code: 'ESTIMATE_MISMATCH', status: 409 });
  return e;
}

// ---------------------------------------------------------------- runner
const running = new Map();   // `${wsRoot}|${id}` -> { ac, items: Map(itemId -> AbortController) }
export const isRunning = (ws, id) => running.has(`${ws.root}|${id}`);
export function startBatch(ws, id, opts = {}) {
  const key = `${ws.root}|${id}`;
  if (running.has(key)) throw conflict(`batch ${id} is already running`);
  const b = loadBatch(ws, id);
  const stages = opts.stages ?? b.options.stages; validateStages(stages);
  const est = gate(b, stages, opts.confirm_estimate_id);
  if (est && est.total.credits) {
    const cs = capStatus(ws.open(b.items.find((i) => i.project_slug)?.project_slug), est.total.credits);
    if (cs.global_cap != null && cs.global_cap - cs.global_committed < est.total.credits) throw new StudioError(`the batch needs ${est.total.credits} credits, over the global credit cap`, { code: 'CREDIT_CAP', status: 402, details: { cap: cs } });
  }
  const conc = opts.concurrency ?? b.options.concurrency;
  if (!(Number.isInteger(conc) && conc >= 1 && conc <= 8)) throw badRequest('concurrency must be an integer 1..8');
  b.options = { ...b.options, stages, concurrency: conc }; b.status = 'running';
  for (const it of b.items) {
    if (it.status === 'running') it.status = 'pending';   // interrupted by a crash/restart: resume
    // a finished item is re-queued when this run asks for stages it has not completed yet (e.g. free stages first, then generate)
    else if (it.status === 'done' && stages.some((s) => !['succeeded', 'skipped', 'cached'].includes(it.stages[s]?.status))) it.status = 'pending';
  }
  save(ws, b);
  const ctl = { ac: new AbortController(), items: new Map(), done: null };
  running.set(key, ctl);
  ws.bus.publish('batch.started', null, { batch_id: id, stages, concurrency: conc, items: b.items.length });
  ctl.done = (async () => {
    const queue = () => loadBatch(ws, id).items.filter((i) => i.status === 'pending');
    const worker = async () => {
      for (;;) {
        if (ctl.ac.signal.aborted) return;
        const next = queue().find((i) => !ctl.items.has(i.id));
        if (!next) return;
        await processItem(ws, id, next.id, stages, est, ctl);
      }
    };
    await Promise.all(Array.from({ length: conc }, worker));
    const fin = loadBatch(ws, id);
    fin.status = ctl.ac.signal.aborted ? 'cancelled' : fin.items.some((i) => i.status === 'failed') ? 'finished_with_errors' : fin.items.some((i) => i.status === 'pending') ? 'paused' : 'done';
    fin.summary = summaryOf(ws, fin); save(ws, fin);
    ws.bus.publish('batch.finished', null, { batch_id: id, status: fin.status, counts: counts(fin) });
  })().catch((e) => { const f = loadBatch(ws, id); f.status = 'failed'; f.error = e.message; save(ws, f); ws.bus.publish('batch.failed', null, { batch_id: id, error: e.message }); }).finally(() => running.delete(key));
  return { batch: summaryLine(loadBatch(ws, id)), started: true };
}
export async function waitBatch(ws, id) { await running.get(`${ws.root}|${id}`)?.done; return loadBatch(ws, id); }
async function processItem(ws, batchId, itemId, stages, est, ctl) {
  const mutate = (fn) => { const b = loadBatch(ws, batchId); const it = b.items.find((x) => x.id === itemId); fn(it, b); save(ws, b); return it; };
  const iac = new AbortController();
  ctl.items.set(itemId, iac);
  const onAbort = () => iac.abort();
  ctl.ac.signal.addEventListener('abort', onAbort, { once: true });
  const t0 = Date.now();
  mutate((it) => { it.status = 'running'; it.attempts++; it.error = null; it.started_at = now(); it.progress = 0; });
  ws.bus.publish('batch.item.started', null, { batch_id: batchId, item_id: itemId });
  let slug = null;
  const relay = (ev) => { if (ev.project === slug && ev.type === 'stage.progress') ws.bus.publish('batch.item.progress', null, { batch_id: batchId, item_id: itemId, stage: ev.data.stage, progress: ev.data.progress, message: ev.data.message }); };
  try {
    const it0 = loadBatch(ws, batchId).items.find((x) => x.id === itemId);
    let p;
    if (it0.project_slug && ws.exists(it0.project_slug)) p = ws.open(it0.project_slug);
    else {
      let name = it0.name, k = 1;
      while (ws.exists(slugOf(name))) name = `${it0.name} ${++k}`;
      p = ws.create(name);
      mutate((it) => { it.project_slug = p.slug; });
    }
    slug = p.slug;
    ws.bus.on('event', relay);
    if (!it0.imported && !p.sources().length) { await importSource(p, it0.path, { mode: 'reference', signal: iac.signal }); }
    mutate((it) => { it.imported = true; });
    const extra = {};
    if (stages.includes('generate')) { const g = est?.items.find((x) => x.item_id === itemId)?.generate; if (g?.estimate_id) extra.generate = { confirm_estimate_id: g.estimate_id }; else extra.generate = { resume: true }; }
    const results = await runStages(p, stages, { signal: iac.signal, extra });
    const failed = results.find((r) => r.status === 'failed');
    mutate((it) => { it.stages = { ...it.stages, ...Object.fromEntries(results.map((r) => [r.stage, { status: r.status, error: r.error ?? null }])) }; it.progress = 1; it.finished_at = now(); it.duration_s = Math.round((Date.now() - t0) / 100) / 10; if (failed) { it.status = 'failed'; it.error = `${failed.stage}: ${failed.error}`; } else it.status = 'done'; });
    ws.bus.publish(failed ? 'batch.item.failed' : 'batch.item.finished', null, { batch_id: batchId, item_id: itemId, project: slug, error: failed ? failed.error : undefined });
  } catch (e) {
    const cancelled = isAbort(e) || iac.signal.aborted;
    mutate((it) => { it.status = cancelled ? 'cancelled' : 'failed'; it.error = cancelled ? 'cancelled' : e.message; it.finished_at = now(); });
    ws.bus.publish(cancelled ? 'batch.item.cancelled' : 'batch.item.failed', null, { batch_id: batchId, item_id: itemId, error: e.message });
  } finally { ws.bus.off('event', relay); ctl.ac.signal.removeEventListener('abort', onAbort); ctl.items.delete(itemId); }
}
const slugOf = (name) => String(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
export function cancelBatch(ws, id) {
  const c = running.get(`${ws.root}|${id}`);
  if (!c) { const b = loadBatch(ws, id); for (const i of b.items) if (i.status === 'pending') i.status = 'cancelled'; b.status = 'cancelled'; save(ws, b); return summaryLine(b); }
  c.ac.abort();
  return summaryLine(loadBatch(ws, id));
}
export function cancelItem(ws, id, itemId) {
  const c = running.get(`${ws.root}|${id}`);
  const b = loadBatch(ws, id); const it = b.items.find((x) => x.id === itemId); if (!it) throw notFound(`Item ${itemId}`);
  if (it.status === 'running' && c?.items.get(itemId)) { c.items.get(itemId).abort(); return { item: it, cancelling: true }; }
  if (it.status === 'pending') { it.status = 'cancelled'; save(ws, b); return { item: it }; }
  throw conflict(`item ${itemId} is ${it.status}`);
}
/** failed/cancelled items go back to pending (their stages are hash-cached, so only unfinished work is redone); start the batch again to run them */
export function retryItems(ws, id, itemIds) {
  const b = loadBatch(ws, id); let n = 0;
  for (const it of b.items) if ((!itemIds || itemIds.includes(it.id)) && ['failed', 'cancelled'].includes(it.status)) { it.status = 'pending'; it.error = null; n++; }
  if (n && !['running'].includes(b.status)) b.status = 'queued';
  save(ws, b);
  return { retried: n, batch: summaryLine(b) };
}
export function summaryOf(ws, b) {
  const items = b.items.map((it) => {
    let shots = null, credits = null, takes = null;
    if (it.project_slug && ws.exists(it.project_slug)) {
      try { const p = ws.open(it.project_slug); shots = p.db.get('SELECT COUNT(*) n FROM shots').n; takes = p.db.get('SELECT COUNT(*) n FROM takes').n; credits = p.db.get(`SELECT COALESCE(SUM(COALESCE(credits_actual, credits_est)),0) n FROM generation_jobs WHERE status IN ('submitted','running','succeeded','unknown')`).n; } catch { /* project unreadable: leave null */ }
    }
    return { item_id: it.id, name: it.name, path: it.path, project_slug: it.project_slug, status: it.status, attempts: it.attempts, error: it.error, duration_s: it.duration_s ?? null, stages: it.stages, shots, takes, credits };
  });
  return { schema: 'video-studio.batch-summary', version: 1, batch_id: b.id, name: b.name, status: b.status, stages: b.options.stages, generated_at: now(), counts: counts(b), totals: { shots: items.reduce((n, i) => n + (i.shots ?? 0), 0), credits: items.reduce((n, i) => n + (i.credits ?? 0), 0), duration_s: Math.round(items.reduce((n, i) => n + (i.duration_s ?? 0), 0) * 10) / 10 }, failures: items.filter((i) => i.status === 'failed').map((i) => ({ item_id: i.item_id, name: i.name, error: i.error })), items };
}
export const batchView = (ws, id) => { const b = loadBatch(ws, id); return { ...summaryLine(b), options: b.options, estimate: b.estimate, error: b.error ?? null, running: isRunning(ws, id), items: b.items }; };
void [confirmEstimate, dirname];
