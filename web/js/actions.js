// Mutating operations: shot edits and processing jobs. All errors surface as toasts.
import { api } from './api.js';
import { state, bus, toast, source, selectedShot, shotPos, shotAt, refreshShots, refreshStatus, frameDur } from './store.js';
import { confirmDialog } from './ui.js';
import { pad4 } from './util/time.js';

async function guarded(label, fn, pendKey) {
  if (pendKey) { state.pending.set(pendKey, 'pending'); bus.emit('pending'); }
  try {
    const r = await fn();
    if (pendKey) state.pending.delete(pendKey);
    await refreshShots();
    bus.emit('pending');
    return r;
  } catch (e) {
    if (pendKey) { state.pending.set(pendKey, 'error'); bus.emit('pending'); setTimeout(() => { state.pending.delete(pendKey); bus.emit('pending'); }, 2500); }
    toast(`${label}: ${e.message}`, 'error');
    return null;
  }
}
const slug = () => state.slug;
const needJobIdle = () => {
  if (state.job.running) { toast(`A ${state.job.job?.kind || ''} job is running. Wait for it or cancel it first.`, 'warn'); return false; }
  return true;
};

export async function splitAtPlayhead(t = state.time) {
  if (!needJobIdle()) return;
  const sh = shotAt(t);
  if (!sh) return toast('No shot at the playhead', 'warn');
  const eps = frameDur() * 0.5;
  if (t - sh.start < eps || sh.end - t < eps) return toast('Move the playhead inside the shot (not on its first/last frame) to split', 'warn');
  const r = await guarded('Split failed', () => api.split(slug(), sh.id, t), sh.id);
  if (r) toast(`Split shot ${pad4(sh.index)} at the playhead`, 'success');
  return r;
}
export async function insertBoundaryAt(t = state.time) {
  if (!needJobIdle()) return;
  const sh = shotAt(t);
  if (sh && (t - sh.start < frameDur() * 0.5 || sh.end - t < frameDur() * 0.5)) return toast('A boundary already exists there; pick a point inside a shot', 'warn');
  const r = await guarded('Insert boundary failed', () => api.insertBoundary(slug(), state.sourceId || source()?.id, t), sh?.id);
  if (r) toast('Boundary inserted', 'success');
  return r;
}
export async function mergeShot(id, direction) {
  if (!needJobIdle()) return;
  const i = shotPos(id), sh = state.byId.get(id);
  const other = state.shots[i + (direction === 'prev' ? -1 : 1)];
  if (!other) return toast(`There is no ${direction === 'prev' ? 'previous' : 'next'} shot to merge with`, 'warn');
  const ok = await confirmDialog({
    title: 'Merge shots?',
    message: `Merge shot ${pad4(sh.index)} with ${direction === 'prev' ? 'previous' : 'next'} shot ${pad4(other.index)}? The merged shot becomes "manual" and its reference frames are removed until re-extracted. There is no undo.`,
    confirmLabel: 'Merge', danger: true,
  });
  if (!ok) return;
  const r = await guarded('Merge failed', () => api.merge(slug(), id, direction), id);
  if (r) toast('Shots merged', 'success');
  return r;
}
export async function removeBoundaryOf(id) {
  if (!needJobIdle()) return;
  const sh = state.byId.get(id);
  if (!sh || shotPos(id) <= 0) return toast('The first shot has no boundary to remove', 'warn');
  const ok = await confirmDialog({
    title: 'Remove boundary?',
    message: `Remove the boundary at the start of shot ${pad4(sh.index)} (${sh.start_timecode}); it will be merged into the previous shot. There is no undo.`,
    confirmLabel: 'Remove boundary', danger: true,
  });
  if (!ok) return;
  const r = await guarded('Remove boundary failed', () => api.removeBoundary(slug(), sh.source_id, sh.start), id);
  if (r) toast('Boundary removed', 'success');
  return r;
}
/** Move the boundary at the start of `id` to `time` (shared with the previous shot). */
export async function moveBoundary(id, time) {
  if (!needJobIdle()) return null;
  return guarded('Move boundary failed', () => api.move(slug(), id, 'start', time), id);
}
export async function setReview(ids, review_status) {
  const list = [...ids];
  const r = await guarded('Update failed', () => Promise.all(list.map((id) => api.patchShot(slug(), id, { review_status }))));
  if (r) toast(`${list.length} shot${list.length > 1 ? 's' : ''} set to "${review_status}"`, 'success');
  return r;
}
export const patchShot = (id, body) => guarded('Update failed', () => api.patchShot(slug(), id, body));

export async function reExtract(ids) {
  if (!needJobIdle()) return;
  const list = [...ids];
  try {
    for (const id of list) {
      const sh = state.byId.get(id);
      await api.invalidate(slug(), { source: sh.source_id, from: sh.start + 1e-3, to: sh.end - 1e-3, stages: ['frames', 'contact_sheets', 'previews'] });
    }
    await api.extract(slug(), { shots: list });
    toast(`Re-extracting frames for ${list.length} shot${list.length > 1 ? 's' : ''}`, 'info');
  } catch (e) { toast(`Re-extract failed: ${e.message}`, 'error'); }
  refreshShots();
}

// ---------------------------------------------------------------- jobs
async function job(label, fn) {
  if (!needJobIdle()) return null;
  try { const r = await fn(); await refreshStatus(); return r; } catch (e) { toast(`${label}: ${e.message}`, 'error'); return null; }
}
const src = () => (state.sources.length > 1 ? { source: state.sourceId } : {});
export const runPipeline = (opts = {}) => job('Pipeline', () => api.pipelineRun(slug(), opts));
export const runDetect = (body = {}) => job('Detect', () => api.detect(slug(), { ...src(), ...body }));
export const runExtract = (body = {}) => job('Extract', () => api.extract(slug(), body));
export const runSheets = (body = {}) => job('Contact sheets', () => api.sheets(slug(), body));
export const runAudio = (body = {}) => job('Audio', () => api.audio(slug(), body));
export const runProxy = (body = {}) => job('Proxy', () => api.proxy(slug(), body));
export const retryFailed = () => job('Retry', () => api.pipelineRetry(slug(), {}));
export async function cancelJob() {
  try { await api.cancel(slug()); } catch (e) { toast(`Cancel: ${e.message}`, 'error'); }
}
export async function redetectRange(range, config, persist, extra = {}) {
  return job('Re-detect', () => api.detect(slug(), { ...src(), ...extra, range: { from: range.from, to: range.to }, config, persist: !!persist }));
}
export { selectedShot };
