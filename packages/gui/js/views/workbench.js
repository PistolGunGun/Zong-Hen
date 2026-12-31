/* 职责：工作台视图（变更列表 + 逐行 diff + 双助手通道）的骨架与变更列表渲染。 */
import { esc } from '../dom.js';
import { state } from '../state.js';
import { baseName, relTime } from '../format.js';
import { renderDiffPane, renderDiffMeta } from './diff-pane.js';
import { renderAgentPane } from './agent-pane.js';
import { renderRepoFilter, repoTag } from './repos.js';

function findingCountOf(changeId) {
  const items = (state.data && state.data.openFindings) || [];
  return items.filter((f) => f.changeId === changeId).length;
}

function renderChangeItems() {
  if (!state.changes.length) {
    return `<div class="wb-empty sm">还没有变更记录。在 Trae 里保存文件，或让 Assistant 对某段代码发起审查。</div>`;
  }
  return state.changes
    .map((c) => {
      const active = c.id === state.activeChangeId;
      const open = findingCountOf(c.id);
      return `<button type="button" class="wb-item${active ? ' active' : ''}" data-act="wb-open" data-id="${esc(c.id)}" aria-pressed="${active ? 'true' : 'false'}">
        <span class="wb-item-top">
          <span class="wb-file" title="${esc(c.file)}">${esc(baseName(c.file))}</span>
          ${open ? `<em class="wb-dot" title="${open} 条待处理意见">${open}</em>` : ''}
        </span>
        <span class="wb-item-sub">
          ${repoTag(c.repo)}
          <span class="wb-dir" title="${esc(c.file)}">${esc(String(c.file || '').replace(/[\\/][^\\/]*$/, ''))}</span>
        </span>
        <span class="wb-item-sub">
          <span class="df-add-n">+${c.added}</span>
          <span class="df-del-n">-${c.removed}</span>
          <span class="wb-time">${esc(relTime(c.ts))}</span>
        </span>
      </button>`;
    })
    .join('');
}

export function renderWorkbench() {
  const panes = `<div class="wb">
    <section class="wb-pane wb-col-changes" aria-label="变更列表">
      <div class="wb-head"><span>变更</span><em class="wb-count">${state.changes.length}</em></div>
      <div class="wb-list">${renderChangeItems()}</div>
    </section>
    <section class="wb-pane wb-col-diff" aria-label="逐行审查">
      <div class="wb-head">
        <span>逐行审查</span>
        <em class="wb-count">${state.activeFindings.length}</em>
        <span class="grow"></span>
        ${renderDiffMeta()}
      </div>
      ${renderDiffPane()}
    </section>
    <section class="wb-pane wb-col-agents" aria-label="双助手通道">
      ${renderAgentPane()}
    </section>
  </div>`;
  // 仓库筛选条只在协同区形态下出现，单仓库模式输出与接入前逐字一致
  const filter = renderRepoFilter();
  if (!filter) return panes;
  return `<div class="wb-wrap">
    <div class="wb-toolbar">${filter}</div>
    ${panes}
  </div>`;
}
