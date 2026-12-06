// Phase 3 CLI: styles, adapt, prompts, continuity, storyboard, media, compare, assemble, profiles.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runStages } from '../pipeline.js';
import * as ST from '../production/styles.js';
import * as CA from '../production/canon.js';
import * as PF from '../production/profiles.js';
import * as PR from '../production/prompts.js';
import * as MD from '../production/media.js';
import { continuityReport } from '../production/continuity.js';
import { buildStoryboard } from '../production/storyboard.js';
import { exportProject } from '../exporters/index.js';
import { estimateAdapt, estimatePolish } from '../production/llm.js';
import { estimateStages } from '../semantic/estimate.js';
import { KIND_NAMES } from '../production/components.js';
import { num } from './args.js';

export const PRODUCTION_COMMANDS = new Set(['styles', 'adapt', 'prompts', 'continuity', 'storyboard', 'media', 'compare', 'assemble', 'profiles']);
const table = (rows, cols) => {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  console.log(cols.map((c, i) => c.padEnd(w[i])).join('  '));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? '').padEnd(w[i])).join('  '));
};
const csv = (v) => (v == null ? undefined : String(v).split(',').map((s) => s.trim()).filter(Boolean));
const STYLE_FLAGS = { medium: 'medium', 'lens-film-look': 'lens_film_look', 'color-grade': 'color_grade', 'lighting-approach': 'lighting_approach', 'texture-materials': 'texture_materials', 'era-genre-tone': 'era_genre_tone', additions: 'additions' };
const styleFields = (f) => {
  const o = {};
  for (const [flag, key] of Object.entries(STYLE_FLAGS)) if (f[flag] !== undefined) o[key] = f[flag];
  if (f.forbidden !== undefined) o.forbidden_elements = csv(f.forbidden);
  if (f.negative !== undefined) o.negative_terms = csv(f.negative);
  return o;
};
const need = (v, usage) => { if (v === undefined || v === '') throw new Error(`usage: ${usage}`); return v; };

export async function runProduction(cmd, args, f, { getProject, makeUi, signal }) {
  const json = (o) => console.log(JSON.stringify(o, null, 2));
  const [sub, a, b] = args;
  const p = getProject();
  const sel = () => ({ shots: f.shots, range: f.range, sceneId: f.scene });
  const jobStage = async (stage, extra, label) => {
    const ui = makeUi(p);
    try {
      const results = await runStages(p, [stage], { signal, extra: { [stage]: extra } });
      const r = results.find((x) => x.stage === stage);
      if (r?.status === 'skipped') { console.log(`${label}: skipped - ${r.error}`); return null; }
      if (r?.status === 'failed') throw new Error(r.error);
      return PR_stageOutput(p, r.run_id);
    } finally { ui.stop(); }
  };
  const PR_stageOutput = (proj, id) => { const row = proj.db.get('SELECT output FROM stage_runs WHERE id=?', id); try { return JSON.parse(row.output); } catch { return {}; } };

  switch (cmd) {
    case 'styles': {
      switch (sub) {
        case 'list': case undefined: { const s = ST.listStyles(p); if (f.json) { json({ active: ST.activeStyleId(p), styles: s }); return 0; } table(s.map((x) => ({ id: x.id, name: x.name, version: x.current_version, kind: x.builtin ? 'preset' : 'custom', active: x.active ? 'yes' : '', prompts: x.prompts, stale: x.stale_prompts })), ['id', 'name', 'version', 'kind', 'active', 'prompts', 'stale']); return 0; }
        case 'show': { const s = ST.styleView(p, need(a, 'styles show <id> [--version n]'), { version: f.version ? num(f.version, 'version') : undefined }); if (f.json) json(s); else { console.log(`${s.id} v${s.version}${s.active ? ' (active)' : ''}\n${s.rendered}`); if (s.negative?.length) console.log(`avoid: ${s.negative.join(', ')}`); } return 0; }
        case 'create': { const s = ST.createStyle(p, { name: need(a, 'styles create <name> [--from <style>] [--medium ...]'), id: f.id, from: f.from, fields: styleFields(f) }); console.log(`created style ${s.id} v${s.version}`); return 0; }
        case 'edit': { const s = ST.editStyle(p, need(a, 'styles edit <id> [--medium ...] [--note text]'), { fields: styleFields(f), name: f.name }, { note: f.note }); console.log(`style ${s.id} is at v${s.version}`); return 0; }
        case 'use': { const s = ST.useStyle(p, need(a, 'styles use <id>')); console.log(`project style: ${s.id} v${s.version} (existing prompts using another style are now stale; run prompts generate)`); return 0; }
        case 'history': { const h = ST.styleHistory(p, need(a, 'styles history <id>')); table(h.map((x) => ({ version: x.version, created: x.created_at, note: x.note ?? '' })), ['version', 'created', 'note']); return 0; }
        case 'export': json(ST.stylesExport(p)); return 0;
        case 'shot': { const sid = need(a, 'styles shot <shot_id> <style|none>'); json(ST.setShotStyle(p, sid, b === 'none' ? null : need(b, 'styles shot <shot_id> <style|none>'))); return 0; }
        default: throw new Error('usage: styles list|show <id>|create <name>|edit <id>|use <id>|history <id>|shot <shot> <style|none>|export');
      }
    }
    case 'adapt': {
      const style = f.style ?? ST.activeStyleId(p);
      switch (sub) {
        case 'generate': {
          const ids = csv(f.assets), types = csv(f.types);
          if (f['dry-run']) { const e = estimateAdapt(p, { styleId: style, ids, types, force: f.force === true }); if (f.json) json(e); else console.log(`${e.items} asset(s) to adapt${e.configured ? `, ${e.calls} call(s) via ${e.provider}:${e.model} (~${e.input_tokens} in / ~${e.output_tokens} out tokens)` : '; no text_generation provider: the deterministic template is used (free)'}`); return 0; }
          if (f.llm) { const o = await jobStage('adaptations_generate', { styleId: style, ids, types, force_llm: f.force === true, allow_unpriced: f['allow-unpriced'] === true }, 'adapt generate'); if (o) console.log(`${o.validated ?? 0} LLM adaptation(s) stored, ${o.template ?? 0} template, ${o.rejected?.length ?? 0} rejected by the validator${o.message ? `; ${o.message}` : ''}`); return 0; }
          const r = CA.generateTemplateAdaptations(p, style, { ids, types, force: f.force === true });
          CA.recordTemplateAdaptRun(p, style, r);
          console.log(`style ${style}: ${r.stored} template adaptation(s) stored, ${r.unchanged} unchanged, ${r.kept_user} kept (user/approved/LLM) of ${r.assets} asset(s)`); return 0;
        }
        case 'show': { const v = CA.adaptationView(p, need(a, 'adapt show <asset> [--style id]'), style); if (f.json) json(v); else { console.log(`${v.asset_id} (${v.name}) style ${v.style_id} v${v.style_version}\nSOURCE:     ${v.source?.text || '(no visual description)'}\nADAPTATION: ${v.adaptation.effective_text}  [${v.adaptation.effective_by}${v.adaptation.pending_review ? `; ${v.adaptation.pending_review} version(s) await review` : ''}]`); } return 0; }
        case 'edit': { const t = args.slice(2).join(' '); CA.editAdaptation(p, need(a, 'adapt edit <asset> <text...> [--style id]'), style, need(t, 'adapt edit <asset> <text...>')); console.log('adaptation saved as a new user version (never overwritten by regeneration)'); return 0; }
        case 'approve': CA.approveAdaptation(p, need(a, 'adapt approve <asset>'), style); console.log('approved'); return 0;
        case 'lock': {
          const id = need(a, 'adapt lock <asset> <field>=<value> ... | adapt lock <asset> --all | --unlock <field>...');
          const rest = args.slice(2).concat(a === undefined ? [] : []);
          const fields = {};
          const unlock = f.unlock === true;
          for (const t of rest) { const i = t.indexOf('='); if (i > 0) fields[t.slice(0, i)] = { value: t.slice(i + 1), locked: !unlock }; else fields[t] = { locked: !unlock }; }
          if (!Object.keys(fields).length) { const c = CA.getCanon(p, id); if (f.json) json(c); else table(Object.entries(c.fields).map(([k, v]) => ({ field: k, locked: v.locked ? 'LOCKED' : '', value: v.value })), ['field', 'locked', 'value']); return 0; }
          const c = CA.setCanon(p, id, { fields });
          console.log(`canon of ${id}: locked = ${c.locked.map((l) => l.key).join(', ') || '(none)'}`); return 0;
        }
        case 'refs': { const l = CA.listReferences(p, need(a, 'adapt refs <asset>')); table(l.map((r) => ({ id: r.id, primary: r.is_primary ? 'yes' : '', role: r.role, path: r.path })), ['id', 'primary', 'role', 'path']); return 0; }
        case 'ref': { const id = need(a, 'adapt ref <asset> --frame <frame_id> | --media <media_id> [--primary]'); const r = CA.addReference(p, id, { frame_id: f.frame, media_id: f.media, role: f.role ?? 'reference', primary: f.primary ? true : undefined }); console.log(`reference ${r.id} ${r.is_primary ? '(primary) ' : ''}${r.path}`); return 0; }
        default: throw new Error('usage: adapt generate [--style id] [--assets a,b] [--types t] [--llm] [--force] [--dry-run] | show <asset> | edit <asset> <text...> | lock <asset> [field=value...] [--unlock] | approve <asset> | refs <asset> | ref <asset> --frame f|--media m [--primary]');
      }
    }
    case 'prompts': {
      switch (sub) {
        case 'generate': {
          const kinds = csv(f.kinds);
          for (const k of kinds ?? []) if (!KIND_NAMES.includes(k)) throw new Error(`unknown kind "${k}" (kinds: ${KIND_NAMES.join(', ')})`);
          const extra = { styleId: f.style, profileId: f.profile, shots: f.shots, range: f.range, sceneId: f.scene, kinds, assets: f['no-assets'] ? false : undefined };
          if (f['dry-run']) { const t = PR.targetsFor(p, { shots: f.shots, range: f.range, sceneId: f.scene, kinds: kinds ?? p.config('production').kinds, assets: !f['no-assets'] }); console.log(`would generate prompts for ${t.filter((x) => x.type === 'shot').length} shot(s) and ${t.filter((x) => x.type === 'asset').length} asset(s); deterministic, no provider, no cost`); return 0; }
          const o = await jobStage('prompts_generate', extra, 'prompts generate');
          if (o) { console.log(o.message); if (o.stale) console.log(`${o.stale} prompt(s) are stale (inputs changed): see prompts list --status stale`); if (f.verbose) for (const s of o.skipped_kinds) console.log(`  skipped ${s.target} ${s.kind}: ${s.reason}`); }
          return 0;
        }
        case 'list': { const r = PR.listPrompts(p, { kind: f.kind, status: f.status, target: f.target, target_type: f['target-type'], needs_review: f['needs-review'] ? 'true' : undefined, limit: f.limit }); if (f.json) { json(r); return 0; } table(r.prompts.map((x) => ({ id: x.id, target: x.target_id, kind: x.kind, v: x.version, status: x.status, author: x.author, chars: x.chars, review: x.pending_review ? 'yes' : '' })), ['id', 'target', 'kind', 'v', 'status', 'author', 'chars', 'review']); console.log(`${r.total} prompt(s)`); return 0; }
        case 'show': { const v = PR.getPrompt(p, need(a, 'prompts show <id> [--version n]'), { version: f.version, versions: true, refs: f.refs }); if (f.json) { json(v); return 0; } console.log(`${v.id} v${v.version} ${v.target_type} ${v.target_id} ${v.kind} [${v.status}, ${v.author}] profile ${v.profile_id} style ${v.style_id} v${v.style_version}\n\n${v.text}`); if (v.negative_text) console.log(`\nNEGATIVE: ${v.negative_text}`); for (const w of v.meta.warnings ?? []) console.log(`warning: ${w}`); if (v.meta.production?.aspect) console.log(`aspect: ${v.meta.production.aspect.chosen}; duration: ${v.meta.production.duration?.action ?? ''}`); return 0; }
        case 'edit': { const id = need(a, 'prompts edit <id> <text...> | --file path'); const text = f.file ? readFileSync(resolve(f.file), 'utf8') : args.slice(2).join(' '); const v = PR.editPrompt(p, id, { text: need(text, 'prompts edit <id> <text...>'), negative_text: f.negative }); console.log(`saved ${v.id} v${v.version} (your edit is kept when prompts are regenerated)`); return 0; }
        case 'approve': { const v = PR.approvePrompt(p, need(a, 'prompts approve <id>')); console.log(`${v.id} v${v.version} approved`); return 0; }
        case 'history': { const h = PR.promptHistory(p, need(a, 'prompts history <id>')); table(h.versions.map((x) => ({ v: x.version, author: x.author, status: x.status, active: x.active ? 'yes' : '', review: x.needs_review ? 'yes' : '', chars: x.chars, polished: x.meta.polish ? 'yes' : '', created: x.created_at })), ['v', 'author', 'status', 'active', 'review', 'chars', 'polished', 'created']); return 0; }
        case 'diff': { const d = PR.diffPrompt(p, need(a, 'prompts diff <id> <from> [to]'), need(b, 'prompts diff <id> <from> [to]'), args[3]); if (f.json) { json(d); return 0; } console.log(d.diff.map((o) => (o.op === 'equal' ? o.text : o.op === 'insert' ? `[+${o.text}+]` : `[-${o.text}-]`)).join('')); console.log(`\n+${d.summary.inserted_words} -${d.summary.deleted_words} words`); return 0; }
        case 'restore': { const v = PR.restorePrompt(p, need(a, 'prompts restore <id> <version>'), need(b, 'prompts restore <id> <version>')); console.log(`${v.id} v${v.version} (restored)`); return 0; }
        case 'check-stale': { const r = PR.checkStale(p, { persist: true }); console.log(`${r.filter((x) => x.stale).length} of ${r.length} active prompt(s) are stale`); for (const x of r.filter((y) => y.stale).slice(0, 30)) console.log(`  ${x.id} ${x.target_id} ${x.kind}: ${x.reasons.join('; ')}`); return 0; }
        case 'polish': {
          const o = { ids: csv(f.ids), kinds: csv(f.kinds), status: f.status, max_prompts: f.max ? num(f.max, 'max') : 50 };
          const e = estimatePolish(p, o);
          if (f['dry-run']) { if (f.json) json({ estimate: e, stage_estimate: estimateStages(p, ['prompts_polish'], { production: o }) }); else console.log(`${e.prompts} prompt(s), ${e.calls} call(s) (${e.batch_size} per call)${e.configured ? ` via ${e.provider}:${e.model}, ~${e.input_tokens} in / ~${e.output_tokens} out tokens, ${e.billing_mode}` : '; no text_generation provider configured: nothing would be done'}`); return 0; }
          if (!e.configured) { console.log('polish: no text_generation provider configured (providers add ... ; providers use text_generation <provider>). Polishing is optional: the deterministic prompts are unchanged and complete.'); return 0; }
          const r = await jobStage('prompts_polish', { ...o, allow_unpriced: f['allow-unpriced'] === true }, 'prompts polish');
          if (r) { console.log(`${r.polished} of ${r.candidates} prompt(s) polished in ${r.calls} call(s); ${r.rejected.length} rejected by the validator${r.partial ? `; PARTIAL: ${r.message}` : ''}${r.errors ? `; ${r.errors} call(s) failed: ${String(r.error).slice(0, 160)}` : ''}`); for (const x of r.rejected) console.log(`  rejected ${x.id}: ${x.problems.join('; ')}`); }
          return 0;
        }
        case 'export': { const r = await exportProject(p, 'prompts', { options: { shots: f.shots, range: f.range, sceneId: f.scene, kinds: csv(f.kinds), status: f.status, withRefs: f['with-refs'] === true, name: f.name, targets: csv(f.targets) } }); console.log(`exported ${r.count} prompt(s): ${r.path}\n  ${r.files.join(', ')}`); return 0; }
        default: throw new Error('usage: prompts generate [--style id --profile id --shots a-b --range a-b --scene id --kinds a,b --no-assets --dry-run] | list [--kind --status --target --needs-review] | show <id> | edit <id> <text...> | approve <id> | history <id> | diff <id> <from> [to] | restore <id> <version> | check-stale | polish [--dry-run --max n] | export [--with-refs --kinds --status --name]');
      }
    }
    case 'continuity': {
      if (sub !== 'report') throw new Error('usage: continuity report [--scene id | --range a-b | --shots a-b] [--json]');
      const r = continuityReport(p, sel());
      if (f.json) { json(r); return 0; }
      console.log(`${r.summary.shots} shot(s), ${r.summary.compared} compared; ${r.summary.warnings} warning(s), ${r.summary.info} note(s)`);
      for (const x of r.findings) console.log(`${x.severity === 'warning' ? 'WARN' : 'info'} ${x.shot_id} (after ${x.prev_shot_id}) [${x.kind}, ${x.basis}]: ${x.message}`);
      return 0;
    }
    case 'storyboard': {
      const format = f.format ?? sub ?? 'pdf';
      const r = buildStoryboard(p, { format, ...sel(), shotIds: undefined, panels_per_page: f['per-page'] ? num(f['per-page'], 'per-page') : undefined, aspect: f.aspect, page: f.page, orientation: f.orientation, include_prompts: f.prompts ? true : undefined, include_dialogue: f['no-dialogue'] ? false : undefined, prompt_kind: f['prompt-kind'], title: f.title, name: f.name });
      console.log(`storyboard ${format}: ${r.panels} panel(s), ${r.pages} page(s) -> ${r.path}\n  ${r.files.join(', ')}`); return 0;
    }
    case 'media': {
      switch (sub) {
        case 'import': {
          const file = resolve(need(a, 'media import <file> [--shot id | --asset id] [--kind k] [--generator g --model m --seed s] [--prompt id] [--notes t] [--rating 1-5] [--status s]'));
          const r = await MD.importMedia(p, { path: file, shot_id: f.shot, asset_id: f.asset, kind: f.kind, role: f.role, generator: f.generator, model: f.model === undefined ? undefined : [f.model].flat().at(-1), seed: f.seed, prompt_id: f.prompt, notes: f.notes, rating: f.rating ? num(f.rating, 'rating') : undefined, status: f.status, primary: f.primary ? true : undefined }, { signal });
          console.log(`${r.duplicate ? 'already imported' : 'imported'} ${r.media.id} (${r.media.media_type}${r.media.duration ? `, ${r.media.duration.toFixed(2)} s` : ''}, ${r.media.width}x${r.media.height})${r.take ? `; take ${r.take.id} (#${r.take.take_no} of ${r.take.shot_id}, ${r.take.status})` : ''}${r.reference ? `; reference ${r.reference.id}` : ''}`); return 0;
        }
        case 'list': { const l = f.shot ? MD.shotTakes(p, f.shot).takes : MD.listTakes(p, {}); if (f.json) { json(l); return 0; } table(l.map((t) => ({ take: t.id, shot: t.shot_id, no: t.take_no, kind: t.kind, status: t.status, chosen: t.chosen ? 'CHOSEN' : '', rating: t.rating ?? '', media: t.media?.id ?? '(none)' })), ['take', 'shot', 'no', 'kind', 'status', 'chosen', 'rating', 'media']); return 0; }
        case 'attach': { const t = MD.attachMedia(p, need(a, 'media attach <take> <media>'), need(b, 'media attach <take> <media>')); console.log(`${t.id} <- ${t.media.id} (${t.status})`); return 0; }
        case 'choose': { const t = MD.chooseTake(p, need(a, 'media choose <take>')); console.log(`${t.id} is the chosen ${t.kind} take of ${t.shot_id}`); return 0; }
        case 'reject': { const t = MD.rejectTake(p, need(a, 'media reject <take> [note...]'), { note: args.slice(2).join(' ') || undefined }); console.log(`${t.id} rejected`); return 0; }
        case 'note': { const t = MD.updateTake(p, need(a, 'media note <take> [--rating n] [--notes t] [--continuity t] [text...]'), { rating: f.rating !== undefined ? (f.rating === 'none' ? null : num(f.rating, 'rating')) : undefined, notes: f.notes ?? (args.slice(2).join(' ') || undefined), continuity_notes: f.continuity }); console.log(`${t.id}: rating ${t.rating ?? '-'}; notes ${t.notes ?? '-'}`); return 0; }
        default: throw new Error('usage: media import <file> [...] | list [--shot id] | attach <take> <media> | choose <take> | reject <take> [note] | note <take> [--rating n --notes t --continuity t]');
      }
    }
    case 'compare': {
      if (sub !== 'render') throw new Error('usage: compare render --shot <id> [--takes a,b] [--height 360] [--fit none|trim] [--audio original|take|none]');
      const o = await jobStage('comparison_render', { shot_id: need(f.shot, 'compare render --shot <shot_id>'), take_ids: csv(f.takes), height: f.height ? num(f.height, 'height') : undefined, fit: f.fit, audio: f.audio, force: f.force === true }, 'compare render');
      if (o) console.log(`comparison ${o.cached ? '(cached) ' : ''}${o.width}x${o.height}, ${o.duration}s${o.labels === false ? ' (no labels)' : ''} -> ${o.path}`); return 0;
    }
    case 'assemble': {
      if (sub !== 'preview') throw new Error('usage: assemble preview [--shots a-b | --range a-b | --scene id] [--fit hold|trim|natural] [--audio none|takes|original] [--missing skip|original|placeholder] [--name n]');
      const o = await jobStage('assembly_preview', { shots: f.shots, range: f.range, scene_id: f.scene, fit: f.fit, audio: f.audio, missing: f.missing, height: f.height ? num(f.height, 'height') : undefined, name: f.name, force: f.force === true }, 'assemble preview');
      if (o) { console.log(`assembly ${o.cached ? '(cached) ' : ''}${o.used}/${o.shots} shot(s), ${o.duration}s, ${o.width}x${o.height} -> ${o.path}`); for (const t of o.timeline) console.log(`  ${t.start.toFixed(2).padStart(7)}s ${t.shot_id} ${t.use}${t.take_id ? ` (${t.take_id})` : ''}: ${t.note ?? ''}`); } return 0;
    }
    case 'profiles': {
      switch (sub) {
        case 'list': case undefined: { const l = PF.listProfiles(p); if (f.json) { json(l); return 0; } table(l.map((x) => ({ id: x.id, media: x.media, max_chars: x.max_prompt_chars, negative: x.supports_negative_prompt ? 'yes' : 'no', refs: x.reference_image_slots.max, kind: x.builtin ? 'built-in' : 'custom' })), ['id', 'media', 'max_chars', 'negative', 'refs', 'kind']); return 0; }
        case 'show': json(PF.getProfile(p, need(a, 'profiles show <id>'))); return 0;
        case 'add': {
          const id = need(a, 'profiles add <id> [--from profile | --file profile.json] [--max-chars n] [--media image|video] [--negative true|false] [--aspects 16:9,4:3] [--durations min-max|a,b,c] [--ref-slots n] [--name n]');
          let base = f.file ? JSON.parse(readFileSync(resolve(f.file), 'utf8')) : f.from ? (({ builtin, ...r }) => r)(PF.getProfile(p, f.from)) : { max_prompt_chars: 1000, media: 'video' };
          base = { ...base, id };
          if (f.name) base.name = f.name;
          if (f['max-chars']) base.max_prompt_chars = num(f['max-chars'], 'max-chars');
          if (f.media) base.media = f.media;
          if (f.negative !== undefined) base.supports_negative_prompt = f.negative === 'true';
          if (f.aspects) base.aspect_ratios = csv(f.aspects);
          if (f.durations) { const d = String(f.durations); base.durations = /^\d+(\.\d+)?-\d+(\.\d+)?$/.test(d) ? { allowed: null, min: Number(d.split('-')[0]), max: Number(d.split('-')[1]) } : { allowed: csv(d).map(Number), min: null, max: null }; }
          if (f['ref-slots']) base.reference_image_slots = { ...(base.reference_image_slots ?? { roles: [] }), max: num(f['ref-slots'], 'ref-slots') };
          const r = PF.saveProfile(p, base, { create: f.update !== true, id });
          console.log(`profile ${r.id} saved (max ${r.max_prompt_chars} chars)`); return 0;
        }
        case 'remove': console.log(JSON.stringify(PF.removeProfile(p, need(a, 'profiles remove <id>')))); return 0;
        default: throw new Error('usage: profiles list|show <id>|add <id> [...]|remove <id>');
      }
    }
  }
  return null;
}
