// Prompt components: deterministic text built from structured data. Never invents: unknown / unobserved fields are omitted and flagged.
// Component order is fixed:
//   PROJECT STYLE + LOCATION DESCRIPTION + CHARACTER DESCRIPTIONS + WARDROBE + SHOT COMPOSITION + CHARACTER ACTION + CAMERA MOVEMENT + LIGHTING + CONTINUITY REQUIREMENTS
// Components are stored per target (prompt_components) so a UI can show, edit and toggle each; prompt kinds pick a subset (KINDS).
import { j, unj } from '../db/db.js';
import { hashObject } from '../util/stable.js';
import { requireAsset, LOCATION_TYPES, normLabel } from '../semantic/catalog.js';
import { getLocationProfile } from '../semantic/locations.js';
import { adaptationFor, getCanon, observedWardrobes } from './canon.js';
import { shotData, resolveWardrobe, known } from './shotdata.js';
import { continuityForShot, continuityText } from './continuity.js';
import { COMPONENTS } from './profiles.js';

const now = () => new Date().toISOString();
export const RECIPE_VERSION = 4;
export const COMPONENT_LABELS = {
  style: 'Project style', location: 'Location description', characters: 'Character descriptions', wardrobe: 'Wardrobe', composition: 'Shot composition',
  action: 'Character action', camera_movement: 'Camera movement', lighting: 'Lighting', continuity: 'Continuity requirements',
};
const ALL = COMPONENTS;
export const KINDS = {
  character_reference_image: { target: 'asset', family: 'character', media: 'image', profile: 'image_profile', components: ['style', 'characters', 'wardrobe', 'composition', 'lighting'],
    directives: { composition: 'Full-body portrait, neutral standing pose, facing the camera, plain neutral background.', lighting: 'Even, soft studio lighting.' }, description: 'A single reference image of one character.' },
  character_turnaround_sheet: { target: 'asset', family: 'character', media: 'image', profile: 'image_profile', components: ['style', 'characters', 'wardrobe', 'composition', 'lighting'],
    directives: { composition: 'Character turnaround sheet showing the same character in front, three-quarter, side and back views, neutral standing pose, plain neutral background, identical proportions and costume in every view.', lighting: 'Even, soft studio lighting.' }, description: 'Front / three-quarter / side / back views of one character.' },
  location_establishing_image: { target: 'asset', family: 'location', media: 'image', profile: 'image_profile', components: ['style', 'location', 'composition', 'lighting'],
    directives: { composition: 'Wide establishing view of the empty location, no people in frame.' }, description: 'An establishing image of one location.' },
  shot_keyframe: { target: 'shot', media: 'image', profile: 'image_profile', components: ['style', 'location', 'characters', 'wardrobe', 'composition', 'action', 'lighting', 'continuity'], description: 'The opening still of a shot (a camera movement is not part of a still).' },
  image_to_video: { target: 'shot', media: 'video', profile: 'video_profile', components: ['style', 'characters', 'composition', 'action', 'camera_movement', 'lighting', 'continuity'], needsI2V: true, description: 'Motion prompt for a generator that animates a keyframe (location and wardrobe are carried by the keyframe image).' },
  text_to_video: { target: 'shot', media: 'video', profile: 't2v_profile', components: ALL, description: 'Everything in text, for a text-to-video generator.' },
  camera_movement: { target: 'shot', media: 'video', profile: 'video_profile', components: ['style', 'composition', 'camera_movement'], requires: ['camera_movement'], description: 'Camera move only (skipped when the movement is unknown).' },
  character_performance: { target: 'shot', media: 'video', profile: 'video_profile', components: ['style', 'characters', 'wardrobe', 'action', 'composition'], requires: ['characters'], description: 'Performance of the characters of a shot (skipped when the shot has none).' },
};
export const KIND_NAMES = Object.keys(KINDS);
export const kindsFor = (targetType) => KIND_NAMES.filter((k) => KINDS[k].target === targetType);

const FRAMING = { extreme_wide: 'extreme wide shot', wide: 'wide shot', full: 'full shot', medium_wide: 'medium wide shot', medium: 'medium shot', medium_close: 'medium close-up', close_up: 'close-up', extreme_close_up: 'extreme close-up', over_the_shoulder: 'over-the-shoulder shot', insert: 'insert shot' };
const ANGLE = { eye_level: 'eye-level angle', low: 'low angle', high: 'high angle', overhead: 'overhead angle', dutch: 'Dutch angle' };
const LENS = { wide: 'wide-angle lens', normal: 'normal lens', telephoto: 'telephoto lens', macro: 'macro lens', fisheye: 'fisheye lens' };
const MOVE = { static: 'static, locked-off camera', pan: 'the camera pans', tilt: 'the camera tilts', zoom: 'the lens zooms', dolly: 'the camera dollies', tracking: 'the camera tracks with the action', handheld: 'handheld camera', crane: 'crane camera movement' };
const LT = { natural: 'natural light', artificial: 'artificial light', mixed: 'mixed light', practical: 'practical lights', neon: 'neon light', firelight: 'firelight', moonlight: 'moonlight' };
const LQ = { hard: 'hard', soft: 'soft', high_key: 'high-key', low_key: 'low-key', flat: 'flat', dramatic: 'dramatic' };
const LD = { front: 'frontal', back: 'backlit', side: 'side-lit', top: 'top-lit', bottom: 'under-lit', ambient: 'ambient', mixed: 'mixed direction' };
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const end = (s) => { s = String(s).trim().replace(/[\s,;:]+$/, ''); return /[.!?]$/.test(s) ? s : `${s}.`; };
const lcFirst = (s) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const rank = { unknown: 0, observed: 1, inferred: 2, adapted: 3 };
const joinBasis = (bs) => { const b = bs.filter(Boolean); if (!b.length) return 'unknown'; return b.reduce((a, x) => (rank[x] > rank[a] ? x : a), 'observed'); };
const clauseOf = (name, locked) => (locked.length ? `${name}, fixed look: ${locked.map((l) => `${l.label} ${l.value}`).join('; ')}.` : '');
const mk = (component, o = {}) => ({ component, text: '', protected_text: '', sources: [], basis: 'unknown', flags: [], locked_literals: [], names: [], ...o });
const omit = (component, code, message) => mk(component, { flags: [{ code, message }] });
const named = (text, name) => (normLabel(text).includes(normLabel(name)) ? text : `${name}: ${text}`);
/** the description sentence of an asset; empty when the adaptation is just its name (nothing visual is known: the name is stated once, via the fixed-look clause or alone) */
const descSentence = (text, name) => (normLabel(text) === normLabel(name) ? '' : end(named(text, name)));

// ---------------------------------------------------------------- shots
function charactersComp(ctx, sd, style) {
  if (!sd.cast.length && !sd.background.length) return omit('characters', 'no_characters', 'no characters were observed in this shot');
  const lines = [], prot = [], sources = [], bases = [], literals = [], flags = [];
  for (const c of sd.cast) {
    let body, by;
    if (c.asset) {
      const ad = adaptationFor(ctx, c.asset, style);
      body = ad.text; by = ad.stored ? `adaptation@v${ad.version}` : 'template_fallback';
      sources.push({ type: 'asset', id: c.asset.id, field: by });
      bases.push('adapted');
      if (!ad.stored) flags.push({ code: 'adaptation_fallback', message: `${c.asset.id}: no stored adaptation for style ${style.id}; using the deterministic template over the source description` });
      const locked = getCanon(ctx.project, c.asset.id).locked.filter((l) => l.key !== 'signature_wardrobe');
      if (locked.length) { sources.push({ type: 'canon', id: c.asset.id, field: locked.map((l) => l.key).join(',') }); literals.push(...locked.map((l) => l.value)); }
      const clause = clauseOf(c.name, locked);
      lines.push([descSentence(body, c.name), clause].filter(Boolean).join(' ') || end(c.name));
      if (clause) prot.push(clause);
    } else {
      body = c.label; by = 'analysis_label';
      sources.push({ type: 'analysis', id: sd.shot.id, field: 'characters.label' });
      bases.push(c.basis === 'observed' ? 'observed' : 'inferred');
      flags.push({ code: 'no_canonical_asset', message: `"${c.label}" is not linked to a canonical character asset; only its label is used` });
      lines.push(end(body));
    }
  }
  if (sd.background.length) { lines.push(`Background figures: ${sd.background.map((b) => b.label).join('; ')}.`); sources.push({ type: 'analysis', id: sd.shot.id, field: 'characters.background' }); bases.push('observed'); }
  return mk('characters', { text: lines.join(' '), protected_text: prot.join(' '), sources, basis: joinBasis(bases), flags, locked_literals: literals, names: sd.cast.map((c) => c.name) });
}
function wardrobeComp(ctx, sd, style) {
  const lines = [], sources = [], bases = [], literals = [], prot = [], flags = [];
  for (const c of sd.cast) {
    const w = resolveWardrobe(ctx, sd.shot.id, c, { style });
    if (!w.text) { flags.push({ code: 'wardrobe_unknown', message: `${c.name}: wardrobe is not known for this shot` }); continue; }
    const v = w.variant_name ? ` (${w.variant_name})` : '';
    const line = `${c.name} wears${v} ${lcFirst(w.text.replace(/[.\s]+$/, ''))}.`;
    lines.push(line); sources.push(...w.sources); bases.push(w.basis);
    if (w.locked) { literals.push(w.text); prot.push(line); }
    if (w.rule === 'carried') flags.push({ code: 'wardrobe_carried', message: `${c.name}: wardrobe carried over from ${w.from_shot} (not observed in this shot)` });
  }
  if (!lines.length) return mk('wardrobe', { flags: flags.length ? flags : [{ code: 'no_wardrobe', message: 'no wardrobe information for this shot' }] });
  return mk('wardrobe', { text: lines.join(' '), protected_text: prot.join(' '), sources, basis: joinBasis(bases), flags, locked_literals: literals, names: sd.cast.filter((c) => lines.some((l) => l.startsWith(c.name))).map((c) => c.name) });
}
function propText(ctx, it, style) {
  if (!it.asset) return it.text;
  const ad = adaptationFor(ctx, it.asset, style);
  return ad.stored ? ad.text : it.text;
}
function locationComp(ctx, sd, style) {
  const parts = [], sources = [], bases = [], flags = [], literals = [], prot = [];
  const L = sd.location;
  if (L.asset) {
    const ad = adaptationFor(ctx, L.asset, style);
    parts.push(descSentence(ad.text, L.asset.name) || end(L.asset.name));
    sources.push({ type: 'asset', id: L.asset.id, field: ad.stored ? `adaptation@v${ad.version}` : 'template_fallback' }); bases.push('adapted');
    if (!ad.stored) flags.push({ code: 'adaptation_fallback', message: `${L.asset.id}: no stored adaptation for style ${style.id}; using the deterministic template` });
    const locked = getCanon(ctx.project, L.asset.id).locked;
    if (locked.length) { const cl = clauseOf(L.asset.name, locked); parts.push(cl); prot.push(cl); literals.push(...locked.map((l) => l.value)); sources.push({ type: 'canon', id: L.asset.id, field: locked.map((l) => l.key).join(',') }); }
  } else if (L.label) {
    parts.push(end(`Location: ${L.label.value}`)); sources.push({ type: 'analysis', id: sd.shot.id, field: 'location.label' }); bases.push(L.label.basis);
    flags.push({ code: 'no_canonical_asset', message: 'location is not linked to a canonical location asset (run locations consolidate / link one)' });
  }
  if (L.view_direction) { parts.push(end(`View: ${L.view_direction.value}`)); sources.push({ type: 'analysis', id: sd.shot.id, field: 'location.view_direction' }); bases.push(L.view_direction.basis); }
  const lists = [['Set dressing and props', sd.props], ['Vehicles', sd.vehicles], ['Creatures', sd.creatures]];
  for (const [lab, items] of lists) {
    if (!items.length) continue;
    parts.push(end(`${lab}: ${items.slice(0, 8).map((it) => propText(ctx, it, style)).join('; ')}`));
    for (const it of items.slice(0, 8)) { sources.push(it.asset ? { type: 'asset', id: it.asset.id, field: 'name' } : { type: 'analysis', id: sd.shot.id, field: lab.startsWith('Veh') ? 'vehicles' : 'props' }); bases.push(it.basis); }
  }
  if (!parts.length) return omit('location', 'no_location', 'no location was identified for this shot');
  return mk('location', { text: parts.join(' '), protected_text: prot.join(' '), sources, basis: joinBasis(bases), flags, locked_literals: literals, names: L.asset ? [L.asset.name] : [] });
}
function compositionComp(sd) {
  const a = sd.a;
  if (!a) return omit('composition', 'no_analysis', 'no analysis for this shot');
  const sources = [], bases = [], bits = [];
  const fr = known(a.camera.framing), an = known(a.camera.angle), ln = known(a.camera.lens_category);
  const cam = [fr && FRAMING[fr.value], an && ANGLE[an.value], ln && LENS[ln.value]].filter(Boolean);
  if (cam.length) { bits.push(end(cap(cam.join(', ')))); for (const [k, v] of [['framing', fr], ['angle', an], ['lens_category', ln]]) if (v) { sources.push({ type: 'analysis', id: sd.shot.id, field: `camera.${k}` }); bases.push(v.basis); } }
  const pos = sd.cast.filter((c) => c.position).map((c) => `${c.name}: ${c.position.value.replace(/[.\s]+$/, '')}`);
  if (pos.length) { bits.push(end(`Positions in frame: ${pos.join('; ')}`)); sources.push({ type: 'analysis', id: sd.shot.id, field: 'characters.position' }); sd.cast.filter((c) => c.position).forEach((c) => bases.push(c.position.basis)); }
  const fg = known(a.foreground), bg = known(a.background);
  if (fg) { bits.push(end(`Foreground: ${fg.value}`)); sources.push({ type: 'analysis', id: sd.shot.id, field: 'foreground' }); bases.push(fg.basis); }
  if (bg) { bits.push(end(`Background: ${bg.value}`)); sources.push({ type: 'analysis', id: sd.shot.id, field: 'background' }); bases.push(bg.basis); }
  if (!bits.length) return omit('composition', 'composition_unknown', 'framing, angle, positions and foreground/background are all unknown');
  return mk('composition', { text: bits.join(' '), sources, basis: joinBasis(bases) });
}
function actionComp(sd) {
  const lines = [], bases = [];
  for (const c of sd.cast) {
    const act = c.action?.value.replace(/[.\s]+$/, ''), ex = c.expression?.value.replace(/[.\s]+$/, '');
    if (!act && !ex) continue;
    lines.push(end(`${c.name}: ${[act, ex && `expression: ${ex}`].filter(Boolean).join('; ')}`));
    if (act) bases.push(c.action.basis); if (ex) bases.push(c.expression.basis);
  }
  if (!lines.length) return omit('action', 'action_unknown', sd.cast.length ? 'character action and expression are unknown (no temporal evidence or not stated)' : 'no characters');
  return mk('action', { text: lines.join(' '), sources: [{ type: 'analysis', id: sd.shot.id, field: 'characters.action' }], basis: joinBasis(bases) });
}
function movementComp(sd) {
  const m = known(sd.a?.camera?.movement);
  if (!m) return omit('camera_movement', 'camera_movement_unknown', 'camera movement is unknown: no movement is asserted in any prompt');
  return mk('camera_movement', { text: end(cap(MOVE[m.value] ?? m.value)), sources: [{ type: 'analysis', id: sd.shot.id, field: 'camera.movement' }], basis: m.basis });
}
function lightingComp(sd) {
  const a = sd.a;
  if (!a) return omit('lighting', 'no_analysis', 'no analysis for this shot');
  const tod = known(a.time_of_day), t = known(a.lighting.type), q = known(a.lighting.quality), d = known(a.lighting.direction);
  const bits = [], bases = [], sources = [];
  if (tod) { bits.push(cap(tod.value.replace(/_/g, ' '))); bases.push(tod.basis); sources.push({ type: 'analysis', id: sd.shot.id, field: 'time_of_day' }); }
  const l = [t && LT[t.value], q && `${LQ[q.value]} quality`, d && `${LD[d.value]} direction`].filter(Boolean);
  for (const [k, v] of [['type', t], ['quality', q], ['direction', d]]) if (v) { bases.push(v.basis); sources.push({ type: 'analysis', id: sd.shot.id, field: `lighting.${k}` }); }
  if (!bits.length && !l.length) return omit('lighting', 'lighting_unknown', 'time of day and lighting are unknown');
  return mk('lighting', { text: end(`${bits.join('')}${bits.length && l.length ? '. ' : ''}${l.length ? cap(l.join(', ')) : ''}`.replace(/\.\s*\./g, '.')), sources, basis: joinBasis(bases) });
}
function continuityComp(ctx, sd, style) {
  const c = continuityForShot(ctx, sd.shot.id, { style });
  if (!c.requirements.length) return omit('continuity', 'no_continuity', c.skipped_reason ?? 'nothing carries over from the previous shot');
  return mk('continuity', { text: continuityText(c), sources: [{ type: 'shot', id: c.prev_shot_id, field: 'continuity' }], basis: joinBasis(c.requirements.map((r) => r.basis)), flags: c.warnings.map((w) => ({ code: w.kind, message: w.message })) });
}
const styleComp = (style, targetId) => mk('style', { text: style.rendered, sources: [{ type: 'style', id: style.id, field: `version ${style.version}` }], basis: 'adapted' });

export function buildShotComponents(ctx, shotId, style) {
  const sd = shotData(ctx, shotId);
  if (!sd) return null;
  const list = [styleComp(style), locationComp(ctx, sd, style), charactersComp(ctx, sd, style), wardrobeComp(ctx, sd, style), compositionComp(sd), actionComp(sd), movementComp(sd), lightingComp(sd), continuityComp(ctx, sd, style)];
  return list.map((c, i) => ({ ...c, ord: i }));
}

// ---------------------------------------------------------------- assets
export function buildAssetComponents(ctx, assetId, style) {
  const asset = requireAsset(ctx.project, assetId);
  const out = [styleComp(style)];
  if (asset.type === 'character') {
    const ad = adaptationFor(ctx, asset, style);
    const locked = getCanon(ctx.project, asset.id).locked.filter((l) => l.key !== 'signature_wardrobe');
    const clause = clauseOf(asset.name, locked);
    const sources = [{ type: 'asset', id: asset.id, field: ad.stored ? `adaptation@v${ad.version}` : 'template_fallback' }];
    if (locked.length) sources.push({ type: 'canon', id: asset.id, field: locked.map((l) => l.key).join(',') });
    out.push(mk('location', { flags: [{ code: 'not_applicable', message: 'character prompt' }] }));
    out.push(mk('characters', { text: [descSentence(ad.text, asset.name), clause].filter(Boolean).join(' ') || end(asset.name), protected_text: clause, sources, basis: 'adapted', locked_literals: locked.map((l) => l.value), names: [asset.name], flags: ad.stored ? [] : [{ code: 'adaptation_fallback', message: 'no stored adaptation for this style; using the deterministic template over the source description' }] }));
    const lockedW = getCanon(ctx.project, asset.id).locked.find((l) => l.key === 'signature_wardrobe');
    const obs = observedWardrobes(ctx.project, asset.id);
    if (lockedW) { const line = `${asset.name} wears ${lcFirst(lockedW.value)}.`; out.push(mk('wardrobe', { text: line, protected_text: line, sources: [{ type: 'canon', id: asset.id, field: 'signature_wardrobe' }], basis: 'adapted', locked_literals: [lockedW.value] })); }
    else if (obs.length) out.push(mk('wardrobe', { text: `${asset.name} wears ${lcFirst(obs[0].text.replace(/[.\s]+$/, ''))}.`, sources: [{ type: 'analysis', id: asset.id, field: `characters.wardrobe (most common of ${obs.length}, ${obs[0].shots.length} shot(s))` }], basis: obs[0].basis === 'observed' ? 'observed' : 'inferred', flags: obs.length > 1 ? [{ code: 'wardrobe_variants', message: `${obs.length} different outfits were observed; the most frequent is used (create wardrobe variants to prompt the others)` }] : [] }));
    else out.push(omit('wardrobe', 'no_wardrobe', 'no wardrobe was observed for this character'));
  } else if (LOCATION_TYPES.includes(asset.type)) {
    const ad = adaptationFor(ctx, asset, style);
    const locked = getCanon(ctx.project, asset.id).locked;
    const clause = clauseOf(asset.name, locked);
    out.push(mk('location', { text: [descSentence(ad.text, asset.name), clause].filter(Boolean).join(' ') || end(asset.name), protected_text: clause, sources: [{ type: 'asset', id: asset.id, field: ad.stored ? `adaptation@v${ad.version}` : 'template_fallback' }, ...(locked.length ? [{ type: 'canon', id: asset.id, field: locked.map((l) => l.key).join(',') }] : [])], basis: 'adapted', locked_literals: locked.map((l) => l.value), names: [asset.name], flags: ad.stored ? [] : [{ code: 'adaptation_fallback', message: 'no stored adaptation for this style; using the deterministic template' }] }));
    out.push(omit('characters', 'not_applicable', 'location prompt'), omit('wardrobe', 'not_applicable', 'location prompt'));
    const prof = getLocationProfile(ctx.project, asset.id);
    const tod = Object.entries(prof.organized.by_time_of_day).sort((a, b) => b[1].length - a[1].length)[0]?.[0];
    const lt = Object.entries(prof.organized.by_lighting).sort((a, b) => b[1].length - a[1].length)[0]?.[0];
    const bits = [tod && cap(tod), lt && LT[lt] && cap(LT[lt])].filter(Boolean);
    out.push(omit('composition', 'directive', 'set by the prompt kind'));
    out.push(bits.length ? mk('lighting', { text: end(`Most often seen: ${bits.join(', ').toLowerCase()}`), sources: [{ type: 'location_profile', id: asset.id, field: 'organized.by_time_of_day,by_lighting' }], basis: 'observed' }) : omit('lighting', 'lighting_unknown', 'no time of day or lighting was observed for this location'));
  } else return null;
  const have = new Set(out.map((c) => c.component));
  for (const k of ALL) if (!have.has(k)) out.push(omit(k, 'not_applicable', 'not used by asset prompts'));
  return ALL.map((k, i) => ({ ...out.find((c) => c.component === k), ord: i }));
}

export function buildComponents(ctx, targetType, targetId, style) {
  return targetType === 'shot' ? buildShotComponents(ctx, targetId, style) : buildAssetComponents(ctx, targetId, style);
}

// ---------------------------------------------------------------- storage
const machineHash = (c) => hashObject({ t: c.text || '', p: c.protected_text || '', l: c.locked_literals ?? [] });
const rowView = (r) => ({ component: r.component, label: COMPONENT_LABELS[r.component], ord: r.ord, text: r.text ?? '', machine_text: r.machine_text ?? '', protected_text: r.protected_text ?? '', sources: unj(r.sources, []), basis: r.basis, flags: unj(r.flags, []), enabled: !!r.enabled, edited: !!r.edited, needs_review: !!r.needs_review, omitted: !(r.text ?? '').trim(), updated_at: r.updated_at });
export function storedComponents(project, targetType, targetId) {
  return project.db.all('SELECT * FROM prompt_components WHERE target_type=? AND target_id=? ORDER BY ord', targetType, targetId);
}
/**
 * Write freshly built machine components. A user-edited component keeps the user's text; if the machine text changed meanwhile it is flagged
 * needs_review. The `enabled` toggle is never touched. Returns { changed: [component...], review: [component...] }.
 */
export function syncComponents(project, targetType, targetId, built) {
  const out = { changed: [], review: [] };
  const have = new Map(storedComponents(project, targetType, targetId).map((r) => [r.component, r]));
  project.db.tx(() => {
    for (const c of built) {
      const h = machineHash(c);
      const r = have.get(c.component);
      const srcJson = j({ refs: c.sources, locked_literals: c.locked_literals ?? [], names: c.names ?? [] });
      if (!r) {
        project.db.run(`INSERT INTO prompt_components(target_type,target_id,component,ord,machine_text,text,sources,basis,flags,protected_text,enabled,edited,needs_review,hash,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,0,0,?,?)`,
          targetType, targetId, c.component, c.ord, c.text, c.text, srcJson, c.basis, j(c.flags), c.protected_text, h, now());
        out.changed.push(c.component);
      } else if (r.hash !== h || r.sources !== srcJson || r.basis !== c.basis || r.flags !== j(c.flags)) {
        const edited = !!r.edited;
        const reviewNeeded = edited && r.hash !== h;
        project.db.run(`UPDATE prompt_components SET ord=?, machine_text=?, text=?, sources=?, basis=?, flags=?, protected_text=?, needs_review=?, hash=?, updated_at=? WHERE target_type=? AND target_id=? AND component=?`,
          c.ord, c.text, edited ? r.text : c.text, srcJson, c.basis, j(c.flags), edited ? r.protected_text : c.protected_text, reviewNeeded ? 1 : r.needs_review, h, now(), targetType, targetId, c.component);
        if (r.hash !== h) out.changed.push(c.component);
        if (reviewNeeded) out.review.push(c.component);
      }
    }
  });
  return out;
}
export function componentViews(project, targetType, targetId) {
  return storedComponents(project, targetType, targetId).map((r) => { const v = rowView(r); const s = unj(r.sources, {}); v.sources = s.refs ?? []; v.locked_literals = s.locked_literals ?? []; v.names = s.names ?? []; return v; });
}
/** user edit of a component: text and/or enabled. text '' + reset=true restores the machine text. */
export function editComponent(project, targetType, targetId, component, { text, enabled, reset } = {}) {
  const r = project.db.get('SELECT * FROM prompt_components WHERE target_type=? AND target_id=? AND component=?', targetType, targetId, component);
  if (!r) throw Object.assign(new Error(`No stored component "${component}" for ${targetId}; generate prompts first`), { code: 'NOT_FOUND', status: 404 });
  if (text !== undefined && typeof text !== 'string') throw Object.assign(new Error('text must be a string'), { code: 'BAD_REQUEST', status: 400 });
  if (enabled !== undefined && typeof enabled !== 'boolean') throw Object.assign(new Error('enabled must be true or false'), { code: 'BAD_REQUEST', status: 400 });
  project.db.tx(() => {
    if (reset) project.db.run('UPDATE prompt_components SET text=machine_text, protected_text=COALESCE(protected_text,\'\'), edited=0, needs_review=0, updated_at=? WHERE target_type=? AND target_id=? AND component=?', now(), targetType, targetId, component);
    if (text !== undefined && !reset) project.db.run(`UPDATE prompt_components SET text=?, edited=1, needs_review=0, protected_text=CASE WHEN ?=machine_text THEN protected_text ELSE '' END, updated_at=? WHERE target_type=? AND target_id=? AND component=?`, text.trim(), text.trim(), now(), targetType, targetId, component);
    if (enabled !== undefined) project.db.run('UPDATE prompt_components SET enabled=?, updated_at=? WHERE target_type=? AND target_id=? AND component=?', enabled ? 1 : 0, now(), targetType, targetId, component);
  });
  project.emit('prompts.components', { target_type: targetType, target_id: targetId, component });
  return componentViews(project, targetType, targetId).find((c) => c.component === component);
}
/** effective components for assembly: stored edits/toggles overlaid on fresh machine output (so staleness compares like with like) */
export function overlay(project, targetType, targetId, built) {
  const stored = new Map(storedComponents(project, targetType, targetId).map((r) => [r.component, r]));
  return built.map((c) => {
    const r = stored.get(c.component);
    const edited = !!r?.edited;
    return { component: c.component, text: edited ? r.text : c.text, protected_text: edited ? (r.protected_text ?? '') : c.protected_text, enabled: r ? !!r.enabled : true, edited, basis: c.basis, sources: c.sources, flags: c.flags, locked_literals: edited ? [] : c.locked_literals, names: c.names ?? [], machine_hash: machineHash(c) };
  });
}
export { machineHash };
