// Phase 4 REST routes: automatic assembly. Documented in docs/API.md ("Automatic assembly").
import * as A from '../production/assemble.js';
import { runStages } from '../pipeline.js';

export function addAssembleRoutes({ add, proj, idle, startJob }) {
  const P = '/api/projects/:p';
  const b = (ctx) => ctx.body ?? {};
  const slim = (plan) => ({ width: plan.width, height: plan.height, total: plan.total, key: plan.key, options: { fit: plan.cfg.fit, aspect_fit: plan.cfg.aspect_fit, audio: plan.cfg.audio, transitions: plan.cfg.transitions, missing: plan.cfg.missing, fallback: plan.cfg.fallback, fps: plan.cfg.fps, codec: plan.cfg.codec, crf: plan.cfg.crf }, scope: plan.scope, timeline: plan.timeline, chapters: plan.chapters });
  add('POST', `${P}/assemble/plan`, async (ctx) => ({ body: { plan: slim(A.planAssembly(proj(ctx), b(ctx))) } }));
  add('POST', `${P}/assemble/run`, async (ctx) => { const p = proj(ctx); idle(p); A.planAssembly(p, b(ctx)); return startJob(p, 'assemble', ({ signal }) => runStages(p, ['assemble'], { signal, extra: { assemble: b(ctx) }, force: b(ctx).force === true ? ['assemble'] : false })); });
  add('GET', `${P}/assemble/runs`, async (ctx) => ({ body: { runs: A.listRuns(proj(ctx)) } }));
  add('GET', `${P}/assemble/runs/:id`, async (ctx) => ({ body: { run: A.getRun(proj(ctx), ctx.params.id) } }));
  add('GET', `${P}/assemble/runs/:id/diff`, async (ctx) => ({ body: { diff: A.diffRun(proj(ctx), ctx.params.id, { tolerance: ctx.query.tolerance ? Number(ctx.query.tolerance) : undefined }) } }));
  add('POST', `${P}/assemble/export`, async (ctx) => ({ body: A.exportAssembly(proj(ctx), b(ctx).format, { run_id: b(ctx).run_id ?? 'latest' }) }));
}
