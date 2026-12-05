// Adapter-type registry. One concrete family ships: "openai-compatible".
const types = new Map();
export function registerAdapterType(name, factory) { types.set(name, factory); }
export const hasAdapterType = (name) => types.has(name);
export const adapterTypes = () => [...types.keys()];
export const adapterFactory = (name) => types.get(name);
