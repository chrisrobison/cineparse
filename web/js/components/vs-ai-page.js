import { VsElement } from '../util/element.js';
import { esc } from '../util/dom.js';
import { api } from '../api.js';
import { state, toast, refreshProject } from '../store.js';
import { sem, loadAi, loadProvidersOnly } from '../sem.js';
import { dialog, confirmDialog } from '../ui.js';
import { moneyText, money, num, human } from '../util/fmt.js';
import { clockTime } from '../util/time.js';

const SELECTABLE = ['image_analysis', 'text_generation', 'text_embedding', 'image_embedding', 'speech_transcription'];
const CAP_LABEL = { image_analysis: 'Image analysis', text_generation: 'Text generation', text_embedding: 'Text embeddings', image_embedding: 'Image embeddings', speech_transcription: 'Speech transcription' };
const CAP_USE = { image_analysis: 'Shot analysis (framing, camera, location, characters)', text_generation: 'Asset comparison, location descriptions, scene titles and summaries', text_embedding: 'Label similarity for merge proposals', image_embedding: 'CLIP-style endpoint; otherwise local visual features are used', speech_transcription: 'Dialogue transcription' };
const PRICE_FIELDS = [['input_per_1m', 'Input $/1M tok'], ['output_per_1m', 'Output $/1M tok'], ['per_image', '$/image'], ['per_minute', '$/minute'], ['per_call', '$/call']];
const CLI_LABEL = { 'codex-cli': 'Codex CLI (ChatGPT subscription)', 'claude-cli': 'Claude Code CLI (Claude subscription)' };
const CLI_BIN = { 'codex-cli': 'codex', 'claude-cli': 'claude' };
const SUB_NOTE = 'Subscription usage: no per-token charge, but it counts against your plan\'s rate limits.';
const isCli = (p) => p && (p.type === 'codex-cli' || p.type === 'claude-cli');
const numOrNull = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v));

/** Providers & AI settings: providers (user level), per-model prices, per-project capability selection, spend and limits. */
class VsAiPage extends VsElement {
  init() {
    this.tests = new Map(); this.calls = null; this.det = new Map(); this.detBusy = new Set();
    ['sem:ai', 'project'].forEach((t) => this.sub(t, () => this.paint()));
    this.sub('job', () => { if (!state.job.running) this.loadCalls(); });
    this.innerHTML = `<div class="page-pad ai-page">
      <div class="ov-head"><h1>AI &amp; Providers</h1><span class="grow"></span><button class="btn add-cli" data-kind="codex-cli" title="Use your ChatGPT subscription through the official Codex CLI (no API key)">Add Codex CLI…</button><button class="btn add-cli" data-kind="claude-cli" title="Use your Claude subscription through the official Claude Code CLI (no API key)">Add Claude Code CLI…</button><button class="btn btn-primary add-prov">Add provider…</button></div>
      <p class="dim ai-note"></p>
      <section class="panel"><h2>Run AI</h2><vs-ai-run></vs-ai-run><vs-progress></vs-progress></section>
      <section class="panel" id="sec-providers"><h2>Providers</h2><div class="prov-list"></div></section>
      <section class="panel" id="sec-select"><h2>Capabilities for this project</h2><div class="sel-body"></div></section>
      <section class="panel" id="sec-spend"><h2>Spending</h2><div class="spend-body"></div></section>
      <section class="panel"><h2>Recent provider calls</h2><div class="calls-body"><span class="dim">Loading…</span></div></section></div>`;
    this.listen(this, 'click', (e) => this.click(e));
    this.listen(this, 'change', (e) => { if (e.target.matches('.sel-prov')) this.paintSelModels(e.target.closest('tr')); });
    this.paint(); this.loadCalls();
    if (!sem.providers) loadProvidersOnly().catch((e) => toast(e.message, 'error'));
    this.recheckAll();
  }
  /** installed / logged-in status of every CLI provider (asks the CLIs; nothing secret is returned) */
  async recheckAll() {
    try { const r = await api.detectProviders(); for (const [id, d] of Object.entries(r.by_provider || {})) this.det.set(id, d); } catch { /* shown as unknown */ }
    this.paintProviders();
  }
  async recheck(p) {
    this.detBusy.add(p.id); this.paintProviders();
    try { this.det.set(p.id, await api.detectProvider(p.id)); } catch (e) { this.det.set(p.id, { installed: false, detail: e.message }); }
    this.detBusy.delete(p.id); this.paintProviders();
  }
  detBadge(p) {
    if (this.detBusy.has(p.id)) return '<span class="chip">checking…</span>';
    const d = this.det.get(p.id);
    if (!d) return '<span class="chip">not checked</span>';
    if (!d.installed) return `<span class="chip chip-fail">not installed</span> <span class="dim small">${esc(d.detail || '')}</span>`;
    const login = d.logged_in === true ? '<span class="chip chip-ok">logged in</span>' : d.logged_in === false ? '<span class="chip chip-fail">not logged in</span>' : '<span class="chip chip-warn">login unknown</span>';
    return `<span class="chip chip-ok">installed</span> ${login} <span class="dim small mono">${esc(d.version || '')}${d.auth_method ? ` · ${esc(d.auth_method)}` : ''}${d.plan ? ` · plan ${esc(d.plan)}` : ''}</span>${d.logged_in === false ? `<div class="small dim">${esc(d.detail || '')}</div>` : ''}${d.billing_warning ? `<div class="warn-box small" role="alert">${esc(d.billing_warning)}</div>` : ''}`;
  }
  async loadCalls() {
    if (!state.slug) return;
    try { this.calls = (await api.calls(state.slug, { limit: 25 })).calls; } catch { this.calls = []; }
    this.paintCalls();
  }
  paint() {
    this.querySelector('.ai-note').innerHTML = `Providers are stored per user (<span class="mono">${esc(sem.configDir ? `${sem.configDir}/providers.json` : 'providers.json')}</span>) and shared by all projects. API keys are write-only: they are never displayed, returned by the API or written to project files.`;
    this.paintProviders(); this.paintSelection(); this.paintSpend(); this.paintCalls();
  }

  // ------------------------------------------------------------ providers
  paintProviders() {
    const el = this.querySelector('.prov-list'), list = sem.providers;
    if (!list) { el.innerHTML = '<div class="skeleton" style="height:60px"></div>'; return; }
    if (!list.length) { el.innerHTML = `<div class="empty-card"><h3>No provider configured</h3><p>AI features are optional. Add an OpenAI-compatible provider (a base URL ending in <span class="mono">/v1</span> and an API key), or use your ChatGPT / Claude subscription through the official CLIs (no API key), to enable shot analysis and text summaries. Without one, deterministic features and manual editing still work.</p><button class="btn btn-primary add-prov">Add a provider</button> <button class="btn add-cli" data-kind="codex-cli">Add Codex CLI</button> <button class="btn add-cli" data-kind="claude-cli">Add Claude Code CLI</button></div>`; return; }
    el.innerHTML = list.map((p) => {
      const t = this.tests.get(p.id);
      const prices = Object.entries(p.prices || {});
      return `<article class="prov" data-id="${esc(p.id)}" aria-label="Provider ${esc(p.name || p.id)}">
        <header><h3>${esc(p.name || p.id)} <span class="dim mono">${esc(p.id)}</span></h3><span class="grow"></span>
          <button class="btn btn-sm" data-a="test" ${t?.busy ? 'disabled' : ''} title="${isCli(p) ? 'Runs one tiny real call (uses a little subscription quota)' : 'Checks the endpoint and key'}">${t?.busy ? 'Testing…' : isCli(p) ? 'Test (tiny call)' : 'Test connection'}</button><button class="btn btn-sm" data-a="edit">Edit</button><button class="btn btn-sm btn-danger-o" data-a="remove">Remove</button></header>
${isCli(p) ? `        <div class="kv"><span class="k">Type</span><span class="v">${esc(CLI_LABEL[p.type])} <span class="chip chip-ok" title="${esc(SUB_NOTE)}">subscription</span></span></div>
        <div class="kv"><span class="k">Command</span><span class="v mono">${esc(p.command || this.det.get(p.id)?.path || `${CLI_BIN[p.type]} (auto-detect)`)}</span></div>
        <div class="kv"><span class="k">Status</span><span class="v">${this.detBadge(p)} <button class="btn btn-sm" data-a="recheck" ${this.detBusy.has(p.id) ? 'disabled' : ''}>Re-check</button></span></div>
        <div class="kv"><span class="k">Login</span><span class="v small dim">No API key: the official CLI uses its own sign-in. This app only runs the CLI and never reads or stores its credentials.</span></div>
        <div class="kv"><span class="k">Capabilities</span><span class="v">${(p.capabilities || []).map((c) => `<span class="chip">${esc(c)}${p.models?.[c] || p.model ? ` · ${esc(p.models?.[c] || p.model)}` : ''}</span>`).join(' ')} <span class="dim small">embeddings, transcription and diarization use other providers or local fallbacks</span></span></div>
        <div class="kv"><span class="k">Behaviour</span><span class="v small dim">model ${esc(p.model || 'CLI default')} · ${p.batch_size} shot(s) per call · concurrency ${p.concurrency} · images ≤ ${p.max_image_edge ? `${p.max_image_edge}px` : 'original size'} · timeout ${p.timeout_ms / 1000}s · ~${num(p.overhead_tokens)} overhead tokens/call${p.type === 'claude-cli' ? ` · tools: ${esc((p.allowed_tools || ['Read']).join(', '))}${p.mcp_config_path ? ' · MCP config set' : ''}` : ''}</span></div>
` : `        <div class="kv"><span class="k">Base URL</span><span class="v mono">${esc(p.base_url)}</span></div>
        <div class="kv"><span class="k">API key</span><span class="v">${p.has_api_key ? `<span class="mono">••••••••</span> <span class="chip chip-ok">set</span> <span class="dim small">${p.key_source === 'env' ? `from environment${p.api_key_env ? ` (${esc(p.api_key_env)})` : ''}` : 'stored in providers.json'}</span>` : '<span class="chip chip-warn">no key</span> <span class="dim small">(fine for local servers)</span>'}</span></div>
        <div class="kv"><span class="k">Capabilities</span><span class="v">${(p.capabilities || []).map((c) => `<span class="chip" title="default model: ${esc(p.models?.[c] || 'none')}">${esc(c)}${p.models?.[c] ? ` · ${esc(p.models[c])}` : ''}</span>`).join(' ') || '<span class="dim">none declared</span>'}</span></div>
        <div class="kv"><span class="k">Behaviour</span><span class="v small dim">json_mode ${esc(p.json_mode)} · ${esc(p.token_param)} · timeout ${p.timeout_ms / 1000}s · ${p.max_retries} retries · concurrency ${p.concurrency}</span></div>
        <details class="prices" ${prices.length ? 'open' : ''}><summary>Price table (${prices.length})</summary>
          ${prices.length ? `<table class="tbl"><thead><tr><th>Model</th>${PRICE_FIELDS.map(([, l]) => `<th class="r">${l}</th>`).join('')}</tr></thead><tbody>${prices.map(([m, pr]) => `<tr><td class="mono">${esc(m)}${m === '*' ? ' <span class="dim">(fallback)</span>' : ''}</td>${PRICE_FIELDS.map(([k]) => `<td class="r">${pr?.[k] == null ? '<span class="unk">–</span>' : pr[k]}</td>`).join('')}</tr>`).join('')}</tbody></table>` : '<p class="dim small">No prices set: costs for this provider show as <b>unpriced</b>, and spending caps cannot be enforced against it unless you allow unpriced calls.</p>'}</details>
`}
        <div class="test-res" aria-live="polite">${t && !t.busy ? this.testHtml(t) : ''}</div></article>`;
    }).join('');
  }
  testHtml(t) {
    if (t.error) return `<div class="err-box">${esc(t.error)}</div>`;
    if (t.installed !== undefined) return `<div class="${t.ok ? 'ok-box' : 'err-box'}"><b>${t.ok ? 'Round trip ok' : 'Test failed'}</b>${t.latency_ms != null ? ` · ${t.latency_ms} ms` : ''}${t.usage ? ` · ${num(t.usage.input_tokens)} in / ${num(t.usage.output_tokens)} out tokens (subscription usage)` : ''}${t.rate_limited ? ' · <b>rate limited</b>' : ''}<div class="small">${esc(t.message || '')}</div></div>`;
    return `<div class="${t.ok ? 'ok-box' : 'err-box'}"><b>${t.ok ? 'Connected' : 'Connection failed'}</b>${t.status != null ? ` · HTTP ${t.status}` : ''}${t.latency_ms != null ? ` · ${t.latency_ms} ms` : ''}${t.auth_ok != null ? ` · auth ${t.auth_ok ? 'ok' : 'rejected'}` : ''}${t.message ? `<br>${esc(t.message)}` : ''}${t.models?.length ? `<div class="small dim">Models: ${t.models.slice(0, 15).map((m) => `<span class="chip">${esc(m)}</span>`).join(' ')}${t.models.length > 15 ? ` +${t.models.length - 15}` : ''}</div>` : ''}</div>`;
  }
  async click(e) {
    if (e.target.closest('.add-prov')) return this.editProvider(null);
    const ac = e.target.closest('.add-cli'); if (ac) return this.editCliProvider(null, ac.dataset.kind);
    const art = e.target.closest('.prov'); const a = e.target.closest('[data-a]');
    if (art && a) {
      const p = sem.providers.find((x) => x.id === art.dataset.id); if (!p) return;
      if (a.dataset.a === 'test') return this.test(p);
      if (a.dataset.a === 'edit') return isCli(p) ? this.editCliProvider(p, p.type) : this.editProvider(p);
      if (a.dataset.a === 'recheck') return this.recheck(p);
      if (a.dataset.a === 'remove') {
        if (!(await confirmDialog({ title: 'Remove provider?', message: `Remove "${p.name || p.id}"${isCli(p) ? '' : ' and its stored API key'}? Projects that selected it will have no provider for those capabilities (past results are kept).`, confirmLabel: 'Remove', danger: true }))) return;
        try { await api.deleteProvider(p.id); toast('Provider removed', 'success'); await this.reload(); } catch (er) { toast(er.message, 'error'); }
      }
      return;
    }
    if (e.target.closest('.sel-save')) return this.saveSelection();
    if (e.target.closest('.lim-save')) return this.saveLimits();
  }
  async reload() { if (state.slug) await loadAi(); else await loadProvidersOnly(); }
  async test(p) {
    this.tests.set(p.id, { busy: true }); this.paintProviders();
    try { this.tests.set(p.id, await api.testProvider(p.id)); } catch (e) { this.tests.set(p.id, { error: e.message }); }
    this.paintProviders();
  }

  async editProvider(p) {
    const caps = SELECTABLE;
    const priceRow = (m = '', pr = {}) => `<tr class="pr-row"><td><input class="pr-model mono" value="${esc(m)}" placeholder="model id or *" aria-label="Model"></td>${PRICE_FIELDS.map(([k, l]) => `<td><input class="pr-${k}" type="number" min="0" step="any" value="${pr?.[k] ?? ''}" aria-label="${l}"></td>`).join('')}<td><button type="button" class="btn btn-sm btn-icon pr-del" aria-label="Remove price row">&times;</button></td></tr>`;
    const draft = { prices: Object.entries(p?.prices || {}) };
    let init = p ? { id: p.id, name: p.name || '', base_url: p.base_url, api_key: '', api_key_env: p.api_key_env || '', json_mode: p.json_mode, token_param: p.token_param, omit_temperature: !!p.omit_temperature, timeout_ms: p.timeout_ms, max_retries: p.max_retries, concurrency: p.concurrency, emb_path: p.image_embeddings?.path || '', emb_style: p.image_embeddings?.style || 'data_url_array', caps: p.capabilities || [], models: p.models || {} }
      : { id: '', name: '', base_url: '', api_key: '', api_key_env: '', json_mode: 'auto', token_param: 'max_tokens', omit_temperature: false, timeout_ms: 120000, max_retries: 2, concurrency: 4, emb_path: '', emb_style: 'data_url_array', caps: ['image_analysis', 'text_generation', 'speech_transcription'], models: {} };
    for (;;) {
      let form;
      const r = await dialog({
        title: p ? `Edit provider ${p.name || p.id}` : 'Add provider', wide: true, okLabel: p ? 'Save' : 'Add provider',
        fields: [
          { name: 'id', label: 'Id (letters, digits, - _; cannot change later)', value: init.id, required: !p, placeholder: 'openai' },
          { name: 'name', label: 'Display name', value: init.name },
          { name: 'base_url', label: 'Base URL (including /v1)', value: init.base_url, required: true, placeholder: 'https://api.openai.com/v1' },
          { name: 'api_key', label: 'API key (write-only)', type: 'password', value: init.api_key, placeholder: p?.has_api_key ? 'stored: leave blank to keep it' : 'optional for local servers', help: 'Never displayed again; stored with file mode 0600 outside the project.' },
          { name: 'api_key_env', label: 'or environment variable holding the key (optional)', value: init.api_key_env, placeholder: 'OPENAI_API_KEY' },
        ],
        html: `<fieldset class="dlg-fs"><legend>Capabilities and default model</legend>${caps.map((c) => `<div class="cap-row"><label class="inl"><input type="checkbox" name="cap_${c}" ${init.caps.includes(c) ? 'checked' : ''}> ${esc(CAP_LABEL[c])}</label><input name="model_${c}" value="${esc(init.models[c] || '')}" placeholder="default model" aria-label="Default model for ${esc(c)}"></div>`).join('')}</fieldset>
          <div class="dlg-adv"><label class="fld">JSON mode<select name="json_mode">${['auto', 'json_schema', 'json_object', 'none'].map((v) => `<option ${v === init.json_mode ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
          <label class="fld">Token parameter<select name="token_param">${['max_tokens', 'max_completion_tokens'].map((v) => `<option ${v === init.token_param ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
          <label class="fld">Timeout (ms)<input name="timeout_ms" type="number" min="1000" value="${init.timeout_ms}"></label>
          <label class="fld">Max retries<input name="max_retries" type="number" min="0" max="10" value="${init.max_retries}"></label>
          <label class="fld">Concurrency<input name="concurrency" type="number" min="1" max="32" value="${init.concurrency}"></label>
          <label class="fld fld-bool"><input type="checkbox" name="omit_temperature" ${init.omit_temperature ? 'checked' : ''}> Omit temperature</label>
          <label class="fld">Image-embedding path (optional)<input name="emb_path" value="${esc(init.emb_path)}" placeholder="/embeddings_image"></label>
          <label class="fld">Image-embedding style<select name="emb_style">${['data_url_array', 'jina_objects'].map((v) => `<option ${v === init.emb_style ? 'selected' : ''}>${v}</option>`).join('')}</select></label></div>
          <h4>Price table (USD, per model)</h4><table class="tbl pr-tbl"><thead><tr><th>Model</th>${PRICE_FIELDS.map(([, l]) => `<th>${l}</th>`).join('')}<th></th></tr></thead><tbody class="pr-body">${draft.prices.map(([m, pr]) => priceRow(m, pr)).join('')}</tbody></table>
          <button type="button" class="btn btn-sm pr-add">Add model price</button> <span class="dim small">Use <span class="mono">*</span> as a fallback price. Unpriced models show "unpriced"; nothing is guessed.</span>`,
        mount: (f) => {
          form = f;
          if (p) f.elements.id.readOnly = true;
          f.querySelector('.pr-add').onclick = () => { f.querySelector('.pr-body').insertAdjacentHTML('beforeend', priceRow()); f.querySelector('.pr-body tr:last-child input').focus(); };
          f.querySelector('.pr-body').addEventListener('click', (ev) => ev.target.closest('.pr-del')?.closest('tr').remove());
        },
        validate: () => { draft.prices = [...form.querySelectorAll('.pr-row')].map((tr) => [tr.querySelector('.pr-model').value.trim(), Object.fromEntries(PRICE_FIELDS.map(([k]) => [k, numOrNull(tr.querySelector(`.pr-${k}`).value)]))]).filter(([m]) => m); return null; },
      });
      if (!r) return;
      const v = r.values;
      // the dialog is closed, but its detached form still holds the custom inputs
      const g = (n) => form.elements[n];
      const caplist = caps.filter((c) => g(`cap_${c}`)?.checked);
      const models = Object.fromEntries(caps.map((c) => [c, g(`model_${c}`)?.value.trim()]).filter(([c, m]) => m && caplist.includes(c)));
      const payload = {
        name: v.name || undefined, base_url: v.base_url.trim(), api_key_env: v.api_key_env.trim() || null,
        capabilities: caplist, models,
        json_mode: g('json_mode').value, token_param: g('token_param').value, omit_temperature: g('omit_temperature').checked,
        timeout_ms: Number(g('timeout_ms').value), max_retries: Number(g('max_retries').value), concurrency: Number(g('concurrency').value),
        prices: Object.fromEntries(draft.prices),
      };
      if (v.api_key) payload.api_key = v.api_key;
      const ep = g('emb_path').value.trim();
      if (ep) payload.image_embeddings = { path: ep, style: g('emb_style').value };
      try {
        if (p) await api.updateProvider(p.id, payload); else await api.createProvider({ id: v.id.trim(), ...payload });
        toast(p ? 'Provider saved' : 'Provider added', 'success');
        await this.reload();
        return;
      } catch (er) {
        toast(er.message, 'error', { timeout: 10000 });
        init = { ...init, id: v.id, name: v.name, base_url: v.base_url, api_key: '', api_key_env: v.api_key_env, json_mode: payload.json_mode, token_param: payload.token_param, omit_temperature: payload.omit_temperature, timeout_ms: payload.timeout_ms, max_retries: payload.max_retries, concurrency: payload.concurrency, emb_path: ep, emb_style: g('emb_style').value, caps: caplist, models };
      }
    }
  }

  /** Add / edit a subscription CLI provider (Codex CLI or Claude Code CLI): no API key field, a live installed/login check. */
  async editCliProvider(p, kind) {
    const isClaude = kind === 'claude-cli';
    let init = p ? { id: p.id, name: p.name || '', command: p.command || '', model: p.model || '', concurrency: p.concurrency, batch_size: p.batch_size, max_image_edge: p.max_image_edge ?? 0, timeout_s: Math.round(p.timeout_ms / 1000), overhead_tokens: p.overhead_tokens, allowed_tools: (p.allowed_tools || ['Read']).join(', '), mcp_config_path: p.mcp_config_path || '', caps: p.capabilities }
      : { id: kind === 'codex-cli' ? 'codex' : 'claude', name: '', command: '', model: '', concurrency: 1, batch_size: 4, max_image_edge: 1024, timeout_s: 180, overhead_tokens: isClaude ? 5000 : 15000, allowed_tools: 'Read', mcp_config_path: '', caps: ['image_analysis', 'text_generation'] };
    for (;;) {
      let form;
      const r = await dialog({
        title: p ? `Edit ${p.name || p.id}` : `Add ${CLI_LABEL[kind]}`, wide: true, okLabel: p ? 'Save' : 'Add provider',
        fields: [
          { name: 'id', label: 'Id (letters, digits, - _; cannot change later)', value: init.id, required: !p },
          { name: 'name', label: 'Display name', value: init.name },
          { name: 'command', label: `Command path (optional; default: auto-detect "${CLI_BIN[kind]}" on PATH)`, value: init.command, placeholder: kind === 'codex-cli' ? '/opt/homebrew/bin/codex' : '~/.local/bin/claude (use a full path)' },
          { name: 'model', label: 'Model (optional, passed to the CLI; blank = the CLI default)', value: init.model, placeholder: isClaude ? 'sonnet' : 'gpt-5' },
        ],
        html: `<div class="cli-det warn-box" aria-live="polite"><span class="cli-det-body dim">Checking the CLI…</span> <button type="button" class="btn btn-sm cli-recheck">Re-check</button></div>
          <p class="small dim">${esc(SUB_NOTE)} There is <b>no API key</b> field: sign in once in a terminal (<span class="mono">${kind === 'codex-cli' ? 'codex login' : 'claude auth login'}</span>). This app only runs the CLI and never reads or stores its credentials.</p>
          <fieldset class="dlg-fs"><legend>Capabilities</legend>
            <label class="inl"><input type="checkbox" name="cap_image_analysis" ${init.caps.includes('image_analysis') ? 'checked' : ''}> Image analysis (frames are sent as images)</label>
            <label class="inl"><input type="checkbox" name="cap_text_generation" ${init.caps.includes('text_generation') ? 'checked' : ''}> Text generation</label>
            <div class="dim small">Embeddings, transcription and diarization are not offered by the CLIs: select another provider for them, or the local fallbacks are used.</div></fieldset>
          <div class="dlg-adv"><label class="fld">Concurrency<input name="concurrency" type="number" min="1" max="4" value="${init.concurrency}"></label>
            <label class="fld">Shots per call (batch size)<input name="batch_size" type="number" min="1" max="12" value="${init.batch_size}"></label>
            <label class="fld">Max image edge (px, 0 = original)<input name="max_image_edge" type="number" min="0" max="8192" value="${init.max_image_edge}"></label>
            <label class="fld">Timeout (seconds)<input name="timeout_s" type="number" min="5" max="3600" value="${init.timeout_s}"></label>
            <label class="fld">Overhead tokens per call (estimates)<input name="overhead_tokens" type="number" min="0" value="${init.overhead_tokens}"></label></div>
          <p class="small dim">Every CLI call carries a large fixed overhead (about ${isClaude ? '5k' : '15k'} tokens), so several shots are analysed per call; shots missing or invalid in a batch answer are retried one by one.</p>
          ${isClaude ? `<fieldset class="dlg-fs"><legend>Claude tool access</legend>
            <label class="fld">Allowed tools (comma separated)<input name="allowed_tools" value="${esc(init.allowed_tools)}" placeholder="Read"></label>
            <label class="fld">MCP config file (optional, absolute path)<input name="mcp_config_path" value="${esc(init.mcp_config_path)}" placeholder="off by default"></label>
            <div class="warn-box small" role="note"><b>Security.</b> By default Claude may only use <span class="mono">Read</span>, restricted to a per-call folder that holds just the frames being analysed: no shell, no file writes, no network, no MCP servers, and your CLAUDE.md, hooks and skills are not loaded. Setting an MCP config lets the model call the tools of those servers (list them as <span class="mono">mcp__server__tool</span>), which can reach beyond this machine and act on your behalf. Only enable it if you trust those servers and the video content.</div></fieldset>` : ''}`,
        mount: (f) => {
          form = f;
          if (p) f.elements.id.readOnly = true;
          const paint = (d) => {
            const box = f.querySelector('.cli-det-body'); if (!box) return;
            const ok = d.installed && d.logged_in;
            f.querySelector('.cli-det').className = `cli-det ${ok ? 'ok-box' : 'warn-box'}`;
            box.className = 'cli-det-body';
            box.innerHTML = !d.installed ? `<b>Not installed.</b> ${esc(d.detail || '')}` : `<b>Installed</b> ${esc(d.path || '')} <span class="mono">${esc(d.version || '')}</span> · ${d.logged_in ? `<b>logged in</b>${d.auth_method ? ` (${esc(d.auth_method)})` : ''}${d.plan ? `, plan ${esc(d.plan)}` : ''}` : `<b>not logged in</b>: ${esc(d.detail || '')}`}${d.billing_warning ? `<br>${esc(d.billing_warning)}` : ''}`;
          };
          const check = async () => {
            const box = f.querySelector('.cli-det-body'); box.className = 'cli-det-body dim'; box.textContent = 'Checking the CLI…';
            try { const res = await api.detectProviders(kind, f.elements.command.value.trim() || undefined); paint(res.detected[0]); } catch (e) { box.textContent = `Check failed: ${e.message}`; }
          };
          f.querySelector('.cli-recheck').onclick = check; check();
        },
      });
      if (!r) return;
      const v = r.values, g = (n) => form.elements[n];
      const capsSel = ['image_analysis', 'text_generation'].filter((c) => g(`cap_${c}`)?.checked);
      const payload = {
        name: v.name || undefined, command: v.command.trim() || null, model: v.model.trim() || null, capabilities: capsSel,
        concurrency: Number(g('concurrency').value), batch_size: Number(g('batch_size').value), max_image_edge: Number(g('max_image_edge').value) || null,
        timeout_ms: Math.round(Number(g('timeout_s').value) * 1000), overhead_tokens: Number(g('overhead_tokens').value),
      };
      if (isClaude) { payload.allowed_tools = g('allowed_tools').value.split(',').map((x) => x.trim()).filter(Boolean); payload.mcp_config_path = g('mcp_config_path').value.trim() || null; }
      try {
        if (p) await api.updateProvider(p.id, payload); else await api.createProvider({ id: v.id.trim(), type: kind, ...payload });
        toast(p ? 'Provider saved' : 'Provider added', 'success');
        await this.reload(); this.recheckAll();
        return;
      } catch (er) {
        toast(er.message, 'error', { timeout: 10000 });
        init = { ...init, id: v.id, name: v.name, command: v.command, model: v.model, concurrency: payload.concurrency, batch_size: payload.batch_size, max_image_edge: payload.max_image_edge ?? 0, timeout_s: Number(g('timeout_s').value), overhead_tokens: payload.overhead_tokens, allowed_tools: isClaude ? g('allowed_tools').value : init.allowed_tools, mcp_config_path: isClaude ? g('mcp_config_path').value : '', caps: capsSel };
      }
    }
  }

  // ------------------------------------------------------------ capability selection
  paintSelection() {
    const el = this.querySelector('.sel-body');
    if (!state.slug) { el.innerHTML = '<p class="dim">Open a project to choose its providers.</p>'; return; }
    if (!sem.ai || !sem.providers) { el.innerHTML = '<div class="skeleton" style="height:60px"></div>'; return; }
    const sel = sem.ai.selection || {};
    const unsup = (sem.providerCaps || []).filter((c) => !SELECTABLE.includes(c.name));
    el.innerHTML = `<table class="tbl sel-tbl"><caption class="sr">Provider selection per capability</caption><thead><tr><th>Capability</th><th>Provider</th><th>Model</th><th>Status</th></tr></thead><tbody>
      ${SELECTABLE.map((cap) => {
        const provs = sem.providers.filter((p) => (p.capabilities || []).includes(cap));
        const cur = sel[cap]; const res = sem.ai.resolved?.find((r) => r.capability === cap);
        return `<tr data-cap="${cap}"><td><b>${esc(CAP_LABEL[cap])}</b><div class="dim small">${esc(CAP_USE[cap])}</div></td>
          <td><select class="sel-prov" aria-label="Provider for ${esc(cap)}"><option value="">– none –</option>${provs.map((p) => `<option value="${esc(p.id)}" ${cur?.provider === p.id ? 'selected' : ''}>${esc(p.name || p.id)}</option>`).join('')}</select>${!provs.length ? '<div class="dim small">no provider declares this</div>' : ''}</td>
          <td><input class="sel-model mono" list="dl-${cap}" value="${esc(cur?.model || '')}" placeholder="default" aria-label="Model for ${esc(cap)}"><datalist id="dl-${cap}"></datalist></td>
          <td>${res?.configured ? `<span class="chip chip-ok">ready</span>${res.billing_mode === 'subscription' ? ' <span class="chip" title="No per-token charge; counts against your plan limits">subscription</span>' : ''}${res.price_known === false ? ' <span class="chip chip-warn">unpriced</span>' : ''}` : `<span class="chip chip-warn">not configured</span><div class="dim small">${esc(res?.reason || '')}</div>`}</td></tr>`;
      }).join('')}
      ${unsup.map((c) => `<tr class="cap-off" aria-disabled="true"><td><b>${esc(human(c.name))}</b><div class="dim small">${esc(c.description || '')}</div></td><td colspan="2"><select disabled aria-label="${esc(c.name)} unavailable"><option>unavailable</option></select></td><td><span class="chip ${c.phase === 4 ? 'chip-dim' : ''}">${c.phase === 4 ? 'Phase 4' : c.implemented === 'passthrough' ? 'passthrough only' : 'interface only'}</span></td></tr>`).join('')}
      </tbody></table><div class="cfg-actions"><button class="btn btn-primary sel-save">Save selection</button><span class="dim small">Selecting a model that has no price makes its cost "unpriced".</span></div>`;
    el.querySelectorAll('tr[data-cap]').forEach((tr) => this.paintSelModels(tr));
  }
  paintSelModels(tr) {
    const cap = tr.dataset.cap, pid = tr.querySelector('.sel-prov').value, p = sem.providers.find((x) => x.id === pid);
    const names = new Set([p?.models?.[cap], p?.model, ...Object.keys(p?.prices || {}).filter((m) => m !== '*'), ...(this.tests.get(pid)?.models || [])].filter(Boolean));
    tr.querySelector('datalist').innerHTML = [...names].map((m) => `<option value="${esc(m)}">`).join('');
    const inp = tr.querySelector('.sel-model'); inp.placeholder = isCli(p) ? `default: ${p.models?.[cap] || p.model || 'CLI default'}` : p?.models?.[cap] ? `default: ${p.models[cap]}` : 'model id'; inp.disabled = !pid;
  }
  async saveSelection() {
    const selection = {};
    for (const tr of this.querySelectorAll('tr[data-cap]')) {
      const provider = tr.querySelector('.sel-prov').value; if (!provider) continue;
      const model = tr.querySelector('.sel-model').value.trim();
      selection[tr.dataset.cap] = { provider, ...(model ? { model } : {}) };
    }
    try { sem.ai = await api.putAi(state.slug, { selection }); toast('Provider selection saved', 'success'); this.paint(); refreshProject(); } catch (e) { toast(e.message, 'error'); }
  }

  // ------------------------------------------------------------ spend & limits
  paintSpend() {
    const el = this.querySelector('.spend-body');
    if (!state.slug) { el.innerHTML = '<p class="dim">Open a project to see its spending. Global limits can be edited from any project.</p>'; return; }
    const sp = sem.ai?.spend; if (!sp) { el.innerHTML = '<div class="skeleton" style="height:60px"></div>'; return; }
    const lim = sp.limits, sub = sp.subscription && (sp.subscription.project.calls || sp.subscription.global.calls || (sem.providers || []).some(isCli)) ? sp.subscription : null;
    const bar = (spent, limit) => (limit ? `<span class="bar" title="${moneyText(spent)} of ${moneyText(limit)}"><i style="width:${Math.min(100, (spent / limit) * 100)}%" class="${spent >= limit ? 'bad' : ''}"></i></span>` : '<span class="dim small">no limit</span>');
    const row = (label, spent, limit) => `<tr><td>${label}</td><td class="r">${moneyText(spent)}</td><td class="r">${limit == null ? '<span class="dim">none</span>' : moneyText(limit)}</td><td style="width:120px">${bar(spent, limit)}</td></tr>`;
    const inp = (id, v) => `<input id="${id}" type="number" min="0" step="any" value="${v ?? ''}" placeholder="no limit" aria-label="${id.replace('lim-', '').replace('-', ' ')} limit">`;
    el.innerHTML = `<div class="spend-grid"><div>
      <h4>Summary</h4><table class="tbl"><thead><tr><th></th><th class="r">Spent</th><th class="r">Limit</th><th></th></tr></thead><tbody>
      ${row('Project total', sp.project.total_usd, lim.project.total_usd)}${row(`Project ${esc(sp.month)}`, sp.project.month_usd, lim.project.monthly_usd)}${row('All projects total', sp.global.total_usd, lim.global.total_usd)}${row(`All projects ${esc(sp.month)}`, sp.global.month_usd, lim.global.monthly_usd)}</tbody></table>
      <p class="small dim">${num(sp.project.calls)} calls in this project · ${num(sp.project.tokens_in)} in / ${num(sp.project.tokens_out)} out tokens${sp.project.unpriced_calls ? ` · <span class="chip chip-warn">${sp.project.unpriced_calls} unpriced call(s)</span> (cost unknown, not counted above)` : ''}</p>
      ${sp.by_model?.length ? `<table class="tbl"><thead><tr><th>Provider : model</th><th>Capability</th><th class="r">Calls</th><th class="r">Tokens in/out</th><th class="r">Cost</th></tr></thead><tbody>${sp.by_model.map((m) => `<tr><td class="mono">${esc(m.provider)}:${esc(m.model)}</td><td>${esc(m.capability)}</td><td class="r">${m.calls}${m.errors ? ` <span class="bad">(${m.errors} err)</span>` : ''}</td><td class="r">${num(m.tokens_in)} / ${num(m.tokens_out)}</td><td class="r">${m.billing_mode === 'subscription' ? '<span class="chip chip-ok" title="No per-token charge">subscription</span>' : money(m.cost_usd)}</td></tr>`).join('')}</tbody></table>` : '<p class="dim">No provider calls recorded for this project yet.</p>'}</div>
      ${sub ? `<h4>Subscription usage (Codex / Claude CLI)</h4><table class="tbl sub-tbl"><thead><tr><th></th><th class="r">Calls</th><th class="r">Calls cap</th><th class="r">Tokens</th><th class="r">Tokens cap</th></tr></thead><tbody>
        <tr><td>This project</td><td class="r">${num(sub.project.calls)}</td><td class="r">${lim.project.max_calls == null ? '<span class="dim">none</span>' : num(lim.project.max_calls)}</td><td class="r">${num(sub.project.tokens_in + sub.project.tokens_out)}</td><td class="r">${lim.project.max_tokens == null ? '<span class="dim">none</span>' : num(lim.project.max_tokens)}</td></tr>
        <tr><td>All projects</td><td class="r">${num(sub.global.calls)}</td><td class="r">${lim.global.max_calls == null ? '<span class="dim">none</span>' : num(lim.global.max_calls)}</td><td class="r">${num(sub.global.tokens)}</td><td class="r">${lim.global.max_tokens == null ? '<span class="dim">none</span>' : num(lim.global.max_tokens)}</td></tr></tbody></table>
        <p class="small dim">${esc(SUB_NOTE)} These calls have no USD cost, so they never count toward the dollar totals above.</p>` : ''}
      </div>
      <div><h4>Spending limits (USD, enforced before every call)</h4>
      <div class="lim-grid"><span></span><b>Total</b><b>Monthly</b>
        <span>This project</span>${inp('lim-p-total', lim.project.total_usd)}${inp('lim-p-month', lim.project.monthly_usd)}
        <span>All projects</span>${inp('lim-g-total', lim.global.total_usd)}${inp('lim-g-month', lim.global.monthly_usd)}</div>
      <h4>Subscription caps (calls / tokens, enforced before every CLI call)</h4>
      <div class="lim-grid"><span></span><b>Max calls</b><b>Max tokens</b>
        <span>This project</span>${inp('lim-p-calls', lim.project.max_calls)}${inp('lim-p-tokens', lim.project.max_tokens)}
        <span>All projects</span>${inp('lim-g-calls', lim.global.max_calls)}${inp('lim-g-tokens', lim.global.max_tokens)}</div>
      <div class="cfg-actions"><button class="btn btn-primary lim-save">Save limits</button></div>
      <p class="small dim">Hitting a limit stops the running stage (finished work is cached) and lets you resume after raising it. With a limit set, calls to unpriced models are refused unless you allow them when starting a run.</p></div></div>`;
  }
  async saveLimits() {
    const g = (id) => numOrNull(this.querySelector(`#${id}`).value);
    try {
      const int = (id) => { const v = g(id); return v == null ? null : Math.round(v); };
      await api.putGlobalLimits({ total_usd: g('lim-g-total'), monthly_usd: g('lim-g-month'), max_calls: int('lim-g-calls'), max_tokens: int('lim-g-tokens') });
      sem.ai = await api.putAi(state.slug, { limits: { total_usd: g('lim-p-total'), monthly_usd: g('lim-p-month'), max_calls: int('lim-p-calls'), max_tokens: int('lim-p-tokens') } });
      await loadProvidersOnly(); toast('Limits saved', 'success'); this.paint();
    } catch (e) { toast(e.message, 'error'); }
  }

  paintCalls() {
    const el = this.querySelector('.calls-body'); if (!el) return;
    if (!state.slug) { el.innerHTML = '<p class="dim">Open a project.</p>'; return; }
    if (!this.calls) return;
    el.innerHTML = this.calls.length ? `<table class="tbl"><caption class="sr">Recent provider calls</caption><thead><tr><th>Time</th><th>Stage</th><th>Model</th><th>Unit</th><th>Status</th><th class="r">Tokens</th><th class="r">Cost</th><th class="r">Latency</th><th>Error</th></tr></thead><tbody>${this.calls.map((c) => `<tr><td>${clockTime(c.created_at)}</td><td>${esc(c.stage)}</td><td class="mono">${esc(c.provider)}:${esc(c.model_id || '')}</td><td class="dim">${esc(c.unit_id || '')}</td><td><span class="chip chip-${c.status === 'ok' ? 'ok' : 'fail'}">${esc(c.status)}</span></td><td class="r">${num(c.tokens_in)} / ${num(c.tokens_out)}</td><td class="r">${c.billing_mode === 'subscription' ? 'subscription' : money(c.cost)}</td><td class="r">${c.latency_ms ?? ''} ms</td><td class="dim">${esc(c.error || '')}</td></tr>`).join('')}</tbody></table>` : '<p class="dim">No provider calls yet. Calls appear here after you run an AI stage.</p>';
  }
}
customElements.define('vs-ai-page', VsAiPage);
