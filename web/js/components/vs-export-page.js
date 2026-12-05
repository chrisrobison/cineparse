import { VsElement } from '../util/element.js';

class VsExportPage extends VsElement {
  render() {
    this.innerHTML = `<div class="page-pad"><h1>Export</h1><p class="dim">Write the shot breakdown to the project's <span class="mono">exports/</span> folder and download it.</p><section class="panel"><vs-export-panel></vs-export-panel></section></div>`;
  }
}
customElements.define('vs-export-page', VsExportPage);
