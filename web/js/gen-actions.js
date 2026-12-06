// Job-level actions shared by the Production strip and the Generation console. None of them can spend without the user's explicit confirmation:
// cancel/fetch/reconcile/resume only act on jobs that already exist; "retry" opens the estimate flow again; "resubmit" is gated by a verification checkbox.
import { api } from './api.js';
import { state, toast } from './store.js';
import { dialog, confirmDialog, openGenerate } from './ui.js';
import { gen, loadJobs, loadLedger, CR, crn } from './gen.js';
import { esc } from './util/dom.js';

const say = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, 'error', { timeout: 12000 }); return null; } };

export const cancelGenJob = say(async (job) => {
  const spent = ['submitted', 'running', 'unknown'].includes(job.status);
  const ok = await confirmDialog({
    title: spent ? 'Request cancellation (best effort)?' : 'Cancel this job?', confirmLabel: spent ? 'Request cancel' : 'Cancel job', cancelLabel: 'Keep it',
    message: spent ? 'This job was already sent to OpenArt and its credits were charged. The connector has no cancel tool, so this only stops the app from waiting: the job becomes "unknown" and may still complete and be charged. Nothing is refunded.' : 'The job has not been sent to OpenArt yet. Nothing was spent and nothing will be.', danger: spent });
  if (!ok) return null;
  const r = await api.genCancel(state.slug, job.id);
  toast(spent ? 'Cancellation requested; the job may still finish (best effort)' : 'Job cancelled; nothing was spent', 'warn');
  loadJobs(); loadLedger(); return r;
});
export const fetchGenJob = say(async (job) => {
  const r = await api.genFetch(state.slug, job.id);
  toast(`Checked OpenArt: ${r.creation_status || r.job?.status}. ${r.job?.take_ids?.length ? `${r.job.take_ids.length} take(s) imported.` : 'No take imported yet.'}`, 'info', { timeout: 6000 });
  loadJobs(); return r;
});
export const reconcileGen = say(async () => {
  const r = await api.genReconcile(state.slug);
  const still = r.still_unknown || [];
  toast(`Reconcile: ${r.checked} checked, ${(r.adopted || []).length} re-attached, ${(r.completed || []).length} completed, ${(r.failed || []).length} failed${still.length ? `, ${still.length} still unknown (${still.map((x) => x.why).join('; ')})` : ''}`, still.length ? 'warn' : 'success', { timeout: 12000 });
  loadJobs(); loadLedger(); return r;
});
/** Resolve an `unknown` job manually: adopt an OpenArt creation id, abandon, or resubmit after verifying nothing was created. */
export const resolveGenJob = say(async (job) => {
  const v = await dialog({ title: `Resolve unknown job ${job.id}`, wide: true, okLabel: 'Apply', danger: false,
    html: `<p class="small">The outcome of this job's submit is not known (${esc(job.error || 'timeout or lost result')}). It is counted as possibly charged (${CR(job.credits_est)} estimated) and is never resubmitted automatically. Try <b>Reconcile</b> first; it looks for the creation in your OpenArt history.</p>
      <label class="fld-bool"><input type="radio" name="action" value="adopt" checked> Adopt an OpenArt creation I found: it becomes this job's result</label>
      <label class="fld"><span class="small">OpenArt creation (history) id</span><input type="text" name="history_id" autocomplete="off" placeholder="history id"></label>
      <label class="fld-bool"><input type="radio" name="action" value="abandon"> Abandon: stop tracking this job (no result; it stays counted as spent)</label>
      <label class="fld-bool"><input type="radio" name="action" value="resubmit"> Resubmit: send it again. <b class="bad">This spends ${CR(job.credits_est)} again.</b></label>
      <label class="fld-bool"><input type="checkbox" name="verified"> I verified in OpenArt that NO creation exists for this job (required for resubmit)</label>`,
    validate: (vals) => (vals.action === 'adopt' && !String(vals.history_id || '').trim() ? 'Enter the OpenArt creation id to adopt' : vals.action === 'resubmit' && !vals.verified ? 'Tick the verification box before resubmitting' : '') });
  if (!v) return null;
  const { action, history_id } = v.values;
  if (action === 'resubmit' && !(await confirmDialog({ title: `Resubmit and spend ${crn(job.credits_est)} credits?`, confirmLabel: `Spend ${crn(job.credits_est)} credits`, danger: true, message: `Job ${job.id} (${job.model} ${job.mode}) is sent to OpenArt again. You verified that no earlier creation exists. This charges about ${CR(job.credits_est)} again.` }))) return null;
  const r = await api.genResolve(state.slug, job.id, action === 'adopt' ? { action, history_id: history_id.trim() } : { action });
  toast(`Job ${job.id}: ${action} applied (${r.job?.status})`, 'success'); loadJobs(); loadLedger(); return r;
});
export const resumeGen = say(async () => {
  const waiting = [...gen.jobs.values()].filter((j) => j.status === 'confirmed');
  const credits = waiting.reduce((n, j) => n + (j.credits_est || 0), 0);
  const ok = await confirmDialog({ title: `Resume ${waiting.length} confirmed job(s)?`, confirmLabel: `Resume (${crn(credits)} credits)`, danger: true,
    message: `These ${waiting.length} job(s) were already confirmed${waiting.some((j) => j.blocked === 'credit_cap') ? ' and stopped at the credit cap' : ''}. Resuming sends them to OpenArt and spends about ${CR(credits)} (estimates). Prices and caps are checked again first; unknown jobs are reconciled before anything is resent.` });
  if (!ok) return null;
  const r = await api.genResume(state.slug); toast('Resumed: remaining confirmed jobs are being sent', 'success'); loadJobs(); return r;
});
/** Retry = a fresh estimate with the same settings; the user must confirm again. */
export function retryGenJob(job) {
  openGenerate({ kind: job.asset_id ? 'asset' : 'shot', shotIds: job.shot_id ? [job.shot_id] : undefined, assetId: job.asset_id || undefined, promptKind: job.prompt_kind, model: job.model, mode: job.mode, count: job.plan?.count || 1, title: `Retry ${job.id}: estimate again` });
}
