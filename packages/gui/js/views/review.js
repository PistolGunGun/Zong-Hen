/* 职责：审查意见视图（筛选、批量处理入口、质量门禁）。 */
import { esc } from '../dom.js';
import { findingMeta, sevClass, sevLabel } from '../labels.js';
import { state } from '../state.js';
import { pageHead } from './page-head.js';
import { isCoopMode, matchesRepoFilter, renderRepoFilter, repoSnapshot, repoTag } from './repos.js';

/** 门禁是否被拦截：dashboard 的整体门禁用 pass，单仓库接口带 ok 包装，两种结构都兼容 */
function gateBlocked(gate) {
  if (!gate) return false;
  return gate.ok === false || gate.pass === false;
}

/** 门禁范围切换（整体 / 单仓库），仅协同区形态渲染 */
function gateScopeBar() {
  if (!isCoopMode()) return '';
  const snap = repoSnapshot();
  // 空协同区没有仓库可选中，门禁只剩整体，不渲染范围切换
  if (!snap.repos.length) return '';
  const cur = state.gateRepo ? String(state.gateRepo.repo || '') : '__all';
  const btn = (val, label) =>
    `<button type="button" class="${cur === val ? 'on' : ''}" data-act="gate-repo" data-val="${esc(val)}" aria-pressed="${cur === val}">${esc(label)}</button>`;
  const items = [btn('__all', '整体门禁')].concat(
    snap.repos.map((r) => btn(String(r.name || ''), String(r.name || ''))),
  );
  return `<div class="seg repo-filter gate-scope" role="group" aria-label="门禁范围">${items.join('')}</div>`;
}

export function renderReview() {
  const d = state.data;
  const all = (d.openFindings || []).concat([]);
  const f = state.reviewFilter;
  const coop = isCoopMode();
  // 协同区形态先按仓库收窄，再按严重度筛选；单仓库形态沿用原逻辑
  const scoped = coop ? all.filter(matchesRepoFilter) : all;
  // 只拿得到 open 列表，其余状态从时间线补不到，这里明确提示
  const list = scoped.filter((it) => (f.severity === 'all' ? true : it.severity === f.severity));

  const sevBtn = (val, label) =>
    `<button type="button" class="${f.severity === val ? 'on' : ''}" data-act="sev" data-val="${val}" aria-pressed="${f.severity === val}">${label}</button>`;

  // 门禁：单仓库范围取 GET /api/gate?repo= 的结果，整体范围取 dashboard 的 gate
  const gate = state.gateRepo || d.gate || {};
  const gateRepoName = state.gateRepo ? String(state.gateRepo.repo || '') : '';
  const blocked = gateBlocked(gate);
  // reviewer.gate() 的 blocking 是意见数组，文案取长度，避免直接插值成 [object Object]
  const blockCount = Array.isArray(gate.blocking) ? gate.blocking.length : Number(gate.blocking) || 0;
  const filterBar = coop ? `<div class="filter-bar">${renderRepoFilter()}</div>` : '';
  const scopeBar = gateScopeBar();
  const scopeRows = coop
    ? `<dt>门禁范围</dt><dd>${
        gateRepoName ? `仓库 <b>${esc(gateRepoName)}</b>` : `整体（协同区 ${repoSnapshot().count} 个仓库）`
      }</dd>
        <dt>待处理</dt><dd>${Number(gate.totalOpen != null ? gate.totalOpen : gate.blocking != null ? gate.blocking : 0)} 项${
          gate.totalOpenAll != null && gateRepoName ? ` · 整体 ${Number(gate.totalOpenAll)} 项` : ''
        }</dd>`
    : '';

  return `
    ${pageHead('审查意见', null, `<button type="button" class="btn sm" data-act="refresh">刷新</button>`)}
    <div class="card">
      <div class="card-head">
        <h2>待处理 ${list.length} 条</h2>
        <div class="head-tools">
          <div class="seg" role="group" aria-label="按严重度筛选">
            ${sevBtn('all', '全部')}${sevBtn('blocker', '阻塞')}${sevBtn('major', '重要')}${sevBtn('minor', '次要')}
          </div>
          ${
            list.length
              ? `<button type="button" class="btn sm ghost" data-act="copy-fix" data-ids="${esc(list.map((it) => it.id).join(','))}" title="复制可直接发给 Agent 的修复指令（整列表）">复制全部指令</button>`
              : ''
          }
        </div>
      </div>
      ${filterBar}
      ${
        list.length
          ? `<div class="list">${list
              .map(
                (it) => `
        <div class="row">
          <span class="sev ${esc(sevClass(it.severity))}">${esc(sevLabel(it.severity))}</span>
          <div class="row-main">
            <div class="row-title">${repoTag(it.repo)}${esc(it.file)}${it.line ? `:${it.line}` : ''}</div>
            <div class="row-sub">${esc(it.message || '')}</div>
            <div class="row-sub muted">${esc(findingMeta(it))}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn sm ghost" data-act="copy-fix" data-id="${esc(it.id)}" title="复制可直接发给 Agent 的修复指令（该条）">复制指令</button>
            <button type="button" class="btn sm" data-act="finding" data-id="${esc(it.id)}" data-status="fixed">已修</button>
            <button type="button" class="btn sm ghost" data-act="finding" data-id="${esc(it.id)}" data-status="dismissed">忽略</button>
          </div>
        </div>`,
              )
              .join('')}</div>`
          : `<div class="empty"><strong>当前筛选下没有问题</strong>切换筛选或等待新的变更进来。</div>`
      }
    </div>
    <div class="card">
      <div class="card-head"><h2>质量门禁</h2></div>
      ${scopeBar}
      <dl class="kv">
        ${scopeRows}
        <dt>门禁状态</dt><dd>${blocked ? `<span class="sev blocker">阻塞</span> ${esc(gate.reason || (blockCount ? `${blockCount} 项未处理` : ''))}` : '<span class="state pass">通过</span>'}</dd>
        <dt>钩子安装</dt><dd>${d.hooks && d.hooks.installed ? '已安装' : '未安装'}</dd>
        <dt>规则回灌路径</dt><dd class="mono wrap-any">${esc(d.rulesPath || '—')}</dd>
      </dl>
    </div>`;
}
