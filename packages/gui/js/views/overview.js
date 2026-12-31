/* 职责：协同总览视图。 */
import { esc } from '../dom.js';
import { sevClass, sevLabel } from '../labels.js';
import { state } from '../state.js';
import { relTime } from '../format.js';
import { pageHead } from './page-head.js';
import { matchesRepoFilter, renderRepoCard, repoTag } from './repos.js';

export function renderOverview() {
  const d = state.data;
  const open = d.openFindings || [];
  const changes = d.changes || [];
  // 协同区仓库区块：单仓库模式返回空串，界面与接入前一致
  const repoCard = renderRepoCard();
  // 列表跟随仓库筛选；KPI 仍为整体口径
  const shownChanges = changes.filter(matchesRepoFilter);
  const shownOpen = open.filter(matchesRepoFilter);
  const dispatchTasks = (d.dispatch && d.dispatch.tasks) || [];
  const worktrees = d.worktrees || [];
  const stats = d.stats || {};
  const fixedCount = (d.trend && d.trend.totals && d.trend.totals.resolved) || 0;
  const reviewed = stats.changes || changes.length;

  const traeCard = `
    <div class="card agent-card trae">
      <div class="agent-head">
        <span class="agent-tag trae">Trae</span>
        <span class="agent-name">编码助手</span>
      </div>
      <div class="kpi-row">
        <div class="kpi"><div class="k">跟踪变更</div><div class="v">${reviewed}</div></div>
        <div class="kpi"><div class="k">隔离工作区</div><div class="v">${worktrees.length}</div></div>
        <div class="kpi"><div class="k">待领任务</div><div class="v">${(d.dispatch && d.dispatch.count) || 0}</div></div>
      </div>
      <div class="act-row mt-12">
        <button type="button" class="btn sm" data-act="goto" data-view="dispatch">给 Trae 派单</button>
      </div>
    </div>`;

  const assistantCard = `
    <div class="card agent-card assistant">
      <div class="agent-head">
        <span class="agent-tag assistant">Assistant</span>
        <span class="agent-name">审查与逻辑助手</span>
      </div>
      <div class="kpi-row">
        <div class="kpi"><div class="k">待处理意见</div><div class="v${open.length ? ' is-danger' : ''}">${open.length}</div></div>
        <div class="kpi"><div class="k">阻塞项</div><div class="v">${d.blockers || 0}</div></div>
        <div class="kpi"><div class="k">近期已修</div><div class="v">${fixedCount}</div></div>
      </div>
      <div class="act-row mt-12">
        <button type="button" class="btn sm" data-act="goto" data-view="review">查看意见</button>
        <button type="button" class="btn sm ghost" data-act="copy-rules">复制回灌规则</button>
      </div>
    </div>`;

  const flow = `
    <div class="card">
      <div class="card-head"><h2>协同回路</h2></div>
      <div class="flow">
        <div class="flow-node">
          <div class="t"><span class="agent-tag trae">Trae</span>写代码</div>
          <div class="n">${reviewed} <small class="unit">次变更</small></div>
        </div>
        <div class="flow-arrow">→</div>
        <div class="flow-node">
          <div class="t"><span class="agent-tag assistant">Assistant</span>平行审查</div>
          <div class="n">${open.length} <small class="unit">条待处理</small></div>
        </div>
        <div class="flow-arrow">→</div>
        <div class="flow-node">
          <div class="t">回灌与复检</div>
          <div class="n">${fixedCount} <small class="unit">近 7 天已修</small></div>
        </div>
      </div>
    </div>`;

  const recentChanges = shownChanges.length
    ? `<div class="list">${shownChanges
        .slice(0, 6)
        .map(
          (c) => `
        <div class="row">
          <div class="row-main">
            <div class="row-title">${repoTag(c.repo)}${esc(c.file)}</div>
            <div class="row-sub">${esc(c.agent || 'trae')} · ${esc(c.trigger || 'save')}${c.contextSummary ? ` · ${c.contextSummary.changedLines} 行变更` : ''}</div>
          </div>
          <div class="row-meta">${relTime(c.ts)}</div>
        </div>`,
        )
        .join('')}</div>`
    : `<div class="empty"><strong>还没有变更</strong>在 Trae 保存文件后自动出现。</div>`;

  const openList = shownOpen.length
    ? `<div class="list">${shownOpen
        .slice(0, 6)
        .map(
          (f) => `
        <div class="row">
          <span class="sev ${esc(sevClass(f.severity))}">${esc(sevLabel(f.severity))}</span>
          <div class="row-main">
            <div class="row-title">${repoTag(f.repo)}${esc(f.file)}${f.line ? `:${f.line}` : ''}</div>
            <div class="row-sub">${esc(f.message || '')}</div>
          </div>
          <div class="row-meta">${relTime(f.ts)}</div>
        </div>`,
        )
        .join('')}</div>`
    : `<div class="empty"><strong>没有待处理意见</strong>双助手当前状态一致，未发现阻塞问题。</div>`;

  return `
    ${pageHead('协同总览', null, `<button type="button" class="btn sm" data-act="refresh">刷新</button>`)}
${repoCard}    ${flow}
    <div class="grid-2 mt-12">${traeCard}${assistantCard}</div>
    <div class="grid-2 mt-12">
      <div class="card">
        <div class="card-head"><h2>最近变更</h2></div>
        ${recentChanges}
      </div>
      <div class="card">
        <div class="card-head"><h2>待处理意见</h2></div>
        ${openList}
      </div>
    </div>
    <div class="card mt-12">
      <div class="card-head"><h2>最近派单</h2></div>
      ${
        dispatchTasks.length
          ? `<div class="list">${dispatchTasks
              .slice(0, 5)
              .map(
                (t) => `
        <div class="row">
          <span class="state">${esc(t.provider || 'trae')}</span>
          <div class="row-main">
            <div class="row-title">${esc(t.title)}</div>
          </div>
          <div class="row-meta">${relTime(Date.parse(t.createdAt || '') || t.mtime)}</div>
        </div>`,
              )
              .join('')}</div>`
          : `<div class="empty"><strong>暂无派单</strong>发现跨文件问题时，可把修复任务派给 Trae。</div>`
      }
    </div>`;
}
