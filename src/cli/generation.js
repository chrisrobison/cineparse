// Phase 4 CLI: generate estimate|submit|image|video|status|list|cancel|resume|reconcile|fetch|resolve|credits, openart status|balance|projects|folders|models|profiles.
// Same services as the REST routes (src/production/generation.js); the confirm gate is identical: submit needs the estimate id.
import * as G from '../production/generation.js';
import { clientFor } from '../production/generation.js';
import * as V from '../production/validation.js';
import { num } from './args.js';

export const GENERATION_COMMANDS = new Set(['generate', 'openart', 'validate']);
const csv = (v) => (v == null ? undefined : String(v).split(',').map((s) => s.trim()).filter(Boolean));
const need = (v, usage) => { if (v === undefined || v === '') throw new Error(`usage: ${usage}`); return v; };
const table = (rows, cols) => {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  console.log(cols.map((c, i) => c.padEnd(w[i])).join('  '));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? '').padEnd(w[i])).join('  '));
};
const defaultsOf = (f) => {
  const d = {};
  if (f['prompt-kind']) d.prompt_kind = f['prompt-kind'];
  if (f.model) d.model = Array.isArray(f.model) ? f.model[0] : f.model;   // --model is a repeatable flag elsewhere (providers)
  if (f.mode) d.mode = f.mode;
  if (f.profile) d.profile = f.profile;
  if (f.count) d.count = num(f.count, 'count');
  if (f.seed !== undefined) d.seed = num(f.seed, 'seed');
  if (f.aspect) d.aspect = f.aspect;
  if (f.duration) d.duration = num(f.duration, 'duration');
  if (f.resolution) d.resolution = f.resolution;
  if (f['start-frame']) d.start_frame = f['start-frame'];
  if (f.prompt) d.prompt_id = f.prompt;
  return d;
};
const printEstimate = (e) => {
  table(e.items.map((x) => (x.error ? { job: '-', target: x.spec?.shot_id ?? x.spec?.asset_id ?? '', model: '', credits: 'ERROR', note: x.error } : { job: x.job_id, target: x.shot_id ?? x.asset_id, model: `${x.model}:${x.mode}`, credits: x.credits, note: (x.warnings ?? []).join(' | ').slice(0, 90) })), ['job', 'target', 'model', 'credits', 'note']);
  console.log(`\nTOTAL ${e.credits_total} credits for ${e.jobs} job(s)` + (e.balance != null ? ` (balance ${e.balance})` : '') + `; expires in ${e.expires_in_seconds}s`);
  for (const w of e.cap?.warnings ?? []) console.log(`warning: ${w}`);
  if (!e.within_cap) console.log(`CAP: this estimate would exceed the credit cap (remaining ${e.cap.remaining}); it cannot be confirmed as is.`);
  console.log(`\nnothing has been spent. To submit:  video-studio generate submit ${e.estimate_id}`);
};
const printRun = (r) => {
  console.log(`submitted ${r.submitted}, succeeded ${r.succeeded}, failed ${r.failed}, unknown ${r.unknown}, remaining ${r.remaining}`);
  if (r.stopped) console.log(`stopped: ${r.stopped}${r.blocked?.[0]?.message ? ` - ${r.blocked[0].message}` : ''}\nresume with: video-studio generate resume`);
};

export async function runGenerationCli(cmd, args, f, { getProject, makeUi, signal }) {
  const json = (o) => console.log(JSON.stringify(o, null, 2));
  const [sub, a, b] = args;
  const p = getProject();
  const withUi = async (fn) => { const ui = makeUi(p); try { return await fn(); } finally { ui.stop(); } };
  const estimateFrom = async (media) => {
    const sel = { shots: f.shot ? [f.shot] : f.shots, range: f.range, scene: f.scene, assets: f.asset ? [f.asset] : csv(f.assets), defaults: defaultsOf(f) };
    if (media) sel.defaults.prompt_kind ??= media === 'image' ? ((sel.shots || sel.range || sel.scene) ? 'shot_keyframe' : 'character_reference_image') : (f['no-start-frame'] ? 'text_to_video' : 'image_to_video');
    const specs = G.specsFromRequest(p, sel);
    if (!specs.length) throw new Error('nothing selected: use --shot id | --shots a-b | --range a-b | --scene id | --asset id');
    return G.estimateJobs(p, specs, { signal });
  };
  if (cmd === 'validate') {
    const o = { force: f.force === true, ai: f['no-ai'] ? false : 'auto', signal };
    const show = (v) => {
      console.log(`${v.take_id ?? ''} ${v.status.toUpperCase()}${v.effective_status !== v.status ? ` (${v.effective_status})` : ''} score ${v.score ?? '-'}${v.cached ? ' (cached)' : ''}`);
      table(v.checks.map((c) => ({ check: c.id, kind: c.kind, status: c.status, score: c.score ?? '', message: c.message.slice(0, 90) })), ['check', 'kind', 'status', 'score', 'message']);
    };
    switch (sub) {
      case 'take': { const v = await V.validateTake(p, need(a, 'validate take <take_id> [--force --no-ai]'), o); if (f.json) json(v); else show(v); return 0; }
      case 'shot': { const r = await V.validateShot(p, need(a, 'validate shot <shot_id>'), o); if (f.json) json(r); else { console.log(`shot ${r.shot_id}: ${r.summary.status} (${r.summary.takes} take(s))`); for (const v of r.takes) show(v); } return 0; }
      case 'scene': { const r = await V.validateScene(p, need(a, 'validate scene <scene_id>'), o); if (f.json) json(r); else { console.log(`scene ${r.scene_id}: ${r.summary.status}`); table(r.shots.map((s) => ({ shot: s.shot_id, status: s.summary.status, takes: s.summary.takes })), ['shot', 'status', 'takes']); for (const c of r.cross.checks) console.log(`  [${c.status}] ${c.message}`); } return 0; }
      case 'override': { json(V.overrideValidation(p, need(a, 'validate override <take_id> accept|reject|clear [--note t]'), { override: b === 'clear' ? null : b, note: f.note })); return 0; }
      case 'estimate': { json(V.estimateValidation(p, args.slice(1))); return 0; }
      case 'list': { const l = V.listValidations(p, { status: f.status }); if (f.json) json(l); else table(l.map((v) => ({ take: v.take_id, shot: v.shot_id, status: v.effective_status, score: v.score ?? '' })), ['take', 'shot', 'status', 'score']); return 0; }
      default: throw new Error('usage: validate take <id>|shot <id>|scene <id>|override <take> accept|reject|clear|estimate <take...>|list [--status s]   [--force --no-ai --json]');
    }
  }
  if (cmd === 'openart') {
    const c = () => clientFor(p, { signal });
    switch (sub) {
      case 'status': case undefined: { const o = { settings: { ...p.config('generation'), claude_command: undefined }, credits: G.capStatus(p), catalog: G.catalogView(p).fetched_at }; if (f.live) { o.account = await c().account(); o.plan = await c().plan(); } json(o); return 0; }
      case 'balance': { const [acc, plan] = [await c().account(), await c().plan()]; if (f.json) json({ balance: acc.credits, plan: acc.plan, parallel: plan?.parallel }); else console.log(`balance ${acc.credits} credits, plan ${acc.plan ?? '?'}${plan?.parallel ? `, parallel limits video ${plan.parallel.videoLimit} / image ${plan.parallel.imageLimit}` : ''}`); return 0; }
      case 'projects': { const l = await c().projects(); if (f.json) json(l); else table(l.map((x) => ({ id: x.id, name: x.name, default: x.is_default ? 'yes' : '', selected: x.id === p.config('generation').project_id ? '*' : '' })), ['id', 'name', 'default', 'selected']); return 0; }
      case 'folders': { const l = await c().folders(f.project ?? p.config('generation').project_id); if (f.json) json(l); else table(l.map((x) => ({ id: x.id, name: x.name })), ['id', 'name']); return 0; }
      case 'models': {
        if (f.refresh) await withUi(() => G.refreshCatalog(p, { forms: 'none', signal }));
        const v = G.catalogView(p); const q = (f.q ?? '').toLowerCase();
        const rows = v.models.filter((m) => !q || `${m.id} ${m.name ?? ''}`.toLowerCase().includes(q)).flatMap((m) => m.modes.map((x) => ({ model: m.id, mode: x.mode, media: x.media, credits: x.credits ?? '' })));
        if (f.json) json({ ...v, models: v.models }); else { if (!v.models.length) console.log('catalog not fetched: video-studio openart models --refresh'); else table(rows, ['model', 'mode', 'media', 'credits']); }
        return 0;
      }
      case 'profiles': {
        if (a === 'refresh') { const r = await withUi(() => G.refreshCatalog(p, { forms: f.all ? 'all' : 'defaults', models: csv(f.models), signal })); if (f.json) json(r); else console.log(`catalog: ${r.models} models, ${r.modes} modes; ${r.profiles.length} profile(s) built${r.errors.length ? `; ${r.errors.length} error(s)` : ''}`); return 0; }
        const l = G.listOpenArtProfiles(p); if (f.json) json(l); else table(l.map((x) => ({ id: x.id, media: x.media, aspects: (x.aspects ?? []).join(','), durations: JSON.stringify(x.durations ?? ''), max_chars: x.max_prompt_chars })), ['id', 'media', 'aspects', 'durations', 'max_chars']); return 0;
      }
      default: throw new Error('usage: openart status [--live]|balance|projects|folders [--project id]|models [--q text --refresh]|profiles [list|refresh [--all --models a,b]]');
    }
  }
  switch (sub) {
    case 'estimate': { const e = await withUi(() => estimateFrom(null)); if (f.json) json(e); else printEstimate(e); return 0; }
    case 'image': case 'video': {
      if (f.confirm) { const r = await withUi(() => G.submitEstimate(p, f.confirm, { signal })); if (f.json) json(r); else printRun(r.run); return 0; }
      const e = await withUi(() => estimateFrom(sub)); if (f.json) json(e); else printEstimate(e); return 0;
    }
    case 'submit': {
      const id = a ?? f.confirm;
      if (!id) throw new Error('usage: generate submit <estimate_id>   (run `generate estimate ...` first; the id is the confirmation)');
      const r = await withUi(() => G.submitEstimate(p, id, { signal }));
      if (f.json) json(r); else { printRun(r.run); table(r.jobs.map((j) => ({ job: j.id, status: j.blocked ? `${j.status}/${j.blocked}` : j.status, target: j.shot_id ?? j.asset_id, takes: j.take_ids.join(','), credits: j.credits_actual ?? j.credits_est })), ['job', 'status', 'target', 'takes', 'credits']); }
      return 0;
    }
    case 'resume': { const r = await withUi(() => G.resumeGeneration(p, { signal })); if (f.json) json(r); else printRun(r); return 0; }
    case 'reconcile': { const r = await G.reconcileJobs(p, { signal }); json(r); return 0; }
    case 'status': {
      if (a) { json(G.getJob(p, a)); return 0; }
      const l = G.listJobs(p, { limit: 20 }); if (f.json) json(l); else { console.log(`jobs: ${Object.entries(l.counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}; credits committed ${l.credits.committed}${l.credits.project_cap ? ` of ${l.credits.project_cap}` : ''}`); }
      return 0;
    }
    case 'list': case 'jobs': {
      const l = G.listJobs(p, { status: f.status, shot_id: f.shot, asset_id: f.asset, estimate_id: f.estimate, kind: f.kind });
      if (f.json) json(l); else table(l.jobs.map((j) => ({ job: j.id, status: j.blocked ? `${j.status}/${j.blocked}` : j.status, target: j.shot_id ?? j.asset_id ?? '', model: `${j.model}:${j.mode}`, credits: j.credits_actual ?? j.credits_est ?? '', drift: j.drift ? 'DRIFT' : '', creation: j.creation_id ?? '' })), ['job', 'status', 'target', 'model', 'credits', 'drift', 'creation']);
      return 0;
    }
    case 'cancel': { if (a?.startsWith('est_')) json(G.cancelEstimate(p, a)); else json({ job: await G.cancelJob(p, need(a, 'generate cancel <job|estimate>')) }); return 0; }
    case 'fetch': { json(await withUi(() => G.fetchJob(p, need(a, 'generate fetch <job>'), { signal }))); return 0; }
    case 'resolve': { json({ job: await G.resolveJob(p, need(a, 'generate resolve <job> --action adopt|abandon|resubmit [--history id]'), { action: f.action ?? b, history_id: f.history }) }); return 0; }
    case 'credits': { const v = G.creditsView(p); if (f.json) json(v); else { const c = v.cap; console.log(`committed ${c.committed}${c.project_cap != null ? ` / project cap ${c.project_cap}` : ''}${c.global_cap != null ? ` / global cap ${c.global_cap} (used ${c.global_committed})` : ''}`); table(v.by_status, ['status', 'jobs', 'credits']); } return 0; }
    default: throw new Error('usage: generate estimate|image|video|submit <estimate_id>|status [job]|list|cancel <job|est>|resume|reconcile|fetch <job>|resolve <job>|credits');
  }
}
