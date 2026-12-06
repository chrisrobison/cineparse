import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir, cleanup, newWorkspace } from './helpers.js';
import { startServer } from '../src/server/server.js';

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

let dir, srv, base;
before(async () => {
  dir = tmpDir('vs-web-');
  srv = await startServer({ port: 0, workspace: newWorkspace(dir) });
  base = `http://127.0.0.1:${srv.port}`;
});
after(async () => { await srv.close(); cleanup(dir); });

test('web/index.html exists and every file under web/ is served with the right content type', async () => {
  assert.ok(existsSync(join(WEB, 'index.html')), 'web/index.html');
  const files = walk(WEB).filter((f) => TYPES[extname(f)]);
  assert.ok(files.length > 20, 'expected the frontend modules');
  const root = await fetch(`${base}/`);
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type'), /text\/html/);
  for (const f of files) {
    const url = '/' + relative(WEB, f).split(sep).join('/');
    const r = await fetch(base + url);
    assert.equal(r.status, 200, url);
    assert.ok(r.headers.get('content-type').startsWith(TYPES[extname(f)]), `${url}: ${r.headers.get('content-type')}`);
    assert.equal((await r.text()).length > 0, statSync(f).size > 0, `${url}: body`);
  }
});

test('static import graph: every relative import resolves to an existing file and everything is reachable from index.html', () => {
  const html = readFileSync(join(WEB, 'index.html'), 'utf8');
  const entries = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => resolve(WEB, m[1]));
  assert.ok(entries.length, 'index.html loads a module');
  for (const m of html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)) assert.ok(existsSync(resolve(WEB, m[1])), `css ${m[1]}`);
  const seen = new Set(), missing = [];
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"()]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(re)) {
      const spec = m[1] || m[2];
      assert.ok(spec.startsWith('.') || spec.startsWith('/'), `${relative(WEB, file)}: bare import "${spec}" (no build system, no npm deps)`);
      const target = spec.startsWith('/') ? join(WEB, spec) : resolve(dirname(file), spec);
      if (!existsSync(target)) { missing.push(`${relative(WEB, file)} -> ${spec}`); continue; }
      visit(target);
    }
  };
  entries.forEach(visit);
  assert.deepEqual(missing, []);
  assert.ok(seen.size > 20, `import graph walked ${seen.size} modules`);
  const orphans = walk(join(WEB, 'js')).filter((f) => f.endsWith('.js') && !seen.has(f));
  assert.deepEqual(orphans.map((f) => relative(WEB, f)), [], 'unreachable modules');
});

const PHASE2 = [
  'js/sem.js', 'js/ai-run.js', 'js/util/fmt.js', 'css/phase2.css',
  'js/components/vs-dialog.js', 'js/components/vs-ai-run.js', 'js/components/vs-ai-page.js',
  'js/components/vs-scenes-page.js', 'js/components/vs-assets-page.js', 'js/components/vs-asset-detail.js',
  'js/components/vs-dialogue-page.js',
];

test('phase 2 modules exist, are linked from index.html or the import graph, and define their custom elements', () => {
  const html = readFileSync(join(WEB, 'index.html'), 'utf8');
  assert.match(html, /css\/phase2\.css/);
  for (const f of PHASE2) assert.ok(existsSync(join(WEB, f)), f);
  const main = readFileSync(join(WEB, 'js/main.js'), 'utf8');
  for (const f of PHASE2.filter((p) => p.endsWith('.js') && p.includes('components/'))) {
    assert.ok(main.includes('./' + f.slice(3)), `main.js imports ${f}`);
    const src = readFileSync(join(WEB, f), 'utf8');
    assert.match(src, /customElements\.define\(\s*'vs-[a-z-]+'/, `${f} defines an element`);
  }
});

test('phase 2 UI never uses blocking browser dialogs', () => {
  for (const f of walk(join(WEB, 'js')).filter((p) => p.endsWith('.js'))) {
    const src = readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /(?<![.\w])(alert|confirm|prompt)\(/, `${relative(WEB, f)} uses alert/confirm/prompt`);
  }
});

const PHASE3 = [
  'js/prod.js', 'js/util/clip.js', 'js/util/import-media.js', 'css/phase3.css',
  'js/components/vs-production-page.js', 'js/components/vs-original-ref.js', 'js/components/vs-prompt-panel.js', 'js/components/vs-takes-panel.js',
  'js/components/vs-compare-panel.js', 'js/components/vs-job-bar.js', 'js/components/vs-styles-page.js', 'js/components/vs-continuity-page.js',
  'js/components/vs-storyboard-page.js', 'js/components/vs-profiles-page.js', 'js/components/vs-prompts-page.js', 'js/components/vs-media-page.js',
  'js/components/vs-canon-panel.js', 'js/components/vs-prod-pipeline.js',
];

test('phase 3 modules exist, are imported by main.js, and define their custom elements', () => {
  const html = readFileSync(join(WEB, 'index.html'), 'utf8');
  assert.match(html, /css\/phase3\.css/);
  const main = readFileSync(join(WEB, 'js/main.js'), 'utf8');
  for (const f of PHASE3) {
    assert.ok(existsSync(join(WEB, f)), f);
    if (f.includes('components/')) {
      assert.match(readFileSync(join(WEB, f), 'utf8'), /customElements\.define\(\s*'vs-[a-z-]+'/, `${f} defines an element`);
    }
  }
  for (const f of PHASE3.filter((p) => p.includes('components/') && !p.includes('vs-production-page'))) assert.ok(main.includes('./' + f.slice(3)) || /import '\.\/components\//.test(main), `main.js reaches ${f}`);
});

test('phase 3 routes: every new page has a custom element in vs-app and a sidebar entry', () => {
  const app = readFileSync(join(WEB, 'js/components/vs-app.js'), 'utf8');
  const side = readFileSync(join(WEB, 'js/components/vs-sidebar.js'), 'utf8');
  for (const p of ['production', 'prompts', 'generated', 'styles', 'continuity', 'storyboard', 'profiles']) {
    assert.match(app, new RegExp(`${p}:\\s*'vs-[a-z-]+'`), `PAGE_TAG has ${p}`);
    assert.ok(side.includes(`'${p}'`), `sidebar lists ${p}`);
  }
});

test('phase 3 never advertises generation as working (Phase 4 stays disabled)', () => {
  const src = readFileSync(join(WEB, 'js/components/vs-media-page.js'), 'utf8');
  assert.match(src, /Phase 4/);
  assert.match(src, /disabled title="Phase 4/);
});

test('browser-verification fixes stay in place (job bar cancel, confirm above dialogs, active prompt per profile, take picker, remembered take)', () => {
  const rd = (f) => readFileSync(join(WEB, f), 'utf8');
  assert.match(rd('js/components/vs-job-bar.js'), /data-a="cancel"/, 'inline job bar offers Cancel');
  assert.match(rd('css/base.css'), /vs-confirm \.modal-back\s*\{\s*z-index:\s*210/, 'confirm renders above a dialog that opened it');
  assert.match(rd('js/prod.js'), /promptsOf[\s\S]{0,900}profile/i, 'promptsOf picks among per-profile active prompts');
  assert.match(rd('js/components/vs-canon-panel.js'), /data-a="ref-take"/, 'reference from a generated take');
  assert.match(rd('js/components/vs-takes-panel.js'), /rememberTake/, 'selected take is remembered per shot');
  assert.doesNotMatch(rd('js/components/vs-prod-pipeline.js'), /runJob\(\(\) => api\.adaptGenerate/, 'template adaptation is synchronous, not a job');
});

test('take routes: #/project/x/production/<shot>/<take>[/wipe] round-trips; take belongs to its shot; every form control gets a name', async () => {
  Object.assign(globalThis, { window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) }, location: { hash: '' }, history: { replaceState() {} }, localStorage: { getItem: () => null, setItem() {} }, document: { addEventListener() {}, querySelector: () => null, getElementById: () => null, documentElement: { style: {} } } });
  const { parseHash, buildHash } = await import('../web/js/store.js');
  assert.deepEqual(parseHash('#/project/p/production/shot_0004/take_003/wipe'), { page: 'production', slug: 'p', shotId: 'shot_0004', entity: null, takeId: 'take_003', cmpMode: 'wipe' });
  assert.deepEqual(parseHash('#/project/p/production/shot_0004/take_003'), { page: 'production', slug: 'p', shotId: 'shot_0004', entity: null, takeId: 'take_003', cmpMode: null });
  assert.equal(parseHash('#/project/p/production/shot_0004/take_003/bogus').cmpMode, null);
  assert.equal(parseHash('#/project/p/shots/shot_0004/take_003').takeId, null, 'only the production page carries a take');
  assert.equal(buildHash({ page: 'production', slug: 'p', shotId: 'shot_0004', takeId: 'take_003', cmpMode: 'wipe' }), '#/project/p/production/shot_0004/take_003/wipe');
  assert.equal(buildHash({ page: 'production', slug: 'p', shotId: 'shot_0004', takeId: 'take_003', cmpMode: 'side' }), '#/project/p/production/shot_0004/take_003');
  assert.equal(buildHash({ page: 'production', slug: 'p', shotId: null, takeId: 'take_003' }), '#/project/p/production', 'no take without a shot');
  const src = readFileSync(join(WEB, 'js/main.js'), 'utf8');
  assert.match(src, /watchFieldNames\(\)/, 'form controls without id/name are named at runtime');
});

test('phase 4: pages, elements and stylesheet are wired', () => {
  const rd = (f) => readFileSync(join(WEB, f), 'utf8');
  assert.match(rd('index.html'), /css\/phase4\.css/);
  const main = rd('js/main.js');
  for (const f of ['vs-gen-modal', 'vs-gen-jobs', 'vs-gen-page', 'vs-validation', 'vs-assembly-page', 'vs-batch-page']) {
    assert.match(main, new RegExp(f), `${f} imported`);
    assert.ok(existsSync(join(WEB, `js/components/${f}.js`)), `${f} exists`);
  }
  const app = rd('js/components/vs-app.js');
  for (const t of ['vs-gen-page', 'vs-assembly-page', 'vs-batch-page', 'vs-gen-modal']) assert.match(app, new RegExp(t));
  assert.match(rd('js/store.js'), /source === 'generation'/, 'generation job.* events are not mistaken for app jobs');
});

test('phase 4 safety: single spend path needs an estimate id, credits are never dollars, no native dialogs', () => {
  const rd = (f) => readFileSync(join(WEB, f), 'utf8');
  assert.match(rd('js/api.js'), /genSubmit:\s*\(s,\s*confirm_estimate_id\)/);
  const callers = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (n.endsWith('.js')) callers.push(p); } };
  walk(join(WEB, 'js'));
  for (const p of callers) {
    const src = readFileSync(p, 'utf8');
    if (!p.endsWith(`${sep}api.js`) && /api\.genSubmit\(/.test(src)) assert.match(src, /api\.genSubmit\([^)]*(estimate_id|\.id|est\w*)/, `${relative(WEB, p)} submits without an estimate id`);
    assert.doesNotMatch(src, /(^|[^.\w])(alert|confirm|prompt)\(/m, `${relative(WEB, p)} uses a native dialog`);
  }
  for (const f of ['js/gen.js', 'js/components/vs-gen-modal.js', 'js/components/vs-gen-page.js', 'js/components/vs-batch-page.js']) assert.doesNotMatch(rd(f), /\$\s*\$\{[^}]*credit|credits?\s*\(\$\)|\$\{[^}]*credits?[^}]*\}\s*USD/i, `${f} shows credits as dollars`);
  const modal = rd('js/components/vs-gen-modal.js');
  assert.match(modal, /genSubmit\([^)]*estimate_id|genSubmit\([^)]*\.id/, 'submit passes the estimate id');
  assert.match(modal, /confirmDialog/, 'a second explicit confirm precedes submit');
});

test('phase 4 browser-verification fixes stay in place', () => {
  const rd = (f) => readFileSync(join(WEB, f), 'utf8');
  assert.doesNotMatch(rd('js/components/vs-gen-page.js'), /capBlocked \|\| gen\.capHit/, 'the cap banner must follow waiting jobs, not a stale cap.hit event');
  assert.match(rd('js/components/vs-assembly-page.js'), /Assembly cancelled/, 'a cancelled assembly is not reported as a failure');
  assert.match(rd('js/components/vs-assembly-page.js'), /if \(state\.slug\) go\(\)/, 'a deep-link reload waits for the project before calling the API');
  assert.match(rd('js/components/vs-batch-page.js'), /global_cap\?\.global_cap/, 'aggregated estimate shows the global cap value, not the cap status object');
  assert.doesNotMatch(rd('js/components/vs-batch-page.js'), /SPEND_STAGES = new Set\(\['adaptations_generate'/, 'template adaptation is free');
  assert.match(rd('js/components/vs-gen-modal.js'), /source_frame/, 'no chosen keyframe defaults the start frame to the source frame');
  assert.match(rd('js/components/vs-gen-modal.js'), /async confirmSpend\(\)/);
});

test('docs name the real global limits route', () => {
  const api = readFileSync(join(dirname(WEB), 'docs/API.md'), 'utf8');
  assert.doesNotMatch(api, /PUT \/api\/providers\/limits/);
  assert.match(api, /PUT \/api\/ai\/limits/);
});

test('transport buttons are never rebuilt on every paint (regression: Pause click lost while playing)', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'js');
  for (const f of ['vs-player.js', 'vs-original-ref.js', 'vs-compare-panel.js']) {
    const src = readFileSync(join(root, 'components', f), 'utf8');
    assert.doesNotMatch(src, /\.innerHTML\s*=\s*icon\(/, `${f} must use setIcon (idempotent), not innerHTML = icon()`);
    assert.match(src, /setIcon\(/, `${f} uses setIcon`);
  }
  const dom = readFileSync(join(root, 'util', 'dom.js'), 'utf8');
  assert.match(dom, /export function setIcon[\s\S]*dataset\.icon === key\) return/);
});
