/* 职责：协同区多仓库公共片段（仓库区块、仓库过滤控件、仓库标签）。
   只有协同区形态（mode=multi / empty）才产出内容；mode=single 一律返回空串，
   保证单仓库模式下界面与接入多仓库之前逐字一致，不出现空区块或多余标签。 */
import { esc } from '../dom.js';
import { state } from '../state.js';

const EMPTY_REPO_HINT = '协同区内未发现 git 仓库';

/** 当前协同区仓库快照：优选用 GET /api/repos 的结果，其次退回 /api/dashboard 的 repos 片段 */
export function repoSnapshot() {
  const snap = state.repos || (state.data && state.data.repos) || null;
  if (!snap) return { mode: 'unknown', repos: [], hint: '', count: 0, workspace: '' };
  const repos = Array.isArray(snap.repos) ? snap.repos : Array.isArray(snap.items) ? snap.items : [];
  return {
    mode: snap.mode || 'unknown',
    repos,
    hint: snap.hint || '',
    count: snap.count || repos.length,
    workspace: snap.workspace || (state.data && state.data.workspace) || '',
  };
}

/** 是否协同区形态：只有 multi / empty 才渲染多仓库交互 */
export function isCoopMode() {
  const mode = repoSnapshot().mode;
  return mode === 'multi' || mode === 'empty';
}

/** 仓库标签：[repoA]；无 repo 归属（协同区级）时不出标签 */
export function repoTag(repo) {
  const name = String(repo || '').trim();
  if (!name) return '';
  return `<span class="repo-tag" title="所属仓库 ${esc(name)}">[${esc(name)}]</span>`;
}

function repoFilterValue() {
  return state.repoFilter || 'all';
}

/** 条目是否落在当前仓库筛选内：all 不限 / coop 只看协同区级 / 具体仓库名 */
export function matchesRepoFilter(item) {
  const cur = repoFilterValue();
  if (cur === 'all') return true;
  const repo = String((item && item.repo) || '').trim();
  if (cur === 'coop') return repo === '';
  return repo.toLowerCase() === cur.toLowerCase();
}

/** 仓库过滤分段控件（多仓库交互，单仓库模式不渲染） */
export function renderRepoFilter() {
  if (!isCoopMode()) return '';
  const snap = repoSnapshot();
  // 空协同区没有可筛的仓库，不渲染无意义的筛选条，只保留仓库区块里的 hint
  if (!snap.repos.length) return '';
  const cur = repoFilterValue();
  const btn = (val, label) =>
    `<button type="button" class="${cur === val ? 'on' : ''}" data-act="repo-filter" data-val="${esc(val)}" aria-pressed="${cur === val}">${esc(label)}</button>`;
  const items = [btn('all', '全部')]
    .concat(snap.repos.map((r) => btn(r.name, r.name)))
    .concat([btn('coop', '协同区级')]);
  return `<div class="seg repo-filter" role="group" aria-label="按仓库筛选">${items.join('')}</div>`;
}

function repoCardHead(snap, hintText) {
  return `<div class="card-head">
        <h2>协同区仓库<span class="repo-count">${snap.count}</span></h2>
        <div class="head-tools">
          <span class="hint">${esc(hintText)}</span>
          <button type="button" class="btn xs ghost" data-act="repo-scan">重扫</button>
        </div>
      </div>`;
}

function repoRow(r) {
  const name = String(r.name || '');
  const branch = r.branch || '—';
  const dirty = Number(r.dirtyCount || 0);
  const open = Number(r.findingsOpen || 0);
  const bad = r.error ? `<span class="state open" title="${esc(r.error)}">读取失败</span>` : '';
  return `<div class="row">
          <div class="row-main">
            <div class="row-title">${esc(name)}${bad}</div>
            <div class="row-sub">分支 ${esc(branch)} · <span class="mono wrap-any">${esc(r.rootPath || '')}</span></div>
          </div>
          <div class="row-meta repo-stats">
            <span class="repo-stat" title="未提交改动文件数">改动 <b>${dirty}</b></span>
            <span class="repo-stat${open ? ' is-open' : ''}" title="待处理审查结论数">结论 <b>${open}</b></span>
          </div>
          <div class="row-actions">
            <button type="button" class="btn xs" data-act="repo-filter" data-val="${esc(name)}" data-view="workbench">查看变更</button>
          </div>
        </div>`;
}

/**
 * 「协同区仓库」区块：数据来自 GET /api/repos。
 * - multi：逐行列出仓库名 / 分支 / 未提交改动数 / 待处理结论数，可重扫、可按仓库下钻
 * - empty：展示接口返回的中文 hint 与放置 git 项目的说明，不留白也不报错
 * - single / unknown：返回空串，界面与改动前一致
 */
export function renderRepoCard() {
  const snap = repoSnapshot();
  if (snap.mode !== 'multi' && snap.mode !== 'empty') return '';
  const ws = snap.workspace || '协同区总目录';
  if (snap.mode === 'empty') {
    return `<div class="card mt-12 repo-card">
      ${repoCardHead(snap, '协同区总目录')}
      <div class="empty"><strong>${esc(snap.hint || EMPTY_REPO_HINT)}</strong>把 git 项目放到 <span class="mono wrap-any">${esc(ws)}</span> 的子目录下，点「重扫」纳入审查。</div>
    </div>`;
  }
  const rows = snap.repos.map(repoRow).join('');
  return `<div class="card mt-12 repo-card">
      ${repoCardHead(snap, `协同区 ${ws}`)}
      ${rows ? `<div class="list">${rows}</div>` : `<div class="empty"><strong>${esc(snap.hint || EMPTY_REPO_HINT)}</strong>点「重扫」重新扫描。</div>`}
    </div>`;
}
