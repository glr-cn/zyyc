/* RevoGrid 适配器：standalone ESM 打包版 @revolist/revogrid v4.32.4（MIT）。
   用 <script type="module" src="js/vendor/revogrid-adapter.js"></script> 引入即可注册 <revo-grid>。 */
import { defineCustomElement } from './revogrid.standalone.js?v=309';

let defined = false;
function define() {
  if (defined) return;
  defined = true;
  if (typeof defineCustomElement === 'function') defineCustomElement();
  else if (typeof customElements !== 'undefined' && !customElements.get('revo-grid')) {
    throw new Error('RevoGrid standalone bundle did not export defineCustomElement');
  }
}
define();
window.RevoGrid = { define };
