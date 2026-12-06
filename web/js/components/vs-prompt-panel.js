import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, bus, toast, prefs } from '../store.js';
import { sem, assetOf, configured } from '../sem.js';
import { prod, promptsOf, profileById, styleById, sessionProfile, classOfKind, SHOT_KINDS, KIND_LABEL, kindsForAsset, absPath, mediaUrl, staleReasons, runJob, jobError, loadPrompts } from '../prod.js';
import { dialog, formDialog, confirmDialog, openLightbox } from '../ui.js';
import { copyText } from '../util/clip.js';
import { typePage } from '../util/fmt.js';
import { ago } from '../util/time.js';

const BASIS_TIP = { observed: 'Read directly from the shot analysis', inferred: 'Derived or carried over (for example wardrobe from an earlier shot)', adapted: 'From the style / adaptation layer (the creative target)', unknown: 'Unknown: never asserted; the component is omitted and flagged' };
export const basis3 = (b) => `<span class="basis basis-${esc(b || 'unknown')}" title="${esc(BASIS_TIP[b] || b || '')}">${esc(b || 'unknown')}</span>`;
const STATUS_CHIP = { draft: 'chip', approved: 'chip-ok', stale: 'chip-fail' };

/** Prompt workspace for ONE target (a shot or an asset): kind tabs, assembled text with copy buttons, components, references, edit, history. */
class VsPromptPanel extends VsElement {
  init() {
    this.type = this.getAttribute('target-type') || 'shot'; this.id = this.getAttribute('target-id') || null;
    this.kind = null; this.comps = null; this.hist = null; this.refs = null; this.editing = false; this.busy = null; this.key = '';
    this.innerHTML = '<div class="pp3"><div class="pp3-tabs" role="tablist" aria-label="Prompt kinds"></div><div class="pp3-body" aria-live="polite"></div></div>';
    ['prod:prompts', 'prod:profiles', 'prod:styles', 'sem:ai', 'sem:assets'].forEach((t) => this.sub(t, () => this.paint()));
    this.sub('prod:components', (d) => { if (d?.target_id === this.id) this.loadComps(); });
    this.sub('prod:canon', () => this.loadComps());
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => this.change(e));
    this.listen(this, 'input', (e) => { if (e.target.matches('.pp3-edit-t, .pp3-edit-n')) this.countEdit(); });
    this.paint(); this.loadComps();
  }
  /** Parent sets the target (shot or asset) */
  setTarget(type, id) {
    if (type === this.type && id === this.id) return;
    this.type = type; this.id = id; this.comps = null; this.hist = null; this.refs = null; this.editing = false; this.kind = null;
    this.paint(); this.loadComps();
  }
  get kinds() { return this.type === 'shot' ? SHOT_KINDS : kindsForAsset(assetOf(this.id)?.type); }
  get prompts() { return promptsOf(this.type, this.id); }
  get curPrompt() { return this.kind ? this.prompts.get(this.kind) || null : null; }
  get slug() { return state.slug; }

  async loadComps() {
    if (!this.id || !state.slug) return;
    const id = this.id, type = this.type;
    try { const r = await api.components(state.slug, type, id); if (id !== this.id) return; this.comps = r.components; } catch (e) { this.comps = []; this.compErr = e.message; }
    this.paintBody();
  }

  paint() {
    if (!this.id) { this.querySelector('.pp3-tabs').innerHTML = ''; this.querySelector('.pp3-body').innerHTML = '<p class="dim">Select a shot.</p>'; return; }
    const kinds = this.kinds;
    // keep the user's tab if it still exists, else the first kind that has a prompt
    if (!this.kind || !kinds.includes(this.kind)) this.kind = kinds.find((k) => this.prompts.has(k)) || kinds[0] || null;
    const pref = prefs.get('promptTab');
    if (pref && kinds.includes(pref) && this.kindFromPref !== this.id && this.prompts.has(pref)) { this.kind = pref; }
    this.kindFromPref = this.id;
    const tabs = this.querySelector('.pp3-tabs');
    tabs.innerHTML = kinds.map((k) => { const p = this.prompts.get(k); const st = p ? p.status : 'none'; return `<button role="tab" class="pp3-tab ${k === this.kind ? 'on' : ''} st-${st}" data-k="${k}" aria-selected="${k === this.kind}"><i class="pp3-dot" aria-hidden="true"></i>${esc(KIND_LABEL[k] || k)}${p?.pending_review ? ' <b class="rv" title="A newer machine version awaits review">!</b>' : ''}</button>`; }).join('') || '<span class="dim small">This asset type has no reference-image prompt kinds.</span>';
    this.paintBody();
  }

  paintBody() {
    const body = this.querySelector('.pp3-body'); if (!body || !this.id) return;
    const p = this.curPrompt;
    if (this.editing && this.editFor === `${p?.id}@${p?.version}`) return; // never clobber an edit in progress
    if (!this.kind) { body.innerHTML = `<div class="empty-inline">No prompt kinds apply to this target.</div>`; return; }
    if (!p) {
      const why = !prod.promptsLoaded ? 'Loading…' : this.type === 'shot' ? 'No prompt of this kind exists for this shot yet. It was either not generated, or skipped because there was nothing to say (for example no camera movement was observed, or no characters are present).' : 'No reference-image prompt exists for this asset yet.';
      body.innerHTML = `<div class="empty-card pp3-empty"><h3>No ${esc(KIND_LABEL[this.kind] || this.kind)} prompt</h3><p>${esc(why)}</p><button class="btn btn-primary" data-a="regen" ${this.busy ? 'disabled' : ''}>${this.busy === 'regen' ? 'Generating…' : 'Generate prompts for this ' + (this.type === 'shot' ? 'shot' : 'asset')}</button> <span class="small dim">Deterministic and free; no AI provider needed.</span></div>${this.compsHtml(null)}`;
      return;
    }
    const m = p.meta || {}, fit = m.fit || {}, limit = fit.limit ?? profileById(p.profile_id)?.max_prompt_chars ?? null;
    const prof = profileById(p.profile_id), cls = classOfKind(p.kind), sess = sessionProfile(cls);
    const style = styleById(p.style_id);
    const sticky = p.author === 'user' || p.status === 'approved';
    const textCopy = p.text || '';
    const pct = limit ? Math.min(100, Math.round((textCopy.length / limit) * 100)) : 0;
    const polishOk = configured('text_generation');
    body.innerHTML = `
      <div class="pp3-head">
        <span class="chip ${STATUS_CHIP[p.status] || ''}" title="Prompt status">${esc(p.status)}</span>
        <span class="chip ${p.author === 'user' ? 'chip-warn' : ''}" title="${p.author === 'user' ? 'Your edit is sticky: regeneration never overwrites it. A newer machine version is stored beside it for review.' : p.author === 'machine' && m.polish ? 'Polished by a text model' : 'Assembled deterministically from components'}">${p.author === 'user' ? '&#9998; yours (sticky)' : m.polish ? 'machine, polished' : 'machine'}</span>
        <span class="chip" title="Version of ${p.version_count || 1}">v${p.version}${p.version_count > 1 ? ` of ${p.version_count}` : ''}</span>
        <span class="chip" title="Generator profile this text was fitted to">${esc(prof?.name || p.profile_id)}</span>
        <span class="chip" title="Style version used">${esc(style?.name || p.style_id)} v${p.style_version}</span>
        <span class="grow"></span>
        <button class="btn btn-sm" data-a="history" title="Versions, diff and restore">History (${p.version_count || 1})</button>
      </div>
      ${p.status === 'stale' ? `<div class="warn-box pp3-stale" role="status"><b>Stale.</b> <span class="stale-why">Inputs changed since this prompt was written.</span> <button class="btn btn-sm btn-primary" data-a="regen" ${this.busy ? 'disabled' : ''}>Regenerate</button></div>` : ''}
      ${p.pending_review ? `<div class="review-banner" role="status"><b>A newer machine version is waiting.</b> ${sticky ? 'Your version stays active; the regenerated text was stored beside it.' : ''}
        <div class="btns"><button class="btn btn-sm btn-primary" data-a="rv-view">Compare with mine</button><button class="btn btn-sm" data-a="rv-use" title="Restore the machine version as a new version">Use machine version</button><button class="btn btn-sm" data-a="rv-keep" title="Accept the current state and clear this banner">Keep mine</button></div></div>` : ''}
      ${prof && sess && sess !== p.profile_id ? `<div class="warn-box small">Fitted for <b>${esc(prof.name)}</b>, but this session targets <b>${esc(profileById(sess)?.name || sess)}</b>. <button class="btn btn-sm" data-a="regen-profile">Regenerate for ${esc(profileById(sess)?.name || sess)}</button></div>` : ''}
      <div class="pp3-copyrow">
        <button class="btn btn-primary btn-lg pp3-copy" data-a="copy" title="Copy the final prompt (C)">COPY PROMPT</button>
        <button class="btn btn-lg" data-a="copyneg" ${p.negative_text ? '' : 'disabled'} title="${p.negative_text ? 'Copy the negative prompt' : 'This prompt has no negative text'}">COPY NEGATIVE</button>
      </div>
      <div class="pp3-meter" title="Characters of the final text versus the profile limit"><span class="bar"><i class="${fit.over_limit || (limit && textCopy.length > limit) ? 'bad' : ''}" style="width:${pct}%"></i></span>
        <span class="mono ${fit.over_limit ? 'bad' : ''}">${textCopy.length.toLocaleString()}${limit ? ` / ${limit.toLocaleString()}` : ''} chars</span>${fit.over_limit ? ' <span class="chip chip-fail">over limit: protected text alone exceeds it</span>' : ''}</div>
      ${this.editing ? this.editHtml(p) : `<pre class="pp3-text" tabindex="0" aria-label="Final prompt text">${esc(p.text)}</pre>`}
      ${this.fitHtml(fit)}
      ${this.negHtml(p, prof)}
      <div class="pp3-actions btns">
        ${this.editing ? '<button class="btn btn-primary" data-a="save">Save as my version</button><button class="btn" data-a="cancel">Cancel</button>' : `<button class="btn" data-a="edit" title="Write your own text; it becomes a sticky user version">Edit</button>
        <button class="btn ${p.status === 'approved' ? 'on' : ''}" data-a="${p.status === 'approved' ? 'unapprove' : 'approve'}" ${p.status === 'stale' && p.status !== 'approved' ? 'disabled' : ''} title="${p.status === 'stale' ? 'Regenerate a stale prompt before approving' : p.status === 'approved' ? 'Remove the approval' : 'Mark as approved (sticky)'}">${p.status === 'approved' ? 'Approved &#10003; (undo)' : 'Approve'}</button>
        <button class="btn" data-a="regen" ${this.busy ? 'disabled' : ''} title="Re-assemble from the current components, style and profile${sticky ? '. Your version is kept and the new text is stored beside it.' : ''}">${this.busy === 'regen' ? 'Regenerating…' : 'Regenerate'}</button>
        <button class="btn" data-a="polish" ${polishOk ? '' : 'disabled'} title="${polishOk ? 'Ask the text model to smooth the wording (cost estimate first; locked attributes are preserved)' : 'Polish requires a text provider. Configure one in AI & Providers. Everything else works without it.'}">Polish${polishOk ? '' : ' (requires text provider)'}</button></div>`}
      ${this.productionHtml(m)}
      <div class="pp3-refs"><div class="pp3-sec-h"><h4>Reference images</h4><button class="btn btn-sm" data-a="copyrefs" ${this.refs?.images?.length ? '' : 'disabled'}>Copy paths</button></div>${this.refsHtml()}</div>
      ${(m.warnings || []).length ? `<details class="pp3-warn"><summary>${m.warnings.length} note${m.warnings.length > 1 ? 's' : ''} from assembly</summary><ul>${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}
      ${this.compsHtml(p)}`;
    this.afterPaint(p);
  }

  afterPaint(p) {
    if (p.status === 'stale') staleReasons().then((m) => { const el = this.querySelector('.stale-why'); const r = m.get(p.id); if (el && r?.length) el.textContent = `Why: ${r.join('; ')}.`; });
    if (!this.refs || this.refsFor !== `${p.id}@${p.version}@${p.profile_id}`) this.loadRefs(p);
  }
  async loadRefs(p) {
    const key = `${p.id}@${p.version}@${p.profile_id}`; this.refsFor = key;
    try { const r = await api.promptRefs(state.slug, p.id); if (this.refsFor !== key) return; this.refs = r; } catch (e) { this.refs = { images: [], dropped: [], error: e.message }; }
    const el = this.querySelector('.pp3-refs'); if (el && !this.editing) { el.querySelector('.pp3-sec-h + *')?.remove(); el.insertAdjacentHTML('beforeend', this.refsHtml()); const b = el.querySelector('[data-a=copyrefs]'); if (b) b.disabled = !this.refs.images.length; }
  }
  refsHtml() {
    const r = this.refs;
    if (!r) return '<p class="dim small">Loading…</p>';
    if (r.error) return `<div class="err-box">${esc(r.error)}</div>`;
    const img = (x, dropped) => {
      const served = /^(shots|generated|assets|contact-sheets|scenes)\//.test(x.path);
      const url = served ? mediaUrl(x.path) : null;
      return `<figure class="pp3-ref ${dropped ? 'dropped' : ''}">${url ? `<button class="of-img" data-lb="${esc(url)}" aria-label="Enlarge ${esc(x.role)}"><img src="${esc(url)}" alt="" loading="lazy"></button>` : '<span class="noimg">no preview</span>'}
        <figcaption class="small"><span class="chip">${esc(x.role)}</span> ${x.note ? `<span class="dim">${esc(x.note)}</span>` : ''}${dropped ? `<br><span class="bad">not used: ${esc(x.reason)}</span>` : ''}<br><button class="lnk" data-cp="${esc(x.path)}">copy path</button>${url ? ` · <a href="${esc(url)}" download>download</a>` : ''}</figcaption></figure>`;
    };
    return `<div class="pp3-refgrid">${r.images.map((x) => img(x)).join('') || '<span class="dim small">No reference images for this prompt (nothing was extracted or chosen yet).</span>'}${(r.dropped || []).map((x) => img(x, true)).join('')}</div>`;
  }
  fitHtml(fit) {
    const dropped = fit.dropped || [], trunc = fit.truncated || [];
    if (!dropped.length && !trunc.length) return '';
    return `<div class="warn-box pp3-fit" role="status"><b>Trimmed to fit ${fit.limit?.toLocaleString() || 'the'} characters.</b>${dropped.length ? ` Dropped: ${dropped.map((d) => `<span class="chip chip-warn">${esc(d.component)} (${d.chars} chars)</span>`).join(' ')}.` : ''}${trunc.length ? ` Shortened: ${trunc.map((d) => `<span class="chip chip-warn">${esc(d.component)} ${d.from}&rarr;${d.to}</span>`).join(' ')}.` : ''} <span class="dim small">Lowest priority goes first; locked attributes are never cut. Pick a profile with a larger limit or switch a component off to choose yourself.</span></div>`;
  }
  negHtml(p, prof) {
    const m = p.meta || {};
    return `<div class="pp3-neg"><div class="pp3-sec-h"><h4>Negative prompt</h4>${prof && prof.supports_negative_prompt === false ? '<span class="chip chip-warn" title="This profile has no separate negative field">profile has no negative field</span>' : ''}${m.negative_in_text ? '<span class="chip" title="The negative terms are also written into the main text">also inside the text</span>' : ''}</div>
      ${this.editing ? '' : p.negative_text ? `<pre class="pp3-negtext">${esc(p.negative_text)}</pre>` : '<span class="dim small">none</span>'}</div>`;
  }
  productionHtml(m) {
    const pr = m.production; if (!pr) return '';
    const a = pr.aspect, d = pr.duration; const bits = [];
    if (a) bits.push(`<div class="kv"><span class="k">Aspect</span><span class="v">${esc(a.chosen)} ${a.exact ? '<span class="chip chip-ok">exact</span>' : `<span class="chip chip-warn" title="${esc(a.note || '')}">nearest to source ${esc(a.source?.label || '')}</span>`}</span></div>`);
    if (d?.applicable) {
      const act = { ok: 'fits one clip', trim: 'generate a clip and trim', split: `split into ${d.pieces?.length || 2} clips`, none: 'n/a' }[d.action] || d.action;
      bits.push(`<div class="kv"><span class="k">Duration</span><span class="v">${d.source_duration?.toFixed(2)} s original &rarr; ${esc(act)}${d.requested_duration ? `, request ${d.requested_duration.toFixed ? d.requested_duration.toFixed(1) : d.requested_duration} s` : ''}</span></div>`);
      if (d.pieces?.length > 1) bits.push(`<div class="small dim">${d.pieces.map((x, i) => `clip ${i + 1}: ${x.start.toFixed(2)}&ndash;${x.end.toFixed(2)} s`).join(' · ')}</div>`);
      for (const n of d.notes || []) bits.push(`<div class="small dim">${esc(n)}</div>`);
      if (d.hold) bits.push(`<div class="small dim">Hold: ${esc(JSON.stringify(d.hold))}</div>`);
    }
    return bits.length ? `<details class="pp3-prod" open><summary>Aspect and duration</summary>${bits.join('')}</details>` : '';
  }
  editHtml(p) {
    return `<div class="pp3-editbox"><label class="fld">Prompt text<textarea class="pp3-edit-t" rows="9" aria-label="Edit prompt text">${esc(p.text)}</textarea></label>
      <label class="fld">Negative prompt<textarea class="pp3-edit-n" rows="2" aria-label="Edit negative prompt">${esc(p.negative_text || '')}</textarea></label>
      <div class="small dim pp3-editcount"></div><div class="small dim">Saving creates a sticky <b>user</b> version. Regeneration will never overwrite it.</div></div>`;
  }
  countEdit() {
    const t = this.querySelector('.pp3-edit-t'), c = this.querySelector('.pp3-editcount'); if (!t || !c) return;
    const lim = this.curPrompt?.meta?.fit?.limit; c.textContent = `${t.value.length.toLocaleString()}${lim ? ` / ${lim.toLocaleString()}` : ''} characters${lim && t.value.length > lim ? ' (over the profile limit; the generator may truncate it)' : ''}`;
    c.classList.toggle('bad', !!lim && t.value.length > lim);
  }

  // ------------------------------------------------------------ components
  compsHtml(p) {
    const cs = this.comps;
    if (!cs) return '<div class="skeleton" style="height:60px;margin-top:8px"></div>';
    if (!cs.length) return `<p class="dim small">${esc(this.compErr || 'No components have been generated for this target yet.')}</p>`;
    const inKind = new Map((p?.meta?.components || []).map((c) => [c.key, c]));
    const slug = encodeURIComponent(state.slug);
    const link = (s) => {
      if (s.type === 'asset' || s.type === 'canon') { const a = assetOf(s.id); return `<a href="#/project/${slug}/${a ? typePage(a.type) : 'characters'}/${esc(s.id)}" title="${esc(s.type)}${s.field ? ': ' + esc(s.field) : ''}">${esc(a?.name || s.id)}${s.type === 'canon' ? ' (canon)' : ''}</a>`; }
      if (s.type === 'analysis') return `<a href="#/project/${slug}/production/${esc(s.id)}" title="analysis field ${esc(s.field || '')}">analysis ${esc(s.field || '')}</a>`;
      if (s.type === 'style') return `<a href="#/project/${slug}/styles/${esc(s.id)}" title="${esc(s.field || '')}">style ${esc(styleById(s.id)?.name || s.id)}</a>`;
      return esc(`${s.type} ${s.id}`);
    };
    return `<div class="pp3-comps"><div class="pp3-sec-h"><h4>Components <span class="dim">(${cs.filter((c) => c.enabled && !c.omitted).length} of ${cs.length} included)</span></h4></div>
      ${cs.map((c) => {
        const k = inKind.get(c.component), used = p ? !!k : true;
        const state2 = !p ? '' : !k ? 'not part of this prompt kind' : k.fit === 'dropped' ? 'dropped to fit the limit' : k.fit === 'truncated' ? 'shortened to fit' : !k.included ? (k.reason || 'not included') : '';
        const srcs = [...new Map((c.sources || []).map((s) => [`${s.type}:${s.id}`, s])).values()];
        return `<div class="cmp-row ${c.omitted ? 'omitted' : ''} ${!c.enabled ? 'off' : ''} ${used ? '' : 'unused'}" data-c="${esc(c.component)}">
          <div class="cmp-h"><label class="inl"><input type="checkbox" data-en="${esc(c.component)}" ${c.enabled ? 'checked' : ''} ${c.omitted && !c.edited ? 'disabled' : ''} aria-label="Include ${esc(c.label || c.component)}"><b>${esc(c.label || c.component)}</b></label>
            ${basis3(c.basis)}${c.edited ? ' <span class="chip chip-warn" title="You edited this component; regeneration keeps your text">edited</span>' : ''}${c.needs_review ? ' <span class="chip chip-warn">review</span>' : ''}${(c.locked_literals || []).length ? ' <span class="chip chip-ok" title="Contains locked canon text inserted verbatim">locked</span>' : ''}${state2 ? ` <span class="chip chip-dim">${esc(state2)}</span>` : ''}
            <span class="grow"></span><button class="lnk" data-edc="${esc(c.component)}">edit</button>${c.edited ? ` <button class="lnk" data-rsc="${esc(c.component)}" title="Back to the machine text">reset</button>` : ''}</div>
          ${c.omitted ? `<div class="cmp-t dim"><i>omitted</i>${(c.flags || []).length ? ': ' + c.flags.map((f) => esc(f.message)).join('; ') : ''}</div>` : `<div class="cmp-t">${esc(c.text) || '<span class="dim">(empty)</span>'}</div>`}
          ${srcs.length || (c.flags || []).length ? `<div class="cmp-s small dim">${srcs.length ? 'Sources: ' + srcs.map(link).join(', ') : ''}${(c.flags || []).length && !c.omitted ? ` <span class="warn-t">${c.flags.map((f) => esc(f.message)).join('; ')}</span>` : ''}</div>` : ''}</div>`;
      }).join('')}</div>`;
  }

  // ------------------------------------------------------------ events
  change(e) {
    const en = e.target.closest('[data-en]');
    if (en) this.setComponent(en.dataset.en, { enabled: en.checked });
  }
  async click(e) {
    const tab = e.target.closest('.pp3-tab');
    if (tab) { this.kind = tab.dataset.k; prefs.set('promptTab', this.kind); this.editing = false; this.refs = null; this.paintBody(); this.querySelectorAll('.pp3-tab').forEach((b) => { const on = b === tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); }); return; }
    const lb = e.target.closest('[data-lb]'); if (lb) return openLightbox([{ url: lb.dataset.lb, caption: '' }], 0);
    const cp = e.target.closest('[data-cp]'); if (cp) return copyText(absPath(cp.dataset.cp), 'file path');
    const edc = e.target.closest('[data-edc]'); if (edc) return this.editComponent(edc.dataset.edc);
    const rsc = e.target.closest('[data-rsc]'); if (rsc) return this.setComponent(rsc.dataset.rsc, { reset: true });
    const b = e.target.closest('[data-a]'); if (!b) return;
    const p = this.curPrompt, slug = state.slug;
    try {
      switch (b.dataset.a) {
        case 'copy': return copyText(p.text, 'the prompt');
        case 'copyneg': return copyText(p.negative_text, 'the negative prompt');
        case 'copyrefs': return copyText((this.refs?.images || []).map((x) => absPath(x.path)).join('\n'), `${this.refs.images.length} reference image path(s)`);
        case 'edit': this.editing = true; this.editFor = `${p.id}@${p.version}`; this.paintEdit(); return;
        case 'cancel': this.editing = false; this.editFor = null; this.paintBody(); return;
        case 'save': {
          const text = this.querySelector('.pp3-edit-t').value, neg = this.querySelector('.pp3-edit-n').value;
          if (!text.trim()) return toast('The prompt text cannot be empty', 'warn');
          await api.putPrompt(slug, p.id, { text, negative_text: neg }); this.editing = false; this.editFor = null; toast('Saved as your version (sticky)', 'success'); await loadPrompts(); this.refs = null; this.paint(); return;
        }
        case 'approve': await api.promptOp(slug, p.id, 'approve'); toast('Approved', 'success'); break;
        case 'unapprove': await api.promptOp(slug, p.id, 'unapprove'); toast('Approval removed', 'success'); break;
        case 'regen': return this.regenerate();
        case 'regen-profile': return this.regenerate(sessionProfile(classOfKind(p.kind)));
        case 'polish': return this.polish();
        case 'history': return this.history();
        case 'rv-view': return this.history({ focusPending: true });
        case 'rv-use': { const h = await this.loadHistory(); const v = h.find((x) => x.needs_review && !x.active); if (!v) return toast('No pending version found', 'warn'); await api.promptOp(slug, p.id, 'restore', { version: v.version }); toast(`Machine version v${v.version} restored as a new version`, 'success'); break; }
        case 'rv-keep': await api.promptOp(slug, p.id, 'dismiss-review'); toast('Kept your version', 'success'); break;
        default: return;
      }
      await loadPrompts(); this.refs = null; this.hist = null; this.paint();
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); await loadPrompts(); }
  }
  paintEdit() {
    const p = this.curPrompt, body = this.querySelector('.pp3-body');
    const pre = body.querySelector('.pp3-text'); if (pre) pre.outerHTML = this.editHtml(p);
    const neg = body.querySelector('.pp3-neg pre, .pp3-neg > span'); neg?.remove();
    body.querySelector('.pp3-actions').innerHTML = '<button class="btn btn-primary" data-a="save">Save as my version</button><button class="btn" data-a="cancel">Cancel</button>';
    this.countEdit(); body.querySelector('.pp3-edit-t')?.focus();
  }
  async editComponent(name) {
    const c = this.comps.find((x) => x.component === name); if (!c) return;
    const v = await formDialog({ title: `Edit component: ${c.label || name}`, message: 'Your text replaces the machine text for this component and survives regeneration. Locked canon attributes must stay in the text.', fields: [{ name: 'text', label: 'Text', type: 'textarea', rows: 6, value: c.text }], okLabel: 'Save component' });
    if (v) this.setComponent(name, { text: v.text });
  }
  async setComponent(name, body) {
    try {
      await api.putComponent(state.slug, this.type, this.id, name, body);
      await this.loadComps();
      await this.regenerate(undefined, { quiet: true });
      toast('Component updated and prompts regenerated', 'success', { timeout: 2200 });
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); this.loadComps(); }
  }
  async regenerate(profileId, { quiet } = {}) {
    if (this.busy) return;
    this.busy = 'regen'; this.paintBody();
    try {
      const body = this.type === 'shot' ? { shot_ids: [this.id], kinds: this.kinds } : { kinds: this.kinds, assets: true };
      if (profileId && this.curPrompt) { body.kinds = [this.kind]; body.profile_id = profileId; }
      const { job, output } = await runJob(() => api.promptsGenerate(state.slug, body), 'prompts_generate');
      if (job.status !== 'finished') toast(`Regenerate: ${jobError(job) || job.status}`, 'error', { timeout: 9000 });
      else if (!quiet) toast(output?.noop ? 'Nothing changed: the inputs are the same as before' : output?.needs_review ? 'Regenerated: a new machine version was stored beside your edit for review' : 'Regenerated', output?.needs_review ? 'warn' : 'success');
    } catch (e) { toast(e.message, 'error', { timeout: 9000 }); }
    this.busy = null; this.hist = null; this.refs = null;
    await loadPrompts(); this.paint(); this.loadComps();
  }
  async polish() {
    const p = this.curPrompt; if (!p) return;
    let est;
    try { est = await api.promptsPolish(state.slug, { ids: [p.id], dry_run: true }); } catch (e) { return toast(e.message, 'error', { timeout: 9000 }); }
    const e = est.estimate || {};
    const ok = await dialog({ title: 'Polish this prompt?', message: 'A text model rewrites the wording for fluency. Locked attributes and character/location names must survive or the result is refused. The result is stored as a new machine version.', html: `<div class="kv"><span class="k">Prompts</span><span class="v">${e.prompts ?? '?'}</span></div><div class="kv"><span class="k">Calls</span><span class="v">${e.calls ?? '?'}</span></div><div class="kv"><span class="k">Tokens (in / out)</span><span class="v">${e.input_tokens ?? '?'} / ${e.output_tokens ?? '?'}</span></div><div class="kv"><span class="k">Estimated cost</span><span class="v">${e.cost_usd == null ? 'unpriced (no price configured; never guessed)' : '$' + Number(e.cost_usd).toFixed(4)}</span></div>`, okLabel: 'Polish', fields: e.cost_usd == null ? [{ name: 'allow', label: 'Run even though the cost is unknown', type: 'checkbox', value: false }] : [] });
    if (!ok) return;
    if (e.cost_usd == null && !ok.values.allow) return toast('Not run: the cost is unknown. Tick "Run even though the cost is unknown" to continue.', 'warn');
    this.busy = 'polish'; this.paintBody();
    try {
      const { job } = await runJob(() => api.promptsPolish(state.slug, { ids: [p.id], allow_unpriced: e.cost_usd == null }), 'prompts_polish');
      toast(job.status === 'finished' ? 'Polish finished (see the new version in History)' : `Polish: ${jobError(job) || job.status}`, job.status === 'finished' ? 'success' : 'error', { timeout: 8000 });
    } catch (er) { toast(er.message, 'error', { timeout: 9000 }); }
    this.busy = null; await loadPrompts(); this.paint();
  }
  async loadHistory() {
    const p = this.curPrompt; const r = await api.promptHistory(state.slug, p.id); this.hist = r.versions; return r.versions;
  }
  async history({ focusPending } = {}) {
    const p = this.curPrompt; let versions;
    try { versions = await this.loadHistory(); } catch (e) { return toast(e.message, 'error'); }
    const slug = state.slug;
    const row = (v) => `<tr data-v="${v.version}" class="${v.active ? 'cur' : ''}"><td><b>v${v.version}</b>${v.active ? ' <span class="chip chip-ok">active</span>' : ''}${v.needs_review && !v.active ? ' <span class="chip chip-warn">pending review</span>' : ''}</td><td>${esc(v.author)}</td><td>${esc(v.status)}</td><td class="r">${v.chars}</td><td class="dim small">${esc(ago(v.created_at))}</td>
      <td class="nowrap"><button class="btn btn-sm" data-vd="${v.version}" ${v.active ? 'disabled' : ''} title="Word diff against the active version">Diff vs active</button> <button class="btn btn-sm" data-vr="${v.version}" ${v.active ? 'disabled' : ''} title="Copy this version forward as a new user version">Restore</button> <button class="btn btn-sm" data-vc="${v.version}" title="Copy this version's text">Copy</button></td></tr>`;
    await dialog({ title: `History: ${KIND_LABEL[p.kind] || p.kind}`, wide: true, actions: [{ id: 'close', label: 'Close', cancel: true }],
      html: `<table class="tbl hist-tbl"><thead><tr><th>Version</th><th>Author</th><th>Status</th><th class="r">Chars</th><th>When</th><th></th></tr></thead><tbody>${versions.map(row).join('')}</tbody></table><div class="hist-diff" aria-live="polite"><p class="dim small">Choose "Diff vs active" to compare a version with the active text.</p></div>`,
      mount: (form, ctl) => {
        const out = form.querySelector('.hist-diff');
        const diff = async (v) => {
          try {
            const d = await api.promptDiff(slug, p.id, v, undefined);
            out.innerHTML = `<h4>v${d.from.version} (${esc(d.from.author)}) &rarr; v${d.to.version} (${esc(d.to.author)}) &middot; +${d.summary.inserted_words} / -${d.summary.deleted_words} words${d.identical ? ' &middot; identical' : ''}</h4><div class="diff-text">${d.diff.map((x) => `<span class="df-${x.op}">${esc(x.text)}</span>`).join('')}</div>${d.negative && d.negative.from !== d.negative.to ? `<h4>Negative</h4><div class="diff-text"><span class="df-delete">${esc(d.negative.from)}</span> <span class="df-insert">${esc(d.negative.to)}</span></div>` : ''}`;
          } catch (e) { out.innerHTML = `<div class="err-box">${esc(e.message)}</div>`; }
        };
        form.addEventListener('click', async (e) => {
          const bd = e.target.closest('[data-vd]'), br = e.target.closest('[data-vr]'), bc = e.target.closest('[data-vc]');
          if (bd) { e.preventDefault(); diff(Number(bd.dataset.vd)); }
          if (bc) { e.preventDefault(); const r = await api.prompt(slug, p.id, { version: bc.dataset.vc }); copyText(r.prompt.text, `version ${bc.dataset.vc}`); }
          if (br) {
            e.preventDefault();
            if (!(await confirmDialog({ title: 'Restore this version?', message: `v${br.dataset.vr} is copied forward as a new user version (sticky). Nothing is deleted.`, confirmLabel: 'Restore' }))) return;
            try { await api.promptOp(slug, p.id, 'restore', { version: Number(br.dataset.vr) }); toast(`Restored v${br.dataset.vr} as a new version`, 'success'); ctl.close(null); await loadPrompts(); this.refs = null; this.paint(); } catch (er) { toast(er.message, 'error'); }
          }
        });
        const pend = versions.find((v) => v.needs_review && !v.active);
        if (focusPending && pend) diff(pend.version);
      } });
  }
}
customElements.define('vs-prompt-panel', VsPromptPanel);
export { bus, sem };
