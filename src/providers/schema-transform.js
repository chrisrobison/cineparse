// JSON-schema helpers for CLI providers.
// Codex "strict" structured output (OpenAI strict mode) needs: every object has additionalProperties:false and lists ALL of its
// properties in `required`. Optional properties therefore become required-but-nullable. The returned data then contains nulls where the
// model had nothing to say; stripNulls() removes them before our own (tolerant) validator sees the answer.

/** deep-clone `schema` into the strict form described above. Never mutates the input. */
export function toCodexStrict(schema) {
  const walk = (node, nullable = false) => {
    if (Array.isArray(node)) return node.map((n) => walk(n));
    if (node === null || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'properties') out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, walk(pv, !(node.required ?? []).includes(pk))]));
      else if (k === 'items') out.items = walk(v);
      else if (k === 'anyOf' || k === 'oneOf' || k === 'allOf') out[k] = walk(v);
      else if (['minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'format', 'default', 'minItems', 'maxItems'].includes(k)) continue;   // not supported in strict mode
      else out[k] = v;
    }
    if (out.type === 'object' || out.properties) {
      out.type = out.type ?? 'object';
      out.properties = out.properties ?? {};
      out.required = Object.keys(out.properties);
      out.additionalProperties = false;
    }
    if (nullable) {
      if (Array.isArray(out.type)) { if (!out.type.includes('null')) out.type = [...out.type, 'null']; }
      else if (out.type) out.type = [out.type, 'null'];
      if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
    }
    return out;
  };
  return walk(schema);
}

/** remove null-valued object keys and null array items, recursively */
export function stripNulls(v) {
  if (Array.isArray(v)) return v.filter((x) => x !== null).map(stripNulls);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, stripNulls(x)]));
  return v;
}
