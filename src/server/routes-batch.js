// Phase 4 REST routes: batches (workspace level) and the series bible (project level). Documented in docs/API.md.
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { badRequest, StudioError } from '../util/errors.js';
import * as B from '../batch.js';
import * as S from '../production/series.js';

export function addBatchRoutes({ add, proj, workspace, inRoots, fsRoots }) {
  const b = (ctx) => ctx.body ?? {};
  const roots = () => fsRoots();
  const allowed = (paths) => {
    for (const raw of [paths].flat()) {
      const str = String(raw ?? ''); if (!str) throw badRequest('path/glob required');
      const i = str.search(/[*?]/);
      const dir = i < 0 ? str : dirname(str.slice(0, i) + 'x');
      let real; try { real = realpathSync(resolve(dir)); } catch { throw badRequest(`not found: ${dir}`); }
      if (!inRoots(real, roots())) throw new StudioError(`path is outside the browsable roots (set VIDEO_STUDIO_ROOTS to change them): ${raw}`, { code: 'FORBIDDEN', status: 403 });
    }
  };
  add('POST', '/api/batches/import', async (ctx) => { const o = b(ctx); const input = o.paths ?? o.path ?? o.glob; allowed(input ?? ''); return { status: 201, body: { batch: B.batchView(workspace, B.importBatch(workspace, { input, name: o.name, stages: o.stages, concurrency: o.concurrency }).id) } }; });
  add('GET', '/api/batches', async () => ({ body: { batches: B.listBatches(workspace) } }));
  add('GET', '/api/batches/:id', async (ctx) => ({ body: { batch: B.batchView(workspace, ctx.params.id) } }));
  add('POST', '/api/batches/:id/estimate', async (ctx) => ({ body: { estimate: await B.estimateBatch(workspace, ctx.params.id, { stages: b(ctx).stages, generate: b(ctx).generate }) } }));
  add('POST', '/api/batches/:id/run', async (ctx) => ({ status: 202, body: B.startBatch(workspace, ctx.params.id, { stages: b(ctx).stages, concurrency: b(ctx).concurrency, confirm_estimate_id: b(ctx).confirm_estimate_id }) }));
  add('POST', '/api/batches/:id/cancel', async (ctx) => ({ body: { batch: B.cancelBatch(workspace, ctx.params.id) } }));
  add('POST', '/api/batches/:id/retry', async (ctx) => ({ body: B.retryItems(workspace, ctx.params.id, b(ctx).items) }));
  add('POST', '/api/batches/:id/items/:item/cancel', async (ctx) => ({ body: B.cancelItem(workspace, ctx.params.id, ctx.params.item) }));
  add('POST', '/api/batches/:id/items/:item/retry', async (ctx) => ({ body: B.retryItems(workspace, ctx.params.id, [ctx.params.item]) }));
  add('GET', '/api/batches/:id/summary', async (ctx) => ({ body: { summary: B.summaryOf(workspace, B.loadBatch(workspace, ctx.params.id)) } }));

  const P = '/api/projects/:p';
  add('POST', `${P}/series/export`, async (ctx) => {
    const p = proj(ctx); const o = b(ctx);
    const bible = S.exportSeries(p, { styleId: o.style_id, types: o.types, name: o.name });
    const dir = p.ensureDir('exports'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'series-bible.json'), JSON.stringify(bible, null, 2));
    return { body: { bible, rel: 'exports/series-bible.json', url: `/media/${p.slug}/exports/series-bible.json` } };
  });
  add('POST', `${P}/series/import`, async (ctx) => ({ body: S.importSeries(proj(ctx), b(ctx).bible, { dry_run: b(ctx).dry_run === true, accept: b(ctx).accept ?? [], style_id: b(ctx).style_id }) }));
  add('GET', `${P}/series/links`, async (ctx) => ({ body: { links: S.listLinks(proj(ctx)) } }));
}
