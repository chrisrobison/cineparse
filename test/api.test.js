import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { realpathSync, mkdirSync } from 'node:fs';
import { tmpDir, cleanup, newWorkspace, makeCuts, makeAudio } from './helpers.js';
import { startServer } from '../src/server/server.js';
import { EventBus } from '../src/events.js';
import { Workspace } from '../src/workspace.js';

let dir, srv, base, cuts, audio;
const api = async (method, path, body, headers = {}) => {
  const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, headers: r.headers };
};
const waitIdle = async (slug, ms = 30000) => {
  const t0 = Date.now();
  for (;;) {
    const s = (await api('GET', `/api/projects/${slug}/pipeline/status`)).json;
    if (!s.running) return s;
    if (Date.now() - t0 > ms) throw new Error('job timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
};
const rawGet = (path, headers = {}) => new Promise((resolve, reject) => {
  const u = new URL(base);
  const req = http.request({ host: u.hostname, port: u.port, path, method: 'GET', headers }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c), headers: res.headers })); });
  req.on('error', reject); req.end();
});

before(async () => {
  dir = realpathSync(tmpDir());
  process.env.VIDEO_STUDIO_ROOTS = dir;
  cuts = join(dir, 'cuts.mp4'); audio = join(dir, 'audio.mp4');
  await makeCuts(cuts); await makeAudio(audio);
  mkdirSync(join(dir, 'sub dir'));
  srv = await startServer({ port: 0, workspace: new Workspace(join(dir, 'projects'), { bus: new EventBus() }) });
  base = `http://127.0.0.1:${srv.port}`;
});
after(async () => { await srv.close(); srv.app.workspace.closeAll(); delete process.env.VIDEO_STUDIO_ROOTS; cleanup(dir); });

test('health, capabilities, unknown endpoints, bad JSON', async () => {
  const h = await api('GET', '/api/health');
  assert.equal(h.status, 200); assert.equal(h.json.ok, true);
  const c = await api('GET', '/api/capabilities');
  assert.ok(c.json.filters.scdet); assert.deepEqual(c.json.export_formats, ['json', 'csv', 'otio', 'ffmpeg', 'html', 'bundle']);
  assert.equal((await api('GET', '/api/nope')).status, 404);
  assert.equal((await api('DELETE', '/api/health')).status, 405);
  const bad = await fetch(base + '/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 400);
  assert.equal((await api('POST', '/api/projects', {})).json.error.code, 'BAD_REQUEST');
  assert.equal((await api('GET', '/api/projects/ghost')).status, 404);
});

test('project CRUD, source import validation, fs browse sandbox', async () => {
  const c = await api('POST', '/api/projects', { name: 'API Test', sources: [{ path: cuts }] });
  assert.equal(c.status, 201); assert.equal(c.json.project.slug, 'api-test'); assert.equal(c.json.sources[0].id, 'video_001');
  assert.equal(c.json.sources[0].video_url, '/media/api-test/video/video_001');
  assert.equal((await api('POST', '/api/projects', { name: 'API Test' })).status, 409);
  const s = await api('POST', '/api/projects/api-test/sources', { path: audio, mode: 'copy' });
  assert.equal(s.status, 201); assert.equal(s.json.source.path_kind, 'copied');
  assert.equal((await api('POST', '/api/projects/api-test/sources', { path: audio })).json.duplicate, true);
  assert.equal((await api('POST', '/api/projects/api-test/sources', { path: join(dir, 'missing.mp4') })).status, 404);
  assert.equal((await api('POST', '/api/projects/api-test/sources', { path: '/etc/hosts' })).status, 403);
  assert.equal((await api('POST', '/api/projects/api-test/sources', { path: '/etc/passwd' })).status, 403);
  const list = await api('GET', '/api/projects');
  assert.ok(list.json.projects.some((p) => p.slug === 'api-test' && p.sources === 2));
  const fsr = await api('GET', `/api/fs?path=${encodeURIComponent(dir)}`);
  assert.equal(fsr.status, 200);
  assert.ok(fsr.json.entries.some((e) => e.type === 'video' && e.name === 'cuts.mp4') && fsr.json.entries.some((e) => e.type === 'dir' && e.name === 'sub dir'));
  assert.equal((await api('GET', '/api/fs?path=/etc')).status, 403);
  assert.ok([403, 404].includes((await api('GET', `/api/fs?path=${encodeURIComponent(dir + '/../../../../../../etc')}`)).status));
  assert.equal((await api('GET', '/api/fs')).json.entries.length, 1);
  const cfg = await api('PUT', '/api/projects/api-test/config', { config: { detect: { threshold: 11 } } });
  assert.equal(cfg.json.config.detect.threshold, 11);
  assert.equal((await api('PUT', '/api/projects/api-test/config', { config: { detect: { bogus: 1 } } })).status, 400);
  assert.equal((await api('PUT', '/api/projects/api-test/config', { config: { detect: { threshold: 11 } } })).status, 200);
  await api('PUT', '/api/projects/api-test/config', { config: { detect: { threshold: 10 } } });
});

test('pipeline job over REST with SSE progress stream', async () => {
  const events = [];
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events?project=api-test`, { signal: ac.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  let done;
  const finished = new Promise((r) => { done = r; });
  (async () => {
    const dec = new TextDecoder(); let buf = '';
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1]; const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev) { events.push({ ev, data: JSON.parse(data) }); if (ev === 'job.finished') done(); }
        }
      }
    } catch { /* aborted */ }
  })();
  const r = await api('POST', '/api/projects/api-test/pipeline/run', { stages: ['probe', 'detect', 'frames', 'contact_sheets', 'audio'] });
  assert.equal(r.status, 202); assert.ok(r.json.job.id);
  assert.equal((await api('POST', '/api/projects/api-test/detect', {})).status, 400, 'ambiguous source with 2 sources');
  assert.equal((await api('POST', '/api/projects/api-test/pipeline/run', {})).json.error.code, 'BUSY');
  await Promise.race([finished, new Promise((_, rej) => setTimeout(() => rej(new Error('SSE job.finished timeout')), 30000))]);
  ac.abort();
  const types = new Set(events.map((e) => e.ev));
  for (const t of ['hello', 'job.started', 'stage.started', 'stage.progress', 'stage.finished', 'job.finished', 'shots.changed']) assert.ok(types.has(t), `missing SSE event ${t}; got ${[...types]}`);
  const prog = events.find((e) => e.ev === 'stage.progress').data;
  assert.equal(prog.project, 'api-test'); assert.ok(prog.data.progress >= 0 && prog.data.stage); assert.ok(prog.id > 0);
  const st = await waitIdle('api-test');
  assert.equal(st.history[0].status, 'finished');
  assert.ok(st.latest_runs.length >= 8);
  const runs = await api('GET', '/api/projects/api-test/stage-runs?stage=detect');
  assert.equal(runs.json.runs.length, 2);
  assert.ok((await api('GET', '/api/projects/api-test/log?limit=5')).json.events.length > 0);
});

test('shots: list/filter/get, edit ops, 4xx on invalid edits', async () => {
  const all = await api('GET', '/api/projects/api-test/shots?source=video_001');
  assert.equal(all.json.total, 5); assert.equal(all.json.shots[0].frames.length, 5);
  const s = all.json.shots[1];
  for (const k of ['id', 'source_id', 'start', 'end', 'duration', 'detection_score', 'transition_in', 'transition_out', 'review_status', 'raw_scores', 'frames', 'thumbnail_url']) assert.ok(k in s, k);
  assert.equal((await api('GET', '/api/projects/api-test/shots?source=video_001&frames=0')).json.shots[0].frames, undefined);
  assert.equal((await api('GET', '/api/projects/api-test/shots?source=video_001&from=3&to=5')).json.total, 2);
  assert.equal((await api('GET', `/api/projects/api-test/shots/${s.id}`)).json.shot.id, s.id);
  assert.equal((await api('GET', '/api/projects/api-test/shots/shot_9999')).status, 404);
  const sp = await api('POST', `/api/projects/api-test/shots/${s.id}/split`, { time: 3 });
  assert.equal(sp.status, 200); assert.equal(sp.json.shots.length, 2);
  assert.equal((await api('POST', `/api/projects/api-test/shots/${s.id}/split`, { time: 99 })).status, 400);
  const mv = await api('POST', `/api/projects/api-test/shots/${sp.json.shots[1].id}/move`, { edge: 'start', time: 3.2 });
  assert.ok(Math.abs(mv.json.shots[1].start - 3.2) < 1e-6);
  const mg = await api('POST', `/api/projects/api-test/shots/${s.id}/merge`, { direction: 'next' });
  assert.deepEqual(mg.json.removed, [sp.json.shots[1].id]);
  const ins = await api('POST', '/api/projects/api-test/boundaries', { source: 'video_001', time: '00:00:09' });
  assert.equal(ins.status, 201);
  const rm = await api('POST', '/api/projects/api-test/boundaries/remove', { source: 'video_001', time: 9 });
  assert.equal(rm.status, 200);
  const pa = await api('PATCH', `/api/projects/api-test/shots/${s.id}`, { review_status: 'reviewed', notes: 'ok' });
  assert.equal(pa.json.shot.review_status, 'reviewed');
  assert.equal((await api('PATCH', `/api/projects/api-test/shots/${s.id}`, { review_status: 'x' })).status, 400);
  // extract only the invalidated shot
  const ex = await api('POST', '/api/projects/api-test/extract', { source: 'video_001', shots: [s.id] });
  assert.equal(ex.status, 202); await waitIdle('api-test');
  assert.equal((await api('GET', `/api/projects/api-test/shots/${s.id}`)).json.shot.frames.length, 5);
  const detect = await api('POST', '/api/projects/api-test/detect', { source: 'video_001', range: { from: 5, to: 9 }, config: { detect: { threshold: 15 } } });
  assert.equal(detect.status, 202);
  assert.equal((await api('POST', '/api/projects/api-test/detect', { source: 'video_001', config: { threshold: 15 } })).status, 400, 'config must be sectioned'); await waitIdle('api-test');
  const after = (await api('GET', '/api/projects/api-test/shots?source=video_001&frames=0')).json.shots;
  assert.deepEqual(after.map((x) => x.start), [0, 2, 4, 6, 8]);
  assert.equal(after[1].id, s.id); assert.equal(after[1].review_status, 'reviewed', 'reviewed shot untouched by range detect');
});

test('media: images, video with Range, traversal and rejects', async () => {
  const sh = (await api('GET', '/api/projects/api-test/shots?source=video_001')).json.shots.find((x) => x.frames.length);
  const img = await fetch(base + sh.frames[0].thumb_url);
  assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.ok((await img.arrayBuffer()).byteLength > 500);
  const full = await fetch(base + '/media/api-test/video/video_001');
  assert.equal(full.status, 200); assert.equal(full.headers.get('accept-ranges'), 'bytes');
  const size = Number(full.headers.get('content-length')); await full.arrayBuffer();
  const part = await fetch(base + '/media/api-test/video/video_001', { headers: { Range: 'bytes=0-99' } });
  assert.equal(part.status, 206); assert.equal(part.headers.get('content-range'), `bytes 0-99/${size}`);
  assert.equal((await part.arrayBuffer()).byteLength, 100);
  const tail = await fetch(base + '/media/api-test/video/video_001', { headers: { Range: 'bytes=-50' } });
  assert.equal(tail.status, 206); assert.equal((await tail.arrayBuffer()).byteLength, 50);
  const open = await fetch(base + '/media/api-test/video/video_001', { headers: { Range: `bytes=${size - 10}-` } });
  assert.equal(open.status, 206); assert.equal((await open.arrayBuffer()).byteLength, 10);
  const bad = await fetch(base + '/media/api-test/video/video_001', { headers: { Range: `bytes=${size + 5}-` } });
  assert.equal(bad.status, 416); await bad.arrayBuffer();
  const head = await fetch(base + '/media/api-test/video/video_001', { method: 'HEAD' });
  assert.equal(head.status, 200);
  // non-whitelisted and traversal
  for (const p of ['/media/api-test/project.sqlite', '/media/api-test/cache/pts_video_001.f64', '/media/api-test/logs/project.log', '/media/api-test/sources/audio.mp4',
    '/media/api-test/shots/..%2f..%2fproject.sqlite', '/media/api-test/shots/%2e%2e/%2e%2e/project.sqlite', '/media/api-test/shots/..%5c..%5cproject.sqlite',
    '/media/api-test/shots/%00', '/media/../projects/api-test/project.sqlite', '/media/api-test/video/..%2f..%2fproject.sqlite', '/media/%2e%2e%2f%2e%2e/etc/passwd']) {
    const r = await rawGet(p);
    assert.ok([400, 403, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.ok(!r.body.toString('latin1').includes('SQLite format'), `${p} leaked the database`);
    assert.ok(!r.body.toString('latin1').includes('root:'), `${p} leaked /etc/passwd`);
  }
  const trav = await rawGet('/../../../../etc/passwd');
  // once web/index.html exists, extension-less unknown paths fall back to the SPA shell (documented); it must never be the real file
  assert.ok([400, 403, 404].includes(trav.status) || (trav.status === 200 && /<html/i.test(trav.body.toString()) && !trav.body.toString().includes('root:')), `traversal -> ${trav.status}`);
  assert.equal((await api('GET', '/media/api-test/shots/shot_0001/nothing.jpg')).status, 404);
});

test('static web root serving and security headers checks', async () => {
  const root = await rawGet('/');
  assert.equal(root.status, 200); assert.match(root.headers['content-type'], /text\/html/);
  assert.equal((await rawGet('/..%2fpackage.json')).status === 200, false);
  assert.equal((await rawGet('/', { Host: 'evil.example.com' })).status, 403, 'DNS rebinding guard');
  const x = await api('POST', '/api/projects', { name: 'csrf' }, { Origin: 'http://evil.example.com' });
  assert.equal(x.status, 403);
  const ok = await api('POST', '/api/projects', { name: 'same-origin' }, { Origin: base });
  assert.equal(ok.status, 201);
  assert.equal((await api('DELETE', '/api/projects/same-origin')).status, 200);
  assert.equal((await api('GET', '/api/projects/same-origin')).status, 404);
});

test('selective invalidation endpoint drops only the targeted shots caches', async () => {
  const inv = await api('POST', '/api/projects/api-test/invalidate', { source: 'video_001', from: 5, to: 7, stages: ['frames'] });
  assert.equal(inv.status, 200); assert.deepEqual(inv.json.stages, ['frames']);
  assert.equal(inv.json.invalidated_shots.length, 2, 'shots 4-6 and 6-8 overlap 5-7');
  assert.equal((await api('POST', '/api/projects/api-test/invalidate', { source: 'video_001', stages: ['detect'] })).status, 400);
  await api('POST', '/api/projects/api-test/extract', { source: 'video_001' }); await waitIdle('api-test');
  const runs = (await api('GET', '/api/projects/api-test/stage-runs?stage=frames&limit=1')).json.runs;
  assert.ok(runs[0].output.processed >= 2 && runs[0].output.skipped >= 2, JSON.stringify(runs[0].output));
});

test('exports over HTTP and cancel/retry endpoints', async () => {
  for (const f of ['json', 'csv', 'otio', 'html', 'ffmpeg']) {
    const r = await api('POST', '/api/projects/api-test/export', { format: f });
    assert.equal(r.status, 200, f); assert.equal(r.json.format, f);
    if (r.json.url) assert.equal((await fetch(base + r.json.url)).status, 200);
  }
  assert.equal((await api('POST', '/api/projects/api-test/export', { format: 'pdf' })).status, 400);
  assert.equal((await api('POST', '/api/projects/api-test/export', { format: 'json', out: '/tmp/x' })).status, 400);
  const b = await api('POST', '/api/projects/api-test/export', { format: 'bundle' });
  assert.equal(b.status, 202); await waitIdle('api-test');
  const ex = await api('GET', '/api/projects/api-test/exports');
  assert.ok(ex.json.exports.some((e) => e.name.startsWith('bundle-')) && ex.json.exports.some((e) => e.name === 'shots.csv'));
  assert.equal((await api('POST', '/api/projects/api-test/pipeline/cancel')).status, 404);
  const retry = await api('POST', '/api/projects/api-test/pipeline/retry', {});
  assert.equal(retry.status, 202); await waitIdle('api-test');
  // cancel a running proxy job
  const px = await api('POST', '/api/projects/api-test/proxy', { source: 'video_001', force: true });
  assert.equal(px.status, 202);
  const cancel = await api('POST', '/api/projects/api-test/pipeline/cancel');
  assert.ok([200, 404].includes(cancel.status));
  const st = await waitIdle('api-test');
  assert.ok(['cancelled', 'finished'].includes(st.history[0].status));
  const assets = await api('GET', '/api/projects/api-test/sheets?kind=overall');
  assert.ok(assets.json.sheets.length >= 1 && assets.json.sheets[0].url.startsWith('/media/api-test/contact-sheets/'));
  assert.equal((await api('DELETE', '/api/projects/api-test')).status, 200);
});
