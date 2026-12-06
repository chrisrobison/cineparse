// Local HTTP mock of an OpenAI-compatible server for tests ONLY (not shipped as a feature, not registered anywhere).
// Chat requests are answered with deterministic JSON derived from image CONTENT (dominant colour decoded with ffmpeg, brightness),
// so tests can build synthetic "scenes" from coloured segments. Everything is observable through `mock.requests`.
import http from 'node:http';
import { spawn } from 'node:child_process';

export const PALETTE = {
  red: [200, 40, 40], blue: [40, 80, 200], green: [40, 170, 60], yellow: [220, 200, 40], purple: [140, 50, 170], orange: [230, 130, 30],
  teal: [30, 160, 160], gray: [128, 128, 128], white: [235, 235, 235], black: [15, 15, 15],
};
export function colorName([r, g, b]) {
  let best = 'gray', bd = Infinity;
  for (const [n, c] of Object.entries(PALETTE)) { const d = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2; if (d < bd) { bd = d; best = n; } }
  return best;
}
/** decode an image (jpeg/png bytes) to its mean RGB with ffmpeg */
export function meanRgb(buf) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', 'pipe:0', '-vf', 'scale=1:1:flags=area', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
    const out = [];
    ff.stdout.on('data', (d) => out.push(d));
    ff.on('close', () => { const b = Buffer.concat(out); b.length >= 3 ? resolve([b[0], b[1], b[2]]) : reject(new Error('ffmpeg could not decode image')); });
    ff.stdin.on('error', () => {});
    ff.stdin.end(buf);
  });
}
const tag = (value, basis = 'observed') => ({ value, basis });

/** default content rules: colour -> labels. Tests may pass their own `table`. */
export const DEFAULT_TABLE = {
  blue: { location: 'Planet Express office', ie: 'interior', characters: ['Fry', 'Leela'] },
  red: { location: 'Slurm bar', ie: 'interior', characters: ['Bender'] },
  green: { location: 'City street', ie: 'exterior', characters: ['Zoidberg'] },
  yellow: { location: 'Moon surface', ie: 'exterior', characters: [] },
  purple: { location: 'Elzar kitchen', ie: 'interior', characters: ['Elzar'] },
};

function multipart(buf, boundary) {
  const sep = Buffer.from(`--${boundary}`);
  const fields = {}; let file = null;
  let pos = buf.indexOf(sep);
  while (pos >= 0) {
    const next = buf.indexOf(sep, pos + sep.length);
    if (next < 0) break;
    const part = buf.subarray(pos + sep.length + 2, next - 2);   // strip CRLF around
    const hEnd = part.indexOf('\r\n\r\n');
    const head = part.subarray(0, hEnd).toString();
    const body = part.subarray(hEnd + 4);
    const name = /name="([^"]+)"/.exec(head)?.[1];
    const fname = /filename="([^"]*)"/.exec(head)?.[1];
    if (fname !== undefined) file = { name: fname, data: body };
    else if (name) { (fields[name] ??= []).push(body.toString()); }
    pos = next;
  }
  return { fields, file };
}
export function wavInfo(buf) {
  const byteRate = buf.readUInt32LE(28);
  const i = buf.indexOf('data');
  let size = buf.readUInt32LE(i + 4);
  if (size === 0xffffffff || i + 8 + size > buf.length) size = buf.length - (i + 8);
  return { duration: size / byteRate, bytes: buf.length };
}
function bow(text, dims = 32) {
  const v = new Array(dims).fill(0);
  for (const w of String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) { let h = 0; for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0; v[h % dims] += 1; }
  return v;
}

export async function startMock(opts = {}) {
  const state = {
    apiKey: opts.apiKey ?? null,
    table: opts.table ?? DEFAULT_TABLE,
    requests: [],
    failures: [],              // queued { status, body?, delayMs? } consumed by chat calls
    jsonSchemaSupported: opts.jsonSchemaSupported ?? true,
    jsonObjectSupported: opts.jsonObjectSupported ?? true,
    delayMs: opts.delayMs ?? 0,
    malformed: opts.malformed ?? null,          // fn(kind, n) -> string | null : replaces the chat answer content
    assertMovement: opts.assertMovement ?? false,   // behave like a hallucinating model: claim camera movement/action even from one frame
    wrongEnums: opts.wrongEnums ?? false,
    compare: opts.compare ?? null,              // fn(pairBlockText) -> verdict object (text comparison)
    verify: opts.verify ?? null,                // fn(pairBlockText) -> verdict object (image-aware verification)
    scene: opts.scene ?? null,
    adapt: opts.adapt ?? null,                  // fn({id,name,type,source,locked}) -> adaptation text (production tests)
    polish: opts.polish ?? null,                // fn({id,kind,limit,text,literals,names}) -> polished text
    noUsage: opts.noUsage ?? false,
    transcribe: { speakers: false, rejectGranularities: false, ...(opts.transcribe ?? {}) },
    inflight: 0, maxInflight: 0, calls: { chat: 0, embeddings: 0, transcribe: 0, models: 0 },
    chatKinds: {},
  };
  const auth = (req) => !state.apiKey || req.headers.authorization === `Bearer ${state.apiKey}`;
  const json = (res, status, body) => { const s = JSON.stringify(body); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) }); res.end(s); };
  const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  async function chat(body) {
    const msgs = body.messages ?? [];
    const sys = msgs.find((m) => m.role === 'system')?.content ?? '';
    const user = msgs.find((m) => m.role === 'user')?.content;
    const parts = Array.isArray(user) ? user : [{ type: 'text', text: user }];
    const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    const images = parts.filter((p) => p.type === 'image_url').map((p) => p.image_url.url);
    let kind = 'other';
    if (/film production analyst/.test(sys)) kind = 'analysis';
    else if (/You repair JSON/.test(sys)) kind = 'repair';
    else if (/by LOOKING at reference frames/.test(sys)) kind = 'verify';
    else if (/SAME character, location/.test(sys)) kind = 'compare';
    else if (/consolidated description of ONE location/.test(sys) || /consolidated location descriptions/.test(sys)) kind = 'location';
    else if (/adapt descriptions of recurring story elements/.test(sys)) kind = 'adapt';
    else if (/rewrite prompts for image\/video generators/.test(sys)) kind = 'polish';
    else if (/narrative scenes/.test(sys)) kind = /BOUNDARY CANDIDATES|Do the shots after the boundary/.test(text) ? 'scene_boundary' : 'scene_summary';
    state.chatKinds[kind] = (state.chatKinds[kind] ?? 0) + 1;
    const n = state.chatKinds[kind];
    let content;
    if (kind === 'analysis') {
      const shotId = /shot_id: (\S+)/.exec(text)?.[1] ?? 'shot_x';
      const infos = [];
      for (const u of images) { const m = /^data:[^;]+;base64,(.*)$/.exec(u); const rgb = await meanRgb(Buffer.from(m[1], 'base64')); infos.push({ rgb, name: colorName(rgb), luma: 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] }); }
      const first = infos[0] ?? { name: 'gray', luma: 100 };
      const row = state.table[first.name] ?? { location: `Unknown ${first.name} place`, ie: 'unknown', characters: [] };
      const tod = first.luma > 150 ? 'day' : first.luma < 60 ? 'night' : 'dusk';
      const multi = images.length >= 2;
      content = {
        shot_id: shotId,
        description: tag(`${row.location} with ${row.characters.join(' and ') || 'nobody'}`),
        location: { label: tag(row.location, 'inferred'), interior_exterior: tag(row.ie), view_direction: tag('unknown', 'unknown'), architecture: [tag(`${row.location} wall`)], furniture: [], entrances_exits: [], spatial_relations: [] },
        characters: row.characters.map((c) => ({ entity_kind: /crowd|passers/i.test(c) ? 'crowd' : 'named', label: tag(c, 'inferred'), position: tag('center'), expression: tag('neutral'), action: state.assertMovement || multi ? tag('standing', 'observed') : tag('unknown', 'unknown'), wardrobe: tag(`${first.name} outfit`) })),
        camera: { framing: tag(infos.length ? 'medium' : 'unknown'), angle: tag('eye level'), movement: state.assertMovement || multi ? tag('pan') : tag('unknown', 'unknown'), lens_category: tag('normal', 'inferred') },
        lighting: { type: tag('artificial'), quality: tag('soft'), direction: tag('front') },
        time_of_day: tag(tod, 'inferred'), props: [], vehicles: [], foreground: tag('unknown', 'unknown'), background: tag(`${first.name} backdrop`), visual_effects: [], confidence: 0.8,
      };
      if (state.wrongEnums) { content.camera.framing = tag('super duper wide'); content.time_of_day = tag('teatime'); }
      content._images = images.length;
    } else if (kind === 'adapt') {
      // production tests: answers keyed by asset id; state.adapt({id,name,source,locked:[...]}) -> text (default: name + locked values verbatim)
      const items = [...text.matchAll(/=== (\S+) (\S+): (.*?) ===\nSource description: (.*)\nLocked attributes \(copy verbatim\): (.*)/g)].map((m) => ({ type: m[1], id: m[2], name: m[3], source: m[4], locked: m[5] === '(none)' ? [] : m[5].split(' | ').map((x) => x.slice(x.indexOf(': ') + 2)) }));
      content = { results: items.map((it) => ({ id: it.id, text: state.adapt ? state.adapt(it) : `${it.name} adapted for the camera.${it.locked.length ? ' ' + it.locked.join('; ') + '.' : ''}` })) };
    } else if (kind === 'polish') {
      const items = [...text.matchAll(/=== Prompt (\S+) \((\w+); at most (\d+) characters\) ===\nOriginal:\n([\s\S]*?)\nRequired literals \(verbatim\): (.*)\nRequired names: (.*)/g)].map((m) => ({ id: m[1], kind: m[2], limit: Number(m[3]), text: m[4], literals: m[5] === '(none)' ? [] : [...m[5].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => JSON.parse(`"${x[1]}"`)), names: m[6] === '(none)' ? [] : m[6].split(', ') }));
      content = { results: items.map((it) => ({ id: it.id, text: state.polish ? state.polish(it) : `Polished: ${it.text}` })) };
    } else if (kind === 'repair') {
      content = { description: tag('repaired'), location: { label: tag('Repaired place') }, characters: [], camera: { framing: tag('medium'), angle: tag('eye_level'), movement: tag('unknown', 'unknown') }, lighting: { type: tag('unknown', 'unknown') }, time_of_day: tag('day') };
    } else if (kind === 'compare' || kind === 'verify') {
      // batched: one block per pair ("=== Pair p1 (type) ==="); the hook (state.compare / state.verify) sees the block text and answers one verdict
      const hook = kind === 'verify' ? state.verify : state.compare;
      const blocks = [...text.matchAll(/=== Pair (\S+) \([^)]*\) ===([\s\S]*?)(?=\n=== Pair |\n\nReturn the JSON object)/g)];
      if (blocks.length) { state.pairsSeen = (state.pairsSeen ?? 0) + blocks.length; content = { results: blocks.map(([, pair, body]) => ({ pair, ...(hook ? hook(body) : { verdict: 'uncertain', confidence: 0.5, reason: 'mock' }) })) }; }
      else content = hook ? hook(text) : { verdict: 'uncertain', confidence: 0.5, reason: 'mock' };
    } else if (kind === 'location') {
      const ids = [...text.matchAll(/=== Location (\S+?):/g)].map((m) => m[1]);
      content = ids.length ? { results: ids.map((id) => ({ id, description: 'MOCK consolidated description based on provided facts.' })) } : { description: 'MOCK consolidated description based on provided facts.' };
    } else if (kind === 'scene_boundary') {
      const blocks = [...text.matchAll(/=== Boundary (\S+) ===([\s\S]*?)(?=\n=== Boundary |\n\nReturn )/g)];
      const one = (body) => (state.scene?.boundary ? state.scene.boundary(body) : { same_scene: true, confidence: 0.9, reason: 'mock' });
      content = blocks.length ? { results: blocks.map(([, id, body]) => ({ id, ...one(body) })) } : one(text);
    } else if (kind === 'scene_summary') {
      const blocks = [...text.matchAll(/=== Scene (\S+) ===([\s\S]*?)(?=\n=== Scene |\n\nReturn )/g)];
      const one = (body) => (state.scene?.summary ? state.scene.summary(body) : { title: 'Mock scene', summary: 'MOCK summary of the scene.' });
      content = blocks.length ? { results: blocks.map(([, id, body]) => ({ id, ...one(body) })) } : one(text);
    } else content = { ok: true };
    let out = typeof content === 'string' ? content : JSON.stringify(content);
    if (state.malformed) { const m = state.malformed(kind, n); if (m !== null && m !== undefined) out = m; }
    return { kind, out, images: images.length };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const raw = await readBody(req);
    const rec = { method: req.method, path: url.pathname, authorization: req.headers.authorization ?? null, headers: req.headers, bodyBytes: raw.length };
    state.requests.push(rec);
    state.inflight++; state.maxInflight = Math.max(state.maxInflight, state.inflight);
    try {
      if (state.delayMs) await wait(state.delayMs);
      if (!auth(req)) return json(res, 401, { error: { message: 'Incorrect API key provided' } });
      if (req.method === 'GET' && url.pathname === '/v1/models') { state.calls.models++; return json(res, 200, { data: [{ id: 'mock-vision' }, { id: 'mock-text' }, { id: 'mock-whisper' }] }); }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        state.calls.chat++;
        const f = state.failures.shift();
        if (f) { if (f.delayMs) await wait(f.delayMs); res.writeHead(f.status, { 'Content-Type': 'application/json', ...(f.headers ?? {}) }); return res.end(JSON.stringify(f.body ?? { error: { message: `mock failure ${f.status}` } })); }
        const body = JSON.parse(raw.toString());
        rec.body = body;
        const rf = body.response_format?.type;
        if (rf === 'json_schema' && !state.jsonSchemaSupported) return json(res, 400, { error: { message: "Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model." } });
        if (rf === 'json_object' && !state.jsonObjectSupported) return json(res, 400, { error: { message: "response_format 'json_object' is not supported" } });
        const r = await chat(body);
        rec.kind = r.kind; rec.images = r.images;
        const usage = state.noUsage ? undefined : { prompt_tokens: 120 + 800 * r.images, completion_tokens: 300, total_tokens: 420 + 800 * r.images };
        return json(res, 200, { id: 'mock', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: r.out }, finish_reason: 'stop' }], usage });
      }
      if (req.method === 'POST' && (url.pathname === '/v1/embeddings' || url.pathname === '/v1/embeddings_image')) {
        state.calls.embeddings++;
        const body = JSON.parse(raw.toString());
        rec.body = { model: body.model, n: body.input.length };
        const data = [];
        for (let i = 0; i < body.input.length; i++) {
          let v;
          if (url.pathname.endsWith('_image')) { const u = typeof body.input[i] === 'string' ? body.input[i] : `data:image/jpeg;base64,${body.input[i].image}`; const rgb = await meanRgb(Buffer.from(u.split(',')[1], 'base64')); v = [...rgb.map((x) => x / 255), 0.1, 0.1]; }
          else v = bow(body.input[i]);
          data.push({ index: i, embedding: v });
        }
        return json(res, 200, { data, usage: { prompt_tokens: 5 * body.input.length, total_tokens: 5 * body.input.length } });
      }
      if (req.method === 'POST' && url.pathname === '/v1/audio/transcriptions') {
        state.calls.transcribe++;
        const ct = req.headers['content-type'] ?? '';
        const boundary = /boundary=(.+)$/.exec(ct)?.[1];
        const { fields, file } = multipart(raw, boundary);
        const grans = fields['timestamp_granularities[]'] ?? [];
        const info = wavInfo(file.data);
        rec.form = { model: fields.model?.[0], response_format: fields.response_format?.[0], language: fields.language?.[0] ?? null, grans, duration: info.duration, bytes: info.bytes, filename: file.name };
        if (state.transcribe.rejectGranularities && grans.length) return json(res, 400, { error: { message: 'timestamp_granularities is not supported' } });
        const segments = [];
        const dur = Math.floor(info.duration + 1e-6);
        for (let k = 0; k < dur; k++) {
          const seg = { id: k, start: k, end: k + 1, text: ` s${k}`, avg_logprob: -0.2, no_speech_prob: 0.01 };
          if (state.transcribe.speakers) seg.speaker = `SPEAKER_0${k % 2}`;
          if (grans.includes('word')) seg.words = [{ word: `s${k}`, start: k + 0.1, end: k + 0.9 }];
          segments.push(seg);
        }
        if (state.transcribe.segments) return json(res, 200, { task: 'transcribe', language: 'en', duration: info.duration, text: '', segments: state.transcribe.segments(info) });
        return json(res, 200, { task: 'transcribe', language: 'en', duration: info.duration, text: segments.map((s) => s.text).join(''), segments });
      }
      return json(res, 404, { error: { message: `no route ${req.method} ${url.pathname}` } });
    } catch (e) { return json(res, 500, { error: { message: String(e?.message ?? e) } }); }
    finally { state.inflight--; }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return Object.assign(state, { port, url: `http://127.0.0.1:${port}/v1`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
}
