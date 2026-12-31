/* 职责：隔离工作区视图（创建、验证、移除 worktree）。 */
import { esc } from '../dom.js';
import { state } from '../state.js';
import { pageHead } from './page-head.js';

export function renderWorktree() {
  const d = state.data;
  const items = d.worktrees || [];
  return `
    ${pageHead('隔离工作区', null, `<button type="button" class="btn sm" data-act="refresh">刷新</button>`)}
    <div class="card">
      <div class="card-head"><h2>创建工作区</h2></div>
      <div class="form-cols">
        <div class="form-row"><label for="wTask">任务标识</label><input id="wTask" type="text" placeholder="feat-auth"></div>
        <div class="form-row"><label for="wBase">基准引用</label><input id="wBase" type="text" placeholder="HEAD"></div>
      </div>
      <div class="act-row mt-12">
        <button type="button" class="btn primary" data-act="worktree-create">创建</button>
        <button type="button" class="btn" data-act="verify" data-task="">验证主工作区</button>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>工作区 ${items.length}</h2></div>
      ${
        items.length
          ? `<div class="list">${items
              .map(
                (w) => `
        <div class="row">
          <div class="row-main">
            <div class="row-title">${esc(w.taskId || w.id || w.path)}</div>
            <div class="row-sub mono">${esc(w.path || '')}</div>
            <div class="row-sub muted">${esc(w.branch || '')}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn sm" data-act="verify" data-task="${esc(w.taskId || '')}">验证</button>
            <button type="button" class="btn sm danger" data-act="worktree-remove" data-task="${esc(w.taskId || '')}">移除</button>
          </div>
        </div>`,
              )
              .join('')}</div>`
          : `<div class="empty"><strong>暂无隔离工作区</strong>创建后列在这里。</div>`
      }
    </div>`;
}
