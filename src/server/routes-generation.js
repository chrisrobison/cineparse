// Phase 4 REST routes: OpenArt generation, credits, jobs. Documented in docs/API.md ("Generation (Phase 4)").
import * as G from '../production/generation.js';
import { badRequest } from '../util/errors.js';
import { genConfig, clientFor, openartRecord } from '../production/generation.js';

export function addGenerationRoutes({ add, proj, idle, startJob }) {
  const P = '/api/projects/:p';
  const b = (ctx) => ctx.body ?? {};
  const bool = (v) => v === true || v === 'true' || v === '1';

  // ---------------------------------------------------------------- OpenArt account, catalog, profiles
  add('GET', `${P}/openart/status`, async (ctx) => {
    const p = proj(ctx); const cfg = genConfig(p); const rec = openartRecord();
    const out = { provider: { configured: !!rec, id: rec?.id ?? null, claude_model: rec?.claude_model ?? cfg.claude_model, command: rec?.command ?? cfg.claude_command ?? 'claude' }, settings: { project_id: cfg.project_id, folder_id: cfg.folder_id, models: cfg.models, max_credits: cfg.max_credits, concurrency: cfg.concurrency },
      credits: G.capStatus(p), catalog: { fetched_at: G.catalogView(p).fetched_at, stale: G.catalogView(p).stale }, note: 'the app never reads Claude or OpenArt credentials; the claude CLI holds the connector login' };
    if (bool(ctx.query.live)) { const c = clientFor(p, { signal: ctx.signal }); out.account = await c.account(); out.plan = await c.plan(); }
    return { body: out };
  });
  add('GET', `${P}/openart/balance`, async (ctx) => { const p = proj(ctx); const c = clientFor(p, { signal: ctx.signal }); const [account, plan] = [await c.account(), await c.plan()]; return { body: { balance: account.credits, plan: account.plan ?? plan?.plan ?? null, parallel: plan?.parallel ?? null, credits: G.capStatus(p), note: 'balance is read from OpenArt now (one claude call)' } }; });
  add('GET', `${P}/openart/projects`, async (ctx) => { const p = proj(ctx); const projects = await clientFor(p, { signal: ctx.signal }).projects(); return { body: { projects, selected: genConfig(p).project_id } }; });
  add('GET', `${P}/openart/folders`, async (ctx) => { const p = proj(ctx); const pid = ctx.query.project_id ?? genConfig(p).project_id; if (!pid) throw badRequest('project_id required'); const folders = await clientFor(p, { signal: ctx.signal }).folders(pid); return { body: { project_id: pid, folders, selected: genConfig(p).folder_id } }; });
  add('GET', `${P}/openart/models`, async (ctx) => {
    const p = proj(ctx);
    if (bool(ctx.query.refresh)) await G.refreshCatalog(p, { forms: 'none', signal: ctx.signal });
    const v = G.catalogView(p);
    const q = (ctx.query.q ?? '').toLowerCase(), media = ctx.query.media;
    const models = v.models.filter((m) => (!q || `${m.id} ${m.name ?? ''}`.toLowerCase().includes(q)) && (!media || m.modes.some((x) => x.media === media)));
    return { body: { ...v, models, defaults: genConfig(p).models } };
  });
  add('GET', `${P}/openart/profiles`, async (ctx) => { const p = proj(ctx); return { body: { profiles: G.listOpenArtProfiles(p) } }; });
  add('POST', `${P}/openart/profiles/refresh`, async (ctx) => {
    const p = proj(ctx); const o = b(ctx);
    const forms = o.forms ?? 'defaults';
    if (!['defaults', 'all', 'none'].includes(forms)) throw badRequest('forms must be defaults|all|none');
    if (forms === 'all') { idle(p); return startJob(p, 'openart_refresh', ({ signal }) => G.refreshCatalog(p, { forms, models: o.models ?? [], signal })); }
    return { body: await G.refreshCatalog(p, { forms, models: o.models ?? [], signal: ctx.signal }) };
  });

  // ---------------------------------------------------------------- estimate / submit (the cost gate)
  add('POST', `${P}/generate/estimate`, async (ctx) => {
    const p = proj(ctx); const o = b(ctx);
    return { body: { estimate: await G.estimateJobs(p, G.specsFromRequest(p, o), { signal: ctx.signal }) } };
  });
  add('GET', `${P}/generate/estimates/:id`, async (ctx) => ({ body: { estimate: G.estimateView(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/generate/estimates/:id/cancel`, async (ctx) => ({ body: G.cancelEstimate(proj(ctx), ctx.params.id) }));
  add('POST', `${P}/generate/submit`, async (ctx) => {
    const p = proj(ctx); idle(p);
    const confirmed = await G.confirmEstimate(p, b(ctx).confirm_estimate_id, { signal: ctx.signal });
    const r = startJob(p, 'generate', ({ signal }) => G.runGeneration(p, { jobIds: confirmed.job_ids, signal }));
    r.body.confirmed = confirmed; r.body.jobs = confirmed.job_ids.map((id) => G.getJob(p, id));
    return r;
  });
  // convenience: one shot/asset. Without confirm_estimate_id this ONLY estimates; with it, submits (same gate).
  for (const media of ['image', 'video']) {
    add('POST', `${P}/generate/${media}`, async (ctx) => {
      const p = proj(ctx); const o = b(ctx);
      if (o.confirm_estimate_id) { idle(p); const confirmed = await G.confirmEstimate(p, o.confirm_estimate_id, { signal: ctx.signal }); const r = startJob(p, 'generate', ({ signal }) => G.runGeneration(p, { jobIds: confirmed.job_ids, signal })); r.body.confirmed = confirmed; return r; }
      const { confirm_estimate_id, ...spec } = o;
      const prompt_kind = spec.prompt_kind ?? (media === 'image' ? (spec.shot_id ? 'shot_keyframe' : 'character_reference_image') : spec.start_frame === false ? 'text_to_video' : 'image_to_video');
      const est = await G.estimateJobs(p, [{ ...spec, prompt_kind }], { signal: ctx.signal });
      return { body: { submitted: false, estimate: est, next: `POST /api/projects/${p.slug}/generate/${media} with { "confirm_estimate_id": "${est.estimate_id}" }` } };
    });
  }
  add('POST', `${P}/generate/resume`, async (ctx) => { const p = proj(ctx); idle(p); return startJob(p, 'generate', ({ signal }) => G.resumeGeneration(p, { signal })); });
  add('POST', `${P}/generate/reconcile`, async (ctx) => ({ body: await G.reconcileJobs(proj(ctx), { signal: ctx.signal }) }));

  // ---------------------------------------------------------------- jobs + credits
  add('GET', `${P}/generate/jobs`, async (ctx) => ({ body: G.listJobs(proj(ctx), ctx.query) }));
  add('GET', `${P}/generate/jobs/:id`, async (ctx) => ({ body: { job: G.getJob(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/generate/jobs/:id/cancel`, async (ctx) => ({ body: { job: await G.cancelJob(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/generate/jobs/:id/fetch`, async (ctx) => ({ body: await G.fetchJob(proj(ctx), ctx.params.id, { signal: ctx.signal }) }));
  add('POST', `${P}/generate/jobs/:id/resolve`, async (ctx) => ({ body: { job: await G.resolveJob(proj(ctx), ctx.params.id, b(ctx)) } }));
  add('GET', `${P}/generate/credits`, async (ctx) => ({ body: G.creditsView(proj(ctx)) }));
}
