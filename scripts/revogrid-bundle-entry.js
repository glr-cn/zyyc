import {
  defineCustomElementRevoGrid,
  defineCustomElementRevogrFilterPanel,
} from '../node_modules/@revolist/revogrid/standalone/index.js';

export function defineCustomElement() {
  defineCustomElementRevoGrid();
  defineCustomElementRevogrFilterPanel();
}
