export const textTokens = (s) => Math.ceil(String(s ?? '').length / 4);
/** OpenAI-style vision token estimate (documented assumption); override with analyze.tokens_per_image */
export function imageTokens(w, h, detail = 'auto', override = null) {
  if (override) return override;
  if (detail === 'low') return 85;
  let W = w || 512, H = h || 512;
  const m = Math.max(W, H); if (m > 2048) { W = (W * 2048) / m; H = (H * 2048) / m; }
  const s = Math.min(W, H); if (s > 768) { W = (W * 768) / s; H = (H * 768) / s; }
  return 85 + 170 * Math.ceil(W / 512) * Math.ceil(H / 512);
}
