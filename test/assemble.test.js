// Phase 4 automatic assembly: fallbacks, fit modes, audio modes + sync, transitions, report/drift, diff, OTIO/EDL/ffconcat/chapters, REST + CLI. ffprobe-verified.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { realpathSync, readFileSync } from 'node:fs';
import { isolateHome, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup, ff } from './helpers.js';
import { runStages } from '../src/pipeline.js';
import { runFfmpeg, ffprobeJson } from '../src/ffmpeg.js';
import { runProcess } from '../src/util/proc.js';
import { importMedia } from '../src/production/media.js';
import * as A from '../src/production/assemble.js';
import { startServer } from '../src/server/server.js';
import { main } from '../src/cli/index.js';

let home, dir, ctx, p, shots, srv, base;
const OUT = ['-pix_fmt', 'yuv420p', '-c:v', 'libx264'];
const addTake = async (shot, name, dur, { size = '160x120', audio = true, chosen = true, rating, status = 'generated' } = {}) => {
  await ff(['-f', 'lavfi', '-t', String(dur), '-i', `testsrc2=s=${size}:r=24`, ...(audio ? ['-f', 'lavfi', '-t', String(dur), '-i', 'sine=f=660:r=48000'] : []), ...OUT, ...(audio ? ['-c:a', 'aac', '-shortest'] : []), join(dir, `${name}.mp4`)]);
  const r = await importMedia(p, { path: join(dir, `${name}.mp4`), shot_id: shot, kind: 'video', generator: 'manual', status });
  p.db.run('UPDATE takes SET chosen=?, rating=? WHERE id=?', chosen ? 1 : 0, rating ?? null, r.take.id);
  return r.take.id;
};
const probe = async (f) => { const j = JSON.parse((await runProcess('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', f], { collectStdout: true })).stdout.toString()); const v = j.streams.find((s) => s.codec_type === 'video'), a = j.streams.find((s) => s.codec_type === 'audio'); return { dur: Number(j.format.duration), v, a, chapters: j.chapters ?? [] }; };
const meanVolume = async (f) => { let m = null; await runFfmpeg(['-i', f, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { loglevel: 'info', onStderrLine: (l) => { const x = /mean_volume: (-?[\d.inf]+) dB/.exec(l); if (x) m = Number(x[1]); } }); return m; };
const run = (o) => A.runAssembly(p, { force: true, ...o });

before(async () => {
  home = isolateHome(); dir = realpathSync(tmpDir());
  await makeColorVideo(join(dir, 'c.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2], ['yellow', 1.2]], { audio: true });
  ctx = await newProject(dir, 'asm', [join(dir, 'c.mp4')]);
  p = ctx.p;
  await runStages(p, ['probe', 'detect', 'frames']);
  shots = p.db.all('SELECT id, duration FROM shots ORDER BY start');
  assert.equal(shots.length, 4);
  await addTake(shots[0].id, 'a', 1.2);                       // exact
  await addTake(shots[1].id, 'b', 0.8);                       // short: hold / speed
  await addTake(shots[3].id, 'd', 2.0, { size: '320x240' });  // long + other size: trimmed / scaled
  // shot 2: no take -> original
  srv = await startServer({ port: 0, workspace: ctx.ws });
  base = `http://127.0.0.1:${srv.port}`;
});
after(async () => { await srv?.close?.(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); });

test('plan: chosen takes, original fallback, fit decisions, deterministic', () => {
  const pl = A.planAssembly(p, {});
  assert.deepEqual(pl.timeline.map((x) => x.use), ['video_take', 'video_take', 'original', 'video_take']);
  assert.equal(pl.total, 4.8);
  assert.match(pl.timeline[1].notes[0], /shorter: last frame held/); assert.match(pl.timeline[3].notes[0], /trimmed/);
  assert.equal(pl.key, A.planAssembly(p, {}).key);
  const skip = A.planAssembly(p, { missing: 'skip' }); assert.equal(skip.timeline[2].use, 'skipped'); assert.equal(skip.total, 3.6);
  assert.throws(() => A.planAssembly(p, { fit: 'bogus' }), /fit must be/);
  assert.throws(() => A.planAssembly(p, { audio_mode: 'x' }), /audio mode/);
});

test('fallback to best approved / best rated take when nothing is chosen', async () => {
  const t = await addTake(shots[2].id, 'e', 1.2, { chosen: false, rating: 4, status: 'approved' });
  const pl = A.planAssembly(p, {});
  assert.equal(pl.timeline[2].use, 'video_take'); assert.equal(pl.timeline[2].via, 'approved'); assert.equal(pl.timeline[2].take_id, t);
  assert.equal(A.planAssembly(p, { fallback: [] }).timeline[2].use, 'original');
  p.db.run('DELETE FROM takes WHERE id=?', t);
});

test('render (hold, original audio): ffprobe-verified length, size, audio, sync report', async () => {
  const r = await run({ audio_mode: 'original', name: 'hold' });
  const pr = await probe(p.path(r.output_rel));
  assert.ok(Math.abs(pr.dur - 4.8) < 0.1, `duration ${pr.dur}`);
  assert.equal(pr.v.codec_name, 'h264'); assert.equal(pr.a.codec_name, 'aac');
  assert.equal(Number(pr.v.width) % 2, 0);
  assert.ok(Math.abs(Number(pr.a.duration) - Number(pr.v.duration)) < 0.06, `av ${pr.a.duration} vs ${pr.v.duration}`);
  const s = r.report.sync; assert.equal(s.ok, true, JSON.stringify(s)); assert.ok(Math.abs(s.total_drift) < 0.1);
  assert.equal(r.report.shots.length, 4); assert.ok(r.report.shots.every((x) => Math.abs(x.drift) < 0.06));
  assert.equal(r.report.shots[2].use, 'original'); assert.equal(r.report.shots[2].audio.source, 'original episode audio');
  assert.equal(pr.chapters.length, 4);   // no scenes identified: one chapter per shot
  assert.ok((await meanVolume(p.path(r.output_rel))) > -50, 'original audio is audible');
  const again = await A.runAssembly(p, { audio_mode: 'original', name: 'hold' });
  assert.equal(again.cached, true);
});

test('fit modes: natural keeps take lengths, speed retimes, trim never pads', async () => {
  const nat = await run({ fit: 'natural', name: 'nat' });
  assert.ok(Math.abs(nat.report.sync.video_duration - (1.2 + 0.8 + 1.2 + 2.0)) < 0.1, String(nat.report.sync.video_duration));
  const sp = await run({ fit: 'speed', name: 'spd' });
  assert.ok(Math.abs(sp.report.shots[1].speed - 0.8 / 1.2) < 0.02); assert.ok(Math.abs(sp.report.sync.video_duration - 4.8) < 0.1);
  const tr = await run({ fit: 'trim', name: 'trm' });
  assert.ok(tr.report.sync.video_duration < 4.8 - 0.3 && tr.report.shots[1].notes.some((n) => /SHORT/.test(n)));
});

test('audio modes: silent has a silent track, take uses take audio, mix runs, loudnorm on/off', async () => {
  const sil = await run({ audio_mode: 'silent', name: 'sil' });
  assert.ok((await meanVolume(p.path(sil.output_rel))) < -60);
  const tk = await run({ audio_mode: 'take', name: 'tk' });
  assert.ok((await meanVolume(p.path(tk.output_rel))) > -45);
  assert.equal(tk.report.shots[2].audio.source, 'silence (take has no audio)');
  const mix = await run({ audio_mode: 'mix', name: 'mix' });
  const pm = await probe(p.path(mix.output_rel)); assert.ok(pm.a && Math.abs(pm.dur - 4.8) < 0.15);
  const ln = await run({ audio_mode: 'original', loudnorm: false, name: 'noln' });
  assert.equal(ln.report.options.loudnorm, false);
});

test('transitions: a source dissolve/fade keeps total length (sync) and is reported', async () => {
  p.db.run(`UPDATE shots SET transition_in='dissolve' WHERE id=?`, shots[1].id);
  p.db.run(`UPDATE shots SET transition_in='fade' WHERE id=?`, shots[3].id);
  const pl = A.planAssembly(p, {});
  assert.equal(pl.timeline[1].transition_in, 'dissolve'); assert.equal(pl.timeline[3].transition_in, 'fade');
  assert.equal(A.planAssembly(p, { transitions: 'cut' }).timeline[1].transition_in, 'cut');
  const r = await run({ name: 'trans' });
  const pr = await probe(p.path(r.output_rel));
  assert.ok(Math.abs(pr.dur - 4.8) < 0.15, `duration ${pr.dur}`); assert.equal(r.report.sync.ok, true, JSON.stringify(r.report.sync));
  assert.equal(r.report.shots[1].transition_in, 'dissolve');
  p.db.run(`UPDATE shots SET transition_in='cut'`);
});

test('diff against the original timing: missing shots shift everything after them', async () => {
  const r = await run({ missing: 'skip', name: 'skp' });
  const d = A.diffRun(p, r.id);
  assert.equal(d.counts.missing, 1); assert.ok(Math.abs(d.total_delta + 1.2) < 0.15);
  assert.equal(d.shots[2].status, 'missing');
  const ok = A.diffRun(p, (await run({ name: 'ok2' })).id);
  assert.equal(ok.counts.missing, 0); assert.equal(ok.shots[0].status, 'match', JSON.stringify(ok.shots[0]));
});

test('exports: EDL (CMX3600) and OTIO are structurally valid, ffconcat parses with ffmpeg, chapters', async () => {
  const r = await run({ name: 'exp' });
  const edl = A.buildEdl(p, r);
  const ev = edl.split('\n').filter((l) => /^\d{3}\s/.test(l) && / V /.test(l));
  assert.match(edl, /^TITLE: /); assert.match(edl, /FCM: NON-DROP FRAME/); assert.equal(ev.length, 4);
  const tc = (s) => { const [h, m, sec, f] = s.split(':').map(Number); return ((h * 60 + m) * 60 + sec) * 24 + f; };
  let prevOut = 0;
  for (const l of ev) { const m = /(\d\d:\d\d:\d\d:\d\d) (\d\d:\d\d:\d\d:\d\d) (\d\d:\d\d:\d\d:\d\d) (\d\d:\d\d:\d\d:\d\d)$/.exec(l); assert.ok(m, l); assert.ok(tc(m[4]) > tc(m[3])); assert.equal(tc(m[3]), prevOut); assert.equal(tc(m[2]) - tc(m[1]), tc(m[4]) - tc(m[3])); prevOut = tc(m[4]); }
  assert.ok(Math.abs(prevOut / 24 - r.report.sync.video_duration) < 0.15);
  const otio = A.buildAssemblyOtio(p, r);
  assert.equal(otio.OTIO_SCHEMA, 'Timeline.1');
  const [vt, at] = otio.tracks.children; assert.equal(vt.kind, 'Video'); assert.equal(at.kind, 'Audio');
  assert.equal(vt.children.filter((c) => c.OTIO_SCHEMA === 'Clip.1').length, 4);
  assert.ok(Math.abs(vt.children.reduce((n, c) => n + (c.source_range?.duration.value ?? 0), 0) / 24 - 4.8) < 0.15);
  assert.ok(vt.children.every((c) => c.OTIO_SCHEMA !== 'Clip.1' || (c.media_reference.target_url && c.source_range.start_time.rate === 24)));
  assert.equal(otio.tracks.markers.length, 4);
  const e = A.exportAssembly(p, 'ffmpeg', { run_id: r.id });
  const probed = await ffprobeJson(e.path).catch(() => null); void probed;
  const txt = readFileSync(e.path, 'utf8'); assert.match(txt, /^ffconcat version 1\.0/); assert.equal((txt.match(/^file /gm) ?? []).length, 4);
  await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', e.path, '-t', '1', '-an', '-f', 'null', '-']);
  for (const f of ['otio', 'edl', 'chapters']) assert.ok(A.exportAssembly(p, f, { run_id: r.id }).bytes > 50);
  assert.match(readFileSync(A.exportAssembly(p, 'chapters', { run_id: r.id }).path, 'utf8'), /^;FFMETADATA1/);
  assert.throws(() => A.exportAssembly(p, 'xml'), /unknown assembly export format/);
});

test('REST + CLI + stage + cancel', async () => {
  const api = async (m, path, body) => { const r = await fetch(base + path, { method: m, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() }; };
  const P = `/api/projects/${p.slug}`;
  let r = await api('POST', `${P}/assemble/plan`, {}); assert.equal(r.json.plan.timeline.length, 4);
  r = await api('POST', `${P}/assemble/run`, { name: 'api', force: true, audio_mode: 'original' }); assert.equal(r.status, 202);
  for (let i = 0; i < 300; i++) { const s = (await api('GET', `${P}/pipeline/status`)).json; if (!s.running) { assert.equal(s.history[0].status, 'finished'); break; } await new Promise((x) => setTimeout(x, 100)); }
  r = await api('GET', `${P}/assemble/runs/latest`); assert.equal(r.json.run.status, 'done'); const id = r.json.run.id;
  assert.equal((await api('GET', `${P}/assemble/runs/${id}/diff`)).json.diff.run_id, id);
  assert.ok((await api('POST', `${P}/assemble/export`, { format: 'edl', run_id: id })).json.bytes > 50);
  assert.equal((await api('POST', `${P}/assemble/export`, { format: 'nope' })).status, 400);
  assert.equal((await api('POST', `${P}/assemble/run`, { fit: 'x' })).status, 400);
  const logs = []; const ol = console.log; console.log = (...a) => logs.push(a.join(' '));
  try {
    for (const args of [['assemble', 'plan'], ['assemble', 'report'], ['assemble', 'diff'], ['assemble', 'run', '--name', 'cli', '--force']]) { logs.length = 0; assert.equal(await main([...args, '--home', ctx.ws.root, '--project', p.slug]), 0, args.join(' ')); }
    assert.match(logs.join('\n'), /sync/);
    logs.length = 0; assert.equal(await main(['assemble', 'export', '--format', 'edl', '--home', ctx.ws.root, '--project', p.slug]), 0); assert.match(logs.join('\n'), /edl:/);
  } finally { console.log = ol; }
  const ac = new AbortController(); const pr = A.runAssembly(p, { force: true, name: 'cancelme' }, { signal: ac.signal }); ac.abort();
  await assert.rejects(pr);
  assert.equal(p.db.get(`SELECT status FROM assembly_runs ORDER BY created_at DESC, id DESC LIMIT 1`).status, 'cancelled');
});
