#!/usr/bin/env node
// Opt-in smoke test of the REAL codex / claude CLIs (not part of `npm test`). Uses your subscriptions minimally: one analysis call per CLI.
//   VS_REAL_CLI=1 npm run smoke:cli-providers            (both CLIs that are installed and logged in)
//   VS_REAL_CLI=1 npm run smoke:cli-providers -- codex   (or: claude)
// Uses an isolated VIDEO_STUDIO_HOME and a temp workspace; the frame is a copy of one still from shots/ (read only).
import { mkdtempSync, mkdirSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.VS_REAL_CLI !== '1') { console.log('skipped: set VS_REAL_CLI=1 to run the real-CLI smoke test (it uses a little of your ChatGPT / Claude subscription quota)'); process.exit(0); }
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(join(tmpdir(), 'vs-smoke-home-')), work = mkdtempSync(join(tmpdir(), 'vs-smoke-work-'));
process.env.VIDEO_STUDIO_HOME = home;
const { Workspace } = await import('../src/workspace.js');
const { EventBus } = await import('../src/events.js');
const { importSource } = await import('../src/sources.js');
const { runStages } = await import('../src/pipeline.js');
const { runProcess } = await import('../src/util/proc.js');
const { upsertProvider } = await import('../src/providers/store.js');
const { detectCli } = await import('../src/providers/cli-detect.js');
const { analysisView } = await import('../src/semantic/analysis.js');
const { spendSummary } = await import('../src/providers/spend.js');

// VS_SMOKE_SHOTS=2 builds two shots (two different stills joined by a hard cut) so ONE batched call is exercised (default 1 shot)
const nShots = Math.min(3, Math.max(1, Number(process.env.VS_SMOKE_SHOTS) || 1));
const stills = readdirSync(join(root, 'shots')).filter((f) => f.endsWith('.jpg')).sort();
const pick = [126, 132, 318].slice(0, nShots).map((i) => join(root, 'shots', stills[i] ?? stills[0]));
const video = join(work, 'still.mp4');
await runProcess(process.env.FFMPEG_PATH || 'ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', ...pick.flatMap((f) => ['-loop', '1', '-t', '2', '-i', f]),
  '-filter_complex', `${pick.map((_, i) => `[${i}:v]scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=25[v${i}]`).join(';')};${pick.map((_, i) => `[v${i}]`).join('')}concat=n=${pick.length}:v=1:a=0,format=yuv420p[v]`, '-map', '[v]', video]);
const ws = new Workspace(join(work, 'projects'), { bus: new EventBus() });
const only = process.argv[2];
const results = [];
let failed = false;
for (const [kind, id] of [['codex-cli', 'codex'], ['claude-cli', 'claude']]) {
  if (only && only !== id && only !== kind) continue;
  const det = await detectCli(kind);
  console.log(`\n== ${kind}: installed=${det.installed} path=${det.path} version=${det.version} logged_in=${det.logged_in} (${det.detail})`);
  if (!det.installed || !det.logged_in) { results.push({ kind, skipped: det.detail }); continue; }
  const p = ws.create(`smoke-${id}`);
  await importSource(p, video);
  await runStages(p, ['probe', 'detect', 'frames']);
  upsertProvider({ id, type: kind, batch_size: 4 }, { create: true });
  p.setSelection({ image_analysis: { provider: id } });
  const t0 = Date.now();
  const [item] = (await runStages(p, ['analyze'])).filter((r) => r.stage === 'analyze');
  const wall = Date.now() - t0;
  const shotIds = p.db.all('SELECT id FROM shots ORDER BY start').map((x) => x.id);
  const v = analysisView(p, shotIds[0]);
  const allOk = shotIds.every((id) => analysisView(p, id).status === 'ok');
  const calls = p.db.all("SELECT status, tokens_in, tokens_out, latency_ms, billing_mode, cost, error FROM provider_calls");
  const ok = item.status === 'succeeded' && allOk && !!v.analysis?.description?.value;
  failed ||= !ok;
  results.push({ kind, stage_status: item.status, error: item.error ?? null, shots: shotIds.length, analysis_status: v.status, valid: ok, wall_ms: wall, calls, description: v.analysis?.description?.value ?? null, location: v.analysis?.location?.label?.value ?? null, warnings: v.warnings?.length ?? 0, scratch_left: existsSync(p.path('cache', 'cli_scratch')) ? readdirSync(p.path('cache', 'cli_scratch')).length : 0, subscription: spendSummary(p).subscription.project });
  console.log(JSON.stringify(results.at(-1), null, 2));
}
ws.closeAll(); rmSync(home, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true });
console.log('\nSUMMARY ' + JSON.stringify(results.map((r) => ({ kind: r.kind, valid: r.valid ?? null, wall_ms: r.wall_ms ?? null, tokens: r.calls?.map((c) => `${c.tokens_in}/${c.tokens_out}`) ?? null, skipped: r.skipped ?? null }))));
process.exit(failed ? 1 : 0);
