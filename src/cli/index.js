import { resolve } from 'node:path';
import { Workspace, slugify } from '../workspace.js';
import { importSource } from '../sources.js';
import { runStages, runPipeline, retryFailed, pipelineStatus, stageRuns } from '../pipeline.js';
import { listShots, splitShot, mergeShots, insertBoundary, removeBoundary, moveBoundary, updateShotMeta, getShot } from '../shots.js';
import { shotJson } from '../shotjson.js';
import { exportProject, FORMATS, SEMANTIC_FORMATS, PRODUCTION_FORMATS } from '../exporters/index.js';
import { startServer } from '../server/server.js';
import { capabilities } from '../ffmpeg.js';
import { DEFAULT_PIPELINE, AI_STAGES } from '../stages/index.js';
import { runSemantic, SEMANTIC_COMMANDS, printEstimate } from './semantic.js';
import { runProduction, PRODUCTION_COMMANDS } from './production.js';
import { runGenerationCli, runAssembleCli, runBatchCli, GENERATION_COMMANDS, BATCH_COMMANDS } from './generation.js';
import { dryRunPipeline, preflightAi, resumeHint } from '../pipeline.js';
import { parseTime, parseRange, timecode } from '../util/time.js';
import { isAbort } from '../util/errors.js';
import { parseArgs, num } from './args.js';

const LATER = {};

export const HELP = `video-studio - Video Analysis & Production Breakdown Studio (deterministic core; optional AI semantic analysis)

USAGE  video-studio <command> [options]      (global: --project/-p <name>, --home <projects dir>)

PROJECTS
  projects                         list projects
  create <name>                    create an empty project
  import <file...> [--project n] [--copy | --symlink] [--fast-hash]
                                   add videos (reference by absolute path by default; originals are never modified)
  status [--history]               project, sources, stage state, recent runs
  config [get | set <section.key>=<value>...]    project defaults (e.g. detect.threshold=8)
PROCESSING   (common: --source <id> --force --retries <n> --concurrency <n>)
  probe                            ffprobe metadata + frame timestamp index
  detect [--threshold 10 --width 320 --min-duration 0.5 --range 10-60 --detector scdet]
  extract [--frames 5 | --positions 0,0.5,1] [--guard-ms 100 --thumb-width 320 --shots id,id]
  sheets [--per-page 30 --columns 6 --from-shot id --to-shot id]
  audio                            16 kHz mono wav + silence detection
  proxy [--height 480]             H.264/AAC faststart proxy for the web player
  previews [--format mp4|gif]      short animated previews per shot
  run [--stages a,b] [--audio] [--proxy] [--previews]   full pipeline (${DEFAULT_PIPELINE.join(' > ')}); deterministic, never calls a provider
  run --ai [--dry-run] [--max-cost <usd>] [--allow-unpriced]   also run the AI stages (${AI_STAGES.join(' > ')}); prints a cost estimate first,
                                   refuses if over --max-cost or the spend caps; stages without a provider are skipped, not failed
  retry                            re-run stages whose last run failed
EDITING
  shots [--source id --from t --to t --review auto|reviewed|manual --json]
  shot split <id> <time>           shot merge <id> [--prev]
  shot insert <time> [--source id] shot remove <time> [--source id]
  shot move <id> start|end <time>  shot review <id> auto|reviewed|manual   shot note <id> <text>
SEMANTIC (Phase 2; need a configured provider except where noted)
  providers list|add <id> --base-url U --capabilities a,b [--model cap=name] [--api-key-env VAR] [--price model=in,out]
  providers add <id> --kind codex-cli|claude-cli [--command PATH] [--model NAME] [--batch-size n] [--concurrency n] [--max-image-edge px]   (subscription CLIs; no API key)
  providers detect [--kind codex-cli|claude-cli] [--json]        installed / version / logged in (asks the CLIs; never reads their credentials)
  providers test <id> | remove <id> | use <capability> <provider[:model]|none> | limit [-p project] total_usd|monthly_usd|max_calls|max_tokens <n|none>
  analyze [--provider id[:model]] [--shots a,b|shot_0003-shot_0010|3-10] [--range 10-60] [--source id] [--force] [--dry-run] [--max-cost usd] [--allow-unpriced]
  transcribe [--provider id[:model]] [--dry-run]
  assets discover | list [--type t --status s] | proposals | merge <target> <from> | unmerge <merge_id>|<target> <from> | auto-merged | rename <id> <name> | confirm <id> | reject <id>   (no provider needed for edits)
  locations [consolidate]          scenes identify [--range a-b|--shots a-b]|list|merge <t> <from>|split <scene> <shot>|sheets   (identify works without a provider)
  dialogue [--source id --q text]  cost estimate [--stages a,b] [--shots a-b] [--range a-b] [--json]      spend [--json]
PRODUCTION (Phase 3; deterministic and free; the optional LLM steps need a text_generation provider)
  styles list|show <id>|create <name> [--from id --medium ...]|edit <id> [--medium ... --note t]|use <id>|history <id>|shot <shot> <style|none>|export
  adapt generate [--style id --assets a,b --types t --llm --force --dry-run]|show <asset>|edit <asset> <text>|lock <asset> [field=value...] [--unlock]|approve <asset>|refs <asset>|ref <asset> --frame f|--media m
  prompts generate [--style id --profile id --shots a-b --range a-b --scene id --kinds a,b --no-assets --dry-run]   kinds: character_reference_image character_turnaround_sheet
           location_establishing_image shot_keyframe image_to_video text_to_video camera_movement character_performance
  prompts list|show <id>|edit <id> <text>|approve <id>|history <id>|diff <id> <from> [to]|restore <id> <version>|check-stale|polish [--dry-run --max n]|export [--with-refs --kinds a,b --status s --name n]
  continuity report [--scene id | --range a-b | --shots a-b] [--json]
  storyboard --format html|pdf|both [--scene id | --range a-b | --shots a-b] [--per-page 6 --aspect 4:3 --page letter|a4 --orientation landscape|portrait --prompts]
  media import <file> [--shot id | --asset id] [--generator g --model m --seed s --prompt id --notes t --rating n]|list [--shot id]|attach <take> <media>|choose <take>|reject <take>|note <take> --rating n --notes t
  compare render --shot <id> [--takes a,b --fit none|trim --audio original|take|none]      assemble preview [--shots a-b | --scene id] [--missing skip|original|placeholder]
  profiles list|show <id>|add <id> [--from id --max-chars n --aspects a,b --durations 5-10]|remove <id>
GENERATION (Phase 4, OpenArt through the claude CLI; spends credits ONLY after: estimate -> submit <estimate_id>)
  generate estimate (--shot id | --shots a-b | --range a-b | --scene id | --asset id | --assets a,b) [--prompt-kind k --model m --mode md --profile openart:m:md --count n --seed n --aspect a --duration s --resolution r --start-frame keyframe|source_frame|previous_last_frame] [--json]
  generate image|video <same selection> [--confirm est_id]      estimate only, unless --confirm is given (then submit)
  generate submit <estimate_id>|resume|reconcile|status [job]|list [--status s --shot id]|cancel <job|est>|fetch <job>|resolve <job> --action adopt|abandon|resubmit|credits
  validate take <id>|shot <id>|scene <id> [--force --no-ai --json] | override <take> accept|reject|clear [--note t] | estimate <take...> | list [--status s]   (continuity checks; AI part optional)
  assemble run|plan [--scene id | --shots a-b | --range a-b] [--fit hold|trim|speed|natural --audio-mode original|take|mix|silent --no-loudnorm --missing skip|original|placeholder --transitions source|cut --fps n --width n --height n --crf n --name n --force]
  assemble runs|report [run]|diff [run]|export --format otio|edl|ffmpeg|chapters [--run id --out path]
  batch import <dir|glob...> [--stages a,b --concurrency n --name n] | list | show <id> | estimate <id> [--stages a,b] | run <id> [--stages --concurrency --confirm est_id] | cancel <id> [item] | retry <id> [item...] | summary <id>
  series export [--out file --style id --types a,b] | import <bible.json> [--dry-run --accept stable_id[:field],...] | links
  openart status [--live]|balance|projects|folders [--project id]|models [--q text --refresh]|profiles [list|refresh [--all --models a,b]]
EXPORT
  export --format ${[...FORMATS, ...SEMANTIC_FORMATS, ...PRODUCTION_FORMATS].join('|')} [--out path]
SERVER
  serve [--port 8080] [--host 127.0.0.1]
Times accept seconds (12.5) or [hh:]mm:ss(.ms).`;

function makeUi(project, { quiet = false } = {}) {
  const tty = process.stdout.isTTY && !process.env.NO_COLOR;
  let last = '', width = 0;
  const clear = () => { if (tty && width) { process.stdout.write('\r' + ' '.repeat(width) + '\r'); width = 0; } };
  const on = (ev) => {
    if (quiet || ev.project !== project.slug) return;
    const d = ev.data;
    if (ev.type === 'stage.progress' && tty) {
      const f = d.progress, n = 24, filled = Math.round(f * n);
      const line = `${d.stage.padEnd(14)} ${d.scope ? d.scope.padEnd(10) : ''}[${'#'.repeat(filled)}${'.'.repeat(n - filled)}] ${String(Math.round(f * 100)).padStart(3)}% ${d.message ?? ''}`.slice(0, 110);
      process.stdout.write('\r' + line.padEnd(width)); width = line.length;
    } else if (ev.type === 'stage.started') { clear(); if (!tty) console.log(`> ${d.stage} ${d.scope}`); }
    else if (['stage.finished', 'stage.cached', 'stage.failed', 'stage.cancelled'].includes(ev.type)) {
      clear();
      const label = ev.type.slice(6);
      const extra = d.error ? ` - ${d.error}` : d.output && 'skipped' in d.output ? ` (${d.output.processed ?? 0} processed, ${d.output.skipped ?? 0} cached)` : '';
      const line = `${label === 'finished' ? 'done' : label}: ${d.stage} ${d.scope}${extra}`;
      if (line !== last) console.log(line); last = line;
    }
  };
  project.bus.on('event', on);
  return { stop() { clear(); project.bus.off('event', on); } };
}

const summarize = (results) => {
  for (const r of results) if (r.status === 'skipped') console.log(`skipped: ${r.stage} ${r.scope} - ${r.error ?? ''}`);
  const bad = results.filter((r) => r.status === 'failed');
  for (const r of bad) console.error(`  ${r.status}: ${r.stage} ${r.scope}${r.error ? ' - ' + r.error : ''}`);
  return bad.some((r) => r.status === 'failed') ? 1 : 0;
};

function overridesFrom(cmd, f) {
  const o = {};
  const set = (sec, k, v) => { (o[sec] ??= {})[k] = v; };
  if (cmd === 'detect' || cmd === 'run') {
    if (f.threshold !== undefined) set('detect', 'threshold', num(f.threshold, 'threshold'));
    if (f.width !== undefined) set('detect', 'width', num(f.width, 'width'));
    if (f['min-duration'] !== undefined) set('detect', 'min_duration', num(f['min-duration'], 'min-duration'));
    if (f.detector) set('detect', 'detector', f.detector);
  }
  if (cmd === 'extract' || cmd === 'run') {
    if (f.frames !== undefined) {
      const n = Math.round(num(f.frames, 'frames'));
      if (n < 1 || n > 50) throw new Error('--frames must be 1..50');
      set('frames', 'positions', n === 1 ? [0.5] : Array.from({ length: n }, (_, i) => Math.round((i / (n - 1)) * 1e4) / 1e4));
    }
    if (f.positions) set('frames', 'positions', f.positions.split(',').map(Number));
    if (f['guard-ms'] !== undefined) set('frames', 'guard_ms', num(f['guard-ms'], 'guard-ms'));
    if (f['thumb-width'] !== undefined) set('frames', 'thumb_width', num(f['thumb-width'], 'thumb-width'));
  }
  if (f.concurrency !== undefined && (cmd === 'extract')) set('frames', 'concurrency', num(f.concurrency, 'concurrency'));
  if (f.concurrency !== undefined && cmd === 'run') set('pipeline', 'concurrency', num(f.concurrency, 'concurrency'));
  if (cmd === 'sheets') {
    if (f['per-page'] !== undefined) set('sheets', 'per_page', num(f['per-page'], 'per-page'));
    if (f.columns !== undefined) set('sheets', 'columns', num(f.columns, 'columns'));
  }
  if (cmd === 'proxy' && f.height !== undefined) set('proxy', 'height', num(f.height, 'height'));
  if (cmd === 'previews' && f.format) set('previews', 'format', f.format);
  return o;
}

function table(rows, cols) {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  console.log(cols.map((c, i) => c.padEnd(w[i])).join('  '));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? '').padEnd(w[i])).join('  '));
}

export async function main(argv, { out = console } = {}) {
  let parsed;
  try { parsed = parseArgs(argv); } catch (e) { console.error(`error: ${e.message}`); return 2; }
  const { _: pos, flags: f } = parsed;
  const cmd = pos[0];
  if (!cmd || cmd === 'help' || f.help) { console.log(HELP); return cmd || f.help ? 0 : 2; }
  if (LATER[cmd]) { console.error(`'${cmd}' (${LATER[cmd]}) is not implemented yet.`); return 2; }
  const ws = new Workspace(f.home ? resolve(f.home) : undefined);
  const ac = new AbortController();
  const onSig = () => { if (ac.signal.aborted) process.exit(130); console.error('\ncancelling... (Ctrl-C again to force quit)'); ac.abort(); };
  process.on('SIGINT', onSig);
  try {
    return await run(cmd, pos.slice(1), f, ws, ac.signal);
  } catch (e) {
    if (isAbort(e)) { console.error('cancelled'); return 130; }
    console.error(`error: ${e.message}`);
    if (e.code === 'NO_PROJECTS' || e.code === 'NOT_FOUND') console.error('hint: video-studio projects');
    return 1;
  } finally { process.off('SIGINT', onSig); if (cmd !== 'serve') ws.closeAll(); }
}

async function run(cmd, args, f, ws, signal) {
  const getProject = () => ws.resolve(f.project);
  const sourceIds = (p) => (f.source ? [p.sourceRow(f.source).id] : undefined);
  const common = (p) => ({ sourceIds: sourceIds(p), force: f.force === true, retries: f.retries !== undefined ? num(f.retries, 'retries') : undefined, signal });
  const stageCmd = async (stages, extra = {}) => {
    const p = getProject();
    const ui = makeUi(p);
    try {
      const results = await runStages(p, stages, { ...common(p), overrides: overridesFrom(cmd, f), extra });
      return summarize(results);
    } finally { ui.stop(); }
  };

  if (SEMANTIC_COMMANDS.has(cmd)) {
    const code = await runSemantic(cmd, args, f, { getProject, common, makeUi, summarize, signal });
    if (code !== null) return code;
  }
  if (cmd === 'assemble') { const code = await runAssembleCli(args, f, { getProject, makeUi, signal }); if (code !== null) return code; }
  if (BATCH_COMMANDS.has(cmd)) return runBatchCli(cmd, args, f, { ws, getProject, signal });
  if (GENERATION_COMMANDS.has(cmd)) return runGenerationCli(cmd, args, f, { getProject, makeUi, signal });
  if (PRODUCTION_COMMANDS.has(cmd)) {
    const code = await runProduction(cmd, args, f, { getProject, makeUi, signal });
    if (code !== null) return code;
  }
  switch (cmd) {
    case 'projects': {
      const l = ws.list();
      if (f.json) { console.log(JSON.stringify(l, null, 2)); return 0; }
      if (!l.length) { console.log('(no projects) - try: video-studio import <video> --project <name>'); return 0; }
      table(l.map((x) => ({ name: x.slug, sources: x.sources, shots: x.shots, updated: x.updated_at })), ['name', 'sources', 'shots', 'updated']);
      return 0;
    }
    case 'create': {
      if (!args[0]) throw new Error('usage: create <name>');
      const p = ws.create(args.join(' '));
      console.log(`created project "${p.slug}" at ${p.dir}`);
      return 0;
    }
    case 'import': {
      if (!args.length) throw new Error('usage: import <file...> [--project name] [--copy|--symlink]');
      const name = f.project || args[0].split('/').pop().replace(/\.[^.]+$/, '');
      const exists = ws.exists(slugify(name));
      const p = exists ? ws.open(slugify(name)) : ws.create(name);
      const mode = f.copy ? 'copy' : f.symlink ? 'symlink' : 'reference';
      for (const file of args) {
        process.stdout.write(`importing ${file} ... `);
        const r = await importSource(p, resolve(file), { mode, hash: f['fast-hash'] ? 'fast' : 'full', signal });
        console.log(r.duplicate ? `already in project as ${r.source.id}` : `${r.source.id} (${r.source.hash_kind} ${r.source.hash.slice(0, 12)}, ${mode})`);
      }
      console.log(`project "${p.slug}" ready: ${p.dir}`);
      return 0;
    }
    case 'probe': return stageCmd(['probe']);
    case 'detect': {
      const range = f.range ? parseRange(f.range) : null;
      return stageCmd(['detect'], range ? { detect: { range } } : {});
    }
    case 'extract': return stageCmd(['frames'], f.shots ? { frames: { shotIds: f.shots.split(',') } } : {});
    case 'sheets': {
      const extra = f['from-shot'] || f['to-shot'] ? { contact_sheets: { range: { from_shot: f['from-shot'], to_shot: f['to-shot'] } } } : {};
      if (extra.contact_sheets && (!f['from-shot'] || !f['to-shot'])) throw new Error('--from-shot and --to-shot must be given together');
      return stageCmd(['contact_sheets'], extra);
    }
    case 'audio': return stageCmd(['audio']);
    case 'proxy': return stageCmd(['proxy']);
    case 'previews': return stageCmd(['previews'], f.shots ? { previews: { shotIds: f.shots.split(',') } } : {});
    case 'run': {
      let stages = f.stages ? f.stages.split(',') : (f.ai ? [...DEFAULT_PIPELINE, ...AI_STAGES] : [...DEFAULT_PIPELINE]);
      if (f.audio) stages.push('audio');
      if (f.proxy) stages.push('proxy');
      if (f.previews) stages.push('previews');
      const p = getProject();
      const ropts = { stages: [...new Set(stages)], ai: f.ai === true, maxCostUsd: f['max-cost'] !== undefined ? num(f['max-cost'], 'max-cost') : undefined, allowUnpriced: f['allow-unpriced'] === true, sourceIds: sourceIds(p), shots: f.shots, range: f.range && f.ai ? f.range : undefined };
      if (f['dry-run']) { const d = dryRunPipeline(p, ropts); console.log(`stages: ${d.stages.join(' > ')}`); if (d.estimate) printEstimate(d.estimate); else console.log(d.note); return 0; }
      if (f.ai) { const est = preflightAi(p, ropts); if (est) { console.log('AI pre-flight estimate:'); printEstimate(est); } }
      const ui = makeUi(p);
      const t = Date.now();
      try {
        const results = await runPipeline(p, { ...ropts, ...common(p), overrides: overridesFrom('run', f) });
        const code = summarize(results);
        for (const r of results.filter((x) => x.partial)) console.log(`${r.stage}: PARTIAL (${r.stopped ?? 'stopped'}) - ${r.message}\n  to resume: ${resumeHint(r.stage, r.stopped)}`);
        console.log(`pipeline finished in ${((Date.now() - t) / 1000).toFixed(1)}s - ${p.db.get('SELECT COUNT(*) n FROM shots').n} shots`);
        return code;
      } finally { ui.stop(); }
    }
    case 'retry': {
      const p = getProject(); const ui = makeUi(p);
      try { const r = await retryFailed(p, { signal }); if (!r.length) console.log('nothing to retry'); return summarize(r); } finally { ui.stop(); }
    }
    case 'status': {
      const p = getProject();
      const info = p.info();
      console.log(`${info.name} (${p.slug})  ${p.dir}\n${info.sources} source(s), ${info.shots} shot(s)`);
      for (const s of p.sources()) console.log(`  ${s.id}  ${s.filename}  ${s.width ?? '?'}x${s.height ?? '?'} ${s.fps_avg ? s.fps_avg.toFixed(3) : '?'}fps${s.is_vfr ? ' VFR' : ''}  ${s.end_time ? timecode(s.end_time) : 'not probed'}  shots=${p.db.get('SELECT COUNT(*) n FROM shots WHERE source_id=?', s.id).n}`);
      const st = pipelineStatus(p);
      if (st.latest_runs.length) table(st.latest_runs.map((r) => ({ stage: r.stage, scope: r.scope, status: r.status, finished: r.finished_at ?? '', error: r.error ?? '' })), ['stage', 'scope', 'status', 'finished', 'error']);
      for (const x of st.partial ?? []) console.log(`PARTIAL ${x.stage}${x.scope ? ' ' + x.scope : ''}: ${x.message ?? 'stopped early'}\n  to resume: ${x.resume}`);
      if (st.failed.length) console.log(`${st.failed.length} failed stage run(s); use: video-studio retry`);
      if (f.history) table(stageRuns(p, { limit: 30 }).map((r) => ({ id: r.id, stage: r.stage, scope: r.scope, status: r.status, started: r.started_at, msg: r.message ?? r.error ?? '' })), ['id', 'stage', 'scope', 'status', 'started', 'msg']);
      return 0;
    }
    case 'config': {
      const p = getProject();
      if (!args.length || args[0] === 'get') { console.log(JSON.stringify(p.fullConfig(), null, 2)); return 0; }
      if (args[0] !== 'set' || args.length < 2) throw new Error('usage: config [get | set section.key=value ...]');
      const patch = {};
      for (const kv of args.slice(1)) {
        const m = /^(\w+(?:\.\w+)+)=(.*)$/.exec(kv);
        if (!m) throw new Error(`bad assignment "${kv}" (expected section.key=value, nested keys allowed: ai.limits.total_usd=5)`);
        let v; try { v = JSON.parse(m[2]); } catch { v = m[2]; }
        const path = m[1].split('.'); let o = patch;
        for (const k of path.slice(0, -1)) o = (o[k] ??= {});
        o[path.at(-1)] = v;
      }
      p.setConfig(patch); console.log('config updated'); return 0;
    }
    case 'shots': {
      const p = getProject();
      const q = { limit: f.limit ?? 5000, source: f.source, review_status: f.review };
      if (f.from) q.from = parseTime(f.from);
      if (f.to) q.to = parseTime(f.to);
      const { total, rows } = listShots(p, q);
      const sm = new Map(p.sources().map((s) => [s.id, s]));
      const shots = rows.map((r) => shotJson(p, r, { frames: false, sources: sm }));
      if (f.json) { console.log(JSON.stringify({ total, shots }, null, 2)); return 0; }
      table(shots.map((s) => ({ id: s.id, src: s.source_id, start: s.start_timecode, end: s.end_timecode, dur: s.duration.toFixed(3), in: s.transition_in, out: s.transition_out, score: s.detection_score?.toFixed(2), review: s.review_status })), ['id', 'src', 'start', 'end', 'dur', 'in', 'out', 'score', 'review']);
      console.log(`${total} shot(s)`);
      return 0;
    }
    case 'shot': {
      const p = getProject();
      const [sub, a, b, c] = args;
      const show = (r) => { for (const s of r.shots ?? [r.shot]) console.log(`${s.id}  ${s.start_timecode} - ${s.end_timecode}  (${s.review_status})`); if (r.removed?.length) console.log(`removed: ${r.removed.join(', ')}`); };
      switch (sub) {
        case 'split': if (!a || b === undefined) throw new Error('usage: shot split <shot_id> <time>'); show(splitShot(p, a, parseTime(b))); break;
        case 'merge': if (!a) throw new Error('usage: shot merge <shot_id> [--prev]'); show(mergeShots(p, a, f.prev ? 'prev' : 'next')); break;
        case 'insert': if (a === undefined) throw new Error('usage: shot insert <time> [--source id]'); show(insertBoundary(p, p.resolveSourceId(f.source), parseTime(a))); break;
        case 'remove': if (a === undefined) throw new Error('usage: shot remove <time> [--source id]'); show(removeBoundary(p, p.resolveSourceId(f.source), parseTime(a))); break;
        case 'move': if (!a || !b || c === undefined) throw new Error('usage: shot move <shot_id> start|end <time>'); show(moveBoundary(p, a, b, parseTime(c))); break;
        case 'review': if (!a || !b) throw new Error('usage: shot review <shot_id> auto|reviewed|manual'); show({ shot: updateShotMeta(p, a, { review_status: b }) }); break;
        case 'note': if (!a) throw new Error('usage: shot note <shot_id> <text>'); show({ shot: updateShotMeta(p, a, { notes: args.slice(2).join(' ') }) }); break;
        case 'show': console.log(JSON.stringify(shotJson(p, getShot(p, a)), null, 2)); break;
        default: throw new Error('usage: shot split|merge|insert|remove|move|review|note|show ...');
      }
      console.log('(frames for edited shots were invalidated; run `video-studio extract` to regenerate them)');
      return 0;
    }
    case 'export': {
      const p = getProject();
      const format = f.format || args[0];
      if (!format) throw new Error(`usage: export --format ${FORMATS.join('|')} [--out path]`);
      const ui = makeUi(p);
      try { const r = await exportProject(p, format, { out: f.out ? resolve(f.out) : undefined, signal, onProgress: () => {} }); console.log(`exported ${format}: ${r.path}`); } finally { ui.stop(); }
      return 0;
    }
    case 'serve': {
      const port = f.port !== undefined ? num(f.port, 'port') : 8080;
      const caps = await capabilities();
      if (!caps.ffmpeg) throw new Error('ffmpeg not found on PATH (set FFMPEG_PATH / FFPROBE_PATH)');
      const s = await startServer({ port, host: f.host || '127.0.0.1', workspace: ws });
      console.log(`video-studio listening on http://${s.host}:${s.port}  (projects: ${ws.root})`);
      await new Promise((res) => { process.once('SIGINT', res); process.once('SIGTERM', res); });
      await s.close(); ws.closeAll();
      return 0;
    }
    default:
      console.error(`unknown command "${cmd}". Run: video-studio help`);
      return 2;
  }
}
