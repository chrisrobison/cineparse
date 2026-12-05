// Perceptual hashes in pure JS from a small raw 8-bit gray frame.
/** Box-average resize of a gray w*h buffer to tw*th. */
export function boxResize(src, w, h, tw, th) {
  const out = new Float64Array(tw * th);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor((ty * h) / th), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * h) / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor((tx * w) / tw), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * w) / tw));
      let s = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += src[y * w + x]; n++; }
      out[ty * tw + tx] = s / n;
    }
  }
  return out;
}
const toHex = (bits) => { let hex = ''; for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4).join(''), 2).toString(16); return hex; };
/** 64-bit difference hash: 9x8 grid, bit = left pixel brighter than right neighbour. Returns 16 hex chars. */
export function dHash(gray, w, h) {
  const g = boxResize(gray, w, h, 9, 8), bits = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits.push(g[y * 9 + x] > g[y * 9 + x + 1] ? 1 : 0);
  return toHex(bits);
}
/** 64-bit average hash: 8x8 grid, bit = pixel above mean. */
export function aHash(gray, w, h) {
  const g = boxResize(gray, w, h, 8, 8);
  const mean = g.reduce((a, b) => a + b, 0) / 64;
  return toHex(Array.from(g, (v) => (v > mean ? 1 : 0)));
}
export function hamming(a, b) {
  if (a.length !== b.length) throw new Error('hash length mismatch');
  let d = 0;
  for (let i = 0; i < a.length; i++) { let x = parseInt(a[i], 16) ^ parseInt(b[i], 16); while (x) { d += x & 1; x >>= 1; } }
  return d;
}
export function grayStats(gray) {
  let s = 0; for (const v of gray) s += v;
  const mean = s / gray.length;
  let v2 = 0; for (const v of gray) v2 += (v - mean) ** 2;
  return { mean, stddev: Math.sqrt(v2 / gray.length) };
}
