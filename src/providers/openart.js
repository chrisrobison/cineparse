// "openart" adapter type: image/video generation through the OpenArt connector, driven by the claude CLI (see openart-shim.js).
// The adapter itself can never spend: generation needs a user-confirmed estimate, which only the generation service
// (src/production/generation.js) can validate. generateImage/generateVideo therefore refuse and point to the estimate/confirm flow.
import { registerAdapterType } from './registry.js';
import { ProviderError } from './errors.js';
import { OpenArtClient } from './openart-client.js';

export const OPENART_DEFAULTS = { claude_model: 'haiku', timeout_ms: 180000 };
export class OpenArtAdapter {
  constructor(record) { this.rec = record; }
  supports(cap) { return cap === 'image_generation' || cap === 'video_generation'; }
  client() { return new OpenArtClient({ command: this.rec.command ?? 'claude', model: this.rec.claude_model ?? OPENART_DEFAULTS.claude_model, timeoutMs: this.rec.timeout_ms ?? OPENART_DEFAULTS.timeout_ms }); }
  async testConnection() {
    const t = Date.now();
    try { const a = await this.client().account(); return { ok: true, status: 200, latency_ms: Date.now() - t, message: `connected (plan ${a.plan ?? 'unknown'}, ${a.credits ?? '?'} credits)` }; }
    catch (e) { return { ok: false, status: e.status ?? 0, latency_ms: Date.now() - t, message: e.message }; }
  }
  async generateImage() { throw refuse(); }
  async generateVideo() { throw refuse(); }
}
const refuse = () => new ProviderError('generation spends credits: use POST /generate/estimate, then POST /generate/submit with confirm_estimate_id (CLI: generate estimate | generate submit)', { code: 'ESTIMATE_REQUIRED', status: 409 });
registerAdapterType('openart', (record) => new OpenArtAdapter(record));
