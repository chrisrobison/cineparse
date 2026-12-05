// Tolerant JSON extraction from model text (fences, prose around the object).
export function extractJson(text) {
  if (typeof text !== 'string') return { error: 'response is not text' };
  let t = text.trim();
  if (!t) return { error: 'empty response' };
  try { return { value: JSON.parse(t) }; } catch { /* try fences / embedded object */ }
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) { try { return { value: JSON.parse(fence[1].trim()) }; } catch { t = fence[1]; } }
  const start = t.search(/[{[]/);
  if (start < 0) return { error: 'no JSON object found in response' };
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') { depth--; if (depth === 0) { try { return { value: JSON.parse(t.slice(start, i + 1)) }; } catch (e) { return { error: `invalid JSON: ${e.message}` }; } } }
  }
  return { error: 'truncated JSON (unbalanced braces)' };
}
