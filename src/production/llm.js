// Optional LLM steps of the production layer: batched asset adaptation and prompt polishing.
// Both are OPTIONAL: without a text_generation provider they report "not configured" and the deterministic output stands.
// Every model answer is validated; an answer that drops a locked attribute / required name, is empty or too long is rejected (never stored).
import { optionalClient } from '../providers/gateway.js';
import { isCapError, isRateLimited, stopKind } from '../providers/errors.js';
import { registerPrompt } from '../prompts/index.js';
import * as ADB from '../prompts/adapt_batch.js';
import * as PLB from '../prompts/polish_batch.js';
import { textTokens } from '../semantic/estimate-util.js';
import { isAbort } from '../util/errors.js';
import { j, unj } from '../db/db.js';
import { normLabel } from '../semantic/catalog.js';
import { resolveStyle, activeStyleId } from './styles.js';
import { adaptableAssets, sourceDescription, getCanon, storeAdaptation, activeAdaptationRow } from './canon.js';
import { activePrompt, makeCtx, promptRows, getPrompt } from './prompts.js';
import { getProfile } from './profiles.js';

const norm = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').trim();
/** validator shared by adapt and polish: returns [] when ok, else the list of problems */
export function validateText(text, { literals = [], names = [], limit = null } = {}) {
  const problems = [];
  if (typeof text !== 'string' || !text.trim()) return ['empty text'];
  const t = norm(text);
  for (const l of literals) if (!t.includes(norm(l))) problems.push(`locked attribute missing: "${l}"`);
  for (const n of names) if (!t.includes(norm(n)) && !normLabel(text).includes(normLabel(n))) problems.push(`name missing: "${n}"`);
  if (limit != null && text.length > limit) problems.push(`too long: ${text.length} > ${limit}`);
  return problems;
}
const batchOf = (client, cfg) => Math.max(1, Math.min(cfg.batch_size ?? 6, client.batchSize > 1 ? client.batchSize : (cfg.batch_size ?? 6)));

// ---------------------------------------------------------------- adaptations
export function adaptItems(project, styleId, { ids, types, force = false } = {}) {
  const style = resolveStyle(project, styleId ?? activeStyleId(project));
  const ctx = makeCtx(project);
  const items = [];
  for (const a of adaptableAssets(project, { ids, types })) {
    const cur = activeAdaptationRow(project, a.id, style.id);
    if (cur && !force && (cur.author === 'machine' || cur.author === 'user' || cur.approved)) continue;
    const locked = getCanon(project, a.id).locked.map((l) => ({ label: l.label, value: l.value }));
    items.push({ id: a.id, name: a.name, type: a.type, source: sourceDescription(ctx, a).text.slice(0, 1200), locked });
  }
  return { style, items };
}
export function estimateAdapt(project, opts = {}) {
  const cfg = project.config('production').adapt;
  const client = optionalClient(project, 'text_generation');
  const { items } = adaptItems(project, opts.styleId, opts);
  const bs = client ? batchOf(client, cfg) : cfg.batch_size;
  const calls = client ? Math.ceil(items.length / bs) : 0;
  const inTok = items.reduce((a, x) => a + textTokens(x.source) + 60, 0) + calls * (textTokens(ADB.system) + 120);
  return { items: items.length, calls, input_tokens: inTok, output_tokens: items.length * 110, configured: !!client, provider: client?.record.id ?? null, model: client?.model ?? null, batch_size: bs };
}
export async function generateAdaptations(project, { styleId, ids, types, force = false, signal, runId = null, allowUnpriced = false, progress = () => {} } = {}) {
  const cfg = project.config('production').adapt;
  const { style, items } = adaptItems(project, styleId, { ids, types, force });
  const out = { style_id: style.id, style_version: style.version, candidates: items.length, llm: 0, validated: 0, rejected: [], template: 0, calls: 0, partial: false, configured: true };
  // deterministic floor first: every asset gets at least a template adaptation
  const { generateTemplateAdaptations } = await import('./canon.js');
  const t = generateTemplateAdaptations(project, style.id, { ids, types, force: false });
  out.template = t.stored;
  const client = optionalClient(project, 'text_generation', { stage: 'adaptations_generate', signal, runId, allowUnpriced });
  if (!client) { out.configured = false; out.message = 'no text_generation provider configured: deterministic template adaptations were stored instead'; return out; }
  const pid = registerPrompt(project, ADB);
  const bs = batchOf(client, cfg);
  const ctx = makeCtx(project);
  for (let i = 0; i < items.length; i += bs) {
    signal?.throwIfAborted?.();
    const batch = items.slice(i, i + bs);
    progress(i / Math.max(1, items.length), `adapting ${batch.length} asset(s)`);
    const prompt = ADB.buildPrompt({ style, items: batch });
    try {
      const r = await client.call('generateText', { system: ADB.system, prompt, jsonSchema: ADB.jsonSchema, temperature: cfg.temperature, maxTokens: cfg.max_output_tokens }, { promptVersion: pid, unit: batch.map((b) => b.id).join('+').slice(0, 200), estimate: { inputTokens: textTokens(ADB.system) + textTokens(prompt), outputTokens: 130 * batch.length } });
      out.calls++;
      const got = new Map((Array.isArray(r.json?.results) ? r.json.results : []).filter((x) => x && typeof x.id === 'string').map((x) => [x.id, x.text]));
      for (const it of batch) {
        const text = got.get(it.id);
        const problems = validateText(text, { literals: it.locked.map((l) => l.value), names: [it.name] });
        if (problems.length) { out.rejected.push({ id: it.id, problems }); continue; }
        storeAdaptation(project, it.id, style.id, { text: text.trim(), author: 'machine', provider: client.record.id, model: client.model, usage: { input: r.usage?.inputTokens ?? null, output: r.usage?.outputTokens ?? null, unit: 'tokens' }, ctx });
        out.llm++; out.validated++;
      }
    } catch (e) {
      if (isAbort(e)) throw e;
      if (isCapError(e) || isRateLimited(e)) { out.partial = true; out.stopped = isRateLimited(e) ? 'rate_limited' : stopKind(e); out.message = `stopped: ${e.message}; deterministic adaptations kept`; break; }
      out.errors = (out.errors ?? 0) + 1; out.error = e.message;
    }
  }
  return out;
}

// ---------------------------------------------------------------- polish
export function polishCandidates(project, { ids, kinds, status } = {}) {
  let rows = project.db.all('SELECT * FROM prompts WHERE active=1 ORDER BY target_type DESC,target_id,kind');
  if (ids?.length) { const s = new Set(ids); rows = rows.filter((r) => s.has(r.id)); }
  if (kinds?.length) rows = rows.filter((r) => kinds.includes(r.kind));
  if (status) rows = rows.filter((r) => r.status === status);
  return rows.filter((r) => !unj(r.meta)?.polish && r.status !== 'stale' && r.author === 'machine');
}
export function estimatePolish(project, opts = {}) {
  const cfg = project.config('production').polish;
  const client = optionalClient(project, 'text_generation');
  const cands = polishCandidates(project, opts).slice(0, opts.max_prompts ?? 100000);
  const bs = client ? batchOf(client, cfg) : cfg.batch_size;
  const calls = client ? Math.ceil(cands.length / bs) : 0;
  const inTok = cands.reduce((a, r) => a + textTokens(r.text) + 70, 0) + calls * (textTokens(PLB.system) + 80);
  const outTok = cands.reduce((a, r) => a + textTokens(r.text) + 10, 0);
  return { prompts: cands.length, calls, input_tokens: inTok, output_tokens: outTok, configured: !!client, provider: client?.record.id ?? null, model: client?.model ?? null, batch_size: bs, billing_mode: client?.subscription ? 'subscription' : 'metered' };
}
export async function polishPrompts(project, { ids, kinds, status, max_prompts = 50, signal, runId = null, allowUnpriced = false, progress = () => {} } = {}) {
  const cfg = project.config('production').polish;
  const out = { candidates: 0, polished: 0, rejected: [], calls: 0, configured: true, partial: false, stored: [] };
  const client = optionalClient(project, 'text_generation', { stage: 'prompts_polish', signal, runId, allowUnpriced });
  if (!client) { out.configured = false; out.message = 'no text_generation provider configured (Settings -> Providers). Prompts are unchanged; the deterministic prompts are complete and usable as they are.'; return out; }
  const cands = polishCandidates(project, { ids, kinds, status }).slice(0, max_prompts);
  out.candidates = cands.length;
  const pid = registerPrompt(project, PLB);
  const bs = batchOf(client, cfg);
  for (let i = 0; i < cands.length; i += bs) {
    signal?.throwIfAborted?.();
    const batch = cands.slice(i, i + bs).map((r) => {
      const meta = unj(r.meta, {});
      let limit = 1500; try { limit = getProfile(project, r.profile_id).max_prompt_chars; } catch { /* profile removed */ }
      return { row: r, id: r.id, kind: r.kind, limit, text: r.text, literals: meta.required_literals ?? [], names: meta.required_names ?? [] };
    });
    progress(i / Math.max(1, cands.length), `polishing ${batch.length} prompt(s)`);
    const prompt = PLB.buildPrompt({ items: batch });
    try {
      const r = await client.call('generateText', { system: PLB.system, prompt, jsonSchema: PLB.jsonSchema, temperature: cfg.temperature, maxTokens: cfg.max_output_tokens }, { promptVersion: pid, unit: batch.map((b) => b.id).join('+').slice(0, 200), estimate: { inputTokens: textTokens(PLB.system) + textTokens(prompt), outputTokens: batch.reduce((a, b) => a + textTokens(b.text), 0) } });
      out.calls++;
      const got = new Map((Array.isArray(r.json?.results) ? r.json.results : []).filter((x) => x && typeof x.id === 'string').map((x) => [x.id, x.text]));
      for (const b of batch) {
        const text = got.get(b.id);
        const problems = validateText(text, { literals: b.literals, names: b.names, limit: b.limit });
        if (problems.length) { out.rejected.push({ id: b.id, problems }); continue; }
        out.stored.push(storePolished(project, b.row, text.trim(), { provider: client.record.id, model: client.model, usage: { input: r.usage?.inputTokens ?? null, output: r.usage?.outputTokens ?? null, unit: 'tokens' } }));
        out.polished++;
      }
    } catch (e) {
      if (isAbort(e)) throw e;
      if (isCapError(e) || isRateLimited(e)) { out.partial = true; out.stopped = isRateLimited(e) ? 'rate_limited' : stopKind(e); out.message = `stopped: ${e.message}; deterministic prompts kept`; break; }
      out.errors = (out.errors ?? 0) + 1; out.error = e.message;
    }
  }
  if (out.polished) project.emit('prompts.updated', { op: 'polish', count: out.polished });
  return out;
}
/** store a polished text as a new MACHINE version (never overwrites a user/approved version: it is stored beside it, needs_review) */
function storePolished(project, row, text, polish) {
  const rows = promptRows(project, row.id);
  const active = rows.find((r) => r.active);
  const sticky = active.author === 'user' || active.status === 'approved';
  const v = rows[rows.length - 1].version + 1;
  const meta = { ...unj(active.meta, {}), polish: { ...polish, from_version: active.version, at: new Date().toISOString() }, stale: undefined };
  project.db.tx(() => {
    if (!sticky) project.db.run('UPDATE prompts SET active=0 WHERE id=? AND active=1', row.id);
    project.db.run(`INSERT INTO prompts(id,version,target_type,target_id,kind,profile_id,style_id,style_version,components_hash,text,negative_text,status,author,parent_version,active,needs_review,meta,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.id, v, row.target_type, row.target_id, row.kind, row.profile_id, row.style_id, row.style_version, active.components_hash, text, active.negative_text, 'draft', 'machine', active.version, sticky ? 0 : 1, sticky ? 1 : 0, j(meta), new Date().toISOString());
  });
  return { id: row.id, version: v, active: !sticky };
}
export { getPrompt, activePrompt };
