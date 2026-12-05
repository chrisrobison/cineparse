// Shared fixtures for Phase 2 tests: isolated provider home, mock server wiring, coloured-segment videos.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ff, newWorkspace, tmpDir } from '../helpers.js';
import { PALETTE } from './mock-openai.js';
import { upsertProvider } from '../../src/providers/store.js';
import { importSource } from '../../src/sources.js';

export function isolateHome() { const d = mkdtempSync(join(tmpdir(), 'vs-home-')); process.env.VIDEO_STUDIO_HOME = d; return d; }
const hex = (c) => '#' + c.map((x) => x.toString(16).padStart(2, '0')).join('');
/** segments: [[paletteColor, seconds], ...] -> mp4 of solid colours (every change is a hard cut) */
export async function makeColorVideo(path, segments, { audio = false } = {}) {
  const inputs = segments.flatMap(([c, d]) => ['-t', String(d), '-f', 'lavfi', '-i', `color=c=${hex(PALETTE[c])}:s=160x120:r=25`]);
  const n = segments.length;
  const total = segments.reduce((a, [, d]) => a + d, 0);
  const aud = audio ? ['-t', String(total), '-f', 'lavfi', '-i', 'sine=f=300:r=16000'] : [];
  await ff([...inputs, ...aud, '-filter_complex', `${segments.map((_, i) => `[${i}:v]drawbox=x=${(i % 7) * 22}:y=0:w=20:h=120:color=white:t=fill[s${i}]`).join(';')};${segments.map((_, i) => `[s${i}]`).join('')}concat=n=${n}:v=1:a=0,format=yuv420p[v]`, '-map', '[v]', ...(audio ? ['-map', `${n}:a`, '-c:a', 'aac', '-shortest'] : []),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', path]);
}
export const PRICES = { 'mock-vision': { input_per_1m: 1, output_per_1m: 2 }, 'mock-text': { input_per_1m: 1, output_per_1m: 2 }, 'mock-whisper': { per_minute: 0.006 } };
export function addMockProvider(mock, { id = 'mock', apiKey = 'sk-test-secret-123456', prices = PRICES, extra = {} } = {}) {
  return upsertProvider({ id, base_url: mock.url, api_key: apiKey, capabilities: ['image_analysis', 'text_generation', 'speech_transcription'], prices, timeout_ms: 20000, max_retries: 2, retry_base_ms: 10, ...extra }, { create: true });
}
export const SELECT_ALL = { image_analysis: { provider: 'mock', model: 'mock-vision' }, text_generation: { provider: 'mock', model: 'mock-text' }, speech_transcription: { provider: 'mock', model: 'mock-whisper' } };
export async function newProject(dir, name, videos) {
  const ws = newWorkspace(dir); const p = ws.create(name);
  for (const v of videos) await importSource(p, v);
  return { ws, p };
}
export { tmpDir };
