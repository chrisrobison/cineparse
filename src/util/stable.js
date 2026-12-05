import { createHash } from 'node:crypto';

/** Deterministic JSON stringify (sorted keys, undefined dropped). */
export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const hashObject = (o) => sha256(stableStringify(o));

export function deepMerge(base, over) {
  if (over === undefined || over === null) return structuredClone(base);
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return structuredClone(over);
  const out = { ...structuredClone(base) };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    out[k] = k in base && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) && v && typeof v === 'object' && !Array.isArray(v)
      ? deepMerge(base[k], v) : structuredClone(v);
  }
  return out;
}

const SECRET_RE = /(api[-_]?key|token|secret|password|passwd|credential|authorization|bearer)/i;
/** Remove any key that looks like a secret (used by every exporter). */
export function redactSecrets(o) {
  if (Array.isArray(o)) return o.map(redactSecrets);
  if (o && typeof o === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(o)) if (!SECRET_RE.test(k)) out[k] = redactSecrets(v);
    return out;
  }
  return o;
}
