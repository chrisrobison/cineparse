import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, goEntity } from '../store.js';
import { prod, loadStyles, loadPrompts, generatePrompts, tryApi } from '../prod.js';
import { formDialog, dialog, confirmDialog } from '../ui.js';
import { ago } from '../util/time.js';
import { download } from '../util/fmt.js';

const TEXT = [['medium', 'Medium', 'The overall form of the footage, e.g. "photorealistic live-action cinematography".', 3], ['lens_film_look', 'Camera and film look', 'Lens, depth of field, grain.', 2], ['color_grade', 'Color', 'Palette and grade.', 2], ['lighting_approach', 'Lighting', 'How scenes are lit.', 2], ['texture_materials', 'Textures and materials', 'Surfaces, skin, fabric.', 2], ['era_genre_tone', 'Tone (era / genre)', 'Mood and genre.', 2], ['additions', 'Additions', 'Anything else every prompt should carry.', 2]];
const FAMILIES = ['character', 'location', 'prop', 'vehicle', 'creature'];
/** The same sentence pattern the server renders; the server's text is authoritative and shown after saving. */
export function previewStyle(f) {
  const bits = [f.medium && f.medium.replace(/[.\s]+$/, '') + '.'];
  if (f.lens_film_look) bits.push(`Camera and film look: ${f.lens_film_look}.`);
  if (f.color_grade) bits.push(`Color: ${f.color_grade}.`);
  if (f.lighting_approach) bits.push(`Lighting: ${f.lighting_approach}.`);
  if (f.texture_materials) bits.push(`Textures and materials: ${f.texture_materials}.`);
  if (f.era_genre_tone) bits.push(`Tone: ${f.era_genre_tone}.`);
  if (f.additions) bits.push(f.additions);
  return bits.filter(Boolean).join(' ');
}
const lines = (s) => String(s || '').split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

/** Styles: presets and custom styles, structured editor with preview, versions, project-active style. */
class VsStylesPage extends VsElement {
  init() {
    this.cur = null; this.hist = null; this.viewVer = null;
    this.innerHTML = `<div class="page-pad sty"><div class="pagehead"><h1>Styles</h1><span class="dim small">The visual style every prompt is written in. Built-in presets are read-only; duplicate one to customise it.</span><span class="grow"></span><button class="btn" data-a="new">New style…</button><button class="btn" data-a="export">Export styles JSON</button></div>
      <div class="sty-cols"><div class="sty-list" role="listbox" aria-label="Styles"></div><div class="sty-detail"></div></div></div>`;
    this.sub('prod:styles', () => this.paint());
    this.sub('route', () => this.select());
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'input', (e) => { if (e.target.closest('.sty-form')) this.paintPreview(); });
    if (!prod.stylesLoaded) loadStyles(); this.paint();
  }
  get id() { return state.route.entity || prod.activeStyle || prod.styles[0]?.id || null; }
  paint() {
    const list = this.querySelector('.sty-list');
    if (!prod.stylesLoaded) { list.innerHTML = '<div class="skeleton" style="height:120px"></div>'; return; }
    const arch = prod.styles.filter((s) => s.archived), rest = prod.styles.filter((s) => !s.archived);
    const row = (s) => `<button class="sty-row ${s.id === this.id ? 'on' : ''}" role="option" aria-selected="${s.id === this.id}" data-id="${esc(s.id)}"><b>${esc(s.name)}</b>${s.active ? ' <span class="chip chip-ok">project style</span>' : ''}<br><span class="small dim">${s.builtin ? 'preset' : 'custom'} &middot; v${s.current_version}${s.prompts ? ` &middot; ${s.prompts} prompts` : ''}${s.stale_prompts ? ` &middot; <span class="bad">${s.stale_prompts} stale</span>` : ''}${s.shot_overrides ? ` &middot; ${s.shot_overrides} shot override${s.shot_overrides > 1 ? 's' : ''}` : ''}</span></button>`;
    list.innerHTML = `<h4>Presets</h4>${rest.filter((s) => s.builtin).map(row).join('')}<h4>Custom</h4>${rest.filter((s) => !s.builtin).map(row).join('') || '<p class="dim small">No custom styles yet. Use "New style…".</p>'}${arch.length ? `<h4>Archived</h4>${arch.map(row).join('')}` : ''}`;
    this.select();
  }
  async select() {
    const id = this.id; if (!id || !prod.stylesLoaded) { this.querySelector('.sty-detail').innerHTML = ''; return; }
    this.querySelectorAll('.sty-row').forEach((b) => { const on = b.dataset.id === id; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
    if (this.curId === id && this.curVer === prod.styles.find((s) => s.id === id)?.current_version) return;
    this.curId = id; this.viewVer = null;
    try {
      const [s, h] = await Promise.all([api.style(state.slug, id), api.styleHistory(state.slug, id)]);
      if (id !== this.id) return;
      this.cur = s.style; this.hist = h.history; this.curVer = s.style.current_version; this.paintDetail();
    } catch (e) { this.querySelector('.sty-detail').innerHTML = `<div class="err-box">${esc(e.message)}</div>`; }
  }
  fields() { return this.viewVer ? this.hist.find((h) => h.version === this.viewVer).fields : this.cur.fields || this.cur.data; }
  paintDetail() {
    const s = this.cur, f = this.fields(), ro = s.builtin || !!this.viewVer || s.archived, el = this.querySelector('.sty-detail');
    const fld = ([k, label, help, rows]) => `<label class="fld">${label}<textarea name="${k}" rows="${rows}" ${ro ? 'readonly' : ''} aria-describedby="h-${k}">${esc(f[k] || '')}</textarea><span class="dim small" id="h-${k}">${help}</span></label>`;
    el.innerHTML = `<div class="sty-head"><div><h2>${esc(s.name)} ${s.active ? '<span class="chip chip-ok">project style</span>' : ''} ${s.builtin ? '<span class="chip">preset</span>' : '<span class="chip chip-warn">custom</span>'} ${s.archived ? '<span class="chip chip-fail">archived</span>' : ''}</h2>
        <div class="small dim">${esc(s.description || '')} version ${s.current_version}${this.viewVer ? `, <b>viewing v${this.viewVer}</b> (read-only)` : ''} &middot; ${s.prompts} prompt${s.prompts === 1 ? '' : 's'} written in it${s.shot_overrides ? ` &middot; ${s.shot_overrides} shot override(s)` : ''}</div></div><span class="grow"></span>
        ${s.active ? '' : '<button class="btn btn-primary" data-a="use" ' + (s.archived ? 'disabled' : '') + '>Use as project style…</button>'}
        <button class="btn" data-a="dup">Duplicate…</button>
        ${!s.builtin ? `<button class="btn" data-a="rename">Rename</button><button class="btn btn-danger-o" data-a="archive" ${s.active ? 'disabled title="The project style cannot be archived"' : ''}>${s.archived ? 'Unarchive' : 'Archive'}</button>` : ''}</div>
      ${s.builtin ? '<div class="warn-box small">Built-in presets cannot be edited. <b>Duplicate</b> it to make your own version.</div>' : ''}
      <form class="sty-form" onsubmit="return false"><div class="sty-grid">${TEXT.map(fld).join('')}
        <label class="fld">Forbidden elements (one per line)<textarea name="forbidden_elements" rows="4" ${ro ? 'readonly' : ''}>${esc((f.forbidden_elements || []).join('\n'))}</textarea><span class="dim small">Things the look must never contain. They become negative terms.</span></label>
        <label class="fld">Extra negative terms (one per line)<textarea name="negative_terms" rows="4" ${ro ? 'readonly' : ''}>${esc((f.negative_terms || []).join('\n'))}</textarea><span class="dim small">Sent as the negative prompt.</span></label></div>
        <details class="sty-tpl"><summary>Adaptation templates (how source assets are rewritten in this style)</summary><p class="dim small">Used when no text model is configured. Placeholders: <code>{name}</code> and <code>{description}</code>.</p>
          ${FAMILIES.map((k) => `<label class="fld">${k}<input type="text" name="tpl_${k}" value="${esc(f.adaptation_templates?.[k] || '')}" ${ro ? 'readonly' : ''}></label>`).join('')}</details>
        <h4>Rendered style paragraph <span class="dim">(preview)</span></h4><div class="sty-prev" aria-live="polite"></div>
        <div class="small dim">${this.viewVer ? '' : s.builtin ? '' : 'The server renders the authoritative paragraph when you save.'}</div>
        ${ro ? '' : `<label class="fld">Version note (optional)<input type="text" name="note" placeholder="What changed"></label><div class="btns"><button class="btn btn-primary" data-a="save">Save new version</button><button class="btn" data-a="reset">Discard changes</button><span class="saved dim small"></span></div>`}
        ${this.viewVer ? `<div class="btns"><button class="btn btn-primary" data-a="restore">Edit from this version</button><button class="btn" data-a="current">Back to the current version</button></div>` : ''}</form>
      <h4>Negative terms as sent</h4><div class="chips-row">${(s.negative || []).map((n) => `<span class="chip">${esc(n)}</span>`).join(' ') || '<span class="dim small">none</span>'}</div>
      <h4>Version history</h4><table class="tbl"><thead><tr><th>Version</th><th>When</th><th>Note</th><th></th></tr></thead><tbody>${(this.hist || []).slice().reverse().map((h) => `<tr><td><b>v${h.version}</b>${h.version === s.current_version ? ' <span class="chip chip-ok">current</span>' : ''}</td><td class="dim small">${esc(ago(h.created_at))}</td><td class="small">${esc(h.note || '')}</td><td><button class="btn btn-sm" data-ver="${h.version}">View</button></td></tr>`).join('')}</tbody></table>`;
    this.paintPreview();
  }
  read() {
    const form = this.querySelector('.sty-form'), g = (n) => form.elements[n]?.value ?? '';
    const f = {}; for (const [k] of TEXT) f[k] = g(k);
    f.forbidden_elements = lines(g('forbidden_elements')); f.negative_terms = lines(g('negative_terms'));
    f.adaptation_templates = Object.fromEntries(FAMILIES.map((k) => [k, g(`tpl_${k}`)]).filter(([, v]) => v.trim()));
    return f;
  }
  paintPreview() { const el = this.querySelector('.sty-prev'); if (el) el.textContent = previewStyle(this.read()) || '(empty)'; }
  async confirmStale(count, what) {
    if (!count) return true;
    return confirmDialog({ title: `${what}?`, message: `${count} prompt${count === 1 ? '' : 's'} written in the current project style will become stale. Your edited and approved prompts are kept; a new machine version is stored beside them when you regenerate.`, confirmLabel: 'Continue', danger: true });
  }
  async click(e) {
    const row = e.target.closest('.sty-row'); if (row) return goEntity('styles', row.dataset.id);
    const ver = e.target.closest('[data-ver]'); if (ver) { this.viewVer = Number(ver.dataset.ver) === this.cur.current_version ? null : Number(ver.dataset.ver); return this.paintDetail(); }
    const a = e.target.closest('[data-a]'); if (!a) return;
    const s = this.cur, slug = state.slug;
    try {
      switch (a.dataset.a) {
        case 'current': this.viewVer = null; return this.paintDetail();
        case 'reset': return this.paintDetail();
        case 'export': { const r = await api.exportProject(slug, 'styles_json'); if (r.url) download(r.url); toast(`Styles written to ${r.rel}`, 'success'); return; }
        case 'new': case 'dup': {
          const v = await formDialog({ title: a.dataset.a === 'new' ? 'New style' : `Duplicate "${s.name}"`, message: a.dataset.a === 'new' ? 'It starts from a preset and is yours to edit.' : '', fields: [{ name: 'name', label: 'Name', required: true, value: a.dataset.a === 'dup' ? `${s.name} (custom)` : '' }, ...(a.dataset.a === 'new' ? [{ name: 'from', label: 'Start from', type: 'select', value: prod.activeStyle, options: prod.styles.map((x) => [x.id, x.name]) }] : [])], okLabel: 'Create' });
          if (!v) return;
          const r = await api.createStyle(slug, { name: v.name.trim(), from: a.dataset.a === 'dup' ? s.id : v.from }); await loadStyles(); toast('Style created', 'success'); goEntity('styles', r.style.id); return;
        }
        case 'rename': { const v = await formDialog({ title: 'Rename style', fields: [{ name: 'name', label: 'Name', required: true, value: s.name }] }); if (!v) return; await api.putStyle(slug, s.id, { name: v.name.trim() }); this.curVer = null; await loadStyles(); return; }
        case 'archive': await api.archiveStyle(slug, s.id, !s.archived); this.curVer = null; await loadStyles(); toast(s.archived ? 'Unarchived' : 'Archived', 'success'); return;
        case 'save': {
          const f = this.read(), note = this.querySelector('[name=note]').value.trim();
          if (!f.medium.trim()) return toast('The medium is required', 'warn');
          if (!(await this.confirmStale(s.active ? s.prompts : 0, 'Save a new version of the project style'))) return;
          const r = await api.putStyle(slug, s.id, { fields: f, note: note || undefined });
          toast(r.style.current_version > s.current_version ? `Saved as v${r.style.current_version}${s.active ? '. Prompts written in it are now stale: regenerate them.' : ''}` : 'No changes: the fields are identical to the current version', r.style.current_version > s.current_version ? 'success' : 'info', { timeout: 6000 });
          this.curVer = null; await loadStyles(); loadPrompts(); this.offerRegen(s.active && r.style.current_version > s.current_version); return;
        }
        case 'restore': { const f = this.fields(); this.viewVer = null; this.paintDetail(); const form = this.querySelector('.sty-form'); for (const [k] of TEXT) form.elements[k].value = f[k] || ''; form.elements.forbidden_elements.value = (f.forbidden_elements || []).join('\n'); form.elements.negative_terms.value = (f.negative_terms || []).join('\n'); this.paintPreview(); toast('Loaded into the editor. Save to create a new version.', 'info'); return; }
        case 'use': {
          if (!(await this.confirmStale(prod.styles.find((x) => x.active)?.prompts || 0, `Switch the project style to "${s.name}"`))) return;
          await api.setActiveStyle(slug, s.id); toast(`Project style is now ${s.name}`, 'success'); this.curVer = null; await loadStyles(); await loadPrompts(); this.offerRegen(true); return;
        }
        default:
      }
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
  }
  async offerRegen(yes) {
    if (!yes) return;
    try { await api.checkStale(state.slug, true); await loadPrompts(); } catch { /* fall back to what is loaded */ } // staleness is flagged asynchronously by the server; count it now, not 400 ms later
    const stale = prod.prompts.filter((p) => p.status === 'stale').length;
    if (!stale) return;
    const ok = await confirmDialog({ title: 'Regenerate stale prompts now?', message: `${stale} prompt${stale === 1 ? ' is' : 's are'} stale. Regenerating is free and deterministic. Prompts you edited or approved are kept, with the new text stored beside them for review.`, confirmLabel: 'Regenerate all prompts' });
    if (ok) await generatePrompts({});
  }
}
customElements.define('vs-styles-page', VsStylesPage);
export { dialog, tryApi };
