import test from 'node:test';
import assert from 'node:assert/strict';
import { dHash, aHash, hamming, boxResize, grayStats } from '../src/extract/phash.js';

const W = 64;
const grad = (fn) => { const a = new Uint8Array(W * W); for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) a[y * W + x] = fn(x, y); return a; };
const horiz = grad((x) => Math.round((x / (W - 1)) * 255));
const blobs = grad((x, y) => Math.round(128 + 100 * Math.sin(x / 7) * Math.cos(y / 5) + 20 * Math.sin((x + y) / 3)));
const noisy = (img, amp) => { let s = 7; return img.map((v) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return Math.max(0, Math.min(255, v + ((s % (2 * amp + 1)) - amp))); }); };

test('dHash/aHash are 64-bit hex and deterministic', () => {
  assert.match(dHash(horiz, W, W), /^[0-9a-f]{16}$/);
  assert.equal(dHash(horiz, W, W), dHash(horiz.slice(), W, W));
  assert.match(aHash(blobs, W, W), /^[0-9a-f]{16}$/);
});
test('hamming distance', () => {
  assert.equal(hamming('0000000000000000', 'ffffffffffffffff'), 64);
  assert.equal(hamming('f0f0f0f0f0f0f0f0', 'f0f0f0f0f0f0f0f1'), 1);
  assert.throws(() => hamming('00', '000'));
});
test('similar images are close, different images are far', () => {
  const d0 = dHash(blobs, W, W);
  assert.ok(hamming(d0, dHash(noisy(blobs, 6), W, W)) <= 4, 'slight noise stays near');
  assert.ok(hamming(dHash(horiz, W, W), dHash(blobs, W, W)) > 10, 'different structure is far');
  assert.ok(hamming(aHash(blobs, W, W), aHash(blobs.map((v) => 255 - v), W, W)) >= 56, 'inverted image is far (aHash)');
});
test('boxResize averages and grayStats', () => {
  const r = boxResize(new Uint8Array([0, 100, 200, 100]), 2, 2, 1, 1);
  assert.equal(r[0], 100);
  const s = grayStats(new Uint8Array([0, 0, 255, 255]));
  assert.equal(Math.round(s.mean), 128);
  assert.ok(s.stddev > 120);
});
