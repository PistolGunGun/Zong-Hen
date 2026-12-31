/* 职责：各视图共用的页头（标题 / 可选说明 / 右上动作）。 */
import { esc } from '../dom.js';

export function pageHead(title, desc, actionsHtml) {
  const note = desc && String(desc).trim() ? `<p>${desc}</p>` : '';
  return `<div class="page-head">
    <div><h1>${esc(title)}</h1>${note}</div>
    <div class="head-actions">${actionsHtml || ''}</div>
  </div>`;
}
