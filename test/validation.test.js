// Phase 4 continuity validation: deterministic checks on synthetic bad takes, AI checks through a mock client (incl. malformed output), cache, override, scene cross-take.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { isolateHome, newProject, tmpDir, makeColorVideo } from './helpers/semantic.js';
import { cleanup, ff } from './helpers.js';
import { runStages } from '../src/pipeline.js';
import { importMedia } from '../src/production/media.js';
import * as V from '../src/production/validation.js';
import { startServer } from '../src/server/server.js';
import { EventBus } from '../src/events.js';
import { Workspace } from '../src/workspace.js';
import { main } from '../src/cli/index.js';

let home, dir, ctx, p, shots, takes = {}, srv, base;
const OUT = ['-pix_fmt', 'yuv420p', '-c:v', 'libx264'];
const mk = async (name, args, out = OUT) => { await ff([...args, ...out, join(dir, `${name}.mp4`)]); const r = await importMedia(p, { path: join(dir, `${name}.mp4`), shot_id: shots[0], kind: 'video', generator: 'manual', status: 'generated' }); takes[name] = r.take.id; };
const aiClient = (answer) => ({ id: 'mock:vision', record: { id: 'mock' }, model: 'vision', subscription: true, overheadTokens: 0, estimate: () => 0, calls: [], async call(method, params) { this.calls.push({ method, params }); return { json: typeof answer === 'function' ? answer(params) : answer, call_id: 1 }; } });
const goodAnswer = (n = 5) => ({ checks: V.AI_CHECKS.map((id) => ({ id, status: id === 'wardrobe' ? 'warn' : 'pass', score: id === 'wardrobe' ? 0.5 : 0.9, observed: `observed ${id}`, frames: [1, Math.min(2, n)] })) });

before(async () => {
  home = isolateHome(); dir = realpathSync(tmpDir());
  await makeColorVideo(join(dir, 'c.mp4'), [['blue', 1.2], ['red', 1.2], ['green', 1.2]]);
  ctx = await newProject(dir, 'val', [join(dir, 'c.mp4')]);
  p = ctx.p;
  await runStages(p, ['probe', 'detect', 'frames']);
  shots = p.db.all('SELECT id FROM shots ORDER BY start').map((r) => r.id);
  await ff(['-f', 'lavfi', '-i', 'testsrc2=s=320x240', '-frames:v', '1', join(dir, 'still.png')]);
  const vid = (extra) => ['-f', 'lavfi', '-t', '3', '-i', extra];
  await mk('good', [...vid('testsrc2=s=320x240:r=24'), '-f', 'lavfi', '-t', '3', '-i', 'sine=f=440:r=16000'], [...OUT, '-c:a', 'aac', '-shortest']);
  await mk('frozen', ['-loop', '1', '-t', '3', '-i', join(dir, 'still.png')], [...OUT, '-r', '24']);
  await mk('black', [...vid('color=c=black:s=320x240:r=24')]);
  await mk('flicker', ['-f', 'lavfi', '-t', '3', '-i', 'testsrc2=s=320x240:r=24'], ['-vf', "eq=brightness='if(mod(n,2),0.45,-0.45)':eval=frame", ...OUT]);
  await mk('cut', ['-f', 'lavfi', '-t', '1.5', '-i', 'color=c=red:s=320x240:r=24', '-f', 'lavfi', '-t', '1.5', '-i', 'color=c=blue:s=320x240:r=24', '-filter_complex', '[0][1]concat=n=2:v=1:a=0'], OUT);
  await mk('square', [...vid('testsrc2=s=240x240:r=24')]);
  srv = await startServer({ port: 0, workspace: ctx.ws });
  base = `http://127.0.0.1:${srv.port}`;
});
after(async () => { await srv?.close?.(); ctx.ws.closeAll(); cleanup(dir); cleanup(home); });
const byId = (v) => Object.fromEntries(v.checks.map((c) => [c.id, c]));

test('deterministic checks: a good take passes, synthetic bad takes are caught', async () => {
  const get = async (n) => byId(await V.validateTake(p, takes[n], { ai: false }));
  const good = await get('good');
  for (const id of ['frozen_frames', 'black_frames', 'internal_cut', 'flicker', 'audio']) assert.equal(good[id].status, 'pass', `${id}: ${good[id].message}`);
  assert.equal(good.audio.details.has_audio, true);
  assert.notEqual((await get('frozen')).frozen_frames.status, 'pass');
  assert.notEqual((await get('black')).black_frames.status, 'pass');
  assert.notEqual((await get('flicker')).flicker.status, 'pass');
  const cut = await get('cut'); assert.equal(cut.internal_cut.status, 'warn'); assert.ok(cut.internal_cut.evidence[0].t > 1 && cut.internal_cut.evidence[0].t < 2);
  assert.notEqual((await get('square')).aspect.status, 'pass');
  const v = await V.validateTake(p, takes.frozen, { ai: false }); assert.equal(v.status === 'warn' || v.status === 'fail', true);
  assert.ok(v.checks.every((c) => V.STATUSES.includes(c.status) && ['observed', 'inferred'].includes(c.basis)));
});

test('no provider: deterministic only, AI checks are "unknown / not configured"; results are cached by key', async () => {
  const a = await V.validateTake(p, takes.good, { force: true });
  assert.equal(a.summary.ai, 'not_configured');
  assert.ok(a.checks.filter((c) => c.kind === 'ai').every((c) => c.status === 'unknown' && /not configured/.test(c.message)));
  assert.equal((await V.validateTake(p, takes.good)).cached, true);
  assert.equal(V.estimateValidation(p, [takes.good]).ai_available, false);
});

test('AI checks through a mock provider: one call per take, <= sample_frames images, structured evidence', async () => {
  const c = aiClient(goodAnswer());
  const v = await V.validateTake(p, takes.good, { client: c });
  assert.equal(c.calls.length, 1); assert.equal(c.calls[0].method, 'analyzeImages');
  assert.ok(c.calls[0].params.images.length <= 5 && c.calls[0].params.images.length >= 1);
  const ai = v.checks.filter((x) => x.kind === 'ai');
  assert.equal(ai.length, 5); assert.equal(ai.find((x) => x.id === 'wardrobe').status, 'warn');
  assert.ok(ai.every((x) => x.evidence.length && x.evidence[0].frame >= 1 && typeof x.evidence[0].t === 'number'));
  assert.equal(v.summary.ai, 'ok'); assert.equal(v.status, 'warn');
  assert.equal((await V.validateTake(p, takes.good, { client: c })).cached, true); assert.equal(c.calls.length, 1);
  assert.equal(V.estimateValidation(p, [takes.good], { client: c }).calls, 1);
});

test('malformed AI output is rejected: AI checks become unknown, deterministic results are kept', async () => {
  const bad = [{ checks: [{ id: 'identity', status: 'great', score: 1, observed: 'x', frames: [1] }] }, { nope: 1 }, { checks: goodAnswer().checks.map((c) => ({ ...c, frames: [99] })) }, { checks: goodAnswer().checks.slice(0, 3) }, { checks: goodAnswer().checks.map((c) => ({ ...c, frames: [] })) }];
  for (const [i, ans] of bad.entries()) {
    const v = await V.validateTake(p, takes.good, { client: aiClient(ans), force: true });
    assert.equal(v.summary.ai, 'invalid_output', `case ${i}`);
    assert.ok(v.checks.filter((c) => c.kind === 'ai').every((c) => c.status === 'unknown'));
    assert.ok(v.checks.filter((c) => c.kind === 'deterministic').length === 8);
  }
  assert.throws(() => V.parseAiAnswer({ checks: [{ id: 'identity', status: 'pass', score: 2, observed: 'x', frames: [1] }] }, { wanted: ['identity'], frameCount: 3 }), /score/);
});

test('override accept/reject is stored beside the checks and rolled into shot/scene summaries', async () => {
  const before = await V.validateTake(p, takes.frozen, { ai: false });
  const o = V.overrideValidation(p, takes.frozen, { override: 'accept', note: 'intentional hold' });
  assert.equal(o.effective_status, 'accepted'); assert.equal(o.status, before.status); assert.equal(o.override_note, 'intentional hold');
  assert.throws(() => V.overrideValidation(p, takes.frozen, { override: 'maybe' }), /override/);
  const ss = V.shotSummary(p, shots[0]); assert.equal(ss.summary.takes, 6);
  assert.equal(V.overrideValidation(p, takes.frozen, { override: null }).effective_status, before.status);
  const scene = p.db.get('SELECT id FROM scenes LIMIT 1');
  if (scene) assert.ok(V.sceneSummary(p, scene.id).summary);
});

test('cross-take checks compare chosen takes (format, audio, colour jump)', async () => {
  const mkTake = async (shot, name, color) => { await ff(['-f', 'lavfi', '-t', '1', '-i', `color=c=${color}:s=320x240:r=24`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', join(dir, `${name}.mp4`)]); const r = await importMedia(p, { path: join(dir, `${name}.mp4`), shot_id: shot, kind: 'video', generator: 'manual', status: 'generated' }); p.db.run('UPDATE takes SET chosen=1 WHERE id=?', r.take.id); };
  await mkTake(shots[1], 'x1', 'white'); await mkTake(shots[2], 'x2', 'black');
  const r = await V.crossTakeChecks(p, [shots[1], shots[2]]);
  assert.equal(r.compared, 2);
  assert.equal(r.checks.find((c) => c.id === 'color_jump').status, 'warn');
  assert.equal(r.checks.find((c) => c.id === 'format_consistency').status, 'pass');
});

test('REST + CLI + config validation', async () => {
  const api = async (m, path, body) => { const r = await fetch(base + path, { method: m, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() }; };
  const P = `/api/projects/${p.slug}`;
  let r = await api('POST', `${P}/validate/takes/${takes.good}`, { ai: false }); assert.equal(r.status, 200); assert.equal(r.json.validation.checks.length, 13);
  r = await api('GET', `${P}/validate/takes/${takes.good}`); assert.equal(r.json.validation.take_id, takes.good);
  r = await api('POST', `${P}/validate/takes/${takes.good}/override`, { override: 'reject', note: 'n' }); assert.equal(r.json.validation.effective_status, 'rejected');
  r = await api('GET', `${P}/validate/shots/${shots[0]}`); assert.ok(r.json.summary.takes >= 6);
  r = await api('POST', `${P}/validate/estimate`, { takes: [takes.good] }); assert.equal(r.json.estimate.ai_available, false);
  assert.equal((await api('POST', `${P}/validate/takes/T_nope`, {})).status, 404);
  const logs = []; const ol = console.log; console.log = (...a) => logs.push(a.join(' '));
  try { const code = await main(['validate', 'take', takes.good, '--no-ai', '--home', ctx.ws.root, '--project', p.slug]); assert.equal(code, 0); } finally { console.log = ol; }
  assert.match(logs.join('\n'), /frozen_frames/);
});
