// Typed OpenArt operations on top of the tool-call shim (openart-shim.js). READ operations (account, plan, catalog, forms, quotes, creation status,
// projects, folders, uploads) and the two GENERATE operations are separate invocations with different tool allowlists.
// No credential is read here: the app only sees tool results. Personal data in results (the account e-mail, user ids) is dropped before anything is stored.
import { readFileSync, statSync } from 'node:fs';
import { runShim, parseToolText } from './openart-shim.js';
import { ProviderError } from './errors.js';
import { sha256 } from '../util/stable.js';

/** classify the text of a failed tool result / refusal. Patterns are heuristic: only the "Input validation error" and "rejected as invalid" shapes were seen for real. */
export function classifyOpenArtError(text) {
  const t = String(text ?? '');
  if (/input validation error|rejected as invalid|do not retry unchanged|not found in this workspace/i.test(t)) return { code: 'OPENART_INVALID_PARAMS', retriable: false, charged: false };
  if (/parallel|concurrent|at once|too many (running|generations|jobs)|no slot|slots? (left|available)/i.test(t)) return { code: 'OPENART_PARALLEL_LIMIT', retriable: true, charged: false, resumable: true };
  if (/insufficient|not enough credits|out of credits|credits? (exhausted|required|balance)|balance (is )?(too low|insufficient)|upgradeUrl|not affordable/i.test(t)) return { code: 'OPENART_INSUFFICIENT_CREDITS', retriable: false, charged: false, resumable: true };
  if (/spend cap|spending (limit|cap)/i.test(t)) return { code: 'OPENART_SPEND_CAP', retriable: false, charged: false, resumable: true };
  if (/rate.?limit|too many requests|\b429\b|slow down/i.test(t)) return { code: 'OPENART_RATE_LIMITED', retriable: true, charged: false, resumable: true };
  if (/content (policy|moderation)|safety|blocked by|not allowed|violat/i.test(t)) return { code: 'OPENART_CONTENT_REFUSED', retriable: false, charged: false };
  if (/unauthori[sz]ed|not (logged|signed) in|re-?authenticate|auth(entication)? required|needs.auth/i.test(t)) return { code: 'PROVIDER_AUTH', retriable: false, charged: false };
  return { code: 'OPENART_ERROR', retriable: false, charged: null };
}
const errOf = (text, extra = {}) => { const c = classifyOpenArtError(text); return Object.assign(new ProviderError(`OpenArt: ${String(text).replace(/\s+/g, ' ').slice(0, 400)}`, { code: c.code, status: c.code === 'OPENART_INSUFFICIENT_CREDITS' ? 402 : c.code === 'OPENART_PARALLEL_LIMIT' || c.code === 'OPENART_RATE_LIMITED' ? 429 : 502, retriable: c.retriable }), { classification: c, ...extra }); };

/** drop personal fields from an account result */
export const publicAccount = (d) => ({ plan: d?.plan ?? null, credits: typeof d?.credits === 'number' ? d.credits : null, workspace: d?.workspace ?? null });

const MIME_BY_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

export class OpenArtClient {
  /** opts: { command, model, timeoutMs, scratchRoot, signal, onCall(info) } */
  constructor(opts = {}) { this.o = opts; this.calls = 0; this.tokens = { input: 0, output: 0 }; }
  async #run(calls, mode = 'read') {
    const r = await runShim({ calls, mode, command: this.o.command ?? 'claude', model: this.o.model ?? 'haiku', timeoutMs: this.o.timeoutMs ?? 180000, signal: this.o.signal, scratchRoot: this.o.scratchRoot, env: this.o.env });
    this.calls++; this.tokens.input += r.usage.input_tokens; this.tokens.output += r.usage.output_tokens;
    this.o.onCall?.({ tools: calls.map((c) => c.tool), mode, usage: r.usage, duration_ms: r.duration_ms, turns: r.num_turns, denials: r.denials.length });
    return r;
  }
  /** one read call with a parsed JSON result; throws a classified ProviderError when the tool failed */
  async #one(tool, input) {
    const r = await this.#run([{ tool, input }]);
    const x = r.results[0];
    if (!x.called) throw new ProviderError(`the shim did not make the ${tool} call (${x.denied ? 'denied by policy' : 'no result'}); claude said: ${(r.stderr_tail ?? '').slice(-200)}`, { code: 'OPENART_SHIM_FAILED', retriable: true });
    if (x.is_error || x.data === undefined) throw errOf(x.text ?? 'no result');
    return x;
  }
  /** several read calls in ONE claude invocation; returns per-call { data, links, error } (errors are not thrown) */
  async many(calls) {
    const r = await this.#run(calls);
    return r.results.map((x) => (!x.called ? { error: errOf(`call not made${x.denied ? ' (denied)' : ''}`), data: undefined } : x.is_error || x.data === undefined ? { error: errOf(x.text ?? 'no result'), data: undefined, text: x.text } : { data: x.data, links: x.links, tool: x.tool, input: x.input }));
  }
  async account() { return publicAccount((await this.#one('openart_account_get', {})).data); }
  async plan() { const d = (await this.#one('openart_plan_show', {})).data; return { plan: d.plan ?? null, parallel: d.parallel ?? null }; }
  async catalog() {
    const d = (await this.#one('openart_model_list', {})).data;
    const models = (d.models ?? []).map((m) => ({ id: m.id, name: m.displayName ?? m.id, description: m.description ?? '', modes: Object.entries(m.modes ?? {}).flatMap(([media, list]) => list.map((x) => ({ mode: x.mode, media, description: x.description ?? '', credits: x.totalCredits ?? null, affordable: x.affordable ?? null }))) }));
    return { balance: d.balance ?? null, models };
  }
  async form(model, mode) { const d = (await this.#one('openart_model_form_get', { model, mode })).data; return { model: d.model ?? model, mode: d.mode ?? mode, media: d.media ?? null, jsonSchema: d.jsonSchema }; }
  async forms(pairs) {
    const res = await this.many(pairs.map(([model, mode]) => ({ tool: 'openart_model_form_get', input: { model, mode } })));
    return res.map((x, i) => (x.error ? { model: pairs[i][0], mode: pairs[i][1], error: x.error.message } : { model: x.data.model ?? pairs[i][0], mode: x.data.mode ?? pairs[i][1], media: x.data.media ?? null, jsonSchema: x.data.jsonSchema }));
  }
  /** price jobs: items [{ model, mode, params }] -> [{ credits, config, affordable, quantity } | { error }] (one claude call) */
  async quote(items) {
    const res = await this.many(items.map((it) => ({ tool: 'openart_model_cost', input: { model: it.model, mode: it.mode, params: it.params } })));
    return res.map((x) => {
      if (x.error) return { error: x.error.message, code: x.error.code };
      const row = x.data.items?.[0];
      return row ? { credits: row.totalCredits, unit_credits: row.unitCredits, quantity: row.quantity ?? 1, config: row.config ?? null, affordable: row.affordable ?? null, balance: x.data.balance ?? null } : { error: 'no price returned', code: 'OPENART_ERROR' };
    });
  }
  /** status of many creations in ONE claude call -> [{ history_id, status, resources:[{id,media,url,status,metadata}], prompt, aspect, resolution, input_images, poll_after, error? }] */
  async creations(historyIds) {
    const res = await this.many(historyIds.map((historyId) => ({ tool: 'openart_creation_get', input: { historyId } })));
    return res.map((x, i) => {
      if (x.error) return { history_id: historyIds[i], status: 'ERROR', error: x.error.message };
      const d = x.data;
      return { history_id: d.historyId ?? historyIds[i], status: String(d.status ?? 'UNKNOWN').toUpperCase(), poll_after: d.pollAfterSeconds ?? null, prompt: d.prompt ?? null, aspect: d.aspectRatio ?? null, resolution: d.resolution ?? null, capability: d.capabilityId ?? null,
        input_images: d.inputImages ?? [], error: d.error ?? d.errorMessage ?? d.failureReason ?? null,
        resources: (d.resources ?? []).map((r) => ({ id: r.id, media: r.mediaType, url: r.url || (x.links ?? []).find((l) => l.id === r.id)?.url || '', status: r.status, metadata: r.metadata ?? null })) };
    });
  }
  /** recent creations of a project with their recorded inputs (used to reconcile an ambiguous submit and to verify drift) */
  async find({ projectId, startDateAt, mediaType = 'all', model, limit = 30 } = {}) {
    const input = { limit, mediaType, ...(projectId ? { projectId } : {}), ...(startDateAt ? { startDateAt } : {}), ...(model ? { model } : {}) };
    const d = (await this.#one('openart_creation_find', input)).data;
    return (d.items ?? []).map((i) => ({ resource_id: i.id, history_id: i.historyId, media: i.mediaType, status: i.status, url: i.url, model: i.model, mode: i.mode, prompt: i.prompt, input: i.input ?? null, created_at: i.createdAt ?? null, metadata: i.metadata ?? null }));
  }
  async projects() { const d = (await this.#one('openart_project_list', {})).data; return (d.items ?? []).map((p) => ({ id: p.id, name: p.name, is_default: !!p.isDefault, can_generate: !!p.canGenerate })); }
  async folders(projectId) { const d = (await this.#one('openart_folder_list', projectId ? { projectId } : {})).data; return (d.items ?? d.folders ?? []).map((f) => ({ id: f.id, name: f.name, count: f.count ?? f.creationCount ?? null })); }

  /**
   * Upload a local image as a reference: sign (connector) -> PUT bytes (the app itself, plain fetch, no credentials) -> metadata_get (connector).
   * Returns the visualReference { type, id, url, label } that forms accept (params.startFrame / endFrame / visualReferences[]).
   */
  async uploadReference({ path, buffer, mime, filename, projectId, purpose = 'create-image', maxBytes = 20 * 1024 * 1024, fetchImpl = fetch }) {
    buffer ??= readFileSync(path);
    const ext = (/\.[A-Za-z0-9]+$/.exec(filename ?? path ?? '')?.[0] ?? '.png').toLowerCase();
    mime ??= MIME_BY_EXT[ext] ?? 'image/png';
    if (!/^image\/(png|jpeg|webp)$/.test(mime)) throw new ProviderError(`reference images must be png/jpeg/webp (got ${mime})`, { code: 'BAD_REQUEST', status: 400 });
    if (buffer.length > maxBytes) throw new ProviderError(`reference image is ${buffer.length} bytes, over the ${maxBytes} byte upload limit`, { code: 'BAD_REQUEST', status: 400 });
    const name = (filename ?? (path ? path.split('/').pop() : `ref${ext}`)).replace(/[^\w.-]+/g, '_');
    const s = (await this.#one('openart_upload_sign', { mediaType: 'image', size: buffer.length, contentType: mime, filename: name, purpose, ...(projectId ? { projectId } : {}) })).data;
    if (!s.signURL || !s.accessURL) throw errOf('upload_sign returned no signURL/accessURL');
    // signURL is a session secret of the storage service: used once here, never stored or logged
    const put = await fetchImpl(s.signURL, { method: 'PUT', headers: { 'Content-Type': mime, 'Content-Length': String(buffer.length) }, body: buffer, signal: this.o.signal });
    if (!put.ok) throw new ProviderError(`reference upload failed (HTTP ${put.status})`, { code: 'OPENART_UPLOAD_FAILED', retriable: put.status >= 500 });
    const m = (await this.#one('openart_upload_metadata_get', { mediaUrl: s.accessURL, mediaType: 'image', uploadId: s.uploadId })).data;
    const vr = m.visualReference ?? s.visualReference;
    if (!vr?.id || !vr?.url) throw errOf('upload accepted but no visualReference was returned');
    return { reference: { type: 'image', id: vr.id, url: vr.url, label: vr.label ?? name }, metadata: m.metadata ?? null, sha256: sha256(buffer.toString('binary')) };
  }

  /**
   * Submit ONE generation. Returns { history_id, status, raw }. Throws a classified ProviderError for refusals (nothing charged unless err.classification.charged !== false)
   * or an error with `ambiguous: true` when the request may have been submitted and its outcome is unknown (never blindly retry those: reconcile first).
   */
  async generate({ kind, model, mode, params, projectId, folderId }) {
    const tool = kind === 'image' ? 'openart_generate_image' : 'openart_generate_video';
    const input = { model, mode, params, ...(projectId ? { projectId } : {}), ...(folderId ? { folderId } : {}) };
    let r;
    try { r = await this.#run([{ tool, input }], 'generate'); } catch (e) {
      if (e.maybe_submitted) e.ambiguous = true;
      throw e;
    }
    const x = r.results[0];
    if (!x.called) {
      // only a call that actually reached the tool (it ran, or its result never came back) can have been submitted; gate-denied attempts never ran
      const ambiguous = r.attempts.some((u) => u.name.endsWith(tool) && (u.outcome === 'ok' || u.outcome === 'no_result'));
      const e = errOf(ambiguous ? 'the generate call was made but its result was lost: the outcome is unknown' : 'the generate call was blocked: the model did not pass the planned input exactly (nothing was submitted)', { ambiguous });
      e.code = ambiguous ? 'OPENART_AMBIGUOUS' : 'OPENART_SHIM_FAILED'; throw e;
    }
    if (x.is_error) throw errOf(x.text);
    const d = x.data;
    if (!d?.historyId) { const e = errOf(`no historyId in the generate result: ${String(x.text).slice(0, 200)}`, { ambiguous: true }); e.code = 'OPENART_AMBIGUOUS'; throw e; }
    return { history_id: d.historyId, status: String(d.status ?? 'PENDING').toUpperCase(), poll_after: d.pollAfterSeconds ?? null, resource_count: d.resourceCount ?? null, sent: input, recorded: { prompt: d.prompt ?? null, aspect: d.aspectRatio ?? null, resolution: d.resolution ?? null, project_id: d.projectId ?? null, folder_id: d.folderId ?? null }, tool_input_verified: r.tool_uses.some((u) => u.name.endsWith(tool)), usage: r.usage, duration_ms: r.duration_ms };
  }
}
export { parseToolText, statSync };
