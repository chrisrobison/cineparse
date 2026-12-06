// Phase 2 CLI commands: analyze, transcribe, assets, locations, scenes, dialogue, providers, cost, spend.
import { runStages, resumeHint } from '../pipeline.js';
import { upsertProvider, listProviderRecords, requireProviderRecord, removeProvider, maskProvider, setGlobalLimits } from '../providers/store.js';
import { adapterFor } from '../providers/index.js';
import { detectCli } from '../providers/cli-detect.js';
import { CLI_KINDS, isCliKind } from '../providers/cli-config.js';
import { resolveAll } from '../providers/gateway.js';
import { spendSummary } from '../providers/spend.js';
import { estimateStages, selectionOf } from '../semantic/estimate.js';
import { AI_STAGES } from '../stages/index.js';
import * as C from '../semantic/catalog.js';
import * as S from '../semantic/scenes.js';
import * as D from '../semantic/dialogue.js';
import { locationAssets, getLocationProfile } from '../semantic/locations.js';
import { num } from './args.js';

export const SEMANTIC_COMMANDS = new Set(['analyze', 'transcribe', 'assets', 'locations', 'scenes', 'dialogue', 'providers', 'cost', 'spend']);
const usd = (x) => (x == null ? 'unknown' : `$${x.toFixed(4)}`);
const SUB = 'subscription usage (no per-token charge; counts against your plan limits)';
const secs = (n) => (n >= 90 ? `${Math.round(n / 60)} min` : `${n} s`);
const table = (rows, cols) => {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  console.log(cols.map((c, i) => c.padEnd(w[i])).join('  '));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? '').padEnd(w[i])).join('  '));
};

export function printEstimate(est) {
  table(est.stages.map((e) => ({ stage: e.stage, provider: e.configured ? `${e.provider}:${e.model}` : '(not configured)', calls: e.calls, in_tokens: e.input_tokens, out_tokens: e.output_tokens, images: e.images, audio_s: e.audio_seconds, cost: !e.calls ? '-' : e.billing_mode === 'subscription' ? 'subscription' : usd(e.cost_usd) })), ['stage', 'provider', 'calls', 'in_tokens', 'out_tokens', 'images', 'audio_s', 'cost']);
  const sub = est.total.subscription;
  if (est.total.billing === 'subscription') console.log(`total: ${est.total.calls} call(s), ~${est.total.input_tokens + est.total.output_tokens} tokens, ~${secs(est.total.est_seconds)}; ${SUB}`);
  else console.log(`total: ${est.total.calls} call(s), estimated cost ${usd(est.total.cost_usd)}${est.total.cost_usd == null ? ` (known part ${usd(est.total.cost_usd_known_part)}; unpriced: ${est.total.unpriced_stages.join(', ')})` : ''}${sub.calls ? `; plus ${sub.calls} call(s), ~${sub.input_tokens + sub.output_tokens} tokens of ${SUB}` : ''}`);
  if (est.selection?.filtered) console.log(`selection: ${est.selection.shots} of ${est.selection.of} shots`);
  if (est.total.est_seconds) console.log(`estimated time: ~${secs(est.total.est_seconds)} (${est.stages.filter((e) => e.est_seconds).map((e) => `${e.stage} ${secs(e.est_seconds)}`).join(', ')})`);
  if (est.cap_plan?.message) console.log(`WARNING: ${est.cap_plan.message}`);
  for (const c of est.usage_caps ?? []) console.log(`${c.scope} ${c.metric} cap: ${c.used} of ${c.limit} used${c.would_exceed ? '  -> WOULD EXCEED, the run will stop and can be resumed' : ''}`);
  if (est.remaining_budget_usd != null) console.log(`remaining budget under caps: ${usd(est.remaining_budget_usd)}${est.within_caps === false ? '  -> EXCEEDS CAPS' : ''}`);
  for (const u of est.unconfigured) console.log(`note: ${u.stage} needs a ${u.capability} provider (none configured; it would be skipped)`);
  for (const e of est.stages) for (const a of e.assumptions) console.log(`  [${e.stage}] ${a}`);
}

/** apply --provider id[:model] (and optional --text-provider / --transcribe-provider) to the project selection */
function applyProviders(p, f, caps) {
  const sel = { ...p.config('ai').selection };
  const parse = (v) => { const [provider, ...m] = String(v).split(':'); return { provider, model: m.join(':') || undefined }; };
  const map = { provider: caps, 'text-provider': 'text_generation', 'transcribe-provider': 'speech_transcription', 'embedding-provider': 'image_embedding' };
  let changed = false;
  for (const [flag, cap] of Object.entries(map)) if (f[flag] && cap) { const s = parse(f[flag]); if (!s.model) { const rec = requireProviderRecord(s.provider); delete s.model; if (rec.models?.[cap]) s.model = rec.models[cap]; } sel[cap] = s.model ? s : { provider: s.provider }; changed = true; }
  if (changed) p.setSelection(sel);
}

export async function runSemantic(cmd, args, f, { getProject, common, makeUi, summarize, signal }) {
  const json = (o) => console.log(JSON.stringify(o, null, 2));
  // --shots a,b | shot_0003-shot_0010 | 3-10 and --range 10-60 (seconds; shots STARTING inside) narrow estimates and the stages that can honour them
  const selFlags = () => ({ shots: f.shots, range: f.range });
  const stageRun = async (p, stage, caps, extra = {}) => {
    applyProviders(p, f, caps);
    const sel = (f.shots || f.range) ? selectionOf(p, { ...selFlags(), sourceIds: common(p).sourceIds }) : null;
    if (sel?.filtered && ['analyze', 'scenes_identify'].includes(stage)) extra = { ...extra, shotIds: sel.shotIds };
    else if (sel?.filtered && !f['dry-run']) console.log(`note: ${stage} always works on the whole project; --shots/--range only narrow its estimate`);
    if (f['dry-run']) { const est = estimateStages(p, [stage], { sourceIds: common(p).sourceIds, ...selFlags(), force: f.force === true }); if (f.json) json(est); else printEstimate(est); return 0; }
    {
      const est = estimateStages(p, [stage], { sourceIds: common(p).sourceIds, ...selFlags(), force: f.force === true });
      if (est.cap_plan?.message) console.log(`WARNING: ${est.cap_plan.message}`);
    }
    if (f['max-cost'] !== undefined) {
      const est = estimateStages(p, [stage], { sourceIds: common(p).sourceIds, ...selFlags(), force: f.force === true });
      const max = num(f['max-cost'], 'max-cost');
      if (est.total.unpriced_stages.length && !f['allow-unpriced'] && est.total.calls) throw new Error('--max-cost given but the cost is unknown (unpriced model); add prices to the provider or pass --allow-unpriced');
      if (est.total.cost_usd != null && est.total.cost_usd > max) throw new Error(`estimated cost ${usd(est.total.cost_usd)} exceeds --max-cost ${usd(max)}`);
    }
    const ui = makeUi(p);
    try {
      const results = await runStages(p, [stage], { ...common(p), force: f.force ? [stage] : false, extra: { [stage]: { ...extra, ...(f['allow-unpriced'] ? { allow_unpriced: true } : {}) } } });
      for (const r of results.filter((x) => x.stage === stage)) { if (r.status === 'skipped') console.log(`${stage} ${r.scope}: skipped - ${r.error}`); if (r.partial) console.log(`${stage}: PARTIAL - ${r.message}\n  to resume: ${resumeHint(stage, r.stopped)}`); }
      return summarize(results.filter((r) => r.status !== 'skipped')) || (results.some((r) => r.partial) ? 3 : 0);
    } finally { ui.stop(); }
  };

  switch (cmd) {
    case 'analyze': return stageRun(getProject(), 'analyze', 'image_analysis');
    case 'transcribe': return stageRun(getProject(), 'transcribe', 'speech_transcription');
    case 'cost': {
      if (args[0] !== 'estimate') throw new Error('usage: cost estimate [--stages analyze,transcribe,...] [--source id] [--shots a,b|shot_0003-shot_0010] [--range 10-60] [--json]');
      const p = getProject(); applyProviders(p, f, 'image_analysis');
      const est = estimateStages(p, f.stages ? f.stages.split(',') : AI_STAGES, { sourceIds: common(p).sourceIds, ...selFlags(), force: f.force === true });
      if (f.json) json(est); else printEstimate(est);
      return 0;
    }
    case 'spend': {
      const p = getProject(); const s = spendSummary(p);
      if (f.json) { json(s); return 0; }
      console.log(`month ${s.month}\nproject: ${usd(s.project.total_usd)} total, ${usd(s.project.month_usd)} this month, ${s.project.calls} call(s) (${s.project.unpriced_calls} unpriced)\nglobal:  ${usd(s.global.total_usd)} total, ${usd(s.global.month_usd)} this month`);
      if (s.subscription.project.calls || s.subscription.global.calls) console.log(`subscription (CLI) usage: project ${s.subscription.project.calls} call(s), ${s.subscription.project.tokens_in + s.subscription.project.tokens_out} tokens; all projects ${s.subscription.global.calls} call(s), ${s.subscription.global.tokens} tokens (no USD cost)`);
      console.log(`limits: project ${JSON.stringify(s.limits.project)}  global ${JSON.stringify(s.limits.global)}`);
      if (s.by_model.length) table(s.by_model.map((b) => ({ provider: b.provider, model: b.model, capability: b.capability, calls: b.calls, tokens_in: b.tokens_in, tokens_out: b.tokens_out, cost: b.billing_mode === 'subscription' ? 'subscription' : usd(b.cost_usd), errors: b.errors })), ['provider', 'model', 'capability', 'calls', 'tokens_in', 'tokens_out', 'cost', 'errors']);
      return 0;
    }
    case 'providers': {
      const [sub, id] = args;
      switch (sub) {
        case 'list': case undefined: {
          const l = listProviderRecords().map(maskProvider);
          if (f.json) { json(l); return 0; }
          if (!l.length) { console.log('(no providers) - try: providers add <id> --base-url https://api.openai.com/v1 --capabilities image_analysis,text_generation --model image_analysis=gpt-4o-mini'); return 0; }
          table(l.map((r) => ({ id: r.id, type: r.type, base_url: r.base_url ?? r.command ?? '(auto-detect)', capabilities: r.capabilities.join(','), key: isCliKind(r.type) ? 'CLI login' : r.has_api_key ? r.key_source : 'none' })), ['id', 'type', 'base_url', 'capabilities', 'key']);
          return 0;
        }
        case 'add': {
          if (!id) throw new Error('usage: providers add <id> --base-url <url> --capabilities a,b [--model cap=name ...] [--api-key-env VAR | --api-key K] [--price model=in,out ...]\n       providers add <id> --kind codex-cli|claude-cli [--command PATH] [--model NAME] [--concurrency n] [--batch-size n] [--max-image-edge px|0] [--timeout-ms n] [--overhead-tokens n]\n                         [--allowed-tool Read ...] [--mcp-config PATH] [--extra-args="-c model_reasoning_effort=low"] [--update]');
          const kind = f.kind ?? (isCliKind(f.type) ? f.type : null);
          if (kind) {
            if (!isCliKind(kind)) throw new Error(`--kind must be one of ${Object.keys(CLI_KINDS).join(', ')}`);
            const rec = { id, type: kind };
            if (f.capabilities) rec.capabilities = f.capabilities.split(',');
            if (f.command) rec.command = f.command;
            if (f.model) rec.model = [f.model].flat().at(-1);
            if (f['extra-args']) rec.extra_args = String(f['extra-args']).trim().split(/\s+/).filter(Boolean);
            if (f['allowed-tool']) rec.allowed_tools = [f['allowed-tool']].flat();
            if (f['mcp-config']) rec.mcp_config_path = f['mcp-config'];
            for (const [flag, key] of [['concurrency', 'concurrency'], ['batch-size', 'batch_size'], ['max-image-edge', 'max_image_edge'], ['timeout-ms', 'timeout_ms'], ['overhead-tokens', 'overhead_tokens'], ['max-retries', 'max_retries'], ['seconds-per-call', 'seconds_per_call']]) if (f[flag] !== undefined) rec[key] = num(f[flag], flag);
            const saved = maskProvider(upsertProvider(rec, { create: !f.update }));
            console.log(`provider "${saved.id}" saved (${saved.type}, subscription billing: no API key, uses the CLI's own login)`);
            const d = await detectCli(saved.type, { command: saved.command });
            console.log(`  ${d.installed ? `installed: ${d.path}${d.version ? ` (${d.version})` : ''}` : 'NOT installed'}; ${d.logged_in ? 'logged in' : d.logged_in === false ? 'NOT logged in' : 'login unknown'}${d.detail ? ` - ${d.detail}` : ''}`);
            if (d.billing_warning) console.log(`  warning: ${d.billing_warning}`);
            return 0;
          }
          const rec = { id, type: f.type || 'openai-compatible', base_url: f['base-url'], capabilities: (f.capabilities || 'image_analysis,text_generation').split(',') };
          if (f['api-key-env']) rec.api_key_env = f['api-key-env']; if (f['api-key']) rec.api_key = f['api-key'];
          const models = {}; for (const m of [f.model].flat().filter(Boolean)) { const [k, ...v] = String(m).split('='); models[k] = v.join('='); }
          if (Object.keys(models).length) rec.models = models;
          if (f.price) { rec.prices = {}; for (const pr of [f.price].flat()) { const [m, v] = pr.split('='); const [i, o] = v.split(',').map(Number); rec.prices[m] = { input_per_1m: i, output_per_1m: o }; } }
          const saved = maskProvider(upsertProvider(rec, { create: !f.update }));
          console.log(`provider "${saved.id}" saved (key: ${saved.has_api_key ? saved.key_source : 'none'})`); return 0;
        }
        case 'detect': {
          const kinds = f.kind ? [f.kind] : Object.keys(CLI_KINDS);
          for (const k of kinds) if (!isCliKind(k)) throw new Error(`--kind must be one of ${Object.keys(CLI_KINDS).join(', ')}`);
          const res = await Promise.all(kinds.map((k) => detectCli(k, { command: f.command })));
          if (f.json) { json(res); return 0; }
          table(res.map((d) => ({ kind: d.kind, installed: d.installed ? 'yes' : 'no', path: d.path ?? '-', version: d.version ?? '-', logged_in: d.logged_in == null ? '-' : d.logged_in ? 'yes' : 'NO', detail: d.detail ?? '' })), ['kind', 'installed', 'path', 'version', 'logged_in', 'detail']);
          for (const d of res) if (d.billing_warning) console.log(`warning (${d.kind}): ${d.billing_warning}`);
          return res.every((d) => d.installed && d.logged_in) ? 0 : 1;
        }
        case 'test': {
          if (!id) throw new Error('usage: providers test <id>');
          const r = await adapterFor(requireProviderRecord(id)).testConnection({ signal });
          console.log(r.ok ? `ok (${r.latency_ms} ms)${r.models ? `, models: ${r.models.slice(0, 8).join(', ')}` : ''}${r.usage ? `, ${r.usage.input_tokens ?? '?'} in / ${r.usage.output_tokens ?? '?'} out tokens` : ''}` : `FAILED: ${r.message}`);
          return r.ok ? 0 : 1;
        }
        case 'remove': if (!id) throw new Error('usage: providers remove <id>'); removeProvider(id); console.log(`removed ${id}`); return 0;
        case 'use': {
          const [, cap, ref] = args; if (!cap || !ref) throw new Error('usage: providers use <capability> <provider[:model]> | none');
          const p = getProject(); const sel = { ...p.config('ai').selection };
          if (ref === 'none') delete sel[cap]; else { const [provider, ...m] = ref.split(':'); requireProviderRecord(provider); sel[cap] = m.length ? { provider, model: m.join(':') } : { provider }; }
          p.setSelection(sel); table(resolveAll(p).map((r) => ({ capability: r.capability, provider: r.selected ? `${r.selected.provider}:${r.selected.model ?? ''}` : '-', ok: r.configured ? 'yes' : r.reason })), ['capability', 'provider', 'ok']); return 0;
        }
        case 'limit': {
          // providers limit [--project] <total_usd|monthly_usd|max_calls|max_tokens> <n|none>   (max_calls / max_tokens cap subscription CLI providers)
          const [, k, v] = args; const val = v === 'none' ? null : num(v, k);
          if (f.project) { const p = getProject(); p.setConfig({ ai: { limits: { [k]: val } } }); json(spendSummary(p).limits.project); return 0; }
          json(setGlobalLimits({ [k]: val })); return 0;
        }
        default: throw new Error('usage: providers list|add|detect|test|remove|use|limit');
      }
    }
    case 'assets': {
      const p = getProject(); const [sub, a, b] = args;
      switch (sub) {
        case 'discover': return stageRun(p, 'assets_discover', null);
        case 'list': case undefined: {
          const l = C.listAssets(p, { type: f.type, status: f.status, q: f.q });
          if (f.json) { json(l); return 0; }
          table(l.map((x) => ({ id: x.id, type: x.type, name: x.name, status: x.status, shots: x.stats.shots, screen_s: x.stats.screen_time_seconds })), ['id', 'type', 'name', 'status', 'shots', 'screen_s']); return 0;
        }
        case 'proposals': table(C.proposals(p, { status: f.status ?? 'open' }).map((x) => ({ id: x.id, a: x.a?.name ?? x.a_id, b: x.b?.name ?? x.b_id, score: x.score, rationale: String(x.rationale ?? '').slice(0, 70) })), ['id', 'a', 'b', 'score', 'rationale']); return 0;
        case 'merge': if (!a || !b) throw new Error('usage: assets merge <target_id> <from_id>'); C.mergeAssets(p, a, b); console.log(`merged ${b} into ${a}`); return 0;
        case 'unmerge': {
          if (!a) throw new Error('usage: assets unmerge <merge_id> | assets unmerge <target_id> <from_id>');
          C.unmergeAssets(p, b ? { target: a, from: b } : { mergeId: a }); console.log('unmerged (the pair will not be proposed again)'); return 0;
        }
        case 'auto-merged': {
          const l = C.listMerges(p, { status: f.status ?? 'auto_merged' });
          if (f.json) { json(l); return 0; }
          table(l.map((m) => ({ id: m.id, status: m.status, kept: m.target.name, absorbed: m.from.name, type: m.type, conf: m.evidence?.verdict?.confidence ?? '', by: m.evidence?.verdict?.verified_by ?? 'text' })), ['id', 'status', 'kept', 'absorbed', 'type', 'conf', 'by']); return 0;
        }
        case 'rename': if (!a || !b) throw new Error('usage: assets rename <id> <new name>'); C.updateAsset(p, a, { name: args.slice(2).join(' ') }); console.log('renamed'); return 0;
        case 'confirm': if (!a) throw new Error('usage: assets confirm <id>'); C.setStatus(p, a, 'confirmed'); console.log(`${a} confirmed`); return 0;
        case 'reject': if (!a) throw new Error('usage: assets reject <id>'); C.setStatus(p, a, 'rejected'); console.log(`${a} rejected`); return 0;
        default: throw new Error('usage: assets discover|list|proposals|merge|unmerge|auto-merged|rename|confirm|reject');
      }
    }
    case 'locations': {
      const p = getProject();
      if (args[0] === 'consolidate') return stageRun(p, 'locations_consolidate', null);
      const l = locationAssets(p).map((a) => ({ a, prof: getLocationProfile(p, a.id) }));
      if (f.json) { json(l.map((x) => ({ id: x.a.id, name: x.a.name, profile: x.prof }))); return 0; }
      table(l.map((x) => ({ id: x.a.id, name: x.a.name, shots: x.prof.shots?.length ?? '', layout: x.prof.layout ? 'yes' : `null (${String(x.prof.layout_reason ?? '').slice(0, 40)})` })), ['id', 'name', 'shots', 'layout']); return 0;
    }
    case 'scenes': {
      const p = getProject(); const [sub, a, b] = args;
      switch (sub) {
        case 'identify': return stageRun(p, 'scenes_identify', null);
        case 'list': case undefined: {
          const l = S.listScenes(p, { source: f.source });
          if (f.json) { json(l); return 0; }
          table(l.map((s) => ({ id: s.id, name: s.name ?? '', source: s.source_id, start: s.start_timecode, end: s.end_timecode, shots: s.shot_count, location: s.location?.name ?? '' })), ['id', 'name', 'source', 'start', 'end', 'shots', 'location']); return 0;
        }
        case 'merge': if (!a || !b) throw new Error('usage: scenes merge <target_scene> <from_scene>'); S.mergeScenes(p, a, b); console.log(`merged ${b} into ${a}`); return 0;
        case 'split': if (!a || !b) throw new Error('usage: scenes split <scene> <at_shot>'); { const r = S.splitScene(p, a, b); console.log(`split into ${r.scenes.map((s) => s.id).join(', ')}`); } return 0;
        case 'sheets': { const r = await S.buildSceneSheets(p, { force: f.force === true, signal }); console.log(`${r.length} scene sheet(s)`); return 0; }
        default: throw new Error('usage: scenes identify|list|merge|split|sheets');
      }
    }
    case 'dialogue': {
      const p = getProject();
      const r = D.listDialogue(p, { source: f.source, q: f.q, limit: f.limit });
      if (f.json) { json(r); return 0; }
      table(r.lines.map((l) => ({ id: l.id, start: l.start.toFixed(2), end: l.end.toFixed(2), speaker: l.character_name ?? l.speaker_label, text: l.text.slice(0, 70) })), ['id', 'start', 'end', 'speaker', 'text']);
      console.log(`${r.total} line(s)`); return 0;
    }
  }
  return null;
}
