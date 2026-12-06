#!/usr/bin/env node
// PreToolUse hook used by the OpenArt shim (see openart-shim.js). Claude Code pipes the pending tool call as JSON on stdin; this script
// ALLOWS it only when it is exactly one of the calls the app planned (same tool name, deep-equal input) and that call was not made
// before. Anything else exits 2 (the tool does not run and the model is told why). It reads no credentials and touches no network.
// usage: node openart-gate.js <plan.json>      plan.json = { calls: [{ tool, input }] }; used calls are recorded as <plan.json>.used.<n>
import { readFileSync, writeFileSync } from 'node:fs';

const canon = (v) => (v === null || typeof v !== 'object' ? JSON.stringify(v === undefined ? null : v) : Array.isArray(v) ? `[${v.map(canon).join(',')}]` : `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`);
// tools that declare NO parameters (account_get, plan_show, model_list): models sometimes pass a pointless wrapper such as {"input":"{}"}; the server ignores it
const noise = (v) => { const k = Object.keys(v ?? {}); return k.length === 0 || (k.length === 1 && (v[k[0]] === '{}' || (v[k[0]] && typeof v[k[0]] === 'object' && !Object.keys(v[k[0]]).length))); };
const same = (expected, actual) => canon(expected) === canon(actual) || (Object.keys(expected ?? {}).length === 0 && noise(actual));
const deny = (msg) => { process.stderr.write(`DENIED by the app's call gate: ${msg}\n`); process.exit(2); };
let raw = '';
for await (const c of process.stdin) raw += c;
let ev; try { ev = JSON.parse(raw); } catch { deny('unreadable hook input'); }
const planFile = process.argv[2];
let plan; try { plan = JSON.parse(readFileSync(planFile, 'utf8')); } catch { deny('plan file missing'); }
const tool = ev.tool_name, input = ev.tool_input ?? {};
const idx = plan.calls.findIndex((c, i) => c.tool === tool && same(c.input, input) && !(() => { try { readFileSync(`${planFile}.used.${i}`); return true; } catch { return false; } })());
if (idx < 0) {
  const sameTool = plan.calls.filter((c) => c.tool === tool);
  deny(sameTool.length ? `the parameters for ${tool} do not match the planned call exactly (or it was already made). Call it with exactly this JSON object as its input and nothing else: ${JSON.stringify(sameTool[0].input)}` : `${tool} is not a planned call`);
}
try { writeFileSync(`${planFile}.used.${idx}`, '1', { flag: 'wx' }); } catch { deny('this planned call was already made'); }
process.exit(0);
