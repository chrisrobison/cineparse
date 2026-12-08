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
];
