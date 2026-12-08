#!/usr/bin/env node
// Parity harness: every PHP-owned GET route is requested through the PHP front door and straight from the Node
// worker; status codes and JSON bodies must match (object key order ignored, numbers compared with a tolerance).
// Usage: node test/parity/run.mjs [--php http://localhost:8088] [--node http://127.0.0.1:8787] [--project real] [-v]
import { CASES } from './cases.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const PHP = arg('--php', 'http://localhost:8088'), NODE = arg('--node', 'http://127.0.0.1:8787');
const verbose = process.argv.includes('-v');

async function get(base, path) {
  const r = await fetch(base + path, { headers: { accept: 'application/json' } });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, served: r.headers.get('x-served-by'), json, text };
}
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function diff(a, b, path = '$', out = []) {
  if (out.length >= 8) return out;
  if (typeof a === 'number' && typeof b === 'number') { if (Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(a))) out.push(`${path}: node=${a} php=${b}`); return out; }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}: array length node=${a.length} php=${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length) && out.length < 8; i++) diff(a[i], b[i], `${path}[${i}]`, out);
    return out;
  }
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(k in a)) out.push(`${path}.${k}: only in php (${JSON.stringify(b[k])?.slice(0, 60)})`);
      else if (!(k in b)) out.push(`${path}.${k}: only in node (${JSON.stringify(a[k])?.slice(0, 60)})`);
      else diff(a[k], b[k], `${path}.${k}`, out);
      if (out.length >= 8) break;
    }
    return out;
  }
  if (a !== b) out.push(`${path}: node=${JSON.stringify(a)?.slice(0, 80)} php=${JSON.stringify(b)?.slice(0, 80)} (${typeof a} vs ${typeof b})`);
  return out;
}

const ctx = { node: (p) => get(NODE, p).then((r) => r.json) };
const urls = [];
for (const c of CASES) for (const u of await c(ctx)) urls.push(u);

let ok = 0, bad = 0, notPhp = 0;
for (const raw of urls) {
  const expectNode = raw.startsWith('~'); const u = expectNode ? raw.slice(1) : raw;
  const [n, p] = await Promise.all([get(NODE, u), get(PHP, u)]);
  const problems = [];
  if (n.status !== p.status) problems.push(`status node=${n.status} php=${p.status}`);
  else if (n.json && p.json) problems.push(...diff(n.json, p.json));
  else if (n.text !== p.text) problems.push('non-JSON bodies differ');
  if (expectNode ? p.served !== 'node' : p.served !== 'php') { notPhp++; problems.push(`served-by=${p.served}, expected ${expectNode ? 'node (fallback)' : 'php'}`); }
  if (problems.length) { bad++; console.log(`FAIL ${u}\n   ${problems.join('\n   ')}`); } else { ok++; if (verbose) console.log(`ok   ${u}`); }
}
console.log(`\n${ok} identical, ${bad} different (${notPhp} served by the wrong side), ${urls.length} requests`);
process.exit(bad ? 1 : 0);
