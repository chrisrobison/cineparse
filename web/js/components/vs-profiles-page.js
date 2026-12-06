import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast } from '../store.js';
import { prod, loadProfiles } from '../prod.js';
import { formDialog, confirmDialog } from '../ui.js';

const list = (s) => String(s || '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
const DEFAULT_KEY = { image: 'image_profile', video: 'video_profile', t2v: 't2v_profile' };

/** Generator profiles: limits and capabilities of the external tool a prompt is fitted to. Built-ins are generic only. */
class VsProfilesPage extends VsElement {
  init() {
    this.innerHTML = `<div class="page-pad prf"><div class="pagehead"><h1>Generator profiles</h1><span class="grow"></span><button class="btn btn-primary" data-a="new">New profile…</button></div>
      <div class="warn-box">The built-in profiles are <b>generic</b> defaults. They do not assert the real limits of any product. If you generate with a specific tool, add a profile with the limits you have verified yourself; prompts are then trimmed to that profile.</div>
      <div class="prf-list"></div>
      <div class="panel"><h2>Project defaults</h2><p class="dim small">Used when generating prompts. The Production page can switch profile per session without changing these.</p><div class="prf-def"></div></div></div>`;
    this.sub('prod:profiles', () => this.paint());
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => this.change(e));
    if (!prod.profilesLoaded) loadProfiles(); this.paint();
  }
  paint() {
    const el = this.querySelector('.prf-list');
    if (!prod.profilesLoaded) { el.innerHTML = '<div class="skeleton" style="height:100px"></div>'; return; }
    el.innerHTML = prod.profiles.map((p) => {
      const d = p.durations, defs = Object.entries(prod.profileDefaults).filter(([, v]) => v === p.id).map(([k]) => k);
      return `<section class="panel prf-card"><div class="prf-h"><h3>${esc(p.name)} <span class="mono dim small">${esc(p.id)}</span></h3>${p.builtin ? '<span class="chip">built-in, generic</span>' : '<span class="chip chip-warn">custom</span>'} <span class="chip">${esc(p.media)}</span>${defs.map((k) => `<span class="chip chip-ok">default ${k}</span>`).join(' ')}<span class="grow"></span>
          <button class="btn btn-sm" data-a="edit" data-id="${esc(p.id)}">${p.builtin ? 'Duplicate to edit…' : 'Edit…'}</button>${p.builtin ? '' : `<button class="btn btn-sm btn-danger-o" data-a="del" data-id="${esc(p.id)}">Delete</button>`}</div>
        <p class="small dim">${esc(p.description || '')}</p>
        <div class="prf-grid"><div class="kv"><span class="k">Max prompt</span><span class="v">${p.max_prompt_chars.toLocaleString()} chars</span></div><div class="kv"><span class="k">Negative prompt</span><span class="v">${p.supports_negative_prompt ? 'separate field' : 'not supported'}</span></div>
          <div class="kv"><span class="k">Reference images</span><span class="v">${p.reference_image_slots?.max ?? 0}${p.reference_image_slots?.roles?.length ? ` (${esc(p.reference_image_slots.roles.join(', '))})` : ''}</span></div>
          <div class="kv"><span class="k">Durations</span><span class="v">${d ? (d.allowed ? `${d.allowed.join(', ')} s` : `${d.min}&ndash;${d.max} s`) : 'n/a'}</span></div>
          <div class="kv"><span class="k">Aspect ratios</span><span class="v">${esc((p.aspect_ratios || []).join(', ') || 'unspecified')}</span></div>
          <div class="kv"><span class="k">Image to video</span><span class="v">${p.supports_image_to_video ? 'yes' : 'no'}</span></div><div class="kv"><span class="k">First and last frame</span><span class="v">${p.supports_first_last_frame ? 'yes' : 'no'}</span></div><div class="kv"><span class="k">Audio</span><span class="v">${p.supports_audio ? 'yes' : 'no'}</span></div></div>
        ${p.prompt_style?.notes ? `<p class="small">${esc(p.prompt_style.notes)}</p>` : ''}</section>`;
    }).join('');
    const sel = (cls, label, pred) => `<label class="fld">${label}<select data-def="${cls}">${prod.profiles.filter(pred).map((p) => `<option value="${esc(p.id)}" ${p.id === prod.profileDefaults[cls] ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>`;
    this.querySelector('.prf-def').innerHTML = `<div class="prf-defgrid">${sel('image', 'Image prompts (keyframes, references)', (p) => p.media === 'image')}${sel('video', 'Image-to-video prompts', (p) => p.media === 'video')}${sel('t2v', 'Text-to-video prompts', (p) => p.media === 'video')}</div>`;
  }
  async change(e) {
    const s = e.target.closest('[data-def]'); if (!s) return;
    try { await api.putConfig(state.slug, { production: { [DEFAULT_KEY[s.dataset.def]]: s.value } }); toast('Project default saved. Regenerate prompts to apply it.', 'success'); await loadProfiles(); } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
  }
  async form(p, { create }) {
    const rs = p.reference_image_slots || { max: 0, roles: [] }, d = p.durations;
    const v = await formDialog({ title: create ? 'New profile' : `Edit ${p.name}`, wide: true, okLabel: create ? 'Create' : 'Save', fields: [
      { name: 'id', label: 'Id (lowercase letters, digits, - _ .)', value: create ? '' : p.id, required: true, help: create ? '' : 'The id cannot change.' },
      { name: 'name', label: 'Name', value: p.name, required: true }, { name: 'media', label: 'Media', type: 'select', value: p.media, options: [['video', 'video'], ['image', 'image']] },
      { name: 'description', label: 'Description', value: p.description || '' },
      { name: 'max_prompt_chars', label: 'Max prompt characters (50-100000)', type: 'number', value: p.max_prompt_chars, min: 50, max: 100000, required: true },
      { name: 'neg', label: 'Has a separate negative prompt field', type: 'checkbox', value: p.supports_negative_prompt },
      { name: 'ref_max', label: 'Reference image slots (0-32)', type: 'number', value: rs.max, min: 0, max: 32 }, { name: 'ref_roles', label: 'Slot roles (comma separated; empty = any)', value: (rs.roles || []).join(', ') },
      { name: 'dur_min', label: 'Shortest clip (seconds; video only)', type: 'number', value: d?.min ?? '', step: 0.5 }, { name: 'dur_max', label: 'Longest clip (seconds)', type: 'number', value: d?.max ?? '', step: 0.5 },
      { name: 'dur_allowed', label: 'Only these durations (comma separated seconds; optional)', value: (d?.allowed || []).join(', ') },
      { name: 'aspects', label: 'Aspect ratios (W:H, comma separated)', value: (p.aspect_ratios || []).join(', ') },
      { name: 'i2v', label: 'Supports image to video', type: 'checkbox', value: p.supports_image_to_video }, { name: 'flf', label: 'Supports first and last frame', type: 'checkbox', value: p.supports_first_last_frame }, { name: 'audio', label: 'Supports audio', type: 'checkbox', value: p.supports_audio },
      { name: 'notes', label: 'Notes', type: 'textarea', rows: 2, value: p.prompt_style?.notes || '' }],
      validate: (f) => (f.media === 'video' && f.dur_min != null && f.dur_max != null && f.dur_max < f.dur_min ? 'Longest clip must be at least the shortest' : '') });
    if (!v) return;
    const body = { id: v.id.trim(), name: v.name.trim(), media: v.media, description: v.description, max_prompt_chars: v.max_prompt_chars, supports_negative_prompt: v.neg, reference_image_slots: { max: v.ref_max || 0, roles: list(v.ref_roles) },
      durations: v.media === 'video' && v.dur_min && v.dur_max ? { min: v.dur_min, max: v.dur_max, allowed: list(v.dur_allowed).length ? list(v.dur_allowed).map(Number) : null } : null,
      aspect_ratios: list(v.aspects), supports_image_to_video: v.i2v, supports_first_last_frame: v.flf, supports_audio: v.audio, prompt_style: { ...(p.prompt_style || {}), notes: v.notes } };
    try { if (create) await api.createProfile(state.slug, body); else await api.putProfile(state.slug, p.id, body); toast('Profile saved', 'success'); await loadProfiles(); } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
  }
  async click(e) {
    const a = e.target.closest('[data-a]'); if (!a) return;
    const p = prod.profiles.find((x) => x.id === a.dataset.id);
    if (a.dataset.a === 'new') return this.form({ name: '', media: 'video', max_prompt_chars: 1000, supports_negative_prompt: false, reference_image_slots: { max: 1, roles: [] }, durations: { min: 5, max: 10 }, aspect_ratios: ['16:9', '4:3'], prompt_style: {} }, { create: true });
    if (!p) return;
    if (a.dataset.a === 'edit') return p.builtin ? this.form({ ...p, id: '', name: `${p.name} (copy)` }, { create: true }) : this.form(p, { create: false });
    if (a.dataset.a === 'del') { if (!(await confirmDialog({ title: `Delete profile "${p.name}"?`, message: 'Prompts already fitted to it keep their text. Projects defaults pointing at it must be changed first.', confirmLabel: 'Delete', danger: true }))) return; try { await api.deleteProfile(state.slug, p.id); toast('Profile deleted', 'success'); await loadProfiles(); } catch (er) { toast(er.message, 'error', { timeout: 9000 }); } }
  }
}
customElements.define('vs-profiles-page', VsProfilesPage);
