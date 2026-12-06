// Minimal PDF 1.4 writer in pure JS (no dependencies). Supports: pages, standard Helvetica / Helvetica-Bold text (WinAnsi, with measured
// widths for wrapping), filled/stroked rectangles, lines, JPEG images (DCTDecode) and document info. Content streams are Flate compressed.
import { deflateSync } from 'node:zlib';

// Helvetica advance widths (1/1000 em) for ASCII 32..126 (Adobe core-14 AFM)
const W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const SMART = { '‘': "'", '’': "'", '‚': ',', '“': '"', '”': '"', '–': '-', '—': '-', '…': '...', ' ': ' ', '•': '*', '→': '->', '−': '-' };
/** text -> latin1-safe string (WinAnsi subset): smart punctuation mapped, anything else outside Latin-1 becomes ? */
export function pdfText(s) {
  let out = '';
  for (const ch of String(s ?? '')) {
    if (SMART[ch] != null) out += SMART[ch];
    else { const c = ch.codePointAt(0); out += c >= 32 && c <= 126 ? ch : (c >= 160 && c <= 255 ? ch : (c === 9 || c === 10 || c === 13 ? ' ' : '?')); }
  }
  return out;
}
const cw = (ch) => { const c = ch.charCodeAt(0); return c >= 32 && c <= 126 ? W[c - 32] : 556; };
/** width in points of `s` at `size` (bold is ~6% wider: measured conservatively) */
export function textWidth(s, size, bold = false) { let w = 0; for (const ch of pdfText(s)) w += cw(ch); return (w / 1000) * size * (bold ? 1.06 : 1); }
/** greedy word wrap to `maxWidth` points; words longer than a line are hard-split. Returns string[] */
export function wrapText(s, size, maxWidth, { bold = false, maxLines = Infinity, ellipsis = true } = {}) {
  const words = pdfText(s).split(/\s+/).filter(Boolean);
  const lines = []; let cur = '';
  const push = (l) => lines.push(l);
  for (let w of words) {
    while (textWidth(w, size, bold) > maxWidth) {   // hard split a very long token
      let k = w.length; while (k > 1 && textWidth(w.slice(0, k), size, bold) > maxWidth) k--;
      if (cur) { push(cur); cur = ''; }
      push(w.slice(0, k)); w = w.slice(k);
    }
    const t = cur ? `${cur} ${w}` : w;
    if (textWidth(t, size, bold) <= maxWidth) cur = t; else { push(cur); cur = w; }
  }
  if (cur) push(cur);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    if (ellipsis) { let l = kept[maxLines - 1]; while (l.length > 1 && textWidth(`${l}...`, size, bold) > maxWidth) l = l.slice(0, -1); kept[maxLines - 1] = `${l.replace(/\s+$/, '')}...`; }
    return kept;
  }
  return lines;
}
/** width and height of a JPEG (parses the SOF marker); throws when it is not a baseline/progressive JPEG */
export function jpegInfo(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a JPEG');
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if ((m >= 0xc0 && m <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(m)) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7), components: buf[i + 9] };
    i += 2 + len;
  }
  throw new Error('JPEG size not found');
}
const num = (n) => (Math.round(n * 100) / 100).toString();
const esc = (s) => pdfText(s).replace(/([\\()])/g, '\\$1');
const rgb = (c) => (Array.isArray(c) ? c : [0, 0, 0]).map((x) => num(x)).join(' ');

export class PdfPage {
  constructor(doc, width, height) { this.doc = doc; this.width = width; this.height = height; this.ops = []; this.images = new Map(); }
  /** y is measured from the TOP of the page (the writer flips it) */
  text(x, y, s, { size = 10, bold = false, color = [0, 0, 0] } = {}) { this.ops.push(`BT /${bold ? 'F2' : 'F1'} ${num(size)} Tf ${rgb(color)} rg ${num(x)} ${num(this.height - y)} Td (${esc(s)}) Tj ET`); return this; }
  /** wrapped paragraph; returns the y after the last line */
  paragraph(x, y, s, maxWidth, { size = 10, bold = false, color, lineHeight = size * 1.25, maxLines } = {}) {
    const lines = wrapText(s, size, maxWidth, { bold, maxLines });
    for (const l of lines) { this.text(x, y + size, l, { size, bold, color }); y += lineHeight; }
    return y;
  }
  rect(x, y, w, h, { fill = null, stroke = null, lineWidth = 0.5 } = {}) {
    const o = [];
    if (fill) o.push(`${rgb(fill)} rg`);
    if (stroke) o.push(`${rgb(stroke)} RG ${num(lineWidth)} w`);
    o.push(`${num(x)} ${num(this.height - y - h)} ${num(w)} ${num(h)} re ${fill && stroke ? 'B' : fill ? 'f' : 'S'}`);
    this.ops.push(o.join(' ')); return this;
  }
  line(x1, y1, x2, y2, { stroke = [0, 0, 0], lineWidth = 0.5 } = {}) { this.ops.push(`${rgb(stroke)} RG ${num(lineWidth)} w ${num(x1)} ${num(this.height - y1)} m ${num(x2)} ${num(this.height - y2)} l S`); return this; }
  /** draws a JPEG scaled to fit inside (x,y,w,h), centred; returns the drawn box */
  image(jpeg, x, y, w, h, { fit = true } = {}) {
    const id = this.doc.addImage(jpeg);
    const info = this.doc.images[id].info;
    let dw = w, dh = h;
    if (fit) { const s = Math.min(w / info.width, h / info.height); dw = info.width * s; dh = info.height * s; }
    const dx = x + (w - dw) / 2, dy = y + (h - dh) / 2;
    const name = `Im${id}`;
    this.images.set(name, id);
    this.ops.push(`q ${num(dw)} 0 0 ${num(dh)} ${num(dx)} ${num(this.height - dy - dh)} cm /${name} Do Q`);
    return { x: dx, y: dy, w: dw, h: dh };
  }
}
export class PdfDoc {
  constructor({ title = '', author = '', subject = '', creator = 'video-studio' } = {}) { this.info = { title, author, subject, creator }; this.pages = []; this.images = []; this.imageKeys = new Map(); }
  addPage(width = 612, height = 792) { const p = new PdfPage(this, width, height); this.pages.push(p); return p; }
  addImage(jpeg) {
    const key = `${jpeg.length}:${jpeg.subarray(0, 64).toString('hex')}:${jpeg.subarray(-32).toString('hex')}`;
    if (this.imageKeys.has(key)) return this.imageKeys.get(key);
    const info = jpegInfo(jpeg);
    this.images.push({ data: jpeg, info });
    this.imageKeys.set(key, this.images.length - 1);
    return this.images.length - 1;
  }
  /** -> Buffer of the complete PDF file */
  build() {
    const objs = [];   // 1-based object bodies (Buffers)
    const add = (body) => { objs.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1')); return objs.length; };
    const stream = (dict, data) => add(Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]));
    const catalog = add('');      // 1
    const pagesObj = add('');     // 2
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const imgObj = this.images.map(({ data, info }) => stream(`/Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace ${info.components === 1 ? '/DeviceGray' : info.components === 4 ? '/DeviceCMYK /Decode [1 0 1 0 1 0 1 0]' : '/DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode`, data));
    const infoObj = add(`<< /Title (${esc(this.info.title)}) /Author (${esc(this.info.author)}) /Subject (${esc(this.info.subject)}) /Creator (${esc(this.info.creator)}) /Producer (video-studio minimal PDF writer) /CreationDate (D:${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z) >>`);
    const pageIds = [];
    for (const pg of this.pages) {
      const content = stream('/Filter /FlateDecode', deflateSync(Buffer.from(pg.ops.join('\n'), 'latin1')));
      const xo = [...pg.images.entries()].map(([name, i]) => `/${name} ${imgObj[i]} 0 R`).join(' ');
      pageIds.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${num(pg.width)} ${num(pg.height)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> ${xo ? `/XObject << ${xo} >>` : ''} >> /Contents ${content} 0 R >>`));
    }
    objs[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`, 'latin1');
    objs[pagesObj - 1] = Buffer.from(`<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] >>`, 'latin1');
    const chunks = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
    const offsets = [];
    let pos = chunks[0].length;
    objs.forEach((body, i) => {
      offsets.push(pos);
      const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
      chunks.push(b); pos += b.length;
    });
    const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
    chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${infoObj} 0 R >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
    return Buffer.concat(chunks);
  }
}
