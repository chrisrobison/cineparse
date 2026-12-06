// Imperative entry points to global overlay components (confirm dialog, lightbox, file browser, ...).
import { bus } from './store.js';
/** In-page confirmation (never window.confirm). Resolves true/false. */
export const confirmDialog = (opts) => new Promise((resolve) => bus.emit('confirm', { ...opts, resolve }));
export const openLightbox = (items, index = 0) => bus.emit('lightbox', { items, index });
/** Server-side file browser. opts: { title, hint } (videos are listed; any path can be typed). */
export const pickFile = (opts = {}) => new Promise((resolve) => bus.emit('filebrowser', { resolve, ...opts }));
export const openRedetect = (range) => bus.emit('redetect', { range });
export const showShortcuts = () => bus.emit('shortcuts');
/**
 * In-page dialog (never window.prompt/alert). Options: title, message, html, fields[], actions[], wide, okLabel, danger, mount(el, ctl), validate(values).
 * Resolves null on cancel, else { action, values }.
 * field: { name, label, type: text|textarea|number|select|checkbox|password|file, value, options:[[value,label]], placeholder, required, help, rows, min, max, step }
 */
export const dialog = (opts) => new Promise((resolve) => bus.emit('dialog', { ...opts, resolve }));
/** Convenience: a form dialog resolving the values object (or null). */
export const formDialog = async (opts) => (await dialog(opts))?.values ?? null;
/** Opens the Generate flow (configure -> free estimate -> explicit confirm). opts: { title, kind: 'shot'|'asset', shotIds?, assetId?, promptKind?, model?, mode?, count?, batch? }. Never submits by itself. */
export const openGenerate = (opts) => bus.emit('gen:open', opts);
