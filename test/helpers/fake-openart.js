// Test helpers for the fake claude / OpenArt connector: state file, local "CDN" http server, fixture media, assertions on the recorded argv/submits.
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ff } from '../helpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIX = join(here, '..', 'fixtures', 'openart');
export const fixture = (name) => JSON.parse(readFileSync(join(FIX, name), 'utf8'));
const PRICES = { 'byte-plus-seedream-5-5:text2image': 9, 'byte-plus-seedream-5-5:image2image': 13, 'vivix-w1:text2video': 25, 'vivix-w1:image2video': 25, 'kling-v3:image2video': 175 };

/** creates <dir>/claude (executable fake CLI) + state file; returns helpers */
export async function makeFakeOpenArt(dir, { balance = 4647, limits = { total: 16, image: 8, video: 4 }, behavior = {} } = {}) {
  mkdirSync(dir, { recursive: true });
  const command = join(dir, 'claude');
  copyFileSync(join(here, 'fake-claude.mjs'), command);
  chmodSync(command, 0o755);
  const file = join(dir, 'state.json');
  // media served by the fake CDN
  const mediaDir = join(dir, 'cdn'); mkdirSync(mediaDir, { recursive: true });
  for (let i = 0; i < 3; i++) {
    await ff(['-t', '2', '-f', 'lavfi', '-i', ['testsrc2', 'smptebars', 'mandelbrot'][i] + '=s=160x120:r=25', '-f', 'lavfi', '-t', '2', '-i', 'sine=f=440:r=48000', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', join(mediaDir, `clip${i}.mp4`)]);
    await ff(['-f', 'lavfi', '-i', ['testsrc2', 'smptebars', 'mandelbrot'][i] + '=s=160x120', '-frames:v', '1', join(mediaDir, `image${i}.png`)]);
  }
  const puts = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'PUT') { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => { puts.push({ url: req.url, bytes: Buffer.concat(ch).length, ct: req.headers['content-type'] }); res.writeHead(200); res.end('{}'); }); return; }
    const name = req.url.split('/').pop();
    try { const b = readFileSync(join(mediaDir, name)); res.writeHead(200, { 'Content-Type': name.endsWith('mp4') ? 'video/mp4' : 'image/png', 'Content-Length': b.length }); res.end(b); } catch { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cdn = `http://127.0.0.1:${server.address().port}`;
  const s = fixture('samples.json');
  const state = { balance, limits, cdn, prices: PRICES, catalog: fixture('catalog.json'), forms: fixture('forms.json'), projects: s.projects, creations: {}, submits: [], uploads: {}, counters: { gen: 0, up: 0 }, behavior: { sequence: ['PENDING', 'RUNNING', 'COMPLETED'], ...behavior }, argv_log: [] };
  writeFileSync(file, JSON.stringify(state));
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const write = (fn) => { const st = read(); fn(st); writeFileSync(file, JSON.stringify(st)); };
  return {
    command, file, cdn, puts, read, write, mediaDir,
    env: { FAKE_OPENART_STATE: file },
    behave: (b) => write((st) => { st.behavior = { ...st.behavior, ...b }; }),
    set: (patch) => write((st) => Object.assign(st, patch)),
    close: () => new Promise((r) => server.close(r)),
  };
}
