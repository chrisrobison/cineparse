// Provider layer entry point. See docs/ARCHITECTURE.md ("Providers") and docs/API.md.
import { hashObject } from '../util/stable.js';
import { adapterFactory } from './registry.js';
import './openai-compatible.js';   // registers the "openai-compatible" adapter type
import './codex-cli.js';           // registers "codex-cli" (ChatGPT subscription through the official CLI)
import './openart.js';           // registers "openart" (image/video generation through the OpenArt connector and the claude CLI)
import './claude-cli.js';          // registers "claude-cli" (Claude subscription through the official CLI)
import { requireProviderRecord, resolveApiKey } from './store.js';

export { CAPABILITIES, CAPABILITY_NAMES, SELECTABLE } from './capabilities.js';
export { registerAdapterType, adapterTypes } from './registry.js';
export { ProviderError, ProviderNotConfigured, SpendCapError, RateLimitError } from './errors.js';

const adapters = new Map();
/** adapter instance per provider id (keeps its concurrency limiter); rebuilt when the record or key changes */
export function adapterFor(record) {
  const key = hashObject({ r: record, k: resolveApiKey(record) ? 1 : 0, kv: resolveApiKey(record) });
  const hit = adapters.get(record.id);
  if (hit && hit.key === key) return hit.adapter;
  const adapter = adapterFactory(record.type)(record, { apiKey: resolveApiKey(record) });
  adapters.set(record.id, { key, adapter });
  return adapter;
}
export const adapterById = (id) => adapterFor(requireProviderRecord(id));
