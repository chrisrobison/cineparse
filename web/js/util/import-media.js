// Importing generated media (server-side path or browser upload) for a shot or an asset, with generation metadata.
import { api } from '../api.js';
import { state, toast } from '../store.js';
import { dialog, pickFile } from '../ui.js';
import { esc } from './dom.js';
import { promptsOf, KIND_LABEL, loadTakes, loadPrompts } from '../prod.js';

const IMG_VID = 'image/*,video/*,.mp4,.mov,.webm,.mkv,.png,.jpg,.jpeg,.webp';

/** Ask where the file comes from. Resolves { path } | { files:[File] } | null. */
export async function chooseSource({ accept = IMG_VID, imagesToo = true } = {}) {
  const how = await dialog({ title: 'Import generated media', message: 'Generate with any external tool, then bring the result here. The original file is copied into the project and never modified.', actions: [{ id: 'cancel', label: 'Cancel', cancel: true }, { id: 'server', label: 'Pick a file on this machine (server)…' }, { id: 'upload', label: 'Upload from the browser…', primary: true }] });
  if (!how) return null;
  if (how.action === 'server') {
    const path = await pickFile({ title: 'Choose a generated file on the server', hint: imagesToo ? 'Only videos are listed. To import an image, type or paste its full path below.' : '' });
    return path ? { path } : null;
  }
  const files = await new Promise((resolve) => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.multiple = true; inp.accept = accept;
    inp.onchange = () => resolve([...inp.files]); inp.oncancel = () => resolve([]); inp.click();
  });
  return files.length ? { files } : null;
}

/**
 * Collect metadata and import. target: { shotId } | { assetId }. source: { path } | { files }.
 * Resolves the list of results (each { media, take, duplicate, reference }) or null when cancelled.
 */
export async function importMedia(target, source, { presetPrompt } = {}) {
  const shotPrompts = target.shotId ? [...promptsOf('shot', target.shotId).values()] : [];
  const names = source.path ? [source.path.split('/').pop()] : source.files.map((f) => f.name);
  const fields = [
    { name: 'generator', label: 'Generator / tool', placeholder: 'e.g. the app or site you used', help: 'Free text; kept in the take record.' },
    { name: 'model', label: 'Model', placeholder: 'optional' },
    { name: 'seed', label: 'Seed', placeholder: 'optional' },
    { name: 'rating', label: 'Rating (1-5, optional)', type: 'number', min: 1, max: 5, step: 1 },
    { name: 'notes', label: 'Notes', type: 'textarea', rows: 2 },
  ];
  if (target.shotId) {
    fields.unshift({ name: 'prompt', label: 'Prompt used', type: 'select', value: presetPrompt || '', options: [['', '(none / not recorded)'], ...shotPrompts.map((p) => [`${p.id}@${p.version}`, `${KIND_LABEL[p.kind] || p.kind}, ${p.id} v${p.version} (${p.author})`])], help: 'Links the take to the exact prompt version, so you can see which wording produced it.' });
    fields.push({ name: 'status', label: 'Initial status', type: 'select', value: 'generated', options: [['generated', 'generated (default)'], ['pending', 'pending'], ['approved', 'approved'], ['rejected', 'rejected']], help: 'Where the take starts in the workflow. Choosing it (star) in the Takes panel still approves it.' });
  } else {
    const ap = [...promptsOf('asset', target.assetId).values()];
    if (ap.length) fields.unshift({ name: 'prompt', label: 'Reference prompt used', type: 'select', value: presetPrompt || '', options: [['', '(none / not recorded)'], ...ap.map((p) => [`${p.id}@${p.version}`, `${KIND_LABEL[p.kind] || p.kind}, ${p.id} v${p.version} (${p.author})`])], help: 'Records which reference-image prompt produced this file.' });
    fields.push({ name: 'role', label: 'Reference role', type: 'select', value: 'reference', options: [['reference', 'reference'], ['turnaround', 'turnaround'], ['establishing', 'establishing']] });
    fields.push({ name: 'primary', label: 'Make it the primary reference', type: 'checkbox', value: false });
  }
  const v = await dialog({ title: `Import ${names.length > 1 ? `${names.length} files` : names[0]}`, message: target.shotId ? `Attach to shot ${target.shotId} as a take.` : `Attach to ${target.assetId} as reference media.`, fields, okLabel: 'Import' });
  if (!v) return null;
  const f = v.values, [pid, pver] = String(f.prompt || '').split('@');
  const results = [];
  for (const item of source.path ? [source.path] : source.files) {
    try {
      let r;
      if (typeof item === 'string') {
        r = await api.mediaImport(state.slug, { path: item, shot_id: target.shotId, asset_id: target.assetId, generator: f.generator || undefined, model: f.model || undefined, seed: f.seed || undefined, notes: f.notes || undefined, rating: f.rating || undefined, prompt_id: pid || undefined, prompt_version: pver ? Number(pver) : undefined, role: f.role, primary: target.assetId ? !!f.primary : undefined, status: f.status || undefined });
      } else {
        r = await api.uploadMedia(state.slug, item, { shot_id: target.shotId, asset_id: target.assetId, generator: f.generator, model: f.model, seed: f.seed, notes: f.notes, rating: f.rating, prompt_id: pid, prompt_version: pver, role: f.role, primary: target.assetId ? !!f.primary : undefined, status: f.status });
      }
      results.push(r);
      toast(`${esc(typeof item === 'string' ? item.split('/').pop() : item.name)}: ${r.duplicate ? 'already in the project (existing media reused)' : 'imported'}${r.take ? `, take #${r.take.take_no}` : ''}`, r.duplicate ? 'warn' : 'success');
    } catch (e) { toast(`Import failed: ${e.message}`, 'error', { timeout: 10000 }); }
  }
  loadTakes(); loadPrompts();
  return results;
}
