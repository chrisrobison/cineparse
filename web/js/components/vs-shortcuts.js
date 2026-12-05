import { VsElement } from '../util/element.js';

export const SHORTCUTS = [
  ['Playback', [
    ['Space / K', 'Play / pause (K always pauses)'],
    ['L', 'Play forward; press again for 2x, 4x'],
    ['J', 'Jump back 1 s (Shift: 10 s)'],
    ['← / →', 'Step one frame (Shift: 1 s, Alt: 10 frames)'],
    ['[ or ,', 'Previous shot'], ['] or .', 'Next shot'],
    ['Home / End', 'Start / end of the video'],
  ]],
  ['Editing', [
    ['S', 'Split the shot at the playhead'],
    ['B or Enter', 'Insert a boundary at the playhead'],
    ['Delete / Backspace', 'Remove the boundary at the start of the selected shot (confirms)'],
    ['M', 'Merge the selected shot with the next one (Shift+M: previous; confirms)'],
    ['R', 'Mark selected shot(s) reviewed'],
    ['I / O', 'Set range in / out point at the playhead (for range re-detect)'],
    ['D', 'Re-detect the selected range'],
    ['Esc', 'Clear the range / close dialogs'],
  ]],
  ['Timeline', [
    ['Ctrl/Cmd + wheel, pinch', 'Zoom around the pointer'],
    ['Wheel, overview bar', 'Pan horizontally (middle-drag also pans)'],
    ['+ / - / 0', 'Zoom in / out / fit'],
    ['F', 'Toggle playhead follow'],
    ['Drag on a track', 'Select a time range'],
    ['Drag a boundary', 'Move the cut (snaps to frames)'],
    ['Double-click a track', 'Insert a boundary there'],
    ['Right-click a shot', 'Context menu (split, merge, remove, ...)'],
    ['Drag on the ruler', 'Scrub'],
  ]],
  ['Shot browser', [
    ['Arrow keys', 'Move selection'], ['Enter', 'Open shot in the player'],
    ['Click / Ctrl-click / Shift-click', 'Select / toggle / range select'],
    ['Double-click', 'Open in the player'],
  ]],
  ['General', [['?', 'Show / hide this overlay']]],
];

class VsShortcuts extends VsElement {
  init() { this.hidden = true; this.sub('shortcuts', () => (this.hidden ? this.open() : this.close())); }
  open() {
    this.hidden = false; this.prev = document.activeElement;
    this.innerHTML = `<div class="modal-back"><div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="sc-t">
      <div class="modal-head"><h3 id="sc-t">Keyboard shortcuts</h3><button class="btn btn-icon" aria-label="Close shortcuts">&times;</button></div>
      <div class="sc-grid">${SHORTCUTS.map(([g, rows]) => `<section><h4>${g}</h4><dl>${rows.map(([k, d]) => `<dt>${k.split(' / ').map((x) => `<kbd>${x}</kbd>`).join(' ')}</dt><dd>${d}</dd>`).join('')}</dl></section>`).join('')}</div></div></div>`;
    this.querySelector('button').focus();
    this.querySelector('button').onclick = () => this.close();
    this.querySelector('.modal-back').onclick = (e) => { if (e.target.classList.contains('modal-back')) this.close(); };
    this.onkeydown = (e) => { if (e.key === 'Escape' || e.key === '?') { e.stopPropagation(); e.preventDefault(); this.close(); } };
  }
  close() { this.hidden = true; this.innerHTML = ''; this.prev?.focus?.(); }
}
customElements.define('vs-shortcuts', VsShortcuts);
