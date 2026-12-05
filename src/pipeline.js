// High-level operations shared by the CLI and the HTTP server.
import { createRunner, DEFAULT_PIPELINE, AI_STAGES } from './stages/index.js';
import { estimateStages } from './semantic/estimate.js';
import { StudioError } from './util/errors.js';
import { parseRange } from './util/time.js';
import { badRequest } from './util/errors.js';
import { writeDerived } from './derived.js';

const runners = new WeakMap();
export function runnerFor(project) {
  let r = runners.get(project);
  if (!r) { r = createRunner(project); runners.set(project, r); }
  return r;
}

/** Run `stages` (plus dependencies) for the given sources. `extra` = per-stage extras ({detect:{range}}). */
export async function runStages(project, stages, opts = {}) {
  const runner = runnerFor(project);
  const extra = { ...(opts.extra || {}) };
  for (const [stage, ex] of Object.entries(extra)) {
    if (ex?.range && stage === 'detect') { const r = parseRange(ex.range); extra[stage] = { ...ex, range: r, _suffix: `@${r.from}-${r.to}` }; }
    if (stage === 'contact_sheets' && ex?.range) extra[stage] = { ...ex, _suffix: `@${ex.range.from_shot}-${ex.range.to_shot}` };
  }
  project.emit('pipeline.started', { stages, sources: opts.sourceIds ?? 'all' });
  try {
    const results = await runner.runChain(stages, { ...opts, extra });
    writeDerived(project);
    project.emit('pipeline.finished', { stages, results });
    return results;
  } catch (e) {
    project.emit(e.name === 'AbortError' ? 'pipeline.cancelled' : 'pipeline.failed', { stages, error: e.message });
    throw e;
  }
}

/** stage list of a pipeline request: explicit list, else the deterministic default (+ every AI stage when ai:true) */
export const pipelineStages = (opts = {}) => (opts.stages?.length ? opts.stages : (opts.ai ? [...DEFAULT_PIPELINE, ...AI_STAGES] : DEFAULT_PIPELINE));
const aiOf = (stages) => AI_STAGES.filter((s) => stages.includes(s));

/** estimate of the AI stages a pipeline request would run (no side effects) */
export function dryRunPipeline(project, opts = {}) {
  const stages = pipelineStages(opts);
  const ai = aiOf(stages);
  return { dry_run: true, stages, ai_stages: ai, deterministic_stages: stages.filter((s) => !ai.includes(s)), estimate: ai.length ? estimateStages(project, ai, { sourceIds: opts.sourceIds }) : null,
    note: ai.length ? 'Nothing was run. Stages without a configured provider will be skipped (reported as "skipped", not failed).' : 'No AI stages requested: the run is deterministic and costs nothing.' };
}
/** refuse a run whose estimate exceeds max_cost_usd or the configured spend caps; throws StudioError COST_LIMIT (402) */
export function preflightAi(project, opts = {}) {
  const ai = aiOf(pipelineStages(opts));
  if (!ai.length) return null;
  const est = estimateStages(project, ai, { sourceIds: opts.sourceIds });
  const cost = est.total.cost_usd;
  const max = opts.maxCostUsd;
  if (max != null) {
    if (!(typeof max === 'number' && max >= 0)) throw new StudioError('max_cost_usd must be a number >= 0', { code: 'BAD_REQUEST', status: 400 });
    if (cost == null && !opts.allowUnpriced) throw new StudioError(`max_cost_usd is set but the cost cannot be estimated (unpriced model(s) in: ${est.total.unpriced_stages.join(', ')}); add prices to the provider or pass allow_unpriced`, { code: 'COST_LIMIT', status: 402, details: { estimate: est } });
    if (cost != null && cost > max) throw new StudioError(`estimated cost $${cost} exceeds max_cost_usd $${max}`, { code: 'COST_LIMIT', status: 402, details: { estimate: est } });
  }
  if (est.within_caps === false) throw new StudioError(`estimated cost $${cost} exceeds the remaining spend-cap budget ($${est.remaining_budget_usd}); raise the cap or run a smaller selection`, { code: 'COST_LIMIT', status: 402, details: { estimate: est } });
  return est;
}
export function runPipeline(project, opts = {}) {
  const stages = pipelineStages(opts);
  const extra = { ...(opts.extra ?? {}) };
  if (opts.allowUnpriced) for (const s of aiOf(stages)) extra[s] = { ...(extra[s] ?? {}), allow_unpriced: true };
  return runStages(project, stages, { ...opts, extra, autoAi: false });
}

export async function detectRange(project, { sourceId, range, overrides, signal }) {
  if (!range) throw badRequest('range required');
  const results = await runStages(project, ['detect'], { sourceIds: [project.resolveSourceId(sourceId)], overrides: { detect: overrides }, signal, extra: { detect: { range } } });
  const bad = results.find((r) => r.status === 'failed');
  if (bad) throw new Error(bad.error);
  return results;
}

export async function retryFailed(project, opts = {}) {
  const runner = runnerFor(project);
  const failed = runner.failedRuns();
  if (!failed.length) return [];
  const results = [];
  const bySource = new Map();
  for (const f of failed) { const sid = f.scope.split('@')[0]; if (!bySource.has(f.stage)) bySource.set(f.stage, new Set()); if (sid) bySource.get(f.stage).add(sid); }
  const stages = [...bySource.keys()];
  const sids = [...new Set([...bySource.values()].flatMap((s) => [...s]))];
  results.push(...await runStages(project, stages, { ...opts, sourceIds: sids.length ? sids : undefined }));
  return results;
}

export function pipelineStatus(project) {
  const runner = runnerFor(project);
  const latest = project.db.all(`SELECT id,stage,scope,status,progress,message,error,attempt,started_at,finished_at FROM stage_runs
    WHERE id IN (SELECT MAX(id) FROM stage_runs GROUP BY stage, scope) ORDER BY stage, scope`);
  return { stages: [...runner.stages.keys()], default_pipeline: DEFAULT_PIPELINE, latest_runs: latest, failed: runner.failedRuns().map((r) => ({ id: r.id, stage: r.stage, scope: r.scope, error: r.error })) };
}
export function stageRuns(project, { stage, scope, limit = 100, status } = {}) {
  const w = [], p = [];
  if (stage) { w.push('stage=?'); p.push(stage); }
  if (scope) { w.push('scope=?'); p.push(scope); }
  if (status) { w.push('status=?'); p.push(status); }
  return project.db.all(`SELECT * FROM stage_runs ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...p, Math.min(limit, 1000))
    .map((r) => ({ ...r, deps: r.deps ? JSON.parse(r.deps) : null, output: r.output ? JSON.parse(r.output) : null }));
}
