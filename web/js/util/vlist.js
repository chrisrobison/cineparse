// Minimal fixed-row-height virtual list: only the rows in (and just around) the viewport exist in the DOM, so hundreds or thousands of jobs, ledger lines
// or report rows stay cheap. `row(item, index)` returns the inner HTML of a row (a <div class="vrow"> wrapper with a fixed height is added here).
import { esc } from './dom.js';

export class VList {
  /** @param {HTMLElement} host scrollable element (give it a height / max-height in CSS)
   *  @param {{rowH:number, row:(item:any,i:number)=>string, empty?:string, label?:string, onClick?:(item:any,i:number,ev:Event)=>void, cls?:(item:any,i:number)=>string}} o */
  constructor(host, o) {
    this.host = host; this.o = o; this.items = []; this.raf = 0;
    host.classList.add('vlist'); host.setAttribute('role', 'list'); if (o.label) host.setAttribute('aria-label', o.label); host.tabIndex = 0;
    host.innerHTML = '<div class="vlist-spacer"></div>';
    this.spacer = host.firstElementChild;
    this.onScroll = () => this.schedule();
    host.addEventListener('scroll', this.onScroll, { passive: true });
    this.ro = new ResizeObserver(() => this.schedule()); this.ro.observe(host);
    this.onClick = (ev) => { const r = ev.target.closest('.vrow'); if (r && this.o.onClick) this.o.onClick(this.items[Number(r.dataset.i)], Number(r.dataset.i), ev); };
    host.addEventListener('click', this.onClick);
  }
  destroy() { this.host.removeEventListener('scroll', this.onScroll); this.host.removeEventListener('click', this.onClick); this.ro.disconnect(); cancelAnimationFrame(this.raf); }
  set(items) { this.items = items || []; this.paint(true); }
  schedule() { if (this.raf) return; this.raf = requestAnimationFrame(() => { this.raf = 0; this.paint(); }); }
  scrollToIndex(i) { this.host.scrollTop = Math.max(0, i * this.o.rowH - this.host.clientHeight / 2); }
  paint(reset) {
    const { rowH, row, cls } = this.o, n = this.items.length, h = this.host.clientHeight || 400;
    if (!n) { this.spacer.style.height = '0'; this.spacer.innerHTML = `<div class="vlist-empty dim small">${esc(this.o.empty || 'Nothing to show')}</div>`; return; }
    this.spacer.style.height = `${n * rowH}px`;
    if (reset && this.host.scrollTop > n * rowH) this.host.scrollTop = 0;
    const a = Math.max(0, Math.floor(this.host.scrollTop / rowH) - 4), b = Math.min(n - 1, Math.ceil((this.host.scrollTop + h) / rowH) + 4);
    let html = '';
    for (let i = a; i <= b; i++) html += `<div class="vrow ${cls ? cls(this.items[i], i) : ''}" role="listitem" data-i="${i}" style="top:${i * rowH}px;height:${rowH}px">${row(this.items[i], i)}</div>`;
    this.spacer.innerHTML = html;
  }
}
