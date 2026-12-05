import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, existsSync, readdirSync, copyFileSync } from 'node:fs';
import { tmpDir, cleanup, newWorkspace, makeCuts, makeAudio } from './helpers.js';
import { importSource } from '../src/sources.js';
import { runPipeline } from '../src/pipeline.js';
import { exportProject } from '../src/exporters/index.js';
import { buildProjectJson } from '../src/exporters/json.js';
import { SHOT_CSV_COLUMNS, csvCell } from '../src/exporters/csv.js';
import { redactSecrets } from '../src/util/stable.js';
import { runProcess } from '../src/util/proc.js';
import { Workspace } from '../src/workspace.js';

let dir, ws, p;
before(async () => {
  dir = tmpDir(); ws = newWorkspace(dir);
  const cuts = join(dir, "cuts, 'quoted'.mp4"); await makeCuts(cuts);
  const audio = join(dir, 'audio.mp4'); await makeAudio(audio);
  p = ws.create('exp');
  await importSource(p, cuts); await importSource(p, audio);
  const r = await runPipeline(p, { stages: ['probe', 'detect', 'frames', 'contact_sheets', 'audio'] });
  assert.ok(r.every((x) => x.status === 'succeeded'), JSON.stringify(r.filter((x) => x.status !== 'succeeded')));
});
after(() => cleanup(dir));

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r') continue;
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  return rows;
}

test('project.json: schema_version, exact shot fields, frames, stable ids, no secrets', async () => {
  p.db.run('UPDATE project SET settings=?', JSON.stringify({ detect: { threshold: 10 }, provider: { api_key: 'sk-secret-123', token: 'tok-456' } }));
  const r = await exportProject(p, 'json');
  const j = JSON.parse(readFileSync(r.path, 'utf8'));
  assert.equal(j.schema, 'video-studio.project'); assert.equal(j.schema_version, 2);
  assert.equal(j.sources.length, 2); assert.equal(j.shots.length, 6);
  for (const k of ['id', 'source_id', 'start', 'end', 'duration', 'detection_score', 'transition_in', 'transition_out', 'review_status', 'detector', 'raw_scores', 'params', 'frames', 'notes', 'tags']) assert.ok(k in j.shots[0], `shot.${k}`);
  assert.deepEqual(j.shots.map((s) => s.id), ['shot_0001', 'shot_0002', 'shot_0003', 'shot_0004', 'shot_0005', 'shot_0006'].map((x) => x));
  assert.equal(j.shots[0].frames.length, 5); assert.ok(j.shots[0].frames[0].path.startsWith('shots/shot_0001/frames/'));
  assert.ok(!('url' in j.shots[0].frames[0]), 'no server-specific URLs in the portable export');
  assert.equal(j.sources[0].hash_kind, 'sha256'); assert.equal(j.sources[0].fps_avg, 25); assert.equal(j.sources[1].has_audio, true);
  assert.equal(j.audio_events.silences.length, 1);
  assert.ok(j.stage_runs.some((s) => s.stage === 'detect' && s.stage_version === 1 && 'model_id' in s));
  assert.ok(j.assets.some((a) => a.kind === 'contact_sheet'));
  const txt = readFileSync(r.path, 'utf8');
  assert.ok(!txt.includes('sk-secret-123') && !txt.includes('tok-456') && !/api_key/.test(txt));
  assert.deepEqual(redactSecrets({ a: 1, apiKey: 'x', nested: { Authorization: 'y', ok: 2 }, list: [{ password: 'z', v: 1 }] }), { a: 1, nested: { ok: 2 }, list: [{ v: 1 }] });
  // project.json at the project root is derived from the same builder
  const root = JSON.parse(readFileSync(p.path('project.json'), 'utf8'));
  assert.equal(root.shots.length, 6);
  assert.equal(buildProjectJson(p).shots.length, 6);
});

test('CSV export parses, quotes correctly, and matches the shot table', async () => {
  const r = await exportProject(p, 'csv');
  const rows = parseCsv(readFileSync(r.path, 'utf8'));
  assert.deepEqual(rows[0], SHOT_CSV_COLUMNS);
  assert.equal(rows.length, 7);
  const row = Object.fromEntries(SHOT_CSV_COLUMNS.map((c, i) => [c, rows[2][i]]));
  assert.equal(row.shot_id, 'shot_0002'); assert.equal(Number(row.start), 2); assert.equal(row.start_timecode, '00:00:02.000'); assert.equal(row.transition_in, 'hard_cut');
  assert.equal(csvCell('a,"b"\nc'), '"a,""b""\nc"');
  p.db.run(`UPDATE shots SET notes='he said "hi", ok' WHERE id='shot_0002'`);
  const r2 = parseCsv(readFileSync((await exportProject(p, 'csv')).path, 'utf8'));
  assert.equal(r2[2][SHOT_CSV_COLUMNS.indexOf('notes')], 'he said "hi", ok');
});

test('OTIO export has valid OTIO schema shapes and contiguous real-time ranges', async () => {
  const r = await exportProject(p, 'otio');
  const t = JSON.parse(readFileSync(r.path, 'utf8'));
  assert.equal(t.OTIO_SCHEMA, 'Timeline.1'); assert.equal(t.tracks.OTIO_SCHEMA, 'Stack.1');
  const track = t.tracks.children[0];
  assert.equal(track.OTIO_SCHEMA, 'Track.1'); assert.equal(track.kind, 'Video'); assert.equal(track.children.length, 6);
  const c = track.children[1];
  assert.equal(c.OTIO_SCHEMA, 'Clip.1'); assert.equal(c.name, 'shot_0002');
  assert.equal(c.source_range.OTIO_SCHEMA, 'TimeRange.1');
  assert.deepEqual(c.source_range.start_time, { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 50 });
  assert.deepEqual(c.source_range.duration, { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 50 });
  assert.equal(c.media_reference.OTIO_SCHEMA, 'ExternalReference.1');
  assert.match(c.media_reference.target_url, /^file:\/\//);
  assert.equal(c.metadata.video_studio.shot_id, 'shot_0002');
  const first = track.children.slice(0, 5);
  assert.equal(first.reduce((a, x) => a + x.source_range.duration.value, 0), 250);
  for (let i = 1; i < 5; i++) assert.equal(first[i].source_range.start_time.value, first[i - 1].source_range.start_time.value + first[i - 1].source_range.duration.value);
});

test('FFmpeg export: ffconcat list + cut script with argument arrays actually cuts shots (quoted filename)', async () => {
  const r = await exportProject(p, 'ffmpeg');
  const concat = readFileSync(join(r.path, 'segments.ffconcat'), 'utf8');
  assert.match(concat, /^ffconcat version 1\.0/);
  assert.match(concat, /file '.*cuts, '\\''quoted'\\''\.mp4'/);
  assert.match(concat, /inpoint 2\.000000\noutpoint 4\.000000/);
  const seg = JSON.parse(readFileSync(join(r.path, 'segments.json'), 'utf8'));
  assert.equal(seg.segments.length, 6);
  const clips = join(dir, 'clips');
  await runProcess(process.execPath, [join(r.path, 'cut-shots.mjs'), '--only', 'shot_0002,shot_0003', '--out', clips]);
  assert.deepEqual(readdirSync(clips).sort(), ['shot_0002.mp4', 'shot_0003.mp4']);
  const info = JSON.parse((await runProcess('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', join(clips, 'shot_0002.mp4')], { collectStdout: true })).stdout);
  assert.ok(Math.abs(Number(info.format.duration) - 2) < 0.1, `clip duration ${info.format.duration}`);
  // the concat list itself is consumable by ffmpeg
  await runProcess('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'concat', '-safe', '0', '-i', join(r.path, 'segments.ffconcat'), '-t', '1', '-f', 'null', '-']);
});

test('HTML report: relative links, escaped content', async () => {
  p.db.run(`UPDATE shots SET notes='<script>alert(1)</script>' WHERE id='shot_0003'`);
  const r = await exportProject(p, 'html');
  const html = readFileSync(r.path, 'utf8');
  assert.match(html, /src="\.\.\/shots\/shot_0001\/frames\/01_first\.thumb\.jpg"/);
  assert.match(html, /src="\.\.\/contact-sheets\/video_001_overall_p001\.jpg"/);
  assert.ok(!html.includes('<script>alert(1)</script>') && html.includes('&lt;script&gt;'));
  assert.ok(!/src="\//.test(html) && !/https?:\/\//.test(html), 'no absolute or remote references');
});

test('bundle: self-contained project directory that reopens elsewhere', async () => {
  const out = join(dir, 'bundle-out');
  const r = await exportProject(p, 'bundle', { out });
  assert.deepEqual(r.files.sort(), ['audio.mp4', "cuts, 'quoted'.mp4"]);
  for (const f of ['project.sqlite', 'project.json']) assert.ok(existsSync(join(out, f)), f);
  assert.ok(existsSync(join(out, 'sources', 'audio.mp4')) && existsSync(join(out, 'shots/shot_0001/frames/01_first.jpg')) && existsSync(join(out, 'contact-sheets')));
  assert.ok(!existsSync(join(out, 'project.sqlite-wal')));
  await assert.rejects(exportProject(p, 'bundle', { out }), /not empty/);
  // open as a project from a different workspace root
  const ws2 = new Workspace(dir, {}); 
  const { Project } = await import('../src/project.js');
  const b = new Project(out);
  const srcs = b.sources();
  assert.ok(srcs.every((s) => s.path_kind === 'copied' && s.rel_path.startsWith('sources/') && s.abs_path === null && s.original_path === null));
  assert.equal(b.db.get('SELECT COUNT(*) n FROM shots').n, 6);
  assert.ok(existsSync(b.sourcePath(srcs[0])));
  const pj = JSON.parse(readFileSync(join(out, 'project.json'), 'utf8'));
  assert.ok(pj.sources.every((s) => s.path_kind === 'copied' && s.path.startsWith('sources/')));
  // pipeline works inside the bundle (pts index travelled with it) and is fully cached
  const rr = await runPipeline(b, { stages: ['probe', 'detect', 'frames'] });
  assert.ok(rr.every((x) => x.status === 'cached' || x.status === 'succeeded'));
  b.close(); void ws2; void copyFileSync;
});
