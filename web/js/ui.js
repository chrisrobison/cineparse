// Imperative entry points to global overlay components (confirm dialog, lightbox, file browser, ...).
import { bus } from './store.js';
/** In-page confirmation (never window.confirm). Resolves true/false. */
export const confirmDialog = (opts) => new Promise((resolve) => bus.emit('confirm', { ...opts, resolve }));
export const openLightbox = (items, index = 0) => bus.emit('lightbox', { items, index });
export const pickFile = () => new Promise((resolve) => bus.emit('filebrowser', { resolve }));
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
