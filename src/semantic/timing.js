// Wall-clock model of subscription CLI calls (estimates only). A call with images costs  base + per_image x images  (codex-cli measured on real
// footage: ~105 s for a 4-shot call with ~13 images => 20 + 6.5 x 13); text-only calls cost the provider's seconds_per_call (default 10).
// A running average learned from the project's own recorded calls scales the model: ratio = mean(actual) / mean(predicted) over the last
// `learn_window` successful calls of the same provider and model (at least `learn_min_calls` of them). Never used for caps - display only.
export function modelSeconds(cfg, rec, images) {
  if (!images) return cfg.text_seconds ?? rec?.seconds_per_call ?? 10;
  return cfg.image_base_seconds + cfg.seconds_per_image * images;
}
export function learnedRatio(project, client, cfg) {
  if (!cfg.learn || !client) return { ratio: 1, calls: 0 };
  const rows = project.db.all(`SELECT latency_ms, COALESCE(images,0) images FROM provider_calls WHERE provider=? AND model_id=? AND status='ok' AND latency_ms IS NOT NULL AND billing_mode='subscription' ORDER BY id DESC LIMIT ?`, client.record.id, client.model, cfg.learn_window);
  const img = rows.filter((r) => r.images > 0), txt = rows.filter((r) => r.images === 0);
  const out = { ratio: 1, calls: img.length, text_seconds: null, text_calls: txt.length };
  if (img.length >= cfg.learn_min_calls) {
    const actual = img.reduce((a, r) => a + r.latency_ms / 1000, 0), pred = img.reduce((a, r) => a + modelSeconds(cfg, client.record, r.images), 0);
    out.ratio = Math.min(5, Math.max(0.2, actual / pred));
  }
  if (txt.length >= cfg.learn_min_calls) out.text_seconds = txt.reduce((a, r) => a + r.latency_ms / 1000, 0) / txt.length;
  return out;
}
/** -> { seconds (for ONE call), basis } */
export function callSeconds(project, client, images = 0) {
  const cfg = project.config('ai').timing, learned = learnedRatio(project, client, cfg);
  const base = images ? modelSeconds(cfg, client.record, images) * learned.ratio : (learned.text_seconds ?? modelSeconds(cfg, client.record, 0));
  const basis = images ? `${cfg.image_base_seconds} s + ${cfg.seconds_per_image} s per image${learned.calls >= cfg.learn_min_calls ? `, scaled x${learned.ratio.toFixed(2)} from ${learned.calls} recorded call(s)` : ''}` : (learned.text_seconds != null ? `average of ${learned.text_calls} recorded text call(s)` : `${modelSeconds(cfg, client.record, 0)} s per text call (provider seconds_per_call)`);
  return { seconds: base, basis };
}
