// URL generators for the parity run. Each takes { node(path) -> json } and returns request paths.
// Add a generator here whenever a route moves to PHP (api/src/routes/*.php).
const projects = async ({ node }) => (await node('/api/projects')).projects.map((p) => p.slug);

export const CASES = [
  async () => ['/api/projects'],
  async (c) => {
    const out = [];
    for (const p of await projects(c)) {
      const P = `/api/projects/${p}`;
      const src = (await c.node(`${P}/sources`)).sources;
      out.push(`${P}/sources`, ...src.map((s) => `${P}/sources/${s.id}`));
      const shots = (await c.node(`${P}/shots?limit=5000&frames=0`)).shots;
      const ids = [0, 1, 2, Math.floor(shots.length / 2), shots.length - 1].filter((i) => shots[i]).map((i) => shots[i].id);
      out.push(`${P}/shots`, `${P}/shots?limit=5000`, `${P}/shots?limit=5000&frames=0`, `${P}/shots?limit=3&offset=2`, `${P}/shots?limit=0`, `${P}/shots?limit=99999`,
        `${P}/shots?review_status=auto`, `${P}/shots?review_status=reviewed`, `${P}/shots?transition=dissolve`, `${P}/shots?transition=cut`,
        `${P}/shots?min_duration=2&max_duration=6&limit=50`, `${P}/shots?from=10&to=60`, `${P}/shots?q=shot_00&limit=5`, `${P}/shots?q=%25`,
        `${P}/shots?has_frames=true&limit=5`, `${P}/shots?has_frames=false&limit=5`, `${P}/shots?has_analysis=true&limit=20`, `${P}/shots?has_analysis=false&limit=20`,
        `${P}/shots?needs_review=true&limit=20`, `${P}/shots?needs_review=false&limit=20`, `${P}/shots?unassigned=true&limit=20`, `${P}/shots?unassigned=false&limit=20`,
        `${P}/shots?analysis_status=done&limit=20`, `${P}/shots?location=space&limit=20`, `${P}/shots?character=fry&limit=20`, `${P}/shots?prop=pizza&limit=20`,
        `${P}/shots?framing=Wide&limit=20`, `${P}/shots?framing=wide&limit=20`, `${P}/shots?angle=eye_level&limit=20`, `${P}/shots?time_of_day=night&limit=20`,
        `${P}/shots?movement=static&limit=20`, `${P}/shots?lighting=flat&limit=20`, `${P}/shots?interior_exterior=interior&limit=20`,
        ...src.map((s) => `${P}/shots?source=${s.id}&limit=10`), `${P}/shots?source=nope`,
        ...ids.map((i) => `${P}/shots/${i}`));
      const scenes = (await c.node(`${P}/scenes`)).scenes ?? [];
      for (const s of scenes.slice(0, 3)) out.push(`${P}/shots?scene=${s.id}&limit=30`);
      const assets = (await c.node(`${P}/catalog/assets`)).assets ?? [];
      for (const a of assets.slice(0, 3)) out.push(`${P}/shots?asset=${a.id}&limit=30`);
      out.push(`${P}/stage-runs`, `${P}/stage-runs?limit=5`, `${P}/stage-runs?stage=detect`, `${P}/stage-runs?status=done&limit=10`, `${P}/stage-runs?scope=x`, `${P}/stage-runs?limit=5000`,
        `${P}/log`, `${P}/log?limit=10`, `${P}/log?since=5&limit=10`, `${P}/log?type=log&limit=10`, `${P}/log?limit=5000`);
    }
    return out;
  },

  // ---- tranche B: scenes, sequences, catalog, dialogue, audit
  async (c) => {
    const out = [];
    for (const p of await projects(c)) {
      const P = `/api/projects/${p}`;
      const src = (await c.node(`${P}/sources`)).sources;
      const scenes = (await c.node(`${P}/scenes?include_merged=true`)).scenes ?? [];
      const seqs = (await c.node(`${P}/sequences`)).sequences ?? [];
      out.push(`${P}/scenes`, `${P}/scenes?detail=1`, `${P}/scenes?include_merged=true`, `${P}/scenes?include_merged=false`, `${P}/scenes?detail=1&include_merged=true`,
        ...src.map((s) => `${P}/scenes?source=${s.id}`), ...seqs.slice(0, 3).map((s) => `${P}/scenes?sequence=${s.id}`),
        `${P}/scenes/boundaries`, `${P}/scenes/boundaries?decision=cut`, `${P}/scenes/boundaries?decision=same`, ...src.map((s) => `${P}/scenes/boundaries?source=${s.id}`),
        `${P}/scenes/unassigned`, `${P}/sequences`, `~${P}/scenes/scene_nope`,
        ...scenes.slice(0, 40).map((s) => `${P}/scenes/${s.id}`));
      const merged = scenes.filter((s) => s.merged_into).slice(0, 3); out.push(...merged.map((s) => `${P}/scenes/${s.id}`));

      const assets = (await c.node(`${P}/catalog/assets?include_merged=true`)).assets ?? [];
      out.push(`${P}/catalog/assets`, `${P}/catalog/assets?include_merged=true`, `${P}/catalog/assets?include_merged=false`, `${P}/catalog/assets?q=fry`, `${P}/catalog/assets?q=a`,
        `${P}/catalog/assets?type=character`, `${P}/catalog/assets?type=location`, `${P}/catalog/assets?type=prop`, `${P}/catalog/assets?type=vehicle`, `~${P}/catalog/assets?type=bogus`,
        `${P}/catalog/assets?status=proposed`, `${P}/catalog/assets?status=confirmed`, `${P}/catalog/assets?status=rejected`, `~${P}/catalog/assets?status=bogus`,
        `${P}/catalog/assets?parent_id=${assets[0]?.id}`, `${P}/catalog/aliases`, `${P}/catalog/proposals`, `${P}/catalog/proposals?status=open`, `${P}/catalog/proposals?status=dismissed`,
        `${P}/catalog/proposals?type=character`, `${P}/catalog/auto-merges`, `${P}/catalog/auto-merges?status=all`, `${P}/catalog/auto-merges?status=`, `${P}/catalog/auto-merges?limit=2`,
        `~${P}/catalog/assets/asset_nope`, `${P}/audit`, `${P}/audit?limit=5`, `${P}/audit?entity_type=asset&limit=20`);
      for (const a of assets.slice(0, 25)) out.push(`${P}/catalog/assets/${a.id}`, `${P}/catalog/assets/${a.id}/history?limit=5`, `${P}/catalog/proposals?asset=${a.id}`);
      for (const a of assets.filter((x) => x.merged_into).slice(0, 3)) out.push(`${P}/catalog/assets/${a.id}`, `${P}/catalog/assets/${a.id}/history`);

      out.push(`${P}/dialogue`, `${P}/dialogue?with_shots=1`, `${P}/dialogue?with_shots=1&limit=1000&offset=0`, `${P}/dialogue?limit=2&offset=1`, `${P}/dialogue?q=the`, `${P}/dialogue?kind=speech`,
        `${P}/dialogue?edited=true`, `${P}/dialogue?edited=false`, `${P}/dialogue?from=5&to=60`, `${P}/dialogue?speaker=unknown`, `${P}/dialogue?shot=shot_0001`, `~${P}/dialogue?shot=nope`,
        `${P}/speakers`, ...src.map((s) => `${P}/speakers?source=${s.id}`), `${P}/dialogue?limit=99999`);
    }
    return out;
  },

  // ---- tranche C: takes, media, series links
  async (c) => {
    const out = [];
    for (const p of await projects(c)) {
      const P = `/api/projects/${p}`;
      const takes = (await c.node(`${P}/takes`)).takes ?? [];
      const media = (await c.node(`${P}/media`)).media ?? [];
      out.push(`${P}/takes`, `${P}/takes?kind=video`, `${P}/takes?kind=keyframe`, `${P}/takes?status=pending`, `${P}/takes?status=approved`, `${P}/takes?chosen=true`, `${P}/takes?chosen=false`,
        `${P}/takes?chosen=`, `~${P}/takes/take_nope`, `~${P}/media/media_nope`, `${P}/media`, `${P}/media?limit=3&offset=1`, `${P}/media?kind=generated`, `${P}/media?media_type=video`, `${P}/media?media_type=image`,
        `${P}/series/links`, `~${P}/shots/shot_nope/takes`);
      for (const t of takes.slice(0, 15)) out.push(`${P}/takes/${t.id}`, `${P}/takes?shot=${t.shot_id}`, `${P}/shots/${t.shot_id}/takes`, `${P}/media?shot=${t.shot_id}`);
      for (const m of media.slice(0, 15)) out.push(`${P}/media/${m.id}`, `${P}/media?asset=${m.asset_id}`);
      const shots = (await c.node(`${P}/shots?limit=3&frames=0`)).shots ?? [];
      for (const s of shots) out.push(`${P}/shots/${s.id}/takes`);
    }
    return out;
  },
];
