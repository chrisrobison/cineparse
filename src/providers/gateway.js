// Per-project provider gateway: resolves the selected provider/model for a capability, enforces spending caps, records every
// call (provider_calls + gzip raw response in cache/) and feeds the global spend ledger.
import { gzipSync, gunzipSync } from 'node:zlib';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { adapterFor } from './index.js';
import { getProviderRecord, ledgerAppend } from './store.js';
import { ProviderNotConfigured } from './errors.js';
import { computeCost, priceFor, checkBudget, checkUsageCaps, spendSummary } from './spend.js';
import { isCliRecord } from './cli-config.js';
import { hashObject } from '../util/stable.js';
import { isAbort } from '../util/errors.js';
import { SELECTABLE } from './capabilities.js';

const now = () => new Date().toISOString();
export const RAW_CAP = 512 * 1024;   // uncompressed bytes of a stored raw response; larger ones are truncated (flagged) before gzip

/** model for (record, selection, capability). CLI providers need no model: 'default' lets the CLI choose. */
export function modelFor(rec, sel, capability) {
  const m = sel?.model ?? rec?.models?.[capability] ?? (isCliRecord(rec) ? rec.model ?? 'default' : null);
  return m ?? null;
}
export const selectionFor = (project, capability) => project.config('ai').selection?.[capability] ?? null;

/** Describe how each selectable capability resolves for a project (no throwing). */
export function resolveAll(project) {
  return SELECTABLE.map((capability) => {
    const sel = selectionFor(project, capability);
    if (!sel) return { capability, selected: null, configured: false, reason: 'no provider selected' };
    const rec = getProviderRecord(sel.provider);
    if (!rec) return { capability, selected: sel, configured: false, reason: `provider "${sel.provider}" not found in the user providers file` };
    if (!rec.capabilities.includes(capability)) return { capability, selected: sel, configured: false, reason: `provider "${sel.provider}" does not declare ${capability}` };
    const model = modelFor(rec, sel, capability);
    if (!model) return { capability, selected: sel, configured: false, reason: 'no model selected' };
    const sub = isCliRecord(rec);
    return { capability, selected: { provider: sel.provider, model }, configured: true, reason: null, price_known: sub ? null : !!priceFor(rec, model), billing_mode: sub ? 'subscription' : 'metered' };
  });
}

export function optionalClient(project, capability, opts = {}) {
  const sel = selectionFor(project, capability);
  if (!sel) return null;
  const rec = getProviderRecord(sel.provider);
  const model = rec ? modelFor(rec, sel, capability) : null;
  if (!rec || !rec.capabilities.includes(capability) || !model) return null;
  return new AiClient(project, rec, adapterFor(rec), capability, model, opts);
}
export function requireClient(project, capability, opts = {}) {
  const sel = selectionFor(project, capability);
  if (!sel) throw new ProviderNotConfigured(capability, 'no provider selected for this project');
  const rec = getProviderRecord(sel.provider);
  if (!rec) throw new ProviderNotConfigured(capability, `provider "${sel.provider}" does not exist in the user providers file`);
  if (!rec.capabilities.includes(capability)) throw new ProviderNotConfigured(capability, `provider "${sel.provider}" does not declare this capability`);
  const model = modelFor(rec, sel, capability);
  if (!model) throw new ProviderNotConfigured(capability, `no model selected for provider "${sel.provider}"`);
  return new AiClient(project, rec, adapterFor(rec), capability, model, opts);
}
/** model id used in stage input hashes ("provider:model"), or null when unresolved */
export function modelIdFor(project, capability) {
  const r = resolveAll(project).find((x) => x.capability === capability);
  return r?.configured ? `${r.selected.provider}:${r.selected.model}` : null;
}

/**
 * Extra cache-key parts for the image_analysis provider: undefined for HTTP providers (their keys stay unchanged), and for CLI
 * providers the provider kind plus the image edge (a different downscale means different model input).
 */
export function cacheExtFor(project, capability = 'image_analysis') {
  const sel = selectionFor(project, capability);
  const rec = sel ? getProviderRecord(sel.provider) : null;
  return isCliRecord(rec) ? { kind: rec.type, edge: rec.max_image_edge ?? null } : undefined;
}

function summarizeParams(params) {
  const o = { ...params };
  delete o.signal;
  if (o.images) o.images = o.images.map((im) => ({ mime: im.mime ?? null, bytes: im.buffer ? im.buffer.length : null, note: im.note ?? null }));
  if (o.file) o.file = { name: o.file.name ?? null, bytes: o.file.buffer ? o.file.buffer.length : null, path: o.file.path ? '(file)' : null };
  if (o.jsonSchema) o.jsonSchema = { name: o.jsonSchema.name ?? null };
  for (const k of ['prompt', 'system']) if (typeof o[k] === 'string' && o[k].length > 20000) o[k] = o[k].slice(0, 20000) + '...[truncated]';
  return o;
}
function storeRaw(project, id, payload) {
  let text = JSON.stringify(payload);
  let truncated = false;
  if (text.length > RAW_CAP) { truncated = true; text = JSON.stringify({ truncated: true, original_bytes: text.length, head: text.slice(0, RAW_CAP) }); }
  const gz = gzipSync(text);
  const dir = project.ensureDir('cache', 'provider_calls');
  writeFileSync(`${dir}/${id}.json.gz`, gz);
  return { path: `cache/provider_calls/${id}.json.gz`, bytes: gz.length, truncated };
}
export function readRaw(project, callId) {
  const r = project.db.get('SELECT response_path FROM provider_calls WHERE id=?', callId);
  if (!r?.response_path || !existsSync(project.path(r.response_path))) return null;
  return JSON.parse(gunzipSync(readFileSync(project.path(r.response_path))).toString('utf8'));
}

const lastEmit = new WeakMap();

export class AiClient {
  constructor(project, record, adapter, capability, model, { stage = null, signal, allowUnpriced = false, runId = null } = {}) {
    Object.assign(this, { project, record, adapter, capability, model, stage, signal, allowUnpriced, runId });
    this.subscription = adapter.billing === 'subscription';
    this.price = this.subscription ? null : priceFor(record, model);
  }
  /** shots per call: CLI providers batch (each call carries a large fixed overhead); HTTP providers stay at one */
  get batchSize() { return this.subscription ? (this.adapter.batchSize ?? 1) : 1; }
  get overheadTokens() { return this.subscription ? (this.adapter.overheadTokens ?? 0) : 0; }
  get id() { return `${this.record.id}:${this.model}`; }

  /** estimated USD for q (see computeCost); null when unknown */
  estimate(q) { return computeCost(this.price, q).cost; }

  /**
   * method: adapter method name. meta: { promptVersion, unit, estimate:{inputTokens,outputTokens,images,audioSeconds}, images, audioSeconds }
   * Throws SpendCapError before the request when a cap would be exceeded.
   */
  async call(method, params, meta = {}) {
    const { project } = this;
    if (this.subscription) {
      // subscription-backed CLIs have no per-token price: USD caps do not apply, call/token caps do
      const e = meta.estimate ?? {};
      checkUsageCaps(project, { calls: 1, tokens: (e.inputTokens ?? 0) + (e.outputTokens ?? 0) + this.overheadTokens }, { stage: this.stage });
    } else checkBudget(project, this.estimate(meta.estimate ?? {}), { stage: this.stage, allowUnpriced: this.allowUnpriced });
    const t0 = Date.now();
    let res = null, err = null;
    try {
      res = await this.adapter[method]({ model: this.model, signal: this.signal, ...(this.subscription ? { scratchRoot: project.path('cache', 'cli_scratch') } : {}), ...params });
    } catch (e) { err = e; }
    const latency = Date.now() - t0;
    const usage = res?.usage ?? null;
    const { cost, basis } = res && !this.subscription ? computeCost(this.price, { inputTokens: usage?.input_tokens ?? null, outputTokens: usage?.output_tokens ?? null, images: meta.images, audioSeconds: meta.audioSeconds }) : { cost: null, basis: null };
    const status = err ? (isAbort(err) ? 'cancelled' : 'error') : 'ok';
    const message = err ? this.adapter.redact(err.message) : null;
    const id = Number(project.db.run(`INSERT INTO provider_calls(provider, model_id, stage_run_id, prompt_version_id, request_hash, status, tokens_in, tokens_out, cost, latency_ms, error, created_at,
        capability, stage, unit_id, images, audio_seconds, cost_basis, attempts, billing_mode) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    this.record.id, this.model, this.runId, meta.promptVersion ?? null, hashObject(summarizeParams(params)).slice(0, 32), status, usage?.input_tokens ?? null, usage?.output_tokens ?? null, cost, latency, message, now(),
    this.capability, this.stage, meta.unit ?? null, meta.images ?? null, meta.audioSeconds ?? null, basis, res?.attempts ?? err?.attempts ?? null, this.subscription ? 'subscription' : null).lastInsertRowid);
    try {
      const raw = storeRaw(project, id, { request: summarizeParams(params), response: res?.raw ?? null, error: message, text: res?.text ?? undefined });
      project.db.run('UPDATE provider_calls SET response_path=?, response_bytes=? WHERE id=?', raw.path, raw.bytes, id);
    } catch { /* raw responses are a convenience; never fail a call over them */ }
    ledgerAppend({ ts: now(), project: project.slug, call_id: id, provider: this.record.id, model: this.model, capability: this.capability, cost, tokens_in: usage?.input_tokens ?? null, tokens_out: usage?.output_tokens ?? null, ...(this.subscription ? { billing_mode: 'subscription' } : {}) });
    const t = Date.now();
    if (t - (lastEmit.get(project) ?? 0) > 200 || err) {
      lastEmit.set(project, t);
      const s = spendSummary(project);
      project.emit('cost.updated', { call_id: id, stage: this.stage, capability: this.capability, provider: this.record.id, model: this.model, status, cost_usd: cost, tokens_in: usage?.input_tokens ?? null, tokens_out: usage?.output_tokens ?? null,
        billing_mode: this.subscription ? 'subscription' : 'metered', subscription_calls: s.subscription.project.calls, subscription_tokens: s.subscription.project.tokens_in + s.subscription.project.tokens_out,
        project_total_usd: s.project.total_usd, project_month_usd: s.project.month_usd, global_total_usd: s.global.total_usd, global_month_usd: s.global.month_usd });
    }
    if (err) throw err;
    return { ...res, call_id: id, cost_usd: cost, latency_ms: latency };
  }
}
