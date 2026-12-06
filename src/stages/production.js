// Phase 3 project-scope stages. All are `units: true` (they keep their own per-unit/hash cache: prompts by components_hash, renders by input hash)
// so they are never skipped at stage level, but a run that changes nothing reports noop (shown as "cached").
// `prompts_generate`, `storyboard`, `comparison_render`, `assembly_preview` are deterministic and free; `adaptations_generate`
// and `prompts_polish` are AI stages (optional: without a text_generation provider they are "skipped").
import { ProviderNotConfigured } from '../providers/errors.js';
import { optionalClient } from '../providers/gateway.js';
import { modelIdFor } from '../providers/gateway.js';
import { targetsFor, generateForTarget, makeCtx, checkStale, promptsDigest } from '../production/prompts.js';
import { generateAdaptations, polishPrompts } from '../production/llm.js';
import { buildStoryboard } from '../production/storyboard.js';
import { renderComparison, renderAssembly } from '../production/render.js';
import { KIND_NAMES } from '../production/components.js';
import { filterFrom } from '../util/selection.js';
import { runAssembly } from '../production/assemble.js';
import { confirmEstimate, runGeneration, resumeGeneration, getJob } from '../production/generation.js';

export const prompts_generate = {
  name: 'prompts_generate', version: 1, deps: [], softDeps: ['analyze', 'assets_discover', 'locations_consolidate', 'scenes_identify'], scope: 'project', configKey: 'production', units: true,
  async run({ project, config, signal, progress, extra }) {
    const kinds = extra?.kinds?.length ? extra.kinds : config.kinds;
    for (const k of kinds) if (!KIND_NAMES.includes(k)) throw Object.assign(new Error(`unknown prompt kind "${k}" (allowed: ${KIND_NAMES.join(', ')})`), { code: 'BAD_REQUEST', status: 400 });
    const targets = targetsFor(project, { shotIds: extra?.shotIds, shots: extra?.shots, sceneId: extra?.sceneId, range: extra?.range, kinds, assets: extra?.assets !== false });
    const ctx = makeCtx(project);
    const out = { targets: targets.length, created: 0, replaced: 0, unchanged: 0, needs_review: 0, skipped_kinds: [], style_id: null, prompts: [] };
    let i = 0;
    for (const t of targets) {
      signal?.throwIfAborted?.();
      progress(i++ / Math.max(1, targets.length), `${t.type} ${t.id}`);
      const r = generateForTarget(project, t, { kinds, styleId: extra?.styleId, profileId: extra?.profileId, ctx });
      out.style_id = r.style.id;
      for (const x of r.results) {
        if (x.skipped) { out.skipped_kinds.push({ target: t.id, kind: x.kind, reason: x.skipped }); continue; }
        if (x.action === 'created') out.created++; else if (x.action === 'replaced') out.replaced++; else if (x.action === 'review') out.needs_review++; else out.unchanged++;
        out.prompts.push(x.id);
      }
    }
    const stale = checkStale(project, { persist: true, ctx: makeCtx(project) });
    out.stale = stale.filter((s) => s.stale).length;
    if (out.created || out.replaced || out.needs_review) project.emit('prompts.updated', { op: 'generate', created: out.created, replaced: out.replaced, needs_review: out.needs_review });
    out.noop = !out.created && !out.replaced && !out.needs_review;
    out.message = `${out.created} created, ${out.replaced} updated, ${out.unchanged} unchanged, ${out.needs_review} pending review, ${out.skipped_kinds.length} kind(s) skipped (nothing to say)`;
    out.hashable = { digest: promptsDigest(project) };
    return out;
  },
};
const needText = (project) => { if (!optionalClient(project, 'text_generation')) throw new ProviderNotConfigured('text_generation', 'needed for LLM adaptation/polish; the deterministic prompts do not need it'); };
export const adaptations_generate = {
  name: 'adaptations_generate', version: 1, deps: [], softDeps: ['assets_discover', 'locations_consolidate'], scope: 'project', configKey: 'production', units: true, ai: true,
  modelId: (ctx) => modelIdFor(ctx.project, 'text_generation'),
  async run({ project, signal, progress, runId, extra }) {
    const r = await generateAdaptations(project, { styleId: extra?.styleId, ids: extra?.ids, types: extra?.types, force: !!extra?.force_llm, signal, runId, allowUnpriced: !!extra?.allow_unpriced, progress });
    if (!r.configured) { r.noop = !r.template; }
    if (r.partial) r.message = r.message ?? 'stopped early';
    return r;
  },
};
export const prompts_polish = {
  name: 'prompts_polish', version: 1, deps: [], softDeps: ['prompts_generate'], scope: 'project', configKey: 'production', units: true, ai: true,
  modelId: (ctx) => modelIdFor(ctx.project, 'text_generation'),
  async run({ project, signal, progress, runId, extra }) {
    needText(project);
    const r = await polishPrompts(project, { ids: extra?.ids, kinds: extra?.kinds, status: extra?.status, max_prompts: extra?.max_prompts ?? 50, signal, runId, allowUnpriced: !!extra?.allow_unpriced, progress });
    r.noop = !r.polished && !r.partial;
    r.message ??= r.errors ? `${r.polished} of ${r.candidates} prompt(s) polished; ${r.errors} call(s) failed: ${String(r.error).slice(0, 200)}` : `${r.polished} of ${r.candidates} prompt(s) polished, ${r.rejected.length} rejected by the validator`;
    return r;
  },
};
export const storyboard = {
  name: 'storyboard', version: 1, deps: [], softDeps: ['prompts_generate'], scope: 'project', configKey: 'storyboard', units: true,
  async run({ project, extra }) { return buildStoryboard(project, extra ?? {}); },
};
export const comparison_render = {
  name: 'comparison_render', version: 1, deps: [], scope: 'project', configKey: 'render', units: true,
  async run({ project, signal, progress, extra }) { const r = await renderComparison(project, extra ?? {}, { signal, progress }); r.noop = !!r.cached; return r; },
};
export const assembly_preview = {
  name: 'assembly_preview', version: 1, deps: [], scope: 'project', configKey: 'assembly', units: true,
  async run({ project, signal, progress, extra }) { const r = await renderAssembly(project, extra ?? {}, { signal, progress }); r.noop = !!r.cached; return r; },
};
/** Phase 4: spends OpenArt credits. NEVER runs without extra.confirm_estimate_id (a fresh, unexpired estimate_id) or extra.resume=true (continues already confirmed jobs). */
export const generate = {
  name: 'generate', version: 1, deps: [], scope: 'project', configKey: 'generation', units: true,
  async run({ project, signal, progress, extra }) {
    let jobIds;
    if (extra?.resume === true) { const r = await resumeGeneration(project, { signal, progress }); return { ...r, noop: !r.submitted && !r.succeeded && !r.failed }; }
    const c = await confirmEstimate(project, extra?.confirm_estimate_id, { signal });
    jobIds = c.job_ids;
    const r = await runGeneration(project, { jobIds, signal, progress });
    return { estimate_id: c.estimate_id, credits_confirmed: c.credits_total, ...r, jobs: jobIds.map((id) => { const j = getJob(project, id); return { id: j.id, status: j.status, take_ids: j.take_ids, credits_actual: j.credits_actual }; }) };
  },
};
/** Phase 4 automatic assembly (free, deterministic): chosen takes -> mp4 with audio sync, report, drift verification. Progress + cancel like any stage. */
export const assemble = {
  name: 'assemble', version: 1, deps: [], scope: 'project', configKey: 'assemble', units: true,
  async run({ project, signal, progress, extra }) {
    const r = await runAssembly(project, extra ?? {}, { signal, progress });
    return { run_id: r.id, rel: r.output_rel, duration: r.duration, sync_ok: r.sync_ok, sync: r.report?.sync ?? null, counts: r.report?.counts ?? null, cached: !!r.cached, noop: !!r.cached };
  },
};
export const PRODUCTION_STAGE_DEFS = [prompts_generate, adaptations_generate, prompts_polish, storyboard, comparison_render, assembly_preview, generate, assemble];
void filterFrom;
