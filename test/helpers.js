import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProcess } from '../src/util/proc.js';
import { Workspace } from '../src/workspace.js';
import { EventBus } from '../src/events.js';

export function tmpDir(prefix = 'vs-test-') { return mkdtempSync(join(tmpdir(), prefix)); }
export function cleanup(dir) { rmSync(dir, { recursive: true, force: true }); }
export function newWorkspace(dir) { return new Workspace(join(dir, 'projects'), { bus: new EventBus() }); }

const BASE = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
const ENC = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p'];
const S = 's=160x120:r=25';
const src = (name, d) => ['-t', String(d), '-f', 'lavfi', '-i', `${name}`];
export const ff = (args) => runProcess('ffmpeg', [...BASE, ...args]);

/** 5 segments x 2s, distinct content; hard cuts at 2,4,6,8s. */
export async function makeCuts(path) {
  const cuts = [2, 4, 6, 8];
  await ff([...src(`testsrc2=${S}`, 2), ...src(`smptebars=${S}`, 2), ...src(`mandelbrot=${S}`, 2), ...src(`rgbtestsrc=${S}`, 2), ...src(`life=${S}:mold=10:ratio=0.2:death_color=#C83232:life_color=#00ff00`, 2),
    '-filter_complex', '[0:v][1:v][2:v][3:v][4:v]concat=n=5:v=1:a=0,format=yuv420p[v]', '-map', '[v]', ...ENC, path]);
  return { cuts, duration: 10 };
}
/** A (3s) fades out, 0.3s black, B (3s) fades in. Fade boundary centre at ~3.15s. */
export async function makeFade(path) {
  await ff([...src(`testsrc2=${S}`, 3), ...src(`color=c=black:${S}`, 0.3), ...src(`smptebars=${S}`, 3),
    '-filter_complex', '[0:v]fade=t=out:st=2.4:d=0.6[a];[2:v]fade=t=in:st=0:d=0.6[b];[a][1:v][b]concat=n=3:v=1:a=0,format=yuv420p[v]', '-map', '[v]', ...ENC, path]);
  return { boundaries: [3.15], duration: 6.3 };
}
/** A 3s, B 3s with a 1s crossfade; centre at 2.5s. */
export async function makeDissolve(path) {
  await ff([...src(`testsrc2=${S}`, 3), ...src(`mandelbrot=${S}`, 3),
    '-filter_complex', '[0:v][1:v]xfade=transition=fade:duration=1:offset=2,format=yuv420p[v]', '-map', '[v]', ...ENC, path]);
  return { boundaries: [2.5], duration: 5 };
}
/** No cuts: fast zooming fractal + fast rotation. */
export async function makeMotion(path) {
  await ff([...src(`mandelbrot=${S}`, 6), '-vf', 'format=yuv420p', ...ENC, path]);
  return { duration: 6 };
}
export async function makeRotate(path) {
  await ff([...src(`testsrc2=${S}`, 6), '-vf', 'noise=alls=30:allf=t,rotate=a=t*3:c=black:ow=iw:oh=ih,format=yuv420p', ...ENC, path]);
  return { duration: 6 };
}
/** 2s @10fps then 2s @30fps, true VFR; cut at 2.0s. */
export async function makeVfr(path) {
  await ff([...src(`testsrc2=s=160x120:r=10`, 2), ...src(`smptebars=s=160x120:r=30`, 2),
    '-filter_complex', '[0:v]fps=10[a];[1:v]fps=30[b];[a][b]concat=n=2:v=1:a=0,format=yuv420p[v]', '-map', '[v]', '-fps_mode', 'passthrough', ...ENC, path]);
  return { cuts: [2], duration: 4 };
}
/** 6s video; audio: tone 2s, silence 2s, tone 2s => silence [2,4]. */
export async function makeAudio(path) {
  await ff([...src(`testsrc2=${S}`, 6), '-t', '2', '-f', 'lavfi', '-i', 'sine=f=440:r=16000', '-t', '2', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '2', '-f', 'lavfi', '-i', 'sine=f=660:r=16000',
    '-filter_complex', '[1:a][2:a][3:a]concat=n=3:v=0:a=1[a]', '-map', '0:v', '-map', '[a]', ...ENC, '-c:a', 'aac', '-shortest', path]);
  return { silence: [2, 4], duration: 6 };
}
export { mkdirSync, join };

import { importSource } from '../src/sources.js';
import { runStages } from '../src/pipeline.js';

/** Create a project in `ws`, import `file`, run probe+detect (+more stages) and return { p, boundaries, shots }. */
export async function detectVideo(ws, name, file, { overrides = {}, stages = ['probe', 'detect'], mode = 'reference' } = {}) {
  const p = ws.create(name);
  await importSource(p, file, { mode });
  const results = await runStages(p, stages, { overrides });
  const failed = results.filter((r) => r.status === 'failed');
  if (failed.length) throw new Error(`stage failed: ${failed[0].stage}: ${failed[0].error}`);
  return { p, ...snapshot(p) };
}
export function snapshot(p) {
  const shots = p.db.all('SELECT * FROM shots ORDER BY source_id,start');
  return { shots, boundaries: shots.slice(1).map((s) => s.start) };
}
/** greedy tolerance matching -> { tp, fp, fn } */
export function match(expected, got, tol) {
  const used = new Set();
  let tp = 0;
  for (const e of expected) {
    let best = -1, bd = Infinity;
    got.forEach((g, i) => { if (!used.has(i) && Math.abs(g - e) <= tol && Math.abs(g - e) < bd) { best = i; bd = Math.abs(g - e); } });
    if (best >= 0) { used.add(best); tp++; }
  }
  return { tp, fp: got.length - tp, fn: expected.length - tp };
}
export async function makeStatic(path) {
  await ff([...src('smptebars=s=160x120:r=25', 3), '-vf', 'format=yuv420p', ...ENC, path]);
  return { duration: 3 };
}
/** Dark, low-contrast footage: three 2 s clips (different textures) squeezed into luma 8..40; cuts at 2 and 4. Hard cuts here stay below scdet's default threshold. */
export async function makeDarkCuts(path) {
  const dark = 'format=gray,lutyuv=y=val*0.12+10,format=yuv420p';
  await ff([...src(`testsrc2=${S}`, 2), ...src(`rgbtestsrc=${S}`, 2), ...src(`smptebars=${S}`, 2),
    '-filter_complex', `[0:v]${dark}[a];[1:v]${dark}[b];[2:v]${dark}[c];[a][b][c]concat=n=3:v=1:a=0,format=yuv420p[v]`, '-map', '[v]', ...ENC, path]);
  return { cuts: [2, 4], duration: 6 };
}
/** A static textured subject (centre) in front of a background that changes colour/pattern every frame (time-lapse). No real cuts in 5 s. */
export async function makeTimelapse(path) {
  await ff(['-t', '5', '-f', 'lavfi', '-i', `nullsrc=${S},geq=lum='128+110*sin(floor(T*3)*2.1+X/15+Y/25)':cb=128:cr=128`,
    '-t', '5', '-f', 'lavfi', '-i', 'testsrc2=s=96x72:r=25',
    '-filter_complex', '[0:v][1:v]overlay=32:24,format=yuv420p[v]', '-map', '[v]', ...ENC, path]);
  return { cuts: [], duration: 5 };
}
