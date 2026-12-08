// Phase 2 REST routes (providers, AI selection/estimate/spend, analysis, catalog, locations, scenes, sequences, dialogue). See docs/API.md.
import { badRequest, notFound } from '../util/errors.js';
import { runStages } from '../pipeline.js';
import { listProviderRecords, requireProviderRecord, upsertProvider, removeProvider, maskProvider, globalLimits, setGlobalLimits, studioHome } from '../providers/store.js';
import { adapterFor, adapterTypes, CAPABILITIES } from '../providers/index.js';
import { detectCli } from '../providers/cli-detect.js';
import { CLI_KINDS, isCliKind, isCliRecord } from '../providers/cli-config.js';
import { resolveAll, readRaw } from '../providers/gateway.js';
import { spendSummary } from '../providers/spend.js';
import { estimateStages, selectionOf } from '../semantic/estimate.js';
import { AI_STAGES } from '../stages/index.js';
import { analysisView, saveUserEdit, resolveReview, revertUserEdit, listAnalyses } from '../semantic/analysis.js';
import { modelIdFor } from '../providers/gateway.js';
import * as C from '../semantic/catalog.js';
import { getLocationProfile, locationAssets } from '../semantic/locations.js';
import * as S from '../semantic/scenes.js';
import * as D from '../semantic/dialogue.js';
import { buildSrt, buildVtt, buildTranscriptJson } from '../exporters/semantic.js';
import { auditLog } from '../semantic/audit.js';
import { validateSettings } from '../config.js';

export function addSemanticRoutes({ add, proj, idle, startJob }) {
  const P = '/api/projects/:p';
  const sourcesOf = (p, b) => (b.sources ?? (b.source ? [b.source] : null))?.map((i) => p.sourceRow(i).id);
  const cfgOver = (p, b) => { const o = b.config ?? {}; validateSettings(o); if (b.persist && Object.keys(o).length) p.setConfig(o); return o; };

  // ---------- providers (user level; never return secrets)
  add('GET', '/api/providers', async () => ({ body: { providers: listProviderRecords().map(maskProvider), adapter_types: [...adapterTypes()], cli_kinds: Object.entries(CLI_KINDS).map(([kind, m]) => ({ kind, label: m.label, binary: m.binary, default_overhead_tokens: m.defaultOverheadTokens })), capabilities: Object.entries(CAPABILITIES).map(([name, c]) => ({ name, ...c })), global_limits: globalLimits(), config_dir: studioHome() } }));
  // CLI detection: installed? path, version, logged in? (asks the CLIs themselves; never reads their credential files). Registered before /:id.
  add('GET', '/api/providers/detect', async (ctx) => {
    const kinds = ctx.query.kind ? [ctx.query.kind] : Object.keys(CLI_KINDS);
    for (const k of kinds) if (!isCliKind(k)) throw badRequest(`kind must be one of ${Object.keys(CLI_KINDS).join(', ')}`);
    const detected = await Promise.all(kinds.map((k) => detectCli(k, { command: ctx.query.command || undefined })));
    const configured = listProviderRecords().filter(isCliRecord);
    const by_provider = Object.fromEntries(await Promise.all(configured.map(async (r) => [r.id, await detectCli(r.type, { command: r.command })])));
    return { body: { detected, by_provider } };
  });
  add('POST', '/api/providers', async (ctx) => ({ status: 201, body: { provider: maskProvider(upsertProvider(ctx.body, { create: true })) } }));
  add('GET', '/api/providers/:id', async (ctx) => ({ body: { provider: maskProvider(requireProviderRecord(ctx.params.id)) } }));
  add('PUT', '/api/providers/:id', async (ctx) => ({ body: { provider: maskProvider(upsertProvider({ ...ctx.body, id: ctx.params.id })) } }));
  add('DELETE', '/api/providers/:id', async (ctx) => { removeProvider(ctx.params.id); return { body: { deleted: ctx.params.id } }; });
  add('POST', '/api/providers/:id/test', async (ctx) => ({ body: await adapterFor(requireProviderRecord(ctx.params.id)).testConnection() }));
  add('POST', '/api/providers/:id/detect', async (ctx) => { const r = requireProviderRecord(ctx.params.id); if (!isCliRecord(r)) throw badRequest(`${r.id} is not a CLI provider`); return { body: await detectCli(r.type, { command: r.command }) }; });
  add('GET', '/api/ai/limits', async () => ({ body: { global_limits: globalLimits() } }));
  add('PUT', '/api/ai/limits', async (ctx) => ({ body: { global_limits: setGlobalLimits(ctx.body.limits ?? ctx.body) } }));

  // ---------- per-project AI selection / cost
  const aiView = (p) => ({ selection: p.config('ai').selection, resolved: resolveAll(p), limits: p.config('ai').limits, spend: spendSummary(p) });
  add('GET', `${P}/ai`, async (ctx) => ({ body: aiView(proj(ctx)) }));
  add('PUT', `${P}/ai`, async (ctx) => {
    const p = proj(ctx);
    if (ctx.body.selection !== undefined) p.setSelection(ctx.body.selection);
    if (ctx.body.limits !== undefined) p.setConfig({ ai: { limits: ctx.body.limits } });
    return { body: aiView(p) };
  });
  add('GET', `${P}/ai/spend`, async (ctx) => ({ body: spendSummary(proj(ctx)) }));
  add('GET', `${P}/ai/calls`, async (ctx) => {
    const p = proj(ctx); const q = ctx.query; const w = [], a = [];
    for (const k of ['stage', 'capability', 'status', 'provider']) if (q[k]) { w.push(`${k}=?`); a.push(q[k]); }
    const rows = p.db.all(`SELECT id,provider,model_id,capability,stage,unit_id,status,tokens_in,tokens_out,images,audio_seconds,cost,cost_basis,billing_mode,latency_ms,attempts,error,response_path,response_bytes,created_at FROM provider_calls ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT ? OFFSET ?`, ...a, Math.min(Number(q.limit) || 100, 1000), Number(q.offset) || 0);
    return { body: { calls: rows } };
  });
  add('GET', `${P}/ai/calls/:id`, async (ctx) => {
    const p = proj(ctx); const r = p.db.get('SELECT * FROM provider_calls WHERE id=?', Number(ctx.params.id));
    if (!r) throw notFound(`Provider call ${ctx.params.id}`);
    return { body: { call: r, response: readRaw(p, r.id) } };
  });
  add('POST', `${P}/ai/estimate`, async (ctx) => {
    const p = proj(ctx); const b = ctx.body;
    return { body: estimateStages(p, b.stages ?? AI_STAGES, { sourceIds: sourcesOf(p, b), shots: b.shots, range: b.range, force: b.force === true }) };
  });

  // ---------- analysis
  const job = (kind, stage, key) => async (ctx) => {
    const p = proj(ctx); const b = ctx.body; const o = cfgOver(p, b);
    if (b.dry_run === true) return { body: { dry_run: true, estimate: estimateStages(p, [stage], { sourceIds: sourcesOf(p, b), shots: b.shots, range: b.range, force: b.force === true }) } };
    // --shots (ids, "a-b" ranges) and --range (seconds) narrow the stages that can honour it (analyze, scenes_identify)
    let sel = null;
    if (b.shots || b.range) { sel = selectionOf(p, { shots: b.shots, range: b.range, sourceIds: stage === 'analyze' || stage === 'transcribe' ? sourcesOf(p, b) : undefined }); }
    const extra = { ...(sel?.filtered && ['analyze', 'scenes_identify'].includes(stage) ? { shotIds: sel.shotIds } : {}), ...(b.allow_unpriced ? { allow_unpriced: true } : {}) };
    return startJob(p, kind, ({ signal }) => runStages(p, [stage], { sourceIds: stage === 'analyze' || stage === 'transcribe' ? sourcesOf(p, b) : undefined, overrides: key ? { [key]: o[key] } : {}, force: b.force ? [stage] : false, signal, extra: { [stage]: extra } }));
  };
  add('POST', `${P}/analyze`, job('analyze', 'analyze', 'analyze'));
  add('POST', `${P}/transcribe`, job('transcribe', 'transcribe', 'transcribe'));
  add('POST', `${P}/catalog/discover`, job('assets_discover', 'assets_discover', 'assets'));
  add('POST', `${P}/locations/consolidate`, job('locations_consolidate', 'locations_consolidate', 'locations'));
  add('POST', `${P}/scenes/identify`, job('scenes_identify', 'scenes_identify', 'scenes'));
  const aCfg = (p) => ({ config: p.config('analyze'), modelId: modelIdFor(p, 'image_analysis') ? `${modelIdFor(p, 'image_analysis')}` : null });
  add('GET', `${P}/analysis`, async (ctx) => { const p = proj(ctx); return { body: { analyses: listAnalyses(p, ctx.query) } }; });
  add('GET', `${P}/shots/:id/analysis`, async (ctx) => { const p = proj(ctx); return { body: analysisView(p, ctx.params.id, aCfg(p)) }; });
  add('PUT', `${P}/shots/:id/analysis`, async (ctx) => { const p = proj(ctx); const r = saveUserEdit(p, ctx.params.id, ctx.body); return { body: { ...r.view, validation_warnings: r.warnings } }; });
  add('POST', `${P}/shots/:id/analysis/review`, async (ctx) => ({ body: resolveReview(proj(ctx), ctx.params.id, ctx.body.action) }));
  add('DELETE', `${P}/shots/:id/analysis/edit`, async (ctx) => ({ body: revertUserEdit(proj(ctx), ctx.params.id) }));

  // ---------- catalog
  add('GET', `${P}/catalog/assets`, async (ctx) => ({ body: { assets: C.listAssets(proj(ctx), ctx.query), types: C.TYPES } }));
  add('POST', `${P}/catalog/assets`, async (ctx) => { const p = proj(ctx); const { type, name, description, parent_id } = ctx.body; const a = C.createAsset(p, { type, name, description, parent_id }); return { status: 201, body: { asset: C.assetView(p, C.assetRow(p, a.id ?? a), { detail: true }) } }; });
  add('GET', `${P}/catalog/assets/:id`, async (ctx) => { const p = proj(ctx); return { body: { asset: C.assetView(p, C.requireAsset(p, ctx.params.id), { detail: true }), resolved_id: C.resolveId(p, ctx.params.id) } }; });
  add('PATCH', `${P}/catalog/assets/:id`, async (ctx) => { const p = proj(ctx); return { body: { asset: C.updateAsset(p, ctx.params.id, ctx.body) } }; });
  add('POST', `${P}/catalog/assets/:id/confirm`, async (ctx) => ({ body: { asset: C.setStatus(proj(ctx), ctx.params.id, 'confirmed') } }));
  add('POST', `${P}/catalog/assets/:id/reject`, async (ctx) => ({ body: { asset: C.setStatus(proj(ctx), ctx.params.id, 'rejected') } }));
  add('POST', `${P}/catalog/assets/:id/restore`, async (ctx) => ({ body: { asset: C.setStatus(proj(ctx), ctx.params.id, 'proposed') } }));
  add('POST', `${P}/catalog/assets/:id/merge`, async (ctx) => ({ body: { asset: C.mergeAssets(proj(ctx), ctx.params.id, ctx.body.from) } }));
  add('POST', `${P}/catalog/assets/:id/unmerge`, async (ctx) => ({ body: C.unmergeAssets(proj(ctx), { target: ctx.params.id, from: ctx.body.from, mergeId: ctx.body.merge_id }) }));
  add('GET', `${P}/catalog/auto-merges`, async (ctx) => ({ body: { merges: C.listMerges(proj(ctx), { status: ctx.query.status ?? 'auto_merged', kind: ctx.query.kind, limit: ctx.query.limit }) } }));
  add('POST', `${P}/catalog/auto-merges/:id/undo`, async (ctx) => ({ body: C.unmergeAssets(proj(ctx), { mergeId: ctx.params.id }) }));
  add('POST', `${P}/catalog/auto-merges/:id/keep`, async (ctx) => ({ body: { merge: C.keepMerge(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/catalog/assets/:id/split`, async (ctx) => ({ status: 201, body: C.splitAsset(proj(ctx), ctx.params.id, ctx.body) }));
  add('POST', `${P}/catalog/assets/:id/link`, async (ctx) => ({ body: { asset: C.linkShot(proj(ctx), ctx.params.id, ctx.body.shot, ctx.body) } }));
  add('POST', `${P}/catalog/assets/:id/unlink`, async (ctx) => ({ body: { asset: C.unlinkShot(proj(ctx), ctx.params.id, ctx.body.shot, ctx.body.role) } }));
  add('POST', `${P}/catalog/assets/:id/images`, async (ctx) => {
    const p = proj(ctx); const q = ctx.query;
    // a frame reference (frame_id, e.g. shot_0001_f2) needs no upload: the service copies the frame file
    if (!q.frame_id && !ctx.raw?.length) throw badRequest('send the image bytes as the raw request body (Content-Type image/*), or pass frame_id to reference an existing frame; query: filename, note, shot_id, frame_id');
    return { status: 201, body: { image: C.addImage(p, ctx.params.id, { buffer: q.frame_id ? undefined : ctx.raw, filename: q.filename, note: q.note ?? null, shot_id: q.shot_id ?? null, frame_id: q.frame_id ? String(q.frame_id) : null }) } };
  }, { raw: C.MAX_IMAGE_BYTES });
  add('DELETE', `${P}/catalog/assets/:id/images/:img`, async (ctx) => ({ body: C.removeImage(proj(ctx), ctx.params.id, Number(ctx.params.img)) }));
  add('GET', `${P}/catalog/assets/:id/history`, async (ctx) => { const p = proj(ctx); return { body: { history: C.assetHistory(p, C.resolveId(p, ctx.params.id), Number(ctx.query.limit) || 100) } }; });
  add('GET', `${P}/catalog/proposals`, async (ctx) => ({ body: { proposals: C.proposals(proj(ctx), ctx.query) } }));
  add('POST', `${P}/catalog/proposals/:id/accept`, async (ctx) => ({ body: { asset: C.acceptProposal(proj(ctx), ctx.params.id, ctx.body) } }));
  add('POST', `${P}/catalog/proposals/:id/dismiss`, async (ctx) => ({ body: { proposal: C.dismissProposal(proj(ctx), ctx.params.id) } }));
  add('GET', `${P}/catalog/aliases`, async (ctx) => ({ body: { aliases: C.aliasMap(proj(ctx)) } }));

  // ---------- locations
  add('GET', `${P}/locations`, async (ctx) => {
    const p = proj(ctx);
    return { body: { locations: locationAssets(p).map((a) => { const prof = getLocationProfile(p, a.id); return { asset: C.assetView(p, a), profile: prof }; }) } };
  });
  add('GET', `${P}/locations/:id`, async (ctx) => {
    const p = proj(ctx); const a = C.requireAsset(p, ctx.params.id);
    if (!C.LOCATION_TYPES.includes(a.type)) throw badRequest(`${a.id} is a ${a.type}, not a location`);
    return { body: { asset: C.assetView(p, a, { detail: true }), profile: getLocationProfile(p, a.id) } };
  });

  // ---------- scenes
  add('GET', `${P}/scenes`, async (ctx) => ({ body: { scenes: S.listScenes(proj(ctx), { source: ctx.query.source, sequence: ctx.query.sequence, include_merged: ctx.query.include_merged === 'true', detail: ctx.query.detail === '1' }), unassigned_shots: S.unassignedShots(proj(ctx)).length } }));
  add('POST', `${P}/scenes`, async (ctx) => ({ status: 201, body: { scene: S.createScene(proj(ctx), ctx.body) } }));
  add('GET', `${P}/scenes/boundaries`, async (ctx) => ({ body: { boundaries: S.boundaries(proj(ctx), ctx.query) } }));
  add('GET', `${P}/scenes/unassigned`, async (ctx) => ({ body: { shots: S.unassignedShots(proj(ctx)) } }));
  add('POST', `${P}/scenes/sheets`, async (ctx) => { const p = proj(ctx); return startJob(p, 'scene_sheets', ({ signal }) => S.buildSceneSheets(p, { sceneIds: ctx.body.scenes, force: ctx.body.force === true, signal })); });
  add('GET', `${P}/scenes/:id`, async (ctx) => { const p = proj(ctx); return { body: { scene: S.sceneView(p, S.requireScene(p, ctx.params.id), { detail: true }), resolved_id: S.resolveScene(p, ctx.params.id) } }; });
  add('PATCH', `${P}/scenes/:id`, async (ctx) => ({ body: { scene: S.updateScene(proj(ctx), ctx.params.id, ctx.body) } }));
  add('DELETE', `${P}/scenes/:id`, async (ctx) => ({ body: S.deleteScene(proj(ctx), ctx.params.id) }));
  add('POST', `${P}/scenes/:id/move-shots`, async (ctx) => ({ body: { scene: S.moveShots(proj(ctx), ctx.params.id, ctx.body.shots) } }));
  add('POST', `${P}/scenes/:id/split`, async (ctx) => ({ status: 201, body: S.splitScene(proj(ctx), ctx.params.id, ctx.body.at_shot) }));
  add('POST', `${P}/scenes/:id/merge`, async (ctx) => ({ body: { scene: S.mergeScenes(proj(ctx), ctx.params.id, ctx.body.from) } }));
  add('GET', `${P}/sequences`, async (ctx) => ({ body: { sequences: S.listSequences(proj(ctx)) } }));
  add('POST', `${P}/sequences`, async (ctx) => ({ status: 201, body: { sequence: S.createSequence(proj(ctx), ctx.body) } }));
  add('GET', `${P}/sequences/proposals`, async (ctx) => ({ body: { proposals: S.proposeSequences(proj(ctx)) } }));
  add('PATCH', `${P}/sequences/:id`, async (ctx) => ({ body: { sequence: S.updateSequence(proj(ctx), ctx.params.id, ctx.body) } }));
  add('DELETE', `${P}/sequences/:id`, async (ctx) => ({ body: S.deleteSequence(proj(ctx), ctx.params.id) }));

  // ---------- dialogue / speakers / transcripts
  add('GET', `${P}/dialogue`, async (ctx) => ({ body: D.listDialogue(proj(ctx), ctx.query) }));
  add('POST', `${P}/dialogue`, async (ctx) => ({ status: 201, body: { line: D.addLine(proj(ctx), ctx.body) } }));
  add('PATCH', `${P}/dialogue/:id`, async (ctx) => ({ body: { line: D.updateLine(proj(ctx), ctx.params.id, ctx.body) } }));
  add('DELETE', `${P}/dialogue/:id`, async (ctx) => ({ body: D.deleteLine(proj(ctx), ctx.params.id) }));
  add('POST', `${P}/dialogue/:id/revert`, async (ctx) => ({ body: { line: D.revertLine(proj(ctx), ctx.params.id) } }));
  add('GET', `${P}/speakers`, async (ctx) => ({ body: { speakers: D.listSpeakers(proj(ctx), ctx.query.source) } }));
  add('PUT', `${P}/speakers`, async (ctx) => ({ body: { speaker: D.setSpeakerCharacter(proj(ctx), ctx.body.source, ctx.body.label, ctx.body.character_id ?? null) } }));
  add('POST', `${P}/speakers/rename`, async (ctx) => ({ body: { speakers: D.renameSpeaker(proj(ctx), ctx.body.source, ctx.body.from, ctx.body.to) } }));
  add('GET', `${P}/transcript`, async (ctx) => {
    const p = proj(ctx); const src = ctx.query.source ? p.resolveSourceId(ctx.query.source) : undefined; const f = ctx.query.format ?? 'json';
    if (f === 'srt') return { text: buildSrt(p, { source: src }), contentType: 'application/x-subrip; charset=utf-8', filename: 'transcript.srt' };
    if (f === 'vtt') return { text: buildVtt(p, { source: src }), contentType: 'text/vtt; charset=utf-8', filename: 'transcript.vtt' };
    if (f === 'json') return { body: buildTranscriptJson(p, { source: src }) };
    throw badRequest('format must be srt|vtt|json');
  });
  add('GET', `${P}/audit`, async (ctx) => ({ body: { entries: auditLog(proj(ctx), { entity_type: ctx.query.entity_type, entity_id: ctx.query.entity_id, limit: Number(ctx.query.limit) || 100 }) } }));
}
