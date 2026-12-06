// Phase 3 REST routes (production tools). See docs/API.md "Phase 3".
import { existsSync } from 'node:fs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';
import { realpathSync } from 'node:fs';
import { badRequest, notFound } from '../util/errors.js';
import { runStages } from '../pipeline.js';
import * as ST from '../production/styles.js';
import * as CA from '../production/canon.js';
import * as PF from '../production/profiles.js';
import * as PR from '../production/prompts.js';
import * as CO from '../production/components.js';
import { shotData, shotWardrobe } from '../production/shotdata.js';
import { continuityReport, continuityForShot } from '../production/continuity.js';
import { buildBible } from '../production/bible.js';
import { buildStoryboard } from '../production/storyboard.js';
import * as MD from '../production/media.js';
import { compareView } from '../production/render.js';
import { estimatePolish, estimateAdapt } from '../production/llm.js';
import { exportProject, PRODUCTION_FORMATS } from '../exporters/index.js';
import { KIND_NAMES, KINDS } from '../production/components.js';
import { estimateStages } from '../semantic/estimate.js';

const MAX_UPLOAD = 2 * 1024 ** 3;   // 2 GiB raw upload for generated media

export function addProductionRoutes({ add, proj, idle, startJob, fsRoots, inRoots }) {
  const P = '/api/projects/:p';
  const b = (ctx) => ctx.body ?? {};
  const runJob = (p, kind, stage, extra, force = false) => startJob(p, kind, ({ signal }) => runStages(p, [stage], { signal, extra: { [stage]: extra }, force: force ? [stage] : false }));
  const bool = (v) => v === true || v === 'true' || v === '1';
  const list = (v) => (v == null ? undefined : Array.isArray(v) ? v : String(v).split(',').map((s) => s.trim()).filter(Boolean));

  // ---------------------------------------------------------------- styles
  add('GET', `${P}/styles`, async (ctx) => { const p = proj(ctx); return { body: { active: ST.activeStyleId(p), styles: ST.listStyles(p, { archived: bool(ctx.query.archived) }) } }; });
  add('GET', `${P}/styles/export`, async (ctx) => ({ body: ST.stylesExport(proj(ctx)) }));
  add('PUT', `${P}/styles/active`, async (ctx) => ({ body: { style: ST.useStyle(proj(ctx), b(ctx).style_id) } }));
  add('POST', `${P}/styles`, async (ctx) => ({ status: 201, body: { style: ST.createStyle(proj(ctx), b(ctx)) } }));
  add('GET', `${P}/styles/:id`, async (ctx) => ({ body: { style: ST.styleView(proj(ctx), ctx.params.id, { version: ctx.query.version ? Number(ctx.query.version) : undefined }), fields_spec: ST.STYLE_FIELDS } }));
  add('PUT', `${P}/styles/:id`, async (ctx) => ({ body: { style: ST.editStyle(proj(ctx), ctx.params.id, b(ctx), { note: b(ctx).note }) } }));
  add('GET', `${P}/styles/:id/history`, async (ctx) => ({ body: { history: ST.styleHistory(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/styles/:id/archive`, async (ctx) => ({ body: { style: ST.archiveStyle(proj(ctx), ctx.params.id, b(ctx).archived !== false) } }));
  add('GET', `${P}/shots/:shot/style`, async (ctx) => { const p = proj(ctx); return { body: { shot_id: ctx.params.shot, override: ST.styleOverride(p, ctx.params.shot), effective: ST.styleView(p, ST.styleForShot(p, ctx.params.shot).id) } }; });
  add('PUT', `${P}/shots/:shot/style`, async (ctx) => ({ body: ST.setShotStyle(proj(ctx), ctx.params.shot, b(ctx).style_id ?? null) }));

  // ---------------------------------------------------------------- canon, adaptations, references, wardrobe
  const assetBase = `${P}/production/assets/:id`;
  const sty = (p, ctx) => ctx.query.style ?? b(ctx).style_id ?? ST.activeStyleId(p);
  add('GET', `${P}/production/assets`, async (ctx) => { const p = proj(ctx); const style = ctx.query.style ?? ST.activeStyleId(p); const cx = { project: p, cache: new Map() }; return { body: { style_id: style, assets: CA.adaptableAssets(p, { types: list(ctx.query.type) }).map((a) => { const r = CA.canonicalRecord(p, a.id, { styleId: style, ctx: cx }); return { id: r.id, type: r.type, name: r.name, adaptation: r.adaptation, locked: r.canon.locked.length, primary_reference: r.primary_reference }; }) } }; });
  add('GET', assetBase, async (ctx) => { const p = proj(ctx); return { body: { asset: CA.canonicalRecord(p, ctx.params.id, { styleId: sty(p, ctx) }) } }; });
  add('GET', `${assetBase}/canon`, async (ctx) => ({ body: { canon: CA.getCanon(proj(ctx), ctx.params.id), fields_spec: CA.CANON_FIELDS } }));
  add('PUT', `${assetBase}/canon`, async (ctx) => ({ body: { canon: CA.setCanon(proj(ctx), ctx.params.id, b(ctx)) } }));
  add('POST', `${assetBase}/canon/lock`, async (ctx) => ({ body: { canon: CA.lockCanon(proj(ctx), ctx.params.id, b(ctx).keys, b(ctx).locked !== false) } }));
  add('GET', `${assetBase}/adaptations`, async (ctx) => { const p = proj(ctx); return { body: { adaptation: CA.adaptationView(p, ctx.params.id, sty(p, ctx)) } }; });
  add('PUT', `${assetBase}/adaptations`, async (ctx) => { const p = proj(ctx); if (typeof b(ctx).text !== 'string') throw badRequest('text required'); CA.editAdaptation(p, ctx.params.id, sty(p, ctx), b(ctx).text); return { body: { adaptation: CA.adaptationView(p, ctx.params.id, sty(p, ctx)) } }; });
  add('POST', `${assetBase}/adaptations/activate`, async (ctx) => { const p = proj(ctx); CA.activateAdaptation(p, ctx.params.id, sty(p, ctx), b(ctx).version); return { body: { adaptation: CA.adaptationView(p, ctx.params.id, sty(p, ctx)) } }; });
  add('POST', `${assetBase}/adaptations/approve`, async (ctx) => { const p = proj(ctx); CA.approveAdaptation(p, ctx.params.id, sty(p, ctx)); return { body: { adaptation: CA.adaptationView(p, ctx.params.id, sty(p, ctx)) } }; });
  add('POST', `${assetBase}/adaptations/dismiss-review`, async (ctx) => { const p = proj(ctx); CA.dismissAdaptationReview(p, ctx.params.id, sty(p, ctx)); return { body: { adaptation: CA.adaptationView(p, ctx.params.id, sty(p, ctx)) } }; });
  // generate adaptations: llm:false (default) = deterministic template fallback, synchronous; llm:true = batched LLM job (adaptations_generate); dry_run = estimate only
  add('POST', `${P}/adaptations/generate`, async (ctx) => {
    const p = proj(ctx); const o = b(ctx); const style = o.style_id ?? ST.activeStyleId(p);
    if (o.dry_run === true) return { body: { dry_run: true, style_id: style, estimate: estimateAdapt(p, { styleId: style, ids: o.assets, types: o.types, force: o.force === true }), stage_estimate: estimateStages(p, ['adaptations_generate'], { production: { styleId: style, ids: o.assets, types: o.types } }) } };
    if (o.llm === true) { idle(p); return runJob(p, 'adaptations_generate', 'adaptations_generate', { styleId: style, ids: o.assets, types: o.types, force_llm: o.force === true, allow_unpriced: o.allow_unpriced === true }); }
    const r = CA.generateTemplateAdaptations(p, style, { ids: o.assets, types: o.types, force: o.force === true });
    CA.recordTemplateAdaptRun(p, style, r);   // shown as a stage run (succeeded | cached) on the Overview
    return { body: { style_id: style, ...r } };
  });
  add('GET', `${assetBase}/references`, async (ctx) => ({ body: { references: CA.listReferences(proj(ctx), ctx.params.id) } }));
  add('POST', `${assetBase}/references`, async (ctx) => ({ status: 201, body: { reference: CA.addReference(proj(ctx), ctx.params.id, b(ctx)) } }));
  add('PUT', `${assetBase}/references/:ref/primary`, async (ctx) => ({ body: { references: CA.setPrimaryReference(proj(ctx), ctx.params.id, Number(ctx.params.ref)) } }));
  add('DELETE', `${assetBase}/references/:ref`, async (ctx) => ({ body: CA.removeReference(proj(ctx), ctx.params.id, Number(ctx.params.ref)) }));
  add('GET', `${P}/wardrobe/overrides`, async (ctx) => ({ body: { overrides: CA.listWardrobeOverrides(proj(ctx), ctx.query) } }));
  add('POST', `${P}/wardrobe/overrides`, async (ctx) => ({ status: 201, body: { override: CA.setWardrobeOverride(proj(ctx), b(ctx)) } }));
  add('DELETE', `${P}/wardrobe/overrides/:id`, async (ctx) => ({ body: CA.removeWardrobeOverride(proj(ctx), Number(ctx.params.id)) }));
  add('GET', `${P}/shots/:shot/wardrobe`, async (ctx) => { const p = proj(ctx); return { body: { shot_id: ctx.params.shot, wardrobe: shotWardrobe({ project: p, cache: new Map() }, ctx.params.shot), rules: ['override (shot, then scene)', 'wardrobe variant linked to the shot', 'locked signature_wardrobe', 'observed in the shot analysis', 'carried from an earlier shot of the same scene', 'unknown'] } }; });

  // ---------------------------------------------------------------- generator profiles
  add('GET', `${P}/profiles`, async (ctx) => ({ body: { profiles: PF.listProfiles(proj(ctx)), defaults: { image: proj(ctx).config('production').image_profile, video: proj(ctx).config('production').video_profile, t2v: proj(ctx).config('production').t2v_profile }, fields: PF.PROFILE_FIELDS, components: PF.COMPONENTS } }));
  add('POST', `${P}/profiles`, async (ctx) => ({ status: 201, body: { profile: PF.saveProfile(proj(ctx), b(ctx), { create: true }) } }));
  add('GET', `${P}/profiles/:id`, async (ctx) => ({ body: { profile: PF.getProfile(proj(ctx), ctx.params.id) } }));
  add('PUT', `${P}/profiles/:id`, async (ctx) => ({ body: { profile: PF.saveProfile(proj(ctx), { ...b(ctx), id: ctx.params.id }, { id: ctx.params.id }) } }));
  add('DELETE', `${P}/profiles/:id`, async (ctx) => ({ body: PF.removeProfile(proj(ctx), ctx.params.id) }));

  // ---------------------------------------------------------------- prompts
  add('GET', `${P}/prompts/kinds`, async () => ({ body: { kinds: KIND_NAMES.map((k) => ({ kind: k, target: KINDS[k].target, media: KINDS[k].media, profile_setting: KINDS[k].profile, components: KINDS[k].components, description: KINDS[k].description })), components: CO.COMPONENT_LABELS } }));
  add('POST', `${P}/prompts/generate`, async (ctx) => {
    const p = proj(ctx); const o = b(ctx);
    const kinds = list(o.kinds);
    const extra = { styleId: o.style_id, profileId: o.profile_id, shots: o.shots, shotIds: o.shot_ids, range: o.range, sceneId: o.scene_id, kinds, assets: o.assets };
    if (o.dry_run === true) { const t = PR.targetsFor(p, { shotIds: o.shot_ids, shots: o.shots, sceneId: o.scene_id, range: o.range, kinds: kinds ?? p.config('production').kinds, assets: o.assets !== false }); return { body: { dry_run: true, targets: t.length, shots: t.filter((x) => x.type === 'shot').length, assets: t.filter((x) => x.type === 'asset').length, kinds: kinds ?? p.config('production').kinds, cost_usd: 0, note: 'deterministic: no provider, no cost' } }; }
    idle(p);
    return runJob(p, 'prompts_generate', 'prompts_generate', extra);
  });
  add('POST', `${P}/prompts/polish`, async (ctx) => {
    const p = proj(ctx); const o = b(ctx);
    const est = estimatePolish(p, { ids: o.ids, kinds: list(o.kinds), status: o.status, max_prompts: o.max_prompts ?? 50 });
    if (o.dry_run === true) return { body: { dry_run: true, estimate: est, stage_estimate: estimateStages(p, ['prompts_polish'], { production: { ids: o.ids, kinds: list(o.kinds), status: o.status, max_prompts: o.max_prompts ?? 50 } }) } };
    if (!est.configured) return { status: 409, body: { error: { code: 'PROVIDER_NOT_CONFIGURED', message: 'no text_generation provider configured: polishing is optional and the deterministic prompts are unchanged', details: { capability: 'text_generation' } } } };
    idle(p);
    return runJob(p, 'prompts_polish', 'prompts_polish', { ids: o.ids, kinds: list(o.kinds), status: o.status, max_prompts: o.max_prompts ?? 50, allow_unpriced: o.allow_unpriced === true });
  });
  add('POST', `${P}/prompts/check-stale`, async (ctx) => { const r = PR.checkStale(proj(ctx), { persist: b(ctx).persist !== false }); return { body: { checked: r.length, stale: r.filter((x) => x.stale).length, prompts: r.filter((x) => x.stale) } }; });
  add('POST', `${P}/prompts/export`, async (ctx) => ({ body: await exportProject(proj(ctx), 'prompts', { options: { shotIds: b(ctx).shot_ids, shots: b(ctx).shots, range: b(ctx).range, sceneId: b(ctx).scene_id, kinds: list(b(ctx).kinds), status: b(ctx).status, withRefs: b(ctx).with_refs === true, name: b(ctx).name, targets: list(b(ctx).targets) } }) }));
  add('GET', `${P}/prompts`, async (ctx) => { const q = ctx.query; const p = proj(ctx); const f = { ...q, all_versions: bool(q.all_versions) }; return { body: PR.listPrompts(p, f) }; });
  add('GET', `${P}/prompts/:id`, async (ctx) => ({ body: { prompt: PR.getPrompt(proj(ctx), ctx.params.id, { version: ctx.query.version, versions: true, refs: bool(ctx.query.refs) }) } }));
  add('PUT', `${P}/prompts/:id`, async (ctx) => ({ body: { prompt: PR.editPrompt(proj(ctx), ctx.params.id, b(ctx)) } }));
  add('GET', `${P}/prompts/:id/history`, async (ctx) => ({ body: PR.promptHistory(proj(ctx), ctx.params.id) }));
  add('GET', `${P}/prompts/:id/diff`, async (ctx) => { if (!ctx.query.from) throw badRequest('query "from" (version) required; "to" defaults to the active version'); return { body: PR.diffPrompt(proj(ctx), ctx.params.id, ctx.query.from, ctx.query.to) }; });
  add('POST', `${P}/prompts/:id/approve`, async (ctx) => ({ body: { prompt: PR.approvePrompt(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/prompts/:id/unapprove`, async (ctx) => ({ body: { prompt: PR.unapprovePrompt(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/prompts/:id/restore`, async (ctx) => { if (b(ctx).version == null) throw badRequest('version required'); return { body: { prompt: PR.restorePrompt(proj(ctx), ctx.params.id, b(ctx).version) } }; });
  add('POST', `${P}/prompts/:id/dismiss-review`, async (ctx) => ({ body: { prompt: PR.dismissReview(proj(ctx), ctx.params.id) } }));
  add('GET', `${P}/prompts/:id/references`, async (ctx) => { const p = proj(ctx); return { body: PR.referenceImagesFor(p, PR.activePrompt(p, ctx.params.id)) }; });
  add('GET', `${P}/shots/:shot/prompts`, async (ctx) => { const p = proj(ctx); return { body: PR.listPrompts(p, { target: ctx.params.shot, target_type: 'shot' }) }; });
  add('GET', `${P}/shots/:shot/production`, async (ctx) => {
    const p = proj(ctx); const cx = PR.makeCtx(p); const sd = shotData(cx, ctx.params.shot); if (!sd) throw notFound(`Shot ${ctx.params.shot}`);
    const prof = PF.getProfile(p, ctx.query.profile ?? p.config('production').video_profile);
    return { body: { shot_id: ctx.params.shot, profile: prof.id, ...PR.shotProduction(cx, ctx.params.shot, prof) } };
  });
  // components (the editable building blocks of every prompt of a target)
  add('GET', `${P}/prompt-components/:type/:target`, async (ctx) => { const p = proj(ctx); return { body: { target_type: ctx.params.type, target_id: ctx.params.target, components: CO.componentViews(p, ctx.params.type, ctx.params.target) } }; });
  add('PUT', `${P}/prompt-components/:type/:target/:component`, async (ctx) => ({ body: { component: CO.editComponent(proj(ctx), ctx.params.type, ctx.params.target, ctx.params.component, b(ctx)) } }));

  // ---------------------------------------------------------------- continuity
  add('GET', `${P}/continuity`, async (ctx) => ({ body: continuityReport(proj(ctx), { shots: ctx.query.shots, sceneId: ctx.query.scene, range: ctx.query.range }) }));
  add('GET', `${P}/shots/:shot/continuity`, async (ctx) => { const p = proj(ctx); if (!p.db.get('SELECT 1 FROM shots WHERE id=?', ctx.params.shot)) throw notFound(`Shot ${ctx.params.shot}`); return { body: continuityForShot({ project: p, cache: new Map() }, ctx.params.shot) }; });
  add('GET', `${P}/continuity/bible`, async (ctx) => ({ body: buildBible(proj(ctx), { styleId: ctx.query.style, sceneId: ctx.query.scene, range: ctx.query.range }) }));

  // ---------------------------------------------------------------- storyboard
  add('POST', `${P}/storyboard`, async (ctx) => {
    const p = proj(ctx); const o = b(ctx);
    const opts = { ...o, shotIds: o.shot_ids, sceneId: o.scene_id };
    if (o.async === true) { idle(p); return runJob(p, 'storyboard', 'storyboard', opts); }
    return { body: buildStoryboard(p, opts) };
  });

  // ---------------------------------------------------------------- generated media + takes
  add('GET', `${P}/media`, async (ctx) => ({ body: MD.listMedia(proj(ctx), ctx.query) }));
  add('POST', `${P}/media/upload`, async (ctx) => {
    const p = proj(ctx); const q = ctx.query;
    if (!ctx.raw?.length) throw badRequest('send the file bytes as the raw request body; query: filename (required), shot_id, asset_id, kind, role, generator, model, seed, prompt_id, notes, rating, status');
    if (!q.filename) throw badRequest('query filename required');
    const dir = mkdtempSync(join(tmpdir(), 'vs-up-'));
    const f = join(dir, basename(q.filename).replace(/[^\w. -]+/g, '_') || 'upload');
    try { writeFileSync(f, ctx.raw); return { status: 201, body: await MD.importMedia(p, mediaOpts(f, q)) }; } finally { rmSync(dir, { recursive: true, force: true }); }
  }, { raw: MAX_UPLOAD });
  add('POST', `${P}/media/import`, async (ctx) => {
    const p = proj(ctx); const o = b(ctx);
    if (typeof o.path !== 'string') throw badRequest('path required (absolute path of a file on this machine)');
    let real; try { real = realpathSync(resolve(o.path)); } catch { throw badRequest(`file not found: ${o.path}`); }
    if (!inRoots(real, fsRoots())) throw badRequest('path is outside the allowed folders (VIDEO_STUDIO_ROOTS)');
    return { status: 201, body: await MD.importMedia(p, { ...o, path: real }) };
  });
  add('GET', `${P}/media/:id`, async (ctx) => ({ body: { media: MD.getMedia(proj(ctx), ctx.params.id) } }));
  add('PUT', `${P}/media/:id`, async (ctx) => ({ body: { media: MD.updateMedia(proj(ctx), ctx.params.id, b(ctx)) } }));
  add('GET', `${P}/media-manifest`, async (ctx) => ({ body: MD.mediaManifest(proj(ctx)) }));
  add('GET', `${P}/shots/:shot/takes`, async (ctx) => ({ body: MD.shotTakes(proj(ctx), ctx.params.shot) }));
  add('POST', `${P}/shots/:shot/takes`, async (ctx) => ({ status: 201, body: { take: MD.createTake(proj(ctx), ctx.params.shot, b(ctx)) } }));
  add('GET', `${P}/takes`, async (ctx) => ({ body: { takes: MD.listTakes(proj(ctx), { shot_id: ctx.query.shot, kind: ctx.query.kind, status: ctx.query.status, chosen: ctx.query.chosen }) } }));
  add('GET', `${P}/takes/:id`, async (ctx) => ({ body: { take: MD.getTake(proj(ctx), ctx.params.id) } }));
  add('PUT', `${P}/takes/:id`, async (ctx) => ({ body: { take: MD.updateTake(proj(ctx), ctx.params.id, b(ctx)) } }));
  add('DELETE', `${P}/takes/:id`, async (ctx) => ({ body: MD.deleteTake(proj(ctx), ctx.params.id) }));
  add('POST', `${P}/takes/:id/choose`, async (ctx) => ({ body: { take: MD.chooseTake(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/takes/:id/unchoose`, async (ctx) => ({ body: { take: MD.unchooseTake(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/takes/:id/reject`, async (ctx) => ({ body: { take: MD.rejectTake(proj(ctx), ctx.params.id, b(ctx)) } }));
  add('POST', `${P}/takes/:id/status`, async (ctx) => ({ body: { take: MD.setTakeStatus(proj(ctx), ctx.params.id, b(ctx).status) } }));
  add('POST', `${P}/takes/:id/attach`, async (ctx) => ({ body: { take: MD.attachMedia(proj(ctx), ctx.params.id, b(ctx).media_id) } }));

  // ---------------------------------------------------------------- comparison + assembly + Phase 4 stub
  add('GET', `${P}/shots/:shot/compare`, async (ctx) => ({ body: compareView(proj(ctx), ctx.params.shot, list(ctx.query.take_ids)) }));
  add('POST', `${P}/compare/render`, async (ctx) => { const p = proj(ctx); idle(p); return runJob(p, 'comparison_render', 'comparison_render', b(ctx)); });
  add('POST', `${P}/assemble/preview`, async (ctx) => { const p = proj(ctx); idle(p); const o = b(ctx); return runJob(p, 'assembly_preview', 'assembly_preview', { ...o, shotIds: o.shot_ids }); });
  add('POST', `${P}/generate/:media`, async () => ({ status: 501, body: { error: { code: 'NOT_IMPLEMENTED', message: 'Phase 4 (image/video generation) is not implemented. Generate with an external tool and import the result: POST /media/import or /media/upload.' } } }));
  add('GET', `${P}/production/status`, async (ctx) => {
    const p = proj(ctx);
    const n = (sql, ...a) => p.db.get(sql, ...a).n;
    return { body: { style: ST.activeStyleId(p), prompts: { active: n('SELECT COUNT(*) n FROM prompts WHERE active=1'), approved: n(`SELECT COUNT(*) n FROM prompts WHERE active=1 AND status='approved'`), stale: n(`SELECT COUNT(*) n FROM prompts WHERE active=1 AND status='stale'`), orphaned: PR.listPrompts(p, { orphaned: 'true' }).total, pending_review: n('SELECT COUNT(DISTINCT id) n FROM prompts WHERE needs_review=1') },
      media: n('SELECT COUNT(*) n FROM media'), takes: { total: n('SELECT COUNT(*) n FROM takes'), chosen: n('SELECT COUNT(*) n FROM takes WHERE chosen=1'), by_status: Object.fromEntries(p.db.all('SELECT status, COUNT(*) n FROM takes GROUP BY status').map((r) => [r.status, r.n])) },
      generators: MD.GENERATORS, export_formats: PRODUCTION_FORMATS } };
  });
}
function mediaOpts(path, q) {
  const o = { path };
  for (const k of ['shot_id', 'asset_id', 'kind', 'role', 'generator', 'model', 'seed', 'prompt_id', 'notes', 'status']) if (q[k]) o[k] = q[k];
  if (q.rating) o.rating = Number(q.rating);
  if (q.prompt_version) o.prompt_version = Number(q.prompt_version);
  if (q.primary != null) o.primary = q.primary === 'true';
  if (q.as_reference === 'false') o.as_reference = false;
  return o;
}
void existsSync;
