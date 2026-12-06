import { VsElement } from '../util/element.js';
import { esc, debounce } from '../util/dom.js';
import { state, selectedShot, seek, shotPos, frameUrl, toast } from '../store.js';
import { api } from '../api.js';
import { sem, sceneOfShot, assetOf, resolveAsset, linesOverlapping, configured } from '../sem.js';
import { runAi } from '../ai-run.js';
import { tv, tb, isUnknownTag, human, basisBadge, tagText, ENUMS, typePage, TYPE_LABEL } from '../util/fmt.js';
import { tc, dur, pad4 } from '../util/time.js';
import { splitAtPlayhead, mergeShot, removeBoundaryOf, reExtract, setReview, patchShot } from '../actions.js';
import { openRedetect, openLightbox, confirmDialog } from '../ui.js';

const TRANS = { hard_cut: 'Hard cut', fade_in: 'Fade in', fade_out: 'Fade out', dissolve: 'Dissolve', start: 'Start', end: 'End', manual: 'Manual' };
export const transLabel = (t) => TRANS[t] || t || '-';

const EDIT_SELECTS = [
  ['ie', 'Interior / exterior', ENUMS.ie, (a) => a.location?.interior_exterior], ['framing', 'Framing', ENUMS.framing, (a) => a.camera?.framing], ['angle', 'Angle', ENUMS.angle, (a) => a.camera?.angle],
  ['movement', 'Movement', ENUMS.movement, (a) => a.camera?.movement], ['lens', 'Lens', ENUMS.lens, (a) => a.camera?.lens_category], ['ltype', 'Light type', ENUMS.light_type, (a) => a.lighting?.type],
  ['lqual', 'Light quality', ENUMS.light_quality, (a) => a.lighting?.quality], ['ldir', 'Light direction', ENUMS.light_dir, (a) => a.lighting?.direction], ['tod', 'Time of day', ENUMS.tod, (a) => a.time_of_day],
];
const mkTag = (value) => (value ? { value, basis: 'observed' } : { value: 'unknown', basis: 'unknown' });
const labels = (arr) => (arr || []).map((t) => (isUnknownTag(t) ? null : tv(t))).filter(Boolean);
/** Flat, comparable view of an analysis (used for the machine-vs-mine diff) */
export function flatAnalysis(a) {
  if (!a) return {};
  const t = (x) => (isUnknownTag(x) ? 'unknown' : String(tv(x)));
  return {
    Description: t(a.description), Location: t(a.location?.label), 'Interior/exterior': t(a.location?.interior_exterior), Characters: (a.characters || []).map((c) => t(c.label)).join(', ') || 'none',
    Framing: t(a.camera?.framing), Angle: t(a.camera?.angle), Movement: t(a.camera?.movement), Lens: t(a.camera?.lens_category),
    'Light type': t(a.lighting?.type), 'Light quality': t(a.lighting?.quality), 'Light direction': t(a.lighting?.direction), 'Time of day': t(a.time_of_day),
    Props: labels(a.props).join(', ') || 'none', Vehicles: labels(a.vehicles).join(', ') || 'none',
  };
}

/** Right-hand shot inspector: live metadata, review controls, reference frames and per-shot actions. */
class VsInspector extends VsElement {
  init() {
    this.views = new Map(); this.editMode = false;
    this.sub('selection', () => { this.editMode = false; this.loadView(); this.render(); });
    this.sub('sem:analysis', (e) => { const sh = selectedShot(); if (sh && (!e?.ids || e.ids.includes(sh.id))) this.loadView(true); });
    ['sem:scenes', 'sem:links', 'sem:dialogue', 'sem:assets', 'sem:ai'].forEach((t) => this.sub(t, () => { if (!this.editMode && !this.editing()) this.render(); }));
    this.sub('shots', () => { if (!this.editing()) this.render(); });
    this.sub('range', () => this.paintRange());
    this.sub('job', () => this.paintDisabled());
    this.sub('project', (e) => { if (e.kind === 'loaded' || e.kind === 'closed') { this.views.clear(); this.loadView(); this.render(); } });
    this.saveNotes = debounce(() => this.commitNotes(), 700);
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => this.change(e));
    this.listen(this, 'input', (e) => { if (e.target.matches('.notes,.tags')) { this.dirty = true; this.setSaved('Editing…'); this.saveNotes(); } });
    this.listen(this, 'focusout', (e) => { if (e.target.matches('.notes,.tags')) { this.saveNotes.cancel(); this.commitNotes(); } });
    this.render();
  }
  editing() { const a = document.activeElement; return a && this.contains(a) && a.matches('.notes,.tags,.an-edit *'); }
  async loadView(force) {
    const sh = selectedShot(); if (!sh || !state.slug) return;
    const id = sh.id;
    if (!force && this.views.has(id)) return;
    try {
      const v = await api.analysis(state.slug, id);
      this.views.set(id, v);
      if (selectedShot()?.id === id && !this.editMode) this.render();
    } catch (e) { this.views.set(id, { shot_id: id, error_fetch: e.message }); if (selectedShot()?.id === id) this.render(); }
  }
  setSaved(t) { const s = this.querySelector('.saved'); if (s) s.textContent = t; }
  async commitNotes() {
    if (!this.dirty) return;
    const sh = selectedShot(); const n = this.querySelector('.notes'), tg = this.querySelector('.tags');
    if (!sh || !n || sh.id !== this.cur) return;
    this.dirty = false;
    const tags = tg.value.split(',').map((x) => x.trim()).filter(Boolean);
    const r = await patchShot(sh.id, { notes: n.value, tags });
    this.setSaved(r ? 'Saved' : 'Save failed');
  }
  click(e) {
    const sh = selectedShot(); if (!sh) return;
    const a = e.target.closest('[data-act]');
    if (a) {
      const act = a.dataset.act;
      if (act === 'split') splitAtPlayhead();
      else if (act === 'merge-prev') mergeShot(sh.id, 'prev');
      else if (act === 'merge-next') mergeShot(sh.id, 'next');
      else if (act === 'remove') removeBoundaryOf(sh.id);
      else if (act === 'reextract') reExtract(state.multi.size > 1 ? state.multi : [sh.id]);
      else if (act === 'redetect') openRedetect(state.range);
      else if (act === 'analyze') runAi('analyze', { shots: [sh.id], force: !!this.views.get(sh.id)?.exists });
      else if (act === 'an-edit') { this.editMode = true; this.render(); }
      else if (act === 'an-cancel') { this.editMode = false; this.render(); }
      else if (act === 'an-save') this.saveEdit(sh);
      else if (act === 'an-accept' || act === 'an-keep') this.review(sh, act === 'an-accept' ? 'accept' : 'keep');
      else if (act === 'an-revert') this.revert(sh);
      else if (act === 'seek-line') seek(Number(a.dataset.t), 'ui');
    }
    const f = e.target.closest('.rf');
    if (f) {
      const fr = sh.frames[Number(f.dataset.i)];
      if (e.detail >= 2) openLightbox(sh.frames.map((x) => ({ url: frameUrl(x.url, sh), caption: `${pad4(sh.index)} · ${x.role} · ${tc(x.time)}` })), Number(f.dataset.i));
      else seek(fr.time, 'ui');
    }
  }
  async review(sh, action) {
    try { this.views.set(sh.id, await api.reviewAnalysis(state.slug, sh.id, action)); toast(action === 'accept' ? 'Machine version accepted; your edit was dropped' : 'Kept your edit', 'success'); } catch (e) { toast(e.message, 'error'); }
    this.render();
  }
  async revert(sh) {
    if (!(await confirmDialog({ title: 'Drop your edit?', message: 'Return this shot to the machine analysis. Your manual edit will be discarded.', confirmLabel: 'Revert to machine', danger: true }))) return;
    try { this.views.set(sh.id, await api.revertAnalysis(state.slug, sh.id)); toast('Reverted to the machine version', 'success'); } catch (e) { toast(e.message, 'error'); }
    this.render();
  }
  /** Build a patch containing only the leaves the user changed (so untouched provenance is preserved). */
  async saveEdit(sh) {
    const v = this.views.get(sh.id); const cur = v?.analysis || null;
    const f = (n) => this.querySelector(`[name=an_${n}]`);
    const same = (t, val) => (isUnknownTag(t) ? val === '' : String(tv(t)) === val);
    const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
    const patch = {};
    const put = (path, tag) => { let o = patch; const ks = path.split('.'); ks.slice(0, -1).forEach((k) => { o = o[k] ??= {}; }); o[ks.at(-1)] = tag; };
    const leaf = (n, path, getter) => { const val = f(n).value.trim(); if (!cur || !same(getter(cur), val)) put(path, mkTag(val)); };
    leaf('desc', 'description', (a) => a.description); leaf('loc', 'location.label', (a) => a.location?.label);
    const paths = { ie: 'location.interior_exterior', framing: 'camera.framing', angle: 'camera.angle', movement: 'camera.movement', lens: 'camera.lens_category', ltype: 'lighting.type', lqual: 'lighting.quality', ldir: 'lighting.direction', tod: 'time_of_day' };
    for (const [k, , , getter] of EDIT_SELECTS) leaf(k, paths[k], getter);
    const arrays = (n, key, keep) => {
      const want = list(f(n).value), have = key === 'characters' ? labels((cur?.characters || []).map((c) => c.label)) : labels(cur?.[key]);
      if (cur && want.join('|') === have.join('|')) return;
      patch[key] = want.map((w) => keep(w) ?? (key === 'characters' ? { label: mkTag(w) } : mkTag(w)));
    };
    arrays('chars', 'characters', (w) => (cur?.characters || []).find((c) => !isUnknownTag(c.label) && tv(c.label) === w) || null);
    arrays('props', 'props', (w) => (cur?.props || []).find((t) => tv(t) === w) || null);
    arrays('vehicles', 'vehicles', (w) => (cur?.vehicles || []).find((t) => tv(t) === w) || null);
    if (!Object.keys(patch).length) { this.editMode = false; this.render(); return toast('No changes to save', 'info'); }
    try {
      let r;
      if (cur) r = await api.putAnalysis(state.slug, sh.id, { patch });
      else {
        const ut = { value: 'unknown', basis: 'unknown' };
        const full = { schema_version: 1, shot_id: sh.id, description: ut, location: { label: ut, interior_exterior: ut, view_direction: ut, architecture: [], furniture: [], entrances_exits: [], spatial_relations: [] }, characters: [], camera: { framing: ut, angle: ut, movement: ut, lens_category: ut }, lighting: { type: ut, quality: ut, direction: ut }, time_of_day: ut, props: [], vehicles: [], foreground: ut, background: ut, visual_effects: [], confidence: null };
        const merge = (t, p) => { for (const [k, x] of Object.entries(p)) { if (x && typeof x === 'object' && !Array.isArray(x) && !('value' in x) && t[k] && typeof t[k] === 'object') merge(t[k], x); else t[k] = x; } };
        merge(full, patch);
        r = await api.putAnalysis(state.slug, sh.id, { analysis: full });
      }
      this.views.set(sh.id, r); this.editMode = false;
      toast(r.validation_warnings?.length ? `Saved with warnings: ${r.validation_warnings[0]}` : 'Analysis saved (marked as manual edit)', r.validation_warnings?.length ? 'warn' : 'success');
    } catch (e) { toast(e.message + (e.details?.errors ? `: ${e.details.errors.slice(0, 3).join('; ')}` : ''), 'error', { timeout: 10000 }); }
    this.render();
  }
  change(e) {
    if (e.target.matches('.review-sel')) setReview(state.multi.size ? state.multi : [state.selected], e.target.value);
  }
  paintRange() {
    const b = this.querySelector('[data-act=redetect]'); if (!b) return;
    b.disabled = !state.range || state.job.running;
    b.title = state.range ? `Re-detect ${tc(state.range.from, false)} to ${tc(state.range.to, false)}` : 'Select a time range on the timeline first (drag, or I / O keys)';
  }
  paintDisabled() {
    this.querySelectorAll('[data-act]').forEach((b) => { if (b.dataset.act !== 'redetect') b.disabled = state.job.running; });
    this.paintRange();
  }
  analysisRows(sh) {
    const v = this.views.get(sh.id), slug = encodeURIComponent(state.slug);
    const row = (k, inner, cls = '') => `<div class="kv ${cls}"><span class="k">${k}</span><span class="v">${inner}</span></div>`;
    const sc = sceneOfShot(sh.id);
    const sceneRow = row('Scene', sc ? `<a href="#/project/${slug}/scenes/${esc(sc.id)}" title="${esc(sc.summary || '')}">${esc(sc.name || sc.id)}</a>${sc.name_edited || sc.origin === 'manual' ? ' <span class="chip chip-warn" title="edited by hand">manual</span>' : ''}` : (sem.scenesLoaded ? '<span class="unk">unassigned</span>' : '<span class="skeleton" style="display:inline-block;width:50px;height:10px"></span>'));
    if (!v) return sceneRow + ['Location', 'Characters', 'Framing', 'Camera', 'Lighting', 'Time of day'].map((k) => row(k, '<span class="skeleton" style="display:inline-block;width:70px;height:10px"></span>')).join('');
    if (v.error_fetch) return sceneRow + row('Analysis', `<span class="bad">${esc(v.error_fetch)}</span>`);
    if (!v.exists) return sceneRow + ['Location', 'Characters', 'Framing', 'Camera', 'Lighting', 'Time of day'].map((k) => row(k, '<span class="unk" title="This shot has not been analyzed">not analyzed</span>')).join('');
    if (v.status === 'error' && !v.analysis) return sceneRow + row('Analysis', `<span class="bad" title="${esc(v.error || '')}">failed</span>`);
    const a = v.analysis || {}, L = a.location || {}, C = a.camera || {}, Li = a.lighting || {};
    const one = (t, fmt) => `${tagText(t, fmt)} ${basisBadge(t)}`;
    const chars = (a.characters || []).filter((c) => !isUnknownTag(c.label));
    const charChip = (c) => {
      const asset = c.character_id ? assetOf(c.character_id) : null;
      const label = esc(tv(c.label)), id = asset?.id || (c.character_id ? resolveAsset(c.character_id) : null);
      return `<span class="achip">${id ? `<a href="#/project/${slug}/characters/${esc(id)}" title="${esc(asset ? `${asset.name} (${asset.status})${c.character_id !== id ? ` · merged from ${c.character_id}` : ''}` : id)}">${label}</a>` : label}${basisBadge(c.label)}</span>`;
    };
    const locAsset = L.candidate_id ? assetOf(L.candidate_id) : null;
    const cam = [['Angle', C.angle], ['Movement', C.movement], ['Lens', C.lens_category]];
    const lit = [['Type', Li.type], ['Quality', Li.quality], ['Direction', Li.direction]];
    const stack = (arr) => `<div class="stack">${arr.map(([n, t]) => `<div class="${isUnknownTag(t) ? 'muted-row' : ''}"><span class="dim">${n}</span> ${one(t)}</div>`).join('')}</div>`;
    return sceneRow
      + row('Location', `${isUnknownTag(L.label) ? tagText(L.label) : (locAsset ? `<a href="#/project/${slug}/${typePage(locAsset.type)}/${esc(locAsset.id)}">${esc(tv(L.label))}</a>` : esc(tv(L.label)))} ${basisBadge(L.label)}${!isUnknownTag(L.interior_exterior) ? `<div class="dim">${esc(human(tv(L.interior_exterior)))} ${basisBadge(L.interior_exterior)}</div>` : ''}`)
      + row('Characters', chars.length ? `<div class="chips-r">${chars.map(charChip).join('')}</div>` : '<span class="unk">none identified</span>')
      + row('Framing', one(C.framing))
      + row('Camera', stack(cam)) + row('Lighting', stack(lit)) + row('Time of day', one(a.time_of_day))
      + row('Confidence', a.confidence == null ? '<span class="unk">unknown</span>' : `<span class="score"><i style="width:${Math.round(a.confidence * 100)}%"></i></span> ${a.confidence.toFixed(2)}`);
  }
  analysisSection(sh) {
    const v = this.views.get(sh.id);
    const head = (extra = '') => `<h3>Analysis ${extra}</h3>`;
    if (!v) return `<div class="insp-sec">${head()}<div class="skeleton" style="height:40px"></div></div>`;
    if (v.error_fetch) return '';
    const noProv = !configured('image_analysis');
    if (!v.exists) return `<div class="insp-sec">${head()}<p class="dim small">This shot has not been analyzed. ${noProv ? 'No image-analysis provider is selected: use <a href="#/project/' + encodeURIComponent(state.slug) + '/ai">AI &amp; Providers</a> to configure one, or enter the analysis by hand.' : 'Use "Analyze this shot" below.'}</p>
      ${this.editMode ? this.editForm(null) : '<button class="btn btn-sm" data-act="an-edit">Enter analysis manually</button>'}</div>`;
    const a = v.analysis, user = v.user_edited;
    const diff = v.needs_review ? this.diffHtml(v) : '';
    const meta = v.meta || {}, ev = meta.evidence || {};
    return `<div class="insp-sec">${head(`${user ? '<span class="chip chip-warn" title="You edited this analysis; machine re-runs will never overwrite it">edited by you</span>' : ''}${v.status === 'error' ? '<span class="chip chip-fail">failed</span>' : ''}`)}
      ${v.needs_review ? `<div class="review-banner" role="alert"><b>Machine version available.</b> A re-analysis produced a newer machine version, but you have a manual edit, so yours is still shown.${diff}
        <div class="btns"><button class="btn btn-sm btn-primary" data-act="an-accept" title="Drop my edit and use the new machine version">Accept machine version</button><button class="btn btn-sm" data-act="an-keep" title="Clear this notice and keep my edit">Keep my edit</button></div></div>` : ''}
      ${v.status === 'error' ? `<div class="err-box">${esc(v.error || 'analysis failed')}</div>` : ''}
      ${this.editMode ? this.editForm(a) : `<div class="an-desc ${isUnknownTag(a?.description) ? 'muted-row' : ''}">${a ? `${tagText(a.description, (x) => x)} ${basisBadge(a.description)}` : ''}</div>
        ${[['Props', a?.props], ['Vehicles', a?.vehicles]].map(([n, arr]) => { const l = (arr || []).filter((t) => !isUnknownTag(t)); return `<div class="kv"><span class="k">${n}</span><span class="v">${l.length ? `<div class="chips-r">${l.map((t) => this.listChip(sh, t, n === 'Props' ? 'prop' : 'vehicle')).join('')}</div>` : '<span class="unk">none</span>'}</span></div>`; }).join('')}
        <div class="btns"><button class="btn btn-sm" data-act="an-edit" ${a ? '' : 'disabled'}>Edit analysis</button>${user ? '<button class="btn btn-sm btn-danger-o" data-act="an-revert" title="Discard my edit">Revert to machine</button>' : ''}</div>`}
      <p class="small dim an-meta">${meta.model ? `${esc(meta.model)} · ${esc(meta.prompt_version || '')}` : 'no model info'}${ev.temporal ? ` · ${esc(ev.temporal.replace(/_/g, ' '))} (${ev.frames_sent ?? '?'}/${ev.frames_total ?? '?'} frames)` : ''}${v.stale?.any ? ' · <span class="warn-t" title="frames, boundaries, prompt or model changed since this was analyzed">stale: re-run to refresh</span>' : ''}</p>
      ${(v.warnings || []).length ? `<details class="small dim"><summary>${v.warnings.length} normalisation warning(s)</summary><ul>${v.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}</div>`;
  }
  listChip(sh, t, type) {
    const hit = (sem.shotAssets.get(sh.id) || []).find((x) => x.asset.type === type && x.asset.name.toLowerCase() === String(tv(t)).toLowerCase());
    return `<span class="achip">${hit ? `<a href="#/project/${encodeURIComponent(state.slug)}/${typePage(type)}/${esc(hit.asset.id)}">${esc(tv(t))}</a>` : esc(tv(t))}${basisBadge(t)}</span>`;
  }
  diffHtml(v) {
    const u = flatAnalysis(v.user), m = flatAnalysis(v.machine);
    const rows = Object.keys(m).filter((k) => u[k] !== m[k]);
    if (!rows.length) return '<p class="small dim">The machine version differs only in details not shown here.</p>';
    return `<table class="tbl diff-tbl"><thead><tr><th></th><th>Mine</th><th>Machine</th></tr></thead><tbody>${rows.map((k) => `<tr><td>${esc(k)}</td><td>${esc(u[k])}</td><td>${esc(m[k])}</td></tr>`).join('')}</tbody></table>`;
  }
  editForm(a) {
    const tx = (n, label, val, extra = '') => `<label class="fld">${label}<input name="an_${n}" value="${esc(val)}" ${extra}></label>`;
    const cur = (t) => (isUnknownTag(t) ? '' : String(tv(t)));
    return `<div class="an-edit"><label class="fld">Description<textarea name="an_desc" rows="3">${esc(cur(a?.description))}</textarea></label>
      ${tx('loc', 'Location', cur(a?.location?.label))}
      ${EDIT_SELECTS.map(([n, label, opts, getter]) => `<label class="fld">${label}<select name="an_${n}"><option value="">unknown</option>${opts.map((o) => `<option value="${o}" ${cur(a && getter(a)) === o ? 'selected' : ''}>${human(o)}</option>`).join('')}</select></label>`).join('')}
      ${tx('chars', 'Characters (comma separated)', labels((a?.characters || []).map((c) => c.label)).join(', '))}${tx('props', 'Props (comma separated)', labels(a?.props).join(', '))}${tx('vehicles', 'Vehicles (comma separated)', labels(a?.vehicles).join(', '))}
      <p class="small dim">Values you enter are stored as your own observation and are never overwritten by a machine re-run. Leave a field blank for "unknown".</p>
      <div class="btns"><button class="btn btn-sm btn-primary" data-act="an-save">Save</button><button class="btn btn-sm" data-act="an-cancel">Cancel</button></div></div>`;
  }
  assetsSection(sh) {
    const list = sem.shotAssets.get(sh.id) || [];
    const slug = encodeURIComponent(state.slug);
    const body = !sem.linksLoaded ? '<span class="skeleton" style="display:inline-block;width:90px;height:10px"></span>' : list.length ? ['character', 'location', 'prop', 'vehicle', '*'].map((ty) => {
      const items = list.filter((x) => (ty === '*' ? !['character', 'location', 'prop', 'vehicle'].includes(x.asset.type) : x.asset.type === ty));
      return items.length ? `<div class="kv"><span class="k">${ty === '*' ? 'Other' : TYPE_LABEL[ty] + 's'}</span><span class="v"><div class="chips-r">${items.map((x) => `<span class="achip st-${x.asset.status}"><a href="#/project/${slug}/${typePage(x.asset.type)}/${esc(x.asset.id)}" title="${esc(x.asset.type)} · ${esc(x.asset.status)} · ${esc(x.link.role)} · ${x.link.origin}">${esc(x.asset.name)}</a>${x.link.origin === 'manual' ? '<span class="basis basis-manual" title="linked by hand">manual</span>' : ''}</span>`).join('')}</div></span></div>` : '';
    }).join('') : `<p class="dim small">No catalog assets are linked to this shot. ${sem.assets.length ? '' : 'Run "Discover assets" after analyzing shots.'}</p>`;
    return `<div class="insp-sec"><h3>Linked assets</h3>${body}</div>`;
  }
  dialogueSection(sh) {
    const lines = linesOverlapping(sh.start, sh.end);
    const body = !sem.linesLoaded ? '<span class="skeleton" style="display:inline-block;width:90px;height:10px"></span>'
      : lines.length ? lines.map((l) => `<button class="dlg-mini" data-act="seek-line" data-t="${l.start}" title="Seek to ${tc(l.start)}"><span class="mono dim">${tc(l.start, false)}</span> <b>${esc(l.character_name || (l.speaker_label !== 'unknown' ? l.speaker_label : ''))}</b> ${esc(l.text.trim())}${l.start < sh.start - 1e-3 || l.end > sh.end + 1e-3 ? ' <span class="chip" title="This line starts before or ends after this shot">spans cut</span>' : ''}</button>`).join('')
      : `<p class="dim small">${sem.lines.length ? 'No dialogue overlaps this shot.' : 'No transcript yet. Use Transcribe on the Dialogue page.'}</p>`;
    return `<div class="insp-sec"><h3>Dialogue <span class="dim">${lines.length ? `(${lines.length})` : ''}</span></h3>${body}</div>`;
  }
  render() {
    const sh = selectedShot();
    this.cur = sh?.id;
    if (!state.slug) { this.innerHTML = ''; return; }
    if (state.loadingProject) { this.innerHTML = '<div class="skeleton" style="height:14px;margin:14px"></div><div class="skeleton" style="height:90px;margin:14px"></div>'; return; }
    if (!sh) {
      this.innerHTML = `<div class="insp-empty"><h3>No shot selected</h3><p class="dim">${state.shots.length ? 'Select a shot in the player, browser or timeline.' : 'This project has no shots yet. Run detection from the Overview page.'}</p></div>`;
      return;
    }
    const i = shotPos(sh.id), multi = state.multi.size > 1;
    const sc = sh.detection_score, raw = sh.raw_scores || {};
    const rawTxt = [raw.score != null ? `score ${Number(raw.score).toFixed(2)}` : '', raw.mafd != null ? `mafd ${Number(raw.mafd).toFixed(2)}` : '', raw.kind || ''].filter(Boolean).join(' · ');
    const frames = sh.frames || [];
    const red = frames.filter((f) => f.redundant).length;
    const busy = state.job.running ? 'disabled' : '';
    this.innerHTML = `
      <div class="insp-head"><h2>Shot ${pad4(sh.index)}</h2><span class="badge badge-${sh.review_status}" title="Review status">${sh.review_status}</span></div>
      ${multi ? `<div class="insp-multi">${state.multi.size} shots selected. Review status applies to all.</div>` : ''}
      <div class="kv"><span class="k">ID</span><span class="v mono">${esc(sh.id)}</span></div>
      <div class="kv"><span class="k">Start</span><span class="v mono">${sh.start_timecode || tc(sh.start)}</span></div>
      <div class="kv"><span class="k">End</span><span class="v mono">${sh.end_timecode || tc(sh.end)}</span></div>
      <div class="kv"><span class="k">Duration</span><span class="v">${dur(sh.duration)}</span></div>
      <div class="kv"><span class="k">Frames</span><span class="v mono">${sh.start_frame ?? '-'} – ${sh.end_frame ?? '-'}</span></div>
      ${this.analysisRows(sh)}
      <div class="kv"><span class="k">Transition</span><span class="v">${transLabel(sh.transition_in)} → ${transLabel(sh.transition_out)}</span></div>
      <div class="kv"><span class="k">Detection</span><span class="v"><span class="score" title="normalized detection score"><i style="width:${Math.round((sc ?? 0) * 100)}%"></i></span> ${sc != null ? sc.toFixed(3) : '-'}</span></div>
      ${rawTxt ? `<div class="kv"><span class="k">Raw</span><span class="v small" title="raw detector values (${esc(sh.detector)})">${esc(rawTxt)}</span></div>` : ''}
      <div class="kv"><span class="k">Review</span><span class="v"><select class="review-sel" aria-label="Review status">${['auto', 'reviewed', 'manual'].map((s) => `<option ${s === sh.review_status ? 'selected' : ''}>${s}</option>`).join('')}</select></span></div>

      <div class="insp-sec"><h3>Reference frames <span class="dim">${frames.length ? `(${frames.length}${red ? `, ${red} redundant` : ''})` : ''}</span></h3>
        ${frames.length ? `<div class="rframes">${frames.map((f, k) => `<button class="rf ${f.redundant ? 'redundant' : ''}" data-i="${k}" title="${esc(f.role)} · ${tc(f.time)}${f.redundant ? ' · redundant (perceptual hash near-duplicate)' : ''}${f.flags?.length ? ' · ' + f.flags.join(', ') : ''}. Click to seek, double-click to enlarge." aria-label="Frame ${esc(f.role)} at ${tc(f.time)}"><img src="${esc(frameUrl(f.thumb_url, sh))}" alt="" loading="lazy">${f.redundant ? '<b>dup</b>' : ''}<span>${esc(f.role)}</span></button>`).join('')}</div>`
          : '<p class="dim small">No reference frames yet (new or edited shots lose theirs). Use "Re-extract frames".</p>'}
      </div>
      <div class="insp-sec"><h3>Notes</h3>
        <textarea class="notes" rows="3" aria-label="Notes" placeholder="Notes for this shot">${esc(sh.notes || '')}</textarea>
        <input class="tags" type="text" aria-label="Tags (comma separated)" placeholder="tags, comma separated" value="${esc((sh.tags || []).join(', '))}">
        <span class="saved dim small"></span></div>
      ${this.analysisSection(sh)}
      ${this.assetsSection(sh)}
      ${this.dialogueSection(sh)}
      <div class="insp-sec"><h3>Actions</h3><div class="act-grid">
        <button class="btn" data-act="split" ${busy} title="Split at the playhead (S)">Split at playhead</button>
        <button class="btn" data-act="merge-prev" ${busy || (i <= 0 ? 'disabled' : '')} title="Merge with previous shot">Merge prev</button>
        <button class="btn" data-act="merge-next" ${busy || (i >= state.shots.length - 1 ? 'disabled' : '')} title="Merge with next shot (M)">Merge next</button>
        <button class="btn" data-act="remove" ${busy || (i <= 0 ? 'disabled' : '')} title="Remove boundary at the start of this shot (Delete)">Remove boundary</button>
        <button class="btn" data-act="reextract" ${busy} title="Re-extract reference frames${multi ? ' for the selected shots' : ''}">Re-extract frames</button>
        <button class="btn" data-act="redetect" disabled>Re-detect range</button></div>
        <button class="btn btn-wide" data-act="analyze" ${busy} title="${configured('image_analysis') ? 'Send this shot\'s frames to the image-analysis model (a cost estimate is shown first)' : 'No image-analysis provider is selected. Configure one in AI & Providers'}">${this.views.get(sh.id)?.exists ? 'Re-analyze this shot' : 'Analyze this shot'}</button>
        <a class="btn btn-wide btn-gen" href="#/project/${encodeURIComponent(state.slug)}/production/${esc(sh.id)}" title="Open this shot in Production: prompts, takes and comparison">Open in Production (prompts and takes)</a></div>`;
    this.paintRange();
  }
}
customElements.define('vs-inspector', VsInspector);
