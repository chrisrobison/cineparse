// Phase 4 generation service (OpenArt). Everything the CLI, the REST API and the stage runner do goes through here.
//
// Money is gated twice: (1) `estimate` prices every job read-only (openart_model_cost with the exact config incl. duration/resolution/refs) and returns an
// estimate_id; (2) `confirm` (submit) needs that id, re-prices, checks balance and cap, and only then do jobs become `confirmed`. `runGeneration` submits
// confirmed jobs (one claude shim invocation per job, generate tools allowed only there), polls them in batches, downloads results and imports takes.
import { mkdirSync, existsSync, statSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { j, unj } from '../db/db.js';
import { hashObject, sha256, redactSecrets } from '../util/stable.js';
import { badRequest, notFound, conflict, StudioError, isAbort, AbortedError } from '../util/errors.js';
import { downloadTo } from '../util/download.js';
import { OpenArtClient } from '../providers/openart-client.js';
import { isFresh, readCatalog, writeCatalog, storeProfile, readProfile, listOpenArtProfiles, cachedFormFor } from '../providers/openart-cache.js';
import { buildParams, parseProfileId, profileIdFor, isOpenArtProfileId, variantsOf } from '../providers/openart-profiles.js';
import { getProviderRecord, ledgerAppend, globalLimits, studioHome } from '../providers/store.js';
import { runFfmpeg } from '../ffmpeg.js';
import { importMedia, sha256File, createTake } from './media.js';
import { shotProduction, makeCtx, generateForTarget } from './prompts.js';
import { KINDS } from './components.js';
import { shotData } from './shotdata.js';
import { listReferences } from './canon.js';
import { audit } from '../semantic/audit.js';
import { appendFileSync } from 'node:fs';

const now = () => new Date().toISOString();
const sleep = (ms, signal) => new Promise((res, rej) => { if (signal?.aborted) return rej(new AbortedError()); const t = setTimeout(() => { signal?.removeEventListener('abort', ab); res(); }, ms); const ab = () => { clearTimeout(t); rej(new AbortedError()); }; signal?.addEventListener('abort', ab, { once: true }); });
export const genConfig = (project) => project.config('generation');
export const ACTIVE = ['submitted', 'running'];
export const TERMINAL = ['succeeded', 'failed', 'cancelled'];
export const JOB_STATUSES = ['draft', 'estimated', 'confirmed', 'submitted', 'running', 'succeeded', 'failed', 'cancelled', 'unknown'];
export const BLOCK_REASONS = ['parallel_limit', 'insufficient_credits', 'rate_limited', 'credit_cap', 'price_changed', 'spend_cap', 'claude_rate_limited'];
const IMAGE_KINDS = new Set(['character_reference_image', 'character_turnaround_sheet', 'location_establishing_image', 'shot_keyframe']);

// ---------------------------------------------------------------- client
export function openartRecord() { return getProviderRecord('openart') ?? null; }
export function clientFor(project, { signal } = {}) {
  const cfg = genConfig(project);
  const rec = openartRecord();
  return new OpenArtClient({
    command: rec?.command ?? cfg.claude_command ?? 'claude', model: rec?.claude_model ?? cfg.claude_model, timeoutMs: rec?.timeout_ms ?? cfg.shim_timeout_ms, signal,
    scratchRoot: project.path('cache', 'openart', 'scratch'),
    onCall: (c) => { try { project.db.run(`INSERT INTO provider_calls(provider, model_id, status, tokens_in, tokens_out, latency_ms, created_at, capability, stage, billing_mode) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      'openart-shim', rec?.claude_model ?? cfg.claude_model, 'ok', c.usage.input_tokens, c.usage.output_tokens, c.duration_ms, now(), c.mode === 'generate' ? 'image_generation' : 'openart_read', 'generation', 'subscription'); } catch { /* accounting is best effort */ } },
  });
}

// ---------------------------------------------------------------- catalog + profiles
const catalogModels = (cat) => cat?.models ?? [];
/** fetch the catalog and the form schemas of: the default models, profiles already known, and any `models` ("id" or "id:mode") requested; forms: 'all' fetches every model/mode */
export async function refreshCatalog(project, { client = clientFor(project), forms = 'defaults', models = [], signal } = {}) {
  const cat = await client.catalog();
  writeCatalog(project, cat);
  const cfg = genConfig(project);
  const want = new Map();
  const add = (model, mode) => { if (cat.models.find((m) => m.id === model)?.modes.some((x) => x.mode === mode)) want.set(`${model}:${mode}`, [model, mode]); };
  if (forms === 'all') for (const m of cat.models) for (const x of m.modes) add(m.id, x.mode);
  else {
    for (const v of Object.values(cfg.models ?? {})) add(v.model, v.mode);
    for (const p of listOpenArtProfiles(project)) add(p.openart.model, p.openart.mode);
  }
  for (const spec of models) {
    const [id, mode] = String(spec).split(':');
    const m = cat.models.find((x) => x.id === id);
    if (!m) continue;
    for (const x of m.modes) if (!mode || x.mode === mode) add(id, x.mode);
  }
  const pairs = [...want.values()];
  const profiles = [], errors = [];
  for (let i = 0; i < pairs.length; i += 8) {
    signal?.throwIfAborted?.();
    for (const f of await client.forms(pairs.slice(i, i + 8))) {
      if (f.error || !f.jsonSchema) { errors.push({ model: f.model, mode: f.mode, error: f.error ?? 'no schema' }); continue; }
      profiles.push(storeProfile(project, f).id);
    }
  }
  project.emit('profiles.changed', { source: 'openart', count: profiles.length });
  return { fetched_at: now(), balance: cat.balance, models: cat.models.length, modes: cat.models.reduce((n, m) => n + m.modes.length, 0), profiles, errors };
}
export function catalogView(project) {
  const c = readCatalog(project);
  const ttl = genConfig(project).catalog_ttl_hours;
  return c ? { fetched_at: c.fetched_at, stale: !isFresh(c, ttl), ttl_hours: ttl, balance: c.balance ?? null, models: c.models } : { fetched_at: null, stale: true, ttl_hours: ttl, balance: null, models: [], note: 'not fetched yet: POST /openart/profiles/refresh (or `openart profiles refresh`)' };
}
export async function ensureProfile(project, id, client) {
  const p = parseProfileId(id);
  if (!p) throw badRequest(`"${id}" is not an OpenArt profile id (openart:<model>:<mode>)`);
  let prof = readProfile(project, id);
  if (prof && isFresh({ fetched_at: prof.openart.fetched_at }, genConfig(project).catalog_ttl_hours)) return prof;
  let cat = readCatalog(project);
  if (!cat || !isFresh(cat, genConfig(project).catalog_ttl_hours)) { cat = await client.catalog(); writeCatalog(project, cat); }
  const m = catalogModels(cat).find((x) => x.id === p.model);
  if (!m || !m.modes.some((x) => x.mode === p.mode)) throw badRequest(`OpenArt has no model/mode "${p.model}:${p.mode}" (the live catalog has ${catalogModels(cat).length} models; see GET /openart/models)`, { available: catalogModels(cat).filter((x) => x.modes.some((y) => y.mode === p.mode)).map((x) => x.id).slice(0, 60) });
  const form = await client.form(p.model, p.mode);
  if (!form.jsonSchema) throw new StudioError(`OpenArt returned no form schema for ${p.model}:${p.mode}`, { code: 'OPENART_ERROR', status: 502 });
  prof = storeProfile(project, form);
  return prof;
}

// ---------------------------------------------------------------- credits, caps, ledger
const COMMITTED = `COALESCE(credits_actual, credits_est, 0)`;
export function committedCredits(project) {
  return project.db.get(`SELECT COALESCE(SUM(${COMMITTED}),0) n FROM generation_jobs WHERE status IN ('submitted','running','succeeded','unknown') OR (status='failed' AND credits_actual>0)`).n;
}
export const globalLedgerFile = () => join(studioHome(), 'credit-ledger.jsonl');
function globalCommitted() {
  try { return readFileSync(globalLedgerFile(), 'utf8').split('\n').filter(Boolean).reduce((n, l) => { try { const r = JSON.parse(l); return n + (r.credits ?? 0); } catch { return n; } }, 0); } catch { return 0; }
}
export function capStatus(project, extra = 0) {
  const cfg = genConfig(project);
  const committed = committedCredits(project);
  const gl = globalLimits().max_credits ?? null;
  const gcommitted = globalCommitted();
  const pcap = cfg.max_credits ?? null;
  const remaining = Math.min(pcap == null ? Infinity : pcap - committed, gl == null ? Infinity : gl - gcommitted);
  const fraction = pcap ? (committed + extra) / pcap : null;
  return { project_cap: pcap, committed, global_cap: gl, global_committed: gcommitted, remaining: Number.isFinite(remaining) ? remaining : null, requested: extra, would_exceed: Number.isFinite(remaining) && extra > remaining,
    fraction: fraction == null ? null : Math.round(fraction * 1000) / 1000, warnings: pcap ? cfg.warn_fractions.filter((f) => fraction >= f).map((f) => `${Math.round(f * 100)}% of the project credit cap (${pcap}) is ${extra ? 'reserved by this request' : 'used'}`) : [] };
}
function ledger(project, row) {
  project.db.run('INSERT INTO credit_ledger(ts, job_id, kind, credits, balance_before, balance_after, approximate, note) VALUES (?,?,?,?,?,?,?,?)', now(), row.job_id ?? null, row.kind, row.credits, row.balance_before ?? null, row.balance_after ?? null, row.approximate === false ? 0 : 1, row.note ?? null);
  if (row.kind === 'reserve') { try { appendFileSync(globalLedgerFile(), JSON.stringify({ ts: now(), project: project.slug, job_id: row.job_id, credits: row.credits }) + '\n', { mode: 0o600 }); } catch { /* global ledger is best effort */ } }
}
const warned = new WeakMap();
function emitCredits(project, balance, { checkWarn = true } = {}) {
  const cs = capStatus(project);
  project.emit('credits.updated', { source: 'generation', balance, committed: cs.committed, project_cap: cs.project_cap, global_cap: cs.global_cap, remaining: cs.remaining });
  if (checkWarn && cs.project_cap) {
    const seen = warned.get(project) ?? new Set();
    for (const f of genConfig(project).warn_fractions) if (cs.committed / cs.project_cap >= f && !seen.has(f)) { seen.add(f); project.emit('credits.warning', { source: 'generation', fraction: f, committed: cs.committed, project_cap: cs.project_cap }); }
    warned.set(project, seen);
  }
}
export function creditsView(project) {
  const cs = capStatus(project);
  const rows = project.db.all('SELECT * FROM credit_ledger ORDER BY id DESC LIMIT 200');
  const by = project.db.all(`SELECT status, COUNT(*) jobs, COALESCE(SUM(${COMMITTED}),0) credits FROM generation_jobs GROUP BY status`);
  return { cap: cs, ledger: rows, by_status: by, note: 'credits_actual is the account balance delta around the submit (approximate when jobs overlap); credits_est is the confirmed estimate. Caps count credits_actual when known, else credits_est.' };
}

// ---------------------------------------------------------------- views
export function jobView(project, r) {
  if (!r) return null;
  const outputs = unj(r.outputs, []);
  const takes = unj(r.take_ids, []);
  return { id: r.id, kind: r.kind, status: r.status, blocked: r.blocked, shot_id: r.shot_id, asset_id: r.asset_id, prompt_id: r.prompt_id, prompt_version: r.prompt_version, prompt_kind: r.prompt_kind, profile_id: r.profile_id, provider: r.provider,
    model: r.model, mode: r.mode, params: redactParams(unj(r.params, {})), prompt_text: r.prompt_text, refs: unj(r.refs, []), plan: unj(r.plan, null), openart_project_id: r.openart_project_id, folder_id: r.folder_id, estimate_id: r.estimate_id, batch_id: r.batch_id,
    credits_est: r.credits_est, credits_actual: r.credits_actual, credits_approximate: !!r.credits_approximate, balance_before: r.balance_before, balance_after: r.balance_after,
    creation_id: r.creation_id, outputs, take_ids: takes, seed: r.seed, attempts: r.attempts, error: r.error, error_code: r.error_code, drift: unj(r.drift, null), notes: unj(r.notes, []),
    submitted_at: r.submitted_at, finished_at: r.finished_at, created_at: r.created_at, updated_at: r.updated_at };
}
/** uploaded-reference descriptors only carry ids/urls of OpenArt-side copies; nothing secret is in params, but keep the view small */
const redactParams = (p) => redactSecrets(p);
const jobRow = (project, id) => { const r = project.db.get('SELECT * FROM generation_jobs WHERE id=?', id); if (!r) throw notFound(`Generation job ${id}`); return r; };
export const getJob = (project, id) => jobView(project, jobRow(project, id));
export function listJobs(project, { status, shot_id, asset_id, estimate_id, batch_id, kind, limit = 200, offset = 0 } = {}) {
  const w = [], a = [];
  for (const [k, v] of [['status', status], ['shot_id', shot_id], ['asset_id', asset_id], ['estimate_id', estimate_id], ['batch_id', batch_id], ['kind', kind]]) if (v) { w.push(`${k}=?`); a.push(v); }
  const rows = project.db.all(`SELECT * FROM generation_jobs ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY created_at, id`, ...a);
  const counts = {}; for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return { total: rows.length, counts, jobs: rows.slice(Number(offset) || 0, (Number(offset) || 0) + Math.min(Number(limit) || 200, 2000)).map((r) => jobView(project, r)), credits: capStatus(project) };
}
const addNote = (project, id, note) => { const r = jobRow(project, id); project.db.run('UPDATE generation_jobs SET notes=? WHERE id=?', j([...unj(r.notes, []), { at: now(), note }].slice(-30)), id); };
function setJob(project, id, patch, event) {
  const keys = Object.keys(patch);
  project.db.run(`UPDATE generation_jobs SET ${keys.map((k) => `${k}=?`).join(',')}, updated_at=? WHERE id=?`, ...keys.map((k) => (patch[k] !== null && typeof patch[k] === 'object' ? j(patch[k]) : patch[k])), now(), id);
  const v = getJob(project, id);
  if (event) project.emit(event, { source: 'generation', job: v });
  return v;
}

// ---------------------------------------------------------------- references
const REF_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
async function prepareRefFile(project, path, maxBytes, signal) {
  let out = path;
  const ext = extname(path).toLowerCase();
  const tmpdir = project.ensureDir('cache', 'openart', 'refs');
  if (!REF_EXT.has(ext)) { out = join(tmpdir, `${sha256(path).slice(0, 12)}.png`); await runFfmpeg(['-y', '-i', path, '-frames:v', '1', out], { signal }); }
  if (statSync(out).size > maxBytes) { const jpg = join(tmpdir, `${sha256(path).slice(0, 12)}_s.jpg`); await runFfmpeg(['-y', '-i', out, '-vf', "scale='min(2048,iw)':-2", '-q:v', '3', jpg], { signal }); out = jpg; }
  return out;
}
/** upload (once per content hash + OpenArt project) -> visualReference; the quote and the generate call need real references (a placeholder id is rejected by OpenArt) */
async function uploadedRef(project, client, path, { projectId, purpose, signal }) {
  const cfg = genConfig(project);
  const file = await prepareRefFile(project, path, cfg.upload.max_bytes, signal);
  const hash = await sha256File(file);
  const hit = project.db.get('SELECT * FROM openart_refs WHERE hash=? AND project_id=?', hash, projectId ?? '');
  if (hit && Date.now() - Date.parse(hit.uploaded_at) < 20 * 3600 * 1000) return { reference: unj(hit.reference), hash, cached: true };
  const r = await client.uploadReference({ path: file, projectId, purpose, maxBytes: cfg.upload.max_bytes });
  project.db.run('INSERT OR REPLACE INTO openart_refs(hash, project_id, reference, uploaded_at) VALUES (?,?,?,?)', hash, projectId ?? '', j(r.reference), now());
  return { reference: r.reference, hash, cached: false };
}
async function lastFrameOf(project, mediaRow, signal) {
  const out = project.path('cache', 'openart', 'refs', `${mediaRow.id}_last.png`);
  if (!existsSync(out)) { mkdirSync(project.path('cache', 'openart', 'refs'), { recursive: true }); await runFfmpeg(['-y', '-sseof', '-0.1', '-i', project.path(mediaRow.path), '-frames:v', '1', out], { signal }); }
  return out;
}
/** candidate reference images (priority order: explicit, start frame, locked-character refs, other characters, location) */
async function gatherRefs(project, { spec, target, promptRow, kindName, profile, cfg, signal }) {
  const cands = [], notes = [];
  const mediaPath = (id) => { const m = project.db.get('SELECT * FROM media WHERE id=?', id); if (!m) throw badRequest(`reference media ${id} not found`); return { m, path: project.path(m.path) }; };
  for (const r of spec.refs ?? []) {
    if (r.media_id) { const { path } = mediaPath(r.media_id); cands.push({ role: r.role ?? 'reference', path, source: `media ${r.media_id}`, explicit: true }); }
    else if (r.path) { if (!existsSync(r.path)) throw badRequest(`reference file not found: ${r.path}`); cands.push({ role: r.role ?? 'reference', path: r.path, source: 'path', explicit: true }); }
  }
  const slotFields = profile.openart.slots.map((s) => s.field);
  if (slotFields.includes('startFrame') && !cands.some((c) => c.role === 'first_frame') && target.type === 'shot') {
    const mode = spec.start_frame ?? cfg.start_frame;
    const shot = project.db.get('SELECT * FROM shots WHERE id=?', target.id);
    if (mode === 'keyframe') {
      const t = project.db.get(`SELECT m.* FROM takes t JOIN media m ON m.id=t.media_id WHERE t.shot_id=? AND t.kind='keyframe' AND t.chosen=1 AND m.media_type='image' LIMIT 1`, target.id);
      if (t) cands.push({ role: 'first_frame', path: project.path(t.path), source: 'chosen keyframe take', media_id: t.id });
    } else if (mode === 'source_frame') {
      const fr = project.db.all('SELECT role,path FROM shot_frames WHERE shot_id=? ORDER BY idx', target.id);
      const f = fr.find((x) => x.role === 'first') ?? fr[0];
      if (f) cands.push({ role: 'first_frame', path: project.path(f.path), source: 'first frame of the original shot' });
    } else if (mode === 'previous_last_frame') {
      const prev = project.db.get('SELECT id FROM shots WHERE source_id=? AND start<? ORDER BY start DESC LIMIT 1', shot.source_id, shot.start);
      const v = prev && project.db.get(`SELECT m.* FROM takes t JOIN media m ON m.id=t.media_id WHERE t.shot_id=? AND t.kind='video' AND t.chosen=1 LIMIT 1`, prev.id);
      if (v) cands.push({ role: 'first_frame', path: await lastFrameOf(project, v, signal), source: `last frame of the chosen take of ${prev.id}`, media_id: v.id });
      else notes.push(`start_frame=previous_last_frame: ${prev ? `${prev.id} has no chosen video take` : 'this is the first shot'}`);
    }
  }
  // character/location references from the prompt (locked characters first)
  if (promptRow) {
    const { referenceImagesFor } = await import('./prompts.js');
    const { lockedAttributes } = await import('./canon.js');
    const imgs = referenceImagesFor(project, promptRow).images.filter((i) => i.role !== 'first_frame' && !(i.role === 'source_frame' && cands.some((c) => c.role === 'first_frame')));
    const locked = (i) => (i.asset_id && i.role === 'character' ? lockedAttributes(project, i.asset_id).length : 0);
    imgs.sort((a, b) => locked(b) - locked(a));
    for (const i of imgs) cands.push({ role: i.role, path: project.path(i.path), source: i.note ?? `${i.role} reference`, asset_id: i.asset_id ?? null, locked: locked(i) > 0 });
  }
  void kindName;
  return { cands, notes };
}

// ---------------------------------------------------------------- planning
const hashPrompt = (t, n) => sha256(`${t}\u0000${n ?? ''}`).slice(0, 16);
function truncateAtSentence(s, max) {
  if (s.length <= max) return s;
  const head = s.slice(0, max); const k = Math.max(head.lastIndexOf('. '), head.lastIndexOf('; '));
  return (k > max * 0.5 ? head.slice(0, k + 1) : head.slice(0, Math.max(head.lastIndexOf(' '), max * 0.5))).trim();
}
function pickPrompt(project, spec, target, kindName, profile) {
  if (spec.prompt_id) {
    const row = spec.prompt_version != null ? project.db.get('SELECT * FROM prompts WHERE id=? AND version=?', spec.prompt_id, Number(spec.prompt_version)) : project.db.get('SELECT * FROM prompts WHERE id=? AND active=1', spec.prompt_id);
    if (!row) throw badRequest(`prompt ${spec.prompt_id} not found`);
    return row;
  }
  const rows = project.db.all(`SELECT * FROM prompts WHERE target_type=? AND target_id=? AND kind=? AND active=1 ORDER BY version DESC`, target.type, target.id, kindName);
  const exact = rows.find((r) => r.profile_id === profile.id);
  if (exact) return exact;
  const made = generateForTarget(project, target, { kinds: [kindName], profileId: profile.id, styleId: spec.style_id });
  const x = made.results.find((r) => r.kind === kindName && !r.skipped);
  if (!x) throw badRequest(`no ${kindName} prompt can be made for ${target.type} ${target.id}: ${made.results.find((r) => r.kind === kindName)?.skipped ?? 'nothing to say'}`);
  return project.db.get('SELECT * FROM prompts WHERE id=? AND active=1', x.id) ?? project.db.get('SELECT * FROM prompts WHERE id=? ORDER BY version DESC', x.id);
}

/** resolve one spec to a fully planned item (no spending, no job row yet). Uploads reference images (free) so the quote can include them. */
export async function planItem(project, spec, { client, signal, ctx = makeCtx(project) } = {}) {
  const cfg = genConfig(project);
  const target = spec.shot_id ? { type: 'shot', id: spec.shot_id } : spec.asset_id ? { type: 'asset', id: spec.asset_id } : null;
  if (!target && !spec.prompt_id) throw badRequest('a job needs shot_id or asset_id (or prompt_id)');
  let promptRowGiven = null;
  if (spec.prompt_id) { promptRowGiven = project.db.get('SELECT * FROM prompts WHERE id=? AND active=1', spec.prompt_id) ?? project.db.get('SELECT * FROM prompts WHERE id=?', spec.prompt_id); if (!promptRowGiven) throw badRequest(`prompt ${spec.prompt_id} not found`); }
  const tgt = target ?? { type: promptRowGiven.target_type, id: promptRowGiven.target_id };
  if (tgt.type === 'shot' && !project.db.get('SELECT 1 FROM shots WHERE id=?', tgt.id)) throw notFound(`Shot ${tgt.id}`);
  const kindName = spec.prompt_kind ?? promptRowGiven?.kind ?? (tgt.type === 'shot' ? 'image_to_video' : 'character_reference_image');
  if (!KINDS[kindName]) throw badRequest(`unknown prompt kind "${kindName}"`, { allowed: Object.keys(KINDS) });
  const kind = IMAGE_KINDS.has(kindName) ? 'image' : 'video';
  const dflt = cfg.models[kindName];
  const pid = spec.profile ?? (spec.model && spec.mode ? profileIdFor(spec.model, spec.mode) : dflt ? profileIdFor(dflt.model, dflt.mode) : null);
  if (!pid || !isOpenArtProfileId(pid)) throw badRequest(`no OpenArt model for prompt kind ${kindName}: pass model+mode or profile "openart:<model>:<mode>", or set generation.models.${kindName}`);
  const profile = await ensureProfile(project, pid, client);
  if (profile.media !== kind) throw badRequest(`${profile.id} makes ${profile.media}; ${kindName} needs ${kind}`);
  const promptRow = promptRowGiven ?? pickPrompt(project, spec, tgt, kindName, profile);
  const warnings = [];
  let text = promptRow.text;
  if (text.length > profile.max_prompt_chars) { text = truncateAtSentence(text, profile.max_prompt_chars); warnings.push(`prompt truncated from ${promptRow.text.length} to ${text.length} characters (limit ${profile.max_prompt_chars}${profile.openart.unknown.some((u) => /max_prompt_chars/.test(u)) ? ', conservative default: the form states no limit' : ''})`); }
  if (promptRow.profile_id !== profile.id) warnings.push(`the prompt was built for profile ${promptRow.profile_id}, not ${profile.id}: regenerate it with --profile ${profile.id} for a fully fitted prompt`);
  const negative = profile.supports_negative_prompt ? (promptRow.negative_text || null) : null;
  // geometry: duration + aspect from the shot
  let duration = null, aspect = spec.aspect ?? null, durationPlan = null;
  if (tgt.type === 'shot') {
    const sp = shotProduction(ctx, tgt.id, profile);
    if (kind === 'video') { durationPlan = sp.duration; duration = spec.duration ?? sp.duration.requested_duration ?? sp.duration.source_duration; if (sp.duration.action === 'split') warnings.push(`the shot lasts ${sp.duration.source_duration} s, longer than this model's maximum: one ${duration} s clip is generated; use assembly fit "hold"/"speed" (split generation is not automated)`); }
    aspect ??= sp.aspect?.chosen ?? null;
    if (sp.aspect?.note) warnings.push(sp.aspect.note);
  }
  const { cands, notes } = await gatherRefs(project, { spec, target: tgt, promptRow, kindName, profile, cfg, signal });
  warnings.push(...notes);
  // fill slots in priority order
  const refs = { first_frame: null, last_frame: null, references: [] }, used = [], dropped = [];
  const projectId = spec.openart_project_id ?? cfg.project_id ?? null;
  const slotOf = (field) => profile.openart.slots.find((s) => s.field === field);
  for (const c of cands) {
    let field = null;
    if (c.role === 'first_frame' && slotOf('startFrame') && !refs.first_frame) field = 'startFrame';
    else if (c.role === 'last_frame' && slotOf('endFrame') && !refs.last_frame) field = 'endFrame';
    else { const arr = profile.openart.slots.find((s) => s.array); if (arr && refs.references.length < arr.max && c.role !== 'first_frame' && c.role !== 'last_frame') field = arr.field; }
    if (!field) { dropped.push({ ...c, reason: 'no free reference slot for this role in the model form' }); continue; }
    const up = await uploadedRef(project, client, c.path, { projectId, purpose: kind === 'video' ? 'create-video' : 'create-image', signal });
    const entry = { role: c.role, field, source: c.source, asset_id: c.asset_id ?? null, locked: !!c.locked, hash: up.hash, reference: up.reference };
    used.push(entry);
    if (field === 'startFrame') refs.first_frame = up.reference; else if (field === 'endFrame') refs.last_frame = up.reference; else refs.references.push(up.reference);
  }
  if (dropped.length) warnings.push(`${dropped.length} reference image(s) did not fit the model's reference slots: ${dropped.map((d) => `${d.role} (${d.source})`).join('; ')}`);
  const count = Math.max(1, Math.min(spec.count ?? 1, cfg.max_variants));
  if ((spec.count ?? 1) > cfg.max_variants) warnings.push(`count limited to generation.max_variants (${cfg.max_variants})`);
  const form = cachedFormFor(project, profile.id);
  const built = buildParams({ profile, form, prompt: text, negative, duration, aspect, resolution: spec.resolution ?? cfg.resolution, count, seed: spec.seed ?? cfg.seed, refs, overrides: spec.params ?? {} });
  warnings.push(...built.notes);
  const item = { spec, target: tgt, kind, prompt_kind: kindName, profile: profile.id, model: profile.openart.model, mode: profile.openart.mode, prompt: { id: promptRow.id, version: promptRow.version, text, negative, hash: hashPrompt(text, negative) },
    params: built.params, errors: built.errors, refs: used.map(({ reference, ...r }) => ({ ...r, openart_ref_id: reference.id })), plan: { duration: durationPlan, aspect, requested_duration: duration }, warnings, openart_project_id: projectId, folder_id: spec.folder_id ?? cfg.folder_id ?? null, count };
  return item;
}

// ---------------------------------------------------------------- estimate
import { selectShots, filterFrom } from '../util/selection.js';
import { sceneShotIds } from './shotdata.js';
/** { jobs[] } | { shots: [ids] | "S0001-S0005" | "a,b", range, scene, assets:[ids], defaults:{...per-job fields} } -> job specs */
export function specsFromRequest(project, o = {}) {
  if (Array.isArray(o.jobs)) return o.jobs;
  const d = o.defaults ?? {};
  const out = [];
  if (o.shots != null || o.range || o.scene) {
    const { shotIds, range } = filterFrom(project, { shots: Array.isArray(o.shots) ? o.shots.join(',') : o.shots, range: o.range });
    let ids = shotIds;
    if (o.scene) ids = sceneShotIds(makeCtx(project), o.scene);
    for (const sh of selectShots(project, { shotIds: ids, range })) out.push({ ...d, shot_id: sh.id });
  }
  for (const id of o.assets ?? []) out.push({ ...d, asset_id: id });
  return out;
}
export async function estimateJobs(project, specs, { signal, client = clientFor(project, { signal }), kindLabel = 'job', batchId = null } = {}) {
  if (!Array.isArray(specs) || !specs.length) throw badRequest('jobs[] required (each: { shot_id | asset_id, prompt_kind?, model?, mode?, ... })');
  if (specs.length > 200) throw badRequest('at most 200 jobs per estimate');
  const cfg = genConfig(project);
  const ctx = makeCtx(project);
  const items = [];
  for (const spec of specs) {
    signal?.throwIfAborted?.();
    try { items.push(await planItem(project, spec, { client, signal, ctx })); } catch (e) { if (isAbort(e)) throw e; items.push({ spec, error: e.message, error_code: e.code ?? 'ERROR' }); }
  }
  const ok = items.filter((x) => !x.error && !x.errors?.length);
  for (const x of items) if (x.errors?.length && !x.error) { x.error = `the parameters do not fit the model form: ${x.errors.join('; ')}`; x.error_code = 'BAD_PARAMS'; }
  // price: one claude call per 10 jobs
  const priced = ok.filter((x) => !x.error);
  let balance = null;
  for (let i = 0; i < priced.length; i += 10) {
    const chunk = priced.slice(i, i + 10);
    const q = await client.quote(chunk.map((x) => ({ model: x.model, mode: x.mode, params: x.params })));
    chunk.forEach((x, k) => { if (q[k].error) { x.error = `price quote failed: ${q[k].error}`; x.error_code = q[k].code ?? 'QUOTE_FAILED'; } else { x.credits = q[k].credits; x.quote_config = q[k].config; x.affordable = q[k].affordable; balance = q[k].balance ?? balance; } });
  }
  const good = items.filter((x) => !x.error);
  if (!good.length) throw badRequest(`nothing can be generated: ${items.map((x) => x.error).filter(Boolean).slice(0, 5).join('; ')}`, { errors: items.map((x) => ({ spec: x.spec, error: x.error, error_code: x.error_code })) });
  const total = good.reduce((n, x) => n + x.credits, 0);
  const cap = capStatus(project, total);
  const created = now(), expires = new Date(Date.now() + cfg.estimate_ttl_minutes * 60000).toISOString();
  const id = `est_${hashObject({ items: good.map((x) => [x.model, x.mode, x.params, x.prompt, x.refs.map((r) => r.hash), x.count, x.credits]), total, expires, created }).slice(0, 16)}`;
  const jobIds = [];
  project.db.tx(() => {
    for (const x of good) {
      const jid = project.nextId('genjob');
      jobIds.push(jid); x.job_id = jid;
      project.db.run(`INSERT INTO generation_jobs(id,kind,shot_id,asset_id,prompt_id,prompt_version,prompt_kind,profile_id,provider,model,mode,params,prompt_text,refs,plan,openart_project_id,folder_id,estimate_id,batch_id,status,credits_est,notes,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, jid, x.kind, x.target.type === 'shot' ? x.target.id : null, x.target.type === 'asset' ? x.target.id : null, x.prompt.id, x.prompt.version, x.prompt_kind, x.profile, 'openart', x.model, x.mode,
      j(x.params), x.prompt.text, j(x.refs), j({ ...x.plan, warnings: x.warnings, count: x.count, negative: x.prompt.negative, prompt_hash: x.prompt.hash }), x.openart_project_id, x.folder_id, id, batchId, 'estimated', x.credits, j(x.warnings.map((w) => ({ at: created, note: w }))), created, created);
    }
    project.db.run(`INSERT INTO generation_estimates(id,kind,job_ids,items,credits_total,balance,cap,status,created_at,expires_at) VALUES (?,?,?,?,?,?,?,'open',?,?)`, id, kindLabel, j(jobIds), j(good.map((x) => ({ job_id: x.job_id, credits: x.credits, model: x.model, mode: x.mode }))), total, balance, j(cap), created, expires);
  });
  const view = estimateView(project, id, items);
  project.emit('job.estimated', { source: 'generation', estimate: view });
  return view;
}
export function estimateView(project, id, itemsOverride) {
  const e = project.db.get('SELECT * FROM generation_estimates WHERE id=?', id);
  if (!e) throw notFound(`Estimate ${id}`);
  const expired = Date.parse(e.expires_at) < Date.now();
  const status = e.status === 'open' && expired ? 'expired' : e.status;
  const jobs = unj(e.job_ids, []).map((jid) => jobView(project, project.db.get('SELECT * FROM generation_jobs WHERE id=?', jid)));
  const items = itemsOverride ? itemsOverride.map((x) => (x.error ? { error: x.error, error_code: x.error_code, spec: x.spec } : { job_id: x.job_id, shot_id: x.target.type === 'shot' ? x.target.id : null, asset_id: x.target.type === 'asset' ? x.target.id : null, prompt_kind: x.prompt_kind, profile: x.profile, model: x.model, mode: x.mode, credits: x.credits, count: x.count, affordable: x.affordable, params: x.params, prompt: x.prompt, refs: x.refs, plan: x.plan, warnings: x.warnings, quote_config: x.quote_config }))
    : jobs.map((jv) => ({ job_id: jv.id, shot_id: jv.shot_id, asset_id: jv.asset_id, prompt_kind: jv.prompt_kind, profile: jv.profile_id, model: jv.model, mode: jv.mode, credits: jv.credits_est, params: jv.params, refs: jv.refs, plan: jv.plan, warnings: jv.plan?.warnings ?? [] }));
  const cap = unj(e.cap, null);
  return { estimate_id: e.id, status, kind: e.kind, credits_total: e.credits_total, jobs: jobs.length, balance: e.balance, affordable: e.balance == null ? null : e.balance >= e.credits_total, cap, within_cap: cap ? !cap.would_exceed : true,
    created_at: e.created_at, expires_at: e.expires_at, expires_in_seconds: Math.max(0, Math.round((Date.parse(e.expires_at) - Date.now()) / 1000)), items,
    errors: items.filter((x) => x.error).length, confirm: { endpoint: `POST /api/projects/${project.slug}/generate/submit`, body: { confirm_estimate_id: e.id }, note: 'prices are quoted now and re-checked at submit; nothing is spent until you confirm' } };
}

// ---------------------------------------------------------------- confirm (the gate)
function gateError(code, status, message, details) { return new StudioError(message, { code, status, details }); }
/** validate a confirmation and move the estimate's jobs to `confirmed`. Throws 409 ESTIMATE_REQUIRED|ESTIMATE_UNKNOWN|ESTIMATE_EXPIRED|ESTIMATE_USED|ESTIMATE_STALE|PRICE_CHANGED, 402 INSUFFICIENT_CREDITS|CREDIT_CAP */
export async function confirmEstimate(project, confirmId, { signal, client = clientFor(project, { signal }), expectJobIds } = {}) {
  if (!confirmId || typeof confirmId !== 'string') throw gateError('ESTIMATE_REQUIRED', 409, 'confirm_estimate_id is required: call POST /generate/estimate first, show the credits to the user and submit with the returned estimate_id');
  const e = project.db.get('SELECT * FROM generation_estimates WHERE id=?', confirmId);
  if (!e) throw gateError('ESTIMATE_UNKNOWN', 409, `estimate ${confirmId} does not exist (it must be an estimate_id returned by this project)`);
  if (e.status === 'used') throw gateError('ESTIMATE_USED', 409, `estimate ${confirmId} was already confirmed; to continue its jobs use resume`);
  if (e.status === 'stale') throw gateError('ESTIMATE_STALE', 409, `estimate ${confirmId} is stale (prices or prompts changed); estimate again`);
  if (Date.parse(e.expires_at) < Date.now()) { project.db.run(`UPDATE generation_estimates SET status='expired' WHERE id=?`, confirmId); throw gateError('ESTIMATE_EXPIRED', 409, `estimate ${confirmId} expired at ${e.expires_at}; prices may have changed, estimate again`); }
  const ids = unj(e.job_ids, []);
  if (expectJobIds && hashObject([...expectJobIds].sort()) !== hashObject([...ids].sort())) throw gateError('ESTIMATE_MISMATCH', 409, 'the confirmed estimate is not the estimate of these jobs');
  const jobs = ids.map((id) => jobRow(project, id));
  const stale = (why, details) => { project.db.run(`UPDATE generation_estimates SET status='stale' WHERE id=?`, confirmId); return gateError(why === 'price' ? 'PRICE_CHANGED' : 'ESTIMATE_STALE', 409, why === 'price' ? 'prices changed since the estimate; estimate again' : 'a prompt changed since the estimate; estimate again', details); };
  for (const r of jobs) {
    if (r.status !== 'estimated') throw gateError('ESTIMATE_STALE', 409, `job ${r.id} is ${r.status}, not estimated`);
    if (r.prompt_id) {
      const pr = project.db.get('SELECT text FROM prompts WHERE id=? AND version=?', r.prompt_id, r.prompt_version);
      const planned = unj(r.plan, {});
      // the job text is the (possibly fitted) prompt text of that version: a different stored version text means the prompt row changed under us
      if (!pr) throw stale('prompt', { job: r.id });
      void planned;
    }
  }
  const quotes = [];
  for (let i = 0; i < jobs.length; i += 10) quotes.push(...await client.quote(jobs.slice(i, i + 10).map((r) => ({ model: r.model, mode: r.mode, params: unj(r.params) }))));
  const changed = jobs.map((r, i) => ({ job: r.id, was: r.credits_est, now: quotes[i].credits, error: quotes[i].error })).filter((c) => c.error || c.now !== c.was);
  if (changed.length) throw stale('price', { changed });
  const total = jobs.reduce((n, r) => n + r.credits_est, 0);
  const acct = await client.account();
  if (acct.credits != null && acct.credits < total) throw gateError('INSUFFICIENT_CREDITS', 402, `the estimate needs ${total} credits and the OpenArt balance is ${acct.credits}`, { needed: total, balance: acct.credits });
  const cap = capStatus(project, total);
  if (cap.would_exceed) throw gateError('CREDIT_CAP', 402, `confirming ${total} credits would exceed the credit cap (remaining ${cap.remaining}); raise generation.max_credits or reduce the selection`, { cap });
  project.db.tx(() => {
    project.db.run(`UPDATE generation_estimates SET status='used', used_at=? WHERE id=?`, now(), confirmId);
    for (const r of jobs) project.db.run(`UPDATE generation_jobs SET status='confirmed', updated_at=? WHERE id=?`, now(), r.id);
  });
  ledger(project, { kind: 'note', credits: total, balance_before: acct.credits, note: `estimate ${confirmId} confirmed (${jobs.length} job(s))` });
  for (const r of jobs) project.emit('job.confirmed', { source: 'generation', job: getJob(project, r.id) });
  audit(project, { op: 'generate.confirm', entity_type: 'estimate', entity_id: confirmId, data: { credits: total, jobs: ids.length } });
  return { estimate_id: confirmId, credits_total: total, balance: acct.credits, cap, job_ids: ids };
}

// ---------------------------------------------------------------- execution
const REFUSAL_BLOCK = { OPENART_PARALLEL_LIMIT: 'parallel_limit', OPENART_INSUFFICIENT_CREDITS: 'insufficient_credits', OPENART_RATE_LIMITED: 'rate_limited', OPENART_SPEND_CAP: 'spend_cap', PROVIDER_RATE_LIMITED: 'claude_rate_limited' };
const BLOCK_MESSAGE = { parallel_limit: "OpenArt refused: the plan's parallel generation limit is reached; the job waits and is retried when a slot frees up",
  insufficient_credits: 'OpenArt refused: not enough credits; add credits and resume', rate_limited: 'OpenArt rate-limited the request; the job is retried later', credit_cap: 'the credit cap would be exceeded; raise generation.max_credits (or the global cap) and resume',
  price_changed: 'the price changed since the confirmed estimate; estimate again', spend_cap: "OpenArt reported a spend cap; check the account's limits", claude_rate_limited: 'the Claude usage limit was reached (the shim runs on your Claude plan); wait for it to reset and resume' };

/** jobs interrupted between "submit started" and "creation id known" (app crash, kill) are unknown: they may have been charged */
export function recoverInterrupted(project) {
  const rows = project.db.all(`SELECT id FROM generation_jobs WHERE status='confirmed' AND submit_started_at IS NOT NULL AND creation_id IS NULL AND blocked IS NULL`);
  for (const r of rows) { setJob(project, r.id, { status: 'unknown', error_code: 'INTERRUPTED', error: 'the app stopped while this job was being submitted: it may have been submitted and charged; it will be reconciled against the OpenArt creation list, never resubmitted blindly' }, 'job.unknown'); }
  return rows.map((r) => r.id);
}

function driftOf(row, cre, { project, found } = {}) {
  const sent = unj(row.params, {});
  const d = {};
  if (cre?.prompt != null && cre.prompt !== sent.prompt) d.prompt = { sent: sent.prompt, recorded: cre.prompt };
  if (cre?.aspect != null && sent.aspectRatio && cre.aspect !== sent.aspectRatio) d.aspect = { sent: sent.aspectRatio, recorded: cre.aspect };
  if (cre?.resolution != null && sent.resolution && cre.resolution !== sent.resolution) d.resolution = { sent: sent.resolution, recorded: cre.resolution };
  const refs = unj(row.refs, []);
  if (cre && refs.length && cre.input_images.length !== refs.length && cre.input_images.length !== 0) d.references = { sent: refs.length, recorded: cre.input_images.length };
  if (found?.input) {
    for (const [k, v] of Object.entries(sent)) {
      if (['startFrame', 'endFrame', 'visualReferences'].includes(k)) continue;   // OpenArt adds metadata to reference objects
      if (JSON.stringify(found.input[k]) !== JSON.stringify(v)) (d.params ??= {})[k] = { sent: v, recorded: found.input[k] ?? null };
    }
  }
  void project;
  return Object.keys(d).length ? d : null;
}

async function finalizeJob(project, id, cre, { client, signal, found }) {
  const row = jobRow(project, id);
  const cfg = genConfig(project);
  const drift = driftOf(row, cre, { project, found });
  const resources = cre.resources.filter((r) => r.url);
  if (!resources.length) return setJob(project, id, { status: 'failed', error_code: 'NO_OUTPUT', error: 'OpenArt reported the creation completed but returned no downloadable file', finished_at: now() }, 'job.failed');
  const outputs = [], takeIds = [];
  const dir = project.ensureDir('cache', 'openart', 'downloads');
  let failure = null;
  for (let i = 0; i < resources.length; i++) {
    const r = resources[i];
    const ext = r.media === 'video' ? '.mp4' : (/\.(png|jpe?g|webp)(\?|$)/i.exec(r.url)?.[1] ? `.${/\.(png|jpe?g|webp)(\?|$)/i.exec(r.url)[1].toLowerCase().replace('jpeg', 'jpg')}` : '.png');
    const dest = join(dir, `${id}_${i + 1}${ext}`);
    try {
      let dl, attempt = 0;
      for (;;) { try { dl = await downloadTo(r.url, dest, { allowHosts: cfg.download.allow_hosts, maxBytes: cfg.download.max_bytes, timeoutMs: cfg.download.timeout_ms, signal }); break; } catch (e) { if (isAbort(e) || e.code === 'DOWNLOAD_REFUSED' || ++attempt >= 2) throw e; await sleep(500, signal); } }
      const settings = { openart: { model: row.model, mode: row.mode, profile: row.profile_id, params: unj(row.params, {}), creation_id: cre.history_id, resource_id: r.id, openart_project_id: row.openart_project_id, folder_id: row.folder_id, credits_est: row.credits_est, credits_actual: row.credits_actual, credits_approximate: true, estimate_id: row.estimate_id, job_id: id, drift, plan: unj(row.plan, null)?.duration ?? null, refs: unj(row.refs, []).map(({ role, source, asset_id, locked, hash }) => ({ role, source, asset_id, locked, hash })), output_metadata: r.metadata ?? null, variant: resources.length > 1 ? `${i + 1}/${resources.length}` : null } };
      const imp = await importMedia(project, {
        path: dest, shot_id: row.shot_id ?? undefined, asset_id: row.asset_id ?? undefined, generator: 'openart', model: row.model, seed: unj(row.params, {}).seed ?? null, settings, prompt_id: row.prompt_id ?? undefined, prompt_version: row.prompt_version ?? undefined, prompt_text: row.prompt_text, status: 'generated',
        notes: `OpenArt ${row.model} ${row.mode}, job ${id}${drift ? ' (DRIFT: see settings.openart.drift)' : ''}`, as_reference: row.asset_id ? true : undefined, primary: false,
      }, { signal });
      outputs.push({ resource_id: r.id, url: r.url, media_id: imp.media.id, duplicate: imp.duplicate, bytes: dl.bytes });
      if (imp.take) takeIds.push(imp.take.id);
      rmSync(dest, { force: true });
    } catch (e) { if (isAbort(e)) throw e; failure = e; outputs.push({ resource_id: r.id, url: r.url, error: e.message }); }
  }
  if (failure && !takeIds.length && !outputs.some((o) => o.media_id)) return setJob(project, id, { status: 'failed', error_code: failure.code ?? 'DOWNLOAD_FAILED', error: `${failure.message} (the creation ${cre.history_id} exists and may have been charged: retry with POST /generate/jobs/${id}/fetch, nothing is spent)`, outputs, finished_at: now() }, 'job.failed');
  const v = setJob(project, id, { status: 'succeeded', outputs, take_ids: takeIds, drift, finished_at: now(), error: failure ? `some outputs failed: ${failure.message}` : null, error_code: failure ? 'PARTIAL_OUTPUT' : null, resource_ids: resources.map((r) => r.id) }, 'job.succeeded');
  if (drift) project.emit('job.drift', { source: 'generation', job_id: id, drift });
  void client;
  return v;
}

async function measureAndSubmit(project, client, batch, { signal }) {
  const cfg = genConfig(project);
  const results = [];
  const bal0 = (await client.account()).credits;
  await Promise.all(batch.map(async (row) => {
    const out = { id: row.id };
    results.push(out);
    const params = unj(row.params, {});
    setJob(project, row.id, { submit_started_at: now(), attempts: row.attempts + 1, balance_before: bal0, blocked: null, blocked_at: null, error: null, error_code: null });
    try {
      const g = await client.generate({ kind: row.kind, model: row.model, mode: row.mode, params, projectId: row.openart_project_id ?? cfg.project_id, folderId: row.folder_id });
      out.ok = g;
      const drift = g.recorded.prompt != null && g.recorded.prompt !== params.prompt ? { prompt: { sent: params.prompt, recorded: g.recorded.prompt } } : null;
      setJob(project, row.id, { status: 'submitted', creation_id: g.history_id, submitted_at: now(), raw: { submit: { status: g.status, resource_count: g.resource_count, recorded: g.recorded, tool_input_verified: g.tool_input_verified, usage: g.usage, duration_ms: g.duration_ms } }, ...(drift ? { drift } : {}) }, 'job.submitted');
      ledger(project, { job_id: row.id, kind: 'reserve', credits: row.credits_est, balance_before: bal0, note: `submitted ${g.history_id}` });
    } catch (e) {
      if (isAbort(e) && !e.ambiguous) { setJob(project, row.id, { submit_started_at: null }); throw e; }
      out.error = e;
      if (e.ambiguous) {
        setJob(project, row.id, { status: 'unknown', error_code: e.code === 'PROVIDER_TIMEOUT' ? 'OPENART_AMBIGUOUS' : e.code, error: `submit outcome unknown (${e.message}); the job may have been charged. It is reconciled against the OpenArt creation list and is never resubmitted automatically.` }, 'job.unknown');
        ledger(project, { job_id: row.id, kind: 'reserve', credits: row.credits_est, balance_before: bal0, note: 'ambiguous submit: counted as possibly charged until reconciled' });
      } else if (REFUSAL_BLOCK[e.code]) {
        setJob(project, row.id, { blocked: REFUSAL_BLOCK[e.code], blocked_at: now(), submit_started_at: null, error: e.message, error_code: e.code }, 'job.blocked');
      } else if (e.code === 'PROVIDER_AUTH' || e.code === 'PROVIDER_NOT_INSTALLED' || e.code === 'OPENART_UNAVAILABLE') {
        setJob(project, row.id, { submit_started_at: null, error: e.message, error_code: e.code });
        out.fatal = true;
      } else if (e.code === 'OPENART_SHIM_FAILED') {
        setJob(project, row.id, { status: 'failed', error: e.message, error_code: e.code, finished_at: now(), submit_started_at: null }, 'job.failed');
      } else setJob(project, row.id, { status: 'failed', error: e.message, error_code: e.code ?? 'OPENART_ERROR', finished_at: now(), submit_started_at: null }, 'job.failed');
    }
  }));
  const submitted = results.filter((r) => r.ok);
  let bal1 = null;
  if (submitted.length) {
    try { bal1 = (await client.account()).credits; } catch { /* measured later */ }
    if (bal0 != null && bal1 != null) {
      const delta = bal0 - bal1;
      const est = submitted.reduce((n, r) => n + jobRow(project, r.id).credits_est, 0);
      for (const r of submitted) {
        const row = jobRow(project, r.id);
        const share = est ? Math.round((delta * row.credits_est) / est) : 0;
        setJob(project, r.id, { credits_actual: share, credits_approximate: batch.length > 1 || delta !== est ? 1 : 0, balance_after: bal1 });
        ledger(project, { job_id: r.id, kind: 'charge', credits: share, balance_before: bal0, balance_after: bal1, approximate: batch.length > 1 || delta !== est, note: delta === est ? 'balance delta equals the estimate' : `balance delta ${delta} vs estimate ${est}` });
      }
      if (delta !== est) for (const r of submitted) addNote(project, r.id, `charged credits differ from the estimate (delta ${delta}, estimated ${est}); approximate per-job share recorded`);
    }
    emitCredits(project, bal1);
  }
  return results;
}

/**
 * Run confirmed jobs to completion: submit (respecting concurrency, plan parallel limit, cap), poll in batches, download, import takes.
 * Returns { submitted, succeeded, failed, unknown, blocked: [{job, reason}], stopped: null|reason, remaining }. Stops (resumable) when blocked and nothing is running.
 */
export async function runGeneration(project, { jobIds, signal, progress = () => {}, client = clientFor(project, { signal }), sleepFn = sleep } = {}) {
  const cfg = genConfig(project);
  recoverInterrupted(project);
  const mine = (r) => !jobIds || jobIds.includes(r.id);
  // an explicit run/resume re-tries jobs that waited for the user (cap raised, credits added); the checks below run again. price_changed stays: it needs a new estimate.
  for (const r of project.db.all(`SELECT id FROM generation_jobs WHERE status='confirmed' AND blocked IN ('credit_cap','insufficient_credits','spend_cap')`).filter(mine)) setJob(project, r.id, { blocked: null, blocked_at: null });
  const sum = { submitted: 0, succeeded: 0, failed: 0, unknown: 0, blocked: [], stopped: null, remaining: 0 };
  let lastPoll = 0, capHit = false, pollErrors = 0;
  for (;;) {
    signal?.throwIfAborted?.();
    const rows = project.db.all(`SELECT * FROM generation_jobs WHERE status IN ('confirmed','submitted','running') ORDER BY created_at, id`).filter(mine);
    const active = rows.filter((r) => ACTIVE.includes(r.status));
    let waiting = rows.filter((r) => r.status === 'confirmed');
    const retryAfter = cfg.block_retry_seconds * 1000;
    const ready = waiting.filter((r) => !r.blocked || (r.blocked !== 'credit_cap' && r.blocked !== 'price_changed' && r.blocked !== 'insufficient_credits' && Date.now() - Date.parse(r.blocked_at) >= retryAfter));
    progress(rows.length ? 1 - rows.length / Math.max(1, rows.length + sum.succeeded + sum.failed) : 1, `${active.length} running, ${waiting.length} waiting, ${sum.succeeded} done`);
    // ---- 1. submit
    if (ready.length && !capHit) {
      let free = cfg.concurrency - active.length;
      let provider = null;
      try { provider = await client.plan(); } catch (e) { if (isAbort(e)) throw e; }
      if (provider?.parallel) { const lim = (k) => provider.parallel[k === 'video' ? 'videoLimit' : 'imageLimit']; const run = (k) => provider.parallel[k === 'video' ? 'videoRunning' : 'imageRunning']; free = Math.min(free, ...['video', 'image'].filter((k) => ready.some((r) => r.kind === k)).map((k) => lim(k) - run(k))); }
      const pick = [];
      for (const r of ready) { if (pick.length >= free) break; pick.push(r); }
      if (pick.length) {
        // cap check per job (in order), then ONE call re-quoting the picked jobs (price + balance gate)
        const allowed = [];
        let planned = 0;
        for (const r of pick) {
          const cs = capStatus(project, planned + r.credits_est);
          if (cs.would_exceed) { capHit = true; setJob(project, r.id, { blocked: 'credit_cap', blocked_at: now(), error: BLOCK_MESSAGE.credit_cap, error_code: 'CREDIT_CAP' }, 'job.blocked'); }
          else { allowed.push(r); planned += r.credits_est; }
        }
        if (capHit) { project.emit('cap.hit', { source: 'generation', cap: capStatus(project), blocked_jobs: waiting.filter((r) => !allowed.includes(r)).map((r) => r.id) }); for (const r of waiting) if (!allowed.includes(r) && !r.blocked) setJob(project, r.id, { blocked: 'credit_cap', blocked_at: now(), error: BLOCK_MESSAGE.credit_cap, error_code: 'CREDIT_CAP' }, 'job.blocked'); }
        if (allowed.length) {
          const quotes = await client.quote(allowed.map((r) => ({ model: r.model, mode: r.mode, params: unj(r.params) })));
          const go = [];
          allowed.forEach((r, i) => { if (quotes[i].error || quotes[i].credits !== r.credits_est) setJob(project, r.id, { blocked: 'price_changed', blocked_at: now(), error: `${BLOCK_MESSAGE.price_changed} (estimated ${r.credits_est}, now ${quotes[i].credits ?? 'unavailable'})`, error_code: 'PRICE_CHANGED' }, 'job.blocked'); else go.push(r); });
          if (go.length) {
            const res = await measureAndSubmit(project, client, go, { signal });
            sum.submitted += res.filter((r) => r.ok).length;
            const fatal = res.find((r) => r.fatal); if (fatal) throw fatal.error;
            const refused = res.find((r) => r.error && REFUSAL_BLOCK[r.error.code]);
            if (refused) sum.stopped = REFUSAL_BLOCK[refused.error.code];
          }
        }
      }
    }
    // ---- 2. poll
    const act = project.db.all(`SELECT * FROM generation_jobs WHERE status IN ('submitted','running') ORDER BY created_at, id`).filter(mine);
    if (act.length) {
      const wait = Math.max(0, lastPoll + cfg.poll_seconds * 1000 - Date.now());
      if (wait) await sleepFn(wait, signal);
      lastPoll = Date.now();
      let cres;
      try { cres = await client.creations(act.map((r) => r.creation_id)); pollErrors = 0; } catch (e) { if (isAbort(e)) throw e; if (++pollErrors >= 5) throw e; continue; }
      const completed = [];
      for (let i = 0; i < act.length; i++) {
        const r = act[i], c = cres[i];
        if (c.status === 'ERROR') { addNote(project, r.id, `status check failed: ${c.error}`); continue; }
        if (c.status === 'COMPLETED') completed.push([r, c]);
        else if (c.status === 'FAILED' || c.status === 'CANCELLED') { setJob(project, r.id, { status: c.status === 'FAILED' ? 'failed' : 'cancelled', error: c.error ?? `OpenArt reported ${c.status}`, error_code: `OPENART_${c.status}`, finished_at: now() }, c.status === 'FAILED' ? 'job.failed' : 'job.cancelled'); sum.failed++; }
        else {
          const st = c.status === 'RUNNING' ? 'running' : 'submitted';
          if (r.status !== st) setJob(project, r.id, { status: st }, 'job.progress'); else project.emit('job.progress', { source: 'generation', job: getJob(project, r.id) });
          if (Date.now() - Date.parse(r.submitted_at) > cfg.poll_timeout_minutes * 60000) { setJob(project, r.id, { status: 'unknown', error_code: 'POLL_TIMEOUT', error: `still ${c.status} after ${cfg.poll_timeout_minutes} minutes; check with POST /generate/reconcile later` }, 'job.unknown'); sum.unknown++; }
        }
      }
      if (completed.length) {
        let found = null;
        if (cfg.verify) { try { found = await client.find({ projectId: completed[0][0].openart_project_id ?? cfg.project_id, startDateAt: new Date(Math.min(...completed.map(([r]) => Date.parse(r.submitted_at))) - 120000).toISOString(), limit: 50 }); } catch (e) { if (isAbort(e)) throw e; found = null; } }
        for (const [r, c] of completed) {
          const f = found?.find((x) => x.history_id === c.history_id) ?? null;
          const v = await finalizeJob(project, r.id, c, { client, signal, found: f });
          if (v.status === 'succeeded') sum.succeeded++; else sum.failed++;
        }
        try { emitCredits(project, null); } catch { /* */ }
      }
      continue;
    }
    // ---- 3. nothing active
    waiting = project.db.all(`SELECT * FROM generation_jobs WHERE status='confirmed'`).filter(mine);
    if (!waiting.length) break;
    const blocked = waiting.filter((r) => r.blocked);
    const softBlocked = blocked.filter((r) => ['parallel_limit', 'rate_limited', 'claude_rate_limited'].includes(r.blocked));
    if (capHit || blocked.length === waiting.length && softBlocked.length < blocked.length) break;
    if (waiting.every((r) => r.blocked) && !softBlocked.length) break;
    if (softBlocked.length && sum.stopped && !act.length) { // nothing running and the provider keeps refusing: wait one retry interval once, then stop (resumable)
      if (sum.retried) break;
      sum.retried = true; await sleepFn(retryAfter, signal);
    } else if (!ready.length) await sleepFn(Math.min(retryAfter, 1000), signal);
  }
  const rest = project.db.all(`SELECT * FROM generation_jobs WHERE status IN ('confirmed','submitted','running','unknown')`).filter(mine);
  sum.remaining = rest.length;
  sum.unknown = rest.filter((r) => r.status === 'unknown').length;
  sum.blocked = rest.filter((r) => r.blocked).map((r) => ({ job_id: r.id, reason: r.blocked, message: BLOCK_MESSAGE[r.blocked] ?? r.error }));
  if (capHit) sum.stopped = 'credit_cap'; else if (!sum.stopped && sum.blocked.length) sum.stopped = sum.blocked[0].reason;
  delete sum.retried;
  return sum;
}

// ---------------------------------------------------------------- reconcile / cancel / fetch / resolve
/** Re-attach `unknown` jobs to their OpenArt creation (matched by model, mode, prompt and recorded input in the project's creation list) or finish them. Never resubmits. */
export async function reconcileJobs(project, { signal, client = clientFor(project, { signal }), graceSeconds = 60 } = {}) {
  recoverInterrupted(project);
  const cfg = genConfig(project);
  const unk = project.db.all(`SELECT * FROM generation_jobs WHERE status='unknown'`);
  const out = { checked: unk.length, adopted: [], completed: [], failed: [], still_unknown: [] };
  if (!unk.length) return out;
  const withCre = unk.filter((r) => r.creation_id), without = unk.filter((r) => !r.creation_id);
  if (withCre.length) {
    const cres = await client.creations(withCre.map((r) => r.creation_id));
    for (let i = 0; i < withCre.length; i++) {
      const r = withCre[i], c = cres[i];
      if (c.status === 'COMPLETED') { await finalizeJob(project, r.id, c, { client, signal }); out.completed.push(r.id); }
      else if (c.status === 'FAILED' || c.status === 'CANCELLED') { setJob(project, r.id, { status: 'failed', error: c.error ?? c.status, error_code: `OPENART_${c.status}`, finished_at: now() }, 'job.failed'); out.failed.push(r.id); }
      else if (c.status === 'ERROR') out.still_unknown.push({ job_id: r.id, why: c.error });
      else { setJob(project, r.id, { status: c.status === 'RUNNING' ? 'running' : 'submitted', error: null, error_code: null }, 'job.progress'); out.adopted.push(r.id); }
    }
  }
  if (without.length) {
    const since = new Date(Math.min(...without.map((r) => Date.parse(r.submit_started_at ?? r.created_at))) - 30000).toISOString();
    const found = await client.find({ projectId: without[0].openart_project_id ?? cfg.project_id, startDateAt: since, limit: 50 });
    const claimed = new Set(project.db.all('SELECT creation_id FROM generation_jobs WHERE creation_id IS NOT NULL').map((r) => r.creation_id));
    for (const r of without) {
      const sent = unj(r.params, {});
      const hit = found.find((f) => !claimed.has(f.history_id) && f.model === r.model && f.mode === r.mode && (f.prompt === sent.prompt || f.input?.prompt === sent.prompt) && (f.created_at == null || f.created_at >= Date.parse(r.submit_started_at ?? r.created_at) - 30000));
      if (hit) { claimed.add(hit.history_id); setJob(project, r.id, { status: 'submitted', creation_id: hit.history_id, submitted_at: r.submit_started_at ?? now(), error: null, error_code: null, balance_before: r.balance_before }, 'job.submitted'); addNote(project, r.id, `reconciled: found creation ${hit.history_id} in the OpenArt project`); out.adopted.push(r.id); }
      else if (Date.now() - Date.parse(r.submit_started_at ?? r.created_at) > graceSeconds * 1000) { setJob(project, r.id, { status: 'failed', error_code: 'NOT_FOUND_AT_PROVIDER', error: 'no matching creation exists in the OpenArt project after the grace period: the submit did not go through (not charged). The job can be re-estimated and submitted again.', finished_at: now() }, 'job.failed'); out.failed.push(r.id); }
      else out.still_unknown.push({ job_id: r.id, why: 'no matching creation yet; checked again later (grace period)' });
    }
  }
  return out;
}
export async function cancelJob(project, id) {
  const r = jobRow(project, id);
  if (TERMINAL.includes(r.status)) throw conflict(`job ${id} is already ${r.status}`);
  if (['estimated', 'draft', 'confirmed'].includes(r.status) && !r.submit_started_at) return setJob(project, id, { status: 'cancelled', blocked: null, finished_at: now(), error: 'cancelled before submission: nothing was spent' }, 'job.cancelled');
  // already at the provider: the OpenArt connector exposes no cancel tool
  addNote(project, id, 'cancel requested: the OpenArt connector has no cancel tool, the creation may still complete and be charged');
  return setJob(project, id, { status: 'unknown', error_code: 'CANCEL_UNSUPPORTED', error: 'cancel is best effort: OpenArt cannot cancel a running generation through the connector; it may still finish (use fetch to import the result) and the credits may be charged' }, 'job.unknown');
}
export function cancelEstimate(project, estimateId) {
  const e = project.db.get('SELECT * FROM generation_estimates WHERE id=?', estimateId);
  if (!e) throw notFound(`Estimate ${estimateId}`);
  let n = 0;
  for (const id of unj(e.job_ids, [])) { const r = jobRow(project, id); if (['estimated', 'confirmed'].includes(r.status) && !r.submit_started_at) { setJob(project, id, { status: 'cancelled', finished_at: now(), error: 'cancelled before submission: nothing was spent' }, 'job.cancelled'); n++; } }
  if (e.status === 'open') project.db.run(`UPDATE generation_estimates SET status='cancelled' WHERE id=?`, estimateId);
  return { estimate_id: estimateId, cancelled_jobs: n };
}
/** (re)fetch a job whose creation is known: status check + download + take import. Spends nothing. */
export async function fetchJob(project, id, { signal, client = clientFor(project, { signal }) } = {}) {
  const r = jobRow(project, id);
  if (!r.creation_id) throw conflict(`job ${id} has no creation id yet (use reconcile)`);
  const [c] = await client.creations([r.creation_id]);
  if (c.status !== 'COMPLETED') return { job: getJob(project, id), creation_status: c.status };
  return { job: await finalizeJob(project, id, c, { client, signal }), creation_status: c.status };
}
/** settle an unknown job by hand: adopt a creation id the user found in OpenArt, or abandon it (marks failed; the credits are not refunded by this) */
export async function resolveJob(project, id, { action, history_id } = {}) {
  const r = jobRow(project, id);
  if (r.status !== 'unknown') throw conflict(`job ${id} is ${r.status}, only unknown jobs can be resolved`);
  if (action === 'adopt') { if (!history_id) throw badRequest('history_id required'); return setJob(project, id, { status: 'submitted', creation_id: history_id, submitted_at: now(), error: null, error_code: null }, 'job.submitted'); }
  if (action === 'abandon') return setJob(project, id, { status: 'failed', error: 'abandoned by the user while its outcome was unknown (credits may have been charged)', error_code: 'ABANDONED', finished_at: now() }, 'job.failed');
  if (action === 'resubmit') { addNote(project, id, 'resubmit requested by the user after checking that the first attempt did not create anything'); const est = project.db.get('SELECT credits_est FROM generation_jobs WHERE id=?', id); void est; return setJob(project, id, { status: 'confirmed', submit_started_at: null, blocked: null, error: null, error_code: null }, 'job.confirmed'); }
  throw badRequest('action must be adopt | abandon | resubmit');
}

/** submit = confirm + run (used by the CLI and by the stage; the REST route confirms synchronously and runs the rest as a job) */
export async function submitEstimate(project, confirmId, { signal, progress, client } = {}) {
  const c = await confirmEstimate(project, confirmId, { signal, client });
  const r = await runGeneration(project, { jobIds: c.job_ids, signal, progress, client });
  return { confirmed: c, run: r, jobs: c.job_ids.map((id) => getJob(project, id)) };
}
export const resumeGeneration = async (project, o = {}) => { await reconcileJobs(project, o); return runGeneration(project, o); };
export { listOpenArtProfiles, hashObject };
void [existsSync, readdirSync, variantsOf, unj, ledgerAppend, createTake, shotData, listReferences, parseProfileId];
