// Phase 4 section of project.json: generation jobs/estimates/credits, continuity validations, assembly runs, series links, settings. Derived from the tables
// (never read back as truth). No secrets exist in these tables (signed upload URLs are never stored); the raw submit blob of a job is left out.
import { unj } from '../db/db.js';
import { redactSecrets } from '../util/stable.js';

const rows = (project, sql) => project.db.all(sql);
export function buildPhase4Json(project) {
  return redactSecrets({
    note: 'Phase 4 data: OpenArt generation jobs (with the exact params sent and drift flags), estimates, the credit ledger, continuity validations, assembly runs (reports), series bible links. credits_actual is the approximate account balance delta.',
    settings: { generation: project.config('generation'), validate: project.config('validate'), assemble: project.config('assemble'), batch: project.config('batch') },
    generation_jobs: rows(project, 'SELECT * FROM generation_jobs ORDER BY created_at, id').map(({ raw, ...r }) => ({ ...r, params: unj(r.params), refs: unj(r.refs), plan: unj(r.plan), outputs: unj(r.outputs), take_ids: unj(r.take_ids), drift: unj(r.drift), notes: unj(r.notes) })),
    generation_estimates: rows(project, 'SELECT id, kind, job_ids, credits_total, balance, status, created_at, expires_at, used_at FROM generation_estimates ORDER BY created_at').map((r) => ({ ...r, job_ids: unj(r.job_ids) })),
    credit_ledger: rows(project, 'SELECT * FROM credit_ledger ORDER BY id'),
    take_validations: rows(project, 'SELECT * FROM take_validations ORDER BY take_id, id').map((r) => ({ ...r, summary: unj(r.summary), checks: unj(r.checks), versions: unj(r.versions) })),
    assembly_runs: rows(project, 'SELECT * FROM assembly_runs ORDER BY created_at, id').map((r) => ({ ...r, scope: unj(r.scope), options: unj(r.options), report: unj(r.report) })),
    series_links: rows(project, 'SELECT stable_id, asset_id, kind, origin, bible_hash, updated_at FROM series_links ORDER BY stable_id'),
  });
}
