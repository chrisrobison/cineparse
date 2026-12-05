// Deterministic, explainable scene-boundary scoring. Pure functions (no DB access): inputs are plain per-shot feature objects.
//
// Sequential and scene-aware: shot i is compared with the last `lookback` shots of the scene that is currently open, so intercutting
// (A-B-A-B between two places) keeps one scene: shot i matches the window when its location/characters/look occur there, and a cut to an
// unseen place is softened when the NEXT shot returns to the window (the "A | B A" pattern). The score is the weighted mean of the
// signals that are available (a missing signal never dilutes the score); every signal is stored in `reasons` with its evidence 0..1
// (1 = pushes towards a scene boundary).
export const SIGNALS = ['location', 'characters', 'time_of_day', 'visual', 'audio', 'dialogue', 'establishing', 'transition'];
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const r4 = (x) => Math.round(x * 1e4) / 1e4;

/**
 * shot: { id, start, end, location: key|null, characters: Set<key>, tod: string|null, framing: string|null, transition_in, prev_transition_out? }
 * ctx: { silences: [{start,end}]|null (null = audio not analysed), dialogue: [{start,end}]|null (null = no transcript),
 *        similarity(i, j) -> 0..1|null (visual similarity between shots i and j) }
 */
export function scoreCut(shots, i, sceneStart, cfg, ctx) {
  const cur = shots[i], prev = shots[i - 1];
  const w = shots.slice(Math.max(sceneStart, i - cfg.lookback), i);
  const cutT = cur.start;
  const reasons = [];
  const add = (signal, available, evidence, detail) => reasons.push({ signal, weight: cfg.weights[signal] ?? 0, available, evidence: available ? r4(clamp01(evidence)) : null, detail });
  const next = shots[i + 1];
  const nextInWindow = (pred) => next && w.some((x) => pred(x, next));

  // location
  const wLocs = new Set(w.map((x) => x.location).filter(Boolean));
  let locEv = null;
  if (cur.location && wLocs.size) {
    if (wLocs.has(cur.location)) locEv = 0;
    else if (nextInWindow((x, n) => n.location && x.location === n.location)) locEv = 0.3;
    else locEv = 1;
    add('location', true, locEv, locEv === 0 ? `"${cur.location}" already appears in the open scene (window of ${w.length})` : locEv === 0.3 ? `"${cur.location}" is new, but the next shot returns to ${[...wLocs].join('/')} (intercut)` : `"${cur.location}" does not appear in the open scene (${[...wLocs].join(', ')})`);
  } else add('location', false, 0, 'location unknown for this shot or the window');

  // characters
  const wChars = new Set(w.flatMap((x) => [...x.characters]));
  let chEv = null;
  if (cur.characters.size && wChars.size) {
    const shared = [...cur.characters].filter((c) => wChars.has(c));
    chEv = 1 - shared.length / cur.characters.size;
    add('characters', true, chEv, shared.length ? `shared with the open scene: ${shared.join(', ')}` : `no character of this shot appears in the open scene (${[...wChars].slice(0, 4).join(', ')})`);
  } else add('characters', false, 0, cur.characters.size ? 'no characters known in the window' : 'no characters identified in this shot');

  // time of day: compared with the latest window shot in the same location, else with the previous shot
  const ref = [...w].reverse().find((x) => cur.location && x.location === cur.location) ?? prev;
  let todEv = null;
  if (cur.tod && ref?.tod) { todEv = cur.tod === ref.tod ? 0 : 1; add('time_of_day', true, todEv, `${ref.tod} -> ${cur.tod}`); } else add('time_of_day', false, 0, 'time of day unknown');

  // visual similarity (best match in the window); intercut softening as for location
  const sims = w.map((x) => ctx.similarity(shots.indexOf(x), i)).filter((s) => s != null);
  let visEv = null;
  if (sims.length) {
    const best = Math.max(...sims);
    visEv = clamp01(1 - (best - cfg.visual_low) / (cfg.visual_high - cfg.visual_low));
    const nSims = next ? w.map((x) => ctx.similarity(shots.indexOf(x), i + 1)).filter((s) => s != null) : [];
    const returns = nSims.length && Math.max(...nSims) >= cfg.visual_high && best < cfg.visual_high;
    if (returns) visEv = Math.min(visEv, 0.3);
    add('visual', true, visEv, `best similarity to the open scene ${best.toFixed(2)}${returns ? '; next shot returns to the same look (intercut)' : ''}`);
  } else add('visual', false, 0, 'no visual features');

  // audio gap: cut inside a detected silence
  if (ctx.silences) {
    const s = ctx.silences.find((x) => x.start - 0.05 <= cutT && cutT <= x.end + 0.05 && (x.end - x.start) >= cfg.silence_min - 1e-6);
    add('audio', true, s ? 1 : 0, s ? `cut lies in a ${(s.end - s.start).toFixed(1)} s silence` : 'audio continues across the cut');
  } else add('audio', false, 0, 'audio not analysed');

  // dialogue continuity
  let spans = false;
  if (ctx.dialogue) {
    const before = ctx.dialogue.some((d) => d.end <= cutT + 0.05 && d.end >= cutT - cfg.dialogue_gap);
    const after = ctx.dialogue.some((d) => d.start >= cutT - 0.05 && d.start <= cutT + cfg.dialogue_gap);
    spans = ctx.dialogue.some((d) => d.start < cutT - 0.05 && d.end > cutT + 0.05);
    if (spans) add('dialogue', true, 0, 'a dialogue line continues across the cut');
    else if (before && after) add('dialogue', true, 0.1, 'dialogue on both sides of the cut within the gap');
    else if (before || after) add('dialogue', true, 0.5, `dialogue only ${before ? 'before' : 'after'} the cut`);
    else add('dialogue', false, 0, 'no dialogue near the cut');
  } else add('dialogue', false, 0, 'no transcript');

  // establishing shot cue: a wide shot that looks like a new place/time/look
  if (cur.framing) {
    const wide = cur.framing === 'wide' || cur.framing === 'extreme_wide';
    const est = wide && cur.characters.size <= 1 && ((locEv ?? 0) >= 1 || (todEv ?? 0) >= 1 || (visEv ?? 0) > 0.5);
    add('establishing', true, est ? 1 : 0, est ? `${cur.framing} framing with a change of place/time/look` : `framing ${cur.framing}`);
  } else add('establishing', false, 0, 'framing unknown');

  // transition (Phase 1 data, always available)
  const tin = cur.transition_in, tout = prev.transition_out;
  const tEv = ['fade_in', 'dissolve'].includes(tin) || tout === 'fade_out' || tout === 'dissolve' ? 0.8 : 0;
  add('transition', true, tEv, `${tout ?? 'cut'} -> ${tin ?? 'cut'}`);

  let num = 0, den = 0;
  for (const r of reasons) if (r.available) { num += r.weight * r.evidence; den += r.weight; }
  let score = den ? num / den : 0;
  const forcedJoin = spans;
  if (forcedJoin) score = Math.min(score, cfg.threshold * 0.5);
  return { index: i, shot_id: cur.id, prev_shot_id: prev.id, score: r4(score), threshold: cfg.threshold, decision: score >= cfg.threshold ? 'boundary' : 'continue', forced_join: forcedJoin, reasons };
}

/**
 * Segment one source's shots (ordered). `adjudicate(cutInfo, i)` (optional, async) may return 'boundary' | 'continue' | null for cuts
 * near the threshold (LLM refinement); its answer is recorded as an extra reason.
 * Returns { cuts: [cutInfo...], segments: [[shotIndex...]] }.
 */
export async function segmentShots(shots, cfg, ctx, { adjudicate } = {}) {
  const cuts = [], segments = [];
  let cur = shots.length ? [0] : [], start = 0;
  for (let i = 1; i < shots.length; i++) {
    const cut = scoreCut(shots, i, start, cfg, ctx);
    if (adjudicate && Math.abs(cut.score - cfg.threshold) <= cfg.llm_margin && !cut.forced_join) {
      const v = await adjudicate(cut, i);
      if (v && v.decision && v.decision !== cut.decision) { cut.reasons.push({ signal: 'llm', weight: 0, available: true, evidence: v.decision === 'boundary' ? 1 : 0, detail: `text model overrode the automatic decision (${cut.decision} -> ${v.decision}, confidence ${v.confidence}): ${v.reason}` }); cut.decision = v.decision; cut.llm_override = true; }
      else if (v) cut.reasons.push({ signal: 'llm', weight: 0, available: true, evidence: v.decision === 'boundary' ? 1 : 0, detail: `text model agreed (${v.decision}, confidence ${v.confidence})` });
    }
    cuts.push(cut);
    if (cut.decision === 'boundary') { segments.push(cur); cur = [i]; start = i; } else cur.push(i);
  }
  if (cur.length) segments.push(cur);
  return { cuts, segments };
}
