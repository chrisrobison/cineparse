// Phase 4 REST routes: continuity validation. Documented in docs/API.md ("Continuity validation").
import * as V from '../production/validation.js';
import { badRequest } from '../util/errors.js';

export function addValidationRoutes({ add, proj }) {
  const P = '/api/projects/:p';
  const b = (ctx) => ctx.body ?? {};
  const opts = (ctx) => ({ force: b(ctx).force === true, ai: b(ctx).ai === false ? false : 'auto', all: b(ctx).all === true });
  add('POST', `${P}/validate/estimate`, async (ctx) => {
    const p = proj(ctx); const o = b(ctx);
    const ids = o.takes ?? (o.shot_id ? p.db.all('SELECT id FROM takes WHERE shot_id=? AND media_id IS NOT NULL', o.shot_id).map((r) => r.id) : null);
    if (!ids?.length) throw badRequest('takes[] or shot_id required');
    return { body: { estimate: V.estimateValidation(p, ids) } };
  });
  add('POST', `${P}/validate/takes/:id`, async (ctx) => ({ body: { validation: await V.validateTake(proj(ctx), ctx.params.id, opts(ctx)) } }));
  add('GET', `${P}/validate/takes/:id`, async (ctx) => ({ body: { validation: V.latestValidation(proj(ctx), ctx.params.id) } }));
  add('POST', `${P}/validate/takes/:id/override`, async (ctx) => ({ body: { validation: V.overrideValidation(proj(ctx), ctx.params.id, b(ctx)) } }));
  add('POST', `${P}/validate/shots/:id`, async (ctx) => ({ body: await V.validateShot(proj(ctx), ctx.params.id, opts(ctx)) }));
  add('GET', `${P}/validate/shots/:id`, async (ctx) => ({ body: V.shotSummary(proj(ctx), ctx.params.id) }));
  add('POST', `${P}/validate/scenes/:id`, async (ctx) => ({ body: await V.validateScene(proj(ctx), ctx.params.id, opts(ctx)) }));
  add('GET', `${P}/validate/scenes/:id`, async (ctx) => ({ body: V.sceneSummary(proj(ctx), ctx.params.id) }));
  add('GET', `${P}/validate`, async (ctx) => ({ body: { validations: V.listValidations(proj(ctx), ctx.query) } }));
}
