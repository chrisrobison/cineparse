import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';

const fieldHtml = (f, i) => {
  const id = `dlg-f-${i}`, v = f.value ?? '';
  const common = `id="${id}" name="${esc(f.name)}" ${f.required ? 'required' : ''} ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ''}`;
  let ctl;
  if (f.type === 'textarea') ctl = `<textarea ${common} rows="${f.rows || 4}">${esc(v)}</textarea>`;
  else if (f.type === 'select') ctl = `<select ${common}>${(f.options || []).map(([val, lab]) => `<option value="${esc(val)}" ${String(val) === String(v) ? 'selected' : ''}>${esc(lab)}</option>`).join('')}</select>`;
  else if (f.type === 'checkbox') return `<label class="fld fld-bool" for="${id}"><input type="checkbox" ${common} ${v ? 'checked' : ''}> ${esc(f.label)}${f.help ? `<span class="dim small"> ${esc(f.help)}</span>` : ''}</label>`;
  else if (f.type === 'file') ctl = `<input type="file" ${common} ${f.accept ? `accept="${esc(f.accept)}"` : ''}>`;
  else ctl = `<input type="${f.type || 'text'}" ${common} value="${esc(v)}" ${f.min != null ? `min="${f.min}"` : ''} ${f.max != null ? `max="${f.max}"` : ''} ${f.step != null ? `step="${f.step}"` : ''} autocomplete="off">`;
  return `<label class="fld" for="${id}">${esc(f.label)}${ctl}${f.help ? `<span class="dim small">${esc(f.help)}</span>` : ''}</label>`;
};

/** Generic in-page modal dialog driven by ui.dialog(); queued, focus-trapped, Esc cancels. */
class VsDialog extends VsElement {
  init() {
    this.hidden = true; this.stack = [];
    this.sub('dialog', (o) => this.open(o));
  }
  /** Dialogs nest: opening one from inside another parks the outer one until the inner closes. */
  open(o) {
    if (this.cur) { this.stack.push({ cur: this.cur, node: this.firstElementChild, kd: this.onkeydown, pf: this.prevFocus }); this.replaceChildren(); }
    this.cur = o; this.hidden = false;
    const actions = o.actions || [{ id: 'cancel', label: 'Cancel', cancel: true }, { id: 'ok', label: o.okLabel || 'OK', primary: !o.danger, danger: o.danger }];
    this.replaceChildren(); this.insertAdjacentHTML('beforeend', `<div class="modal-back"><form class="modal ${o.wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="dlg-t" novalidate>
      <h3 id="dlg-t">${esc(o.title || '')}</h3>${o.message ? `<p class="dlg-msg">${esc(o.message)}</p>` : ''}
      <div class="dlg-body">${o.html || ''}${(o.fields || []).map(fieldHtml).join('')}</div>
      <div class="dlg-err form-err" role="alert"></div>
      <div class="modal-actions">${actions.map((a) => `<button type="${a.cancel ? 'button' : a.id === 'ok' ? 'submit' : 'button'}" class="btn ${a.primary ? 'btn-primary' : a.danger ? 'btn-danger' : ''}" data-a="${esc(a.id)}" ${a.cancel ? 'data-cancel' : ''} ${a.disabled ? 'disabled' : ''}>${esc(a.label)}</button>`).join('')}</div></form></div>`);
    this.prevFocus = document.activeElement;
    const form = this.querySelector('form');
    const ctl = {
      el: form, close: (r) => this.done(r),
      setDisabled: (id, d) => { const b = form.querySelector(`[data-a="${id}"]`); if (b) b.disabled = d; },
      setError: (m) => { form.querySelector('.dlg-err').textContent = m || ''; },
      values: () => this.values(form, o),
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); this.submit('ok'); });
    form.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-a]'); if (!b) return;
      if (b.hasAttribute('data-cancel')) return this.done(null);
      if (b.dataset.a !== 'ok') { e.preventDefault(); this.submit(b.dataset.a); }
    });
    this.querySelector('.modal-back').addEventListener('mousedown', (e) => { if (e.target.classList.contains('modal-back')) this.done(null); });
    this.onkeydown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.done(null); }
      if (e.key === 'Tab') {
        const els = [...form.querySelectorAll('button:not(:disabled),input:not(:disabled),select,textarea,a[href],summary,[tabindex="0"]')].filter((x) => x.offsetParent !== null);
        if (!els.length) return;
        const i = els.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); els.at(-1).focus(); } else if (!e.shiftKey && i === els.length - 1) { e.preventDefault(); els[0].focus(); }
      }
    };
    o.mount?.(form, ctl);
    (form.querySelector('[autofocus]') || form.querySelector('input:not([type=checkbox]),textarea,select') || form.querySelector('button[data-a]:not([data-cancel])') || form.querySelector('button'))?.focus();
  }
  values(form, o) {
    const out = {};
    for (const f of o.fields || []) {
      const el = form.elements[f.name]; if (!el) continue;
      out[f.name] = f.type === 'checkbox' ? el.checked : f.type === 'number' ? (el.value === '' ? null : Number(el.value)) : f.type === 'file' ? el.files?.[0] || null : el.value;
    }
    for (const el of form.elements) { // custom controls declared in `html`
      if (!el.name || el.name in out || !['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) continue;
      out[el.name] = el.type === 'checkbox' ? el.checked : el.value;
    }
    return out;
  }
  submit(action) {
    const o = this.cur, form = this.querySelector('form');
    const err = form.querySelector('.dlg-err'); err.textContent = '';
    const values = this.values(form, o);
    for (const f of o.fields || []) {
      if (f.required && (values[f.name] == null || String(values[f.name]).trim() === '')) { err.textContent = `${f.label} is required`; form.elements[f.name]?.focus(); return; }
    }
    const msg = o.validate?.(values, action);
    if (msg) { err.textContent = msg; return; }
    this.done({ action, values });
  }
  done(r) {
    const o = this.cur; this.onkeydown = null;
    this.replaceChildren(); this.cur = null;
    const top = this.stack.pop();
    if (top) {
      this.cur = top.cur; this.append(top.node); this.onkeydown = top.kd; this.prevFocus = top.pf;
      top.node.querySelector('input:not([type=checkbox]),textarea,select,button[data-a]')?.focus();
    } else { this.hidden = true; try { this.prevFocus?.focus?.(); } catch { /* element gone */ } }
    o?.resolve(r);
  }
}
customElements.define('vs-dialog', VsDialog);
