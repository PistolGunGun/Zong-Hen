/* 职责：工作台中间的逐行 diff 面板与行内审查意见卡片。 */
import { esc } from '../dom.js';
import { ruleLabel, sevClass, sevLabel, statusLabel } from '../labels.js';
import { state } from '../state.js';
import { DIFF_MAX_ROWS, SEV_ICON, parseDiff } from '../diff.js';
import { repoTag } from './repos.js';

function renderFindingCard(f) {
  const done = f.status && f.status !== 'open';
  const next = done ? 'open' : 'acked';
  return `<div class="df-finding sev-${esc(sevClass(f.severity))}${done ? ' done' : ''}">
    <span class="df-f-icon" aria-hidden="true">${SEV_ICON[f.severity] || '•'}</span>
    <div class="df-f-body">
      <div class="df-f-msg">${esc(f.message || '')}</div>
      <div class="df-f-meta">${esc(ruleLabel({ rule: f.rule || f.ruleId, category: f.category, source: f.source }))} · ${esc(sevLabel(f.severity))}${done ? ` · ${esc(statusLabel(f.status))}` : ''}</div>
    </div>
    <button type="button" class="btn xs" data-act="finding" data-id="${esc(f.id)}" data-status="${next}">${done ? '重新打开' : '标记已处理'}</button>
  </div>`;
}

export function renderDiffPane() {
  const change = state.activeChange;
  if (!change) {
    return `<div class="wb-empty">
      <strong>没有打开的变更</strong>
      左侧选择一条变更，Assistant 的逐行审查结论会直接标注在对应代码行下。
    </div>`;
  }
  const findings = state.activeFindings || [];
  const byLine = new Map();
  const fileLevel = [];
  for (const f of findings) {
    if (f.line && Number(f.line) > 0) {
      const k = Number(f.line);
      if (!byLine.has(k)) byLine.set(k, []);
      byLine.get(k).push(f);
    } else {
      fileLevel.push(f);
    }
  }
  const rows = parseDiff(change.diff);
  const shown = rows.slice(0, DIFF_MAX_ROWS);
  const truncatedRows = rows.length > DIFF_MAX_ROWS;

  const rowsHtml = shown
    .map((r) => {
      let html = '';
      if (r.kind === 'hunk') {
        html = `<div class="df-row df-hunk"><span class="df-no"></span><span class="df-no"></span><span class="df-mark"></span><span class="df-text">${esc(r.text)}</span></div>`;
      } else if (r.kind === 'meta') {
        html = `<div class="df-row df-meta"><span class="df-no"></span><span class="df-no"></span><span class="df-mark"></span><span class="df-text">${esc(r.text)}</span></div>`;
      } else {
        const mark = r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' ';
        html = `<div class="df-row df-${r.kind}"><span class="df-no">${r.old || ''}</span><span class="df-no">${r.new || ''}</span><span class="df-mark">${mark}</span><span class="df-text">${esc(r.text)}</span></div>`;
      }
      const hits = r.new && byLine.get(r.new);
      if (hits) html += hits.map(renderFindingCard).join('');
      return html;
    })
    .join('');

  const noDiff = !change.diff;
  return `<div class="df-path" title="${esc(change.file)}">${repoTag(change.repo)}${esc(change.file)}</div>
    ${fileLevel.length ? `<div class="df-filelevel">${fileLevel.map(renderFindingCard).join('')}</div>` : ''}
    <div class="df-scroll">
      ${noDiff ? `<div class="wb-empty sm">该变更没有 diff 正文（可能由 MCP 直接投递全文），可在「审查意见」查看结论。</div>` : rowsHtml}
      ${truncatedRows ? `<div class="wb-empty sm">diff 过长，仅显示前 ${DIFF_MAX_ROWS} 行。</div>` : ''}
    </div>`;
}

/* 中栏栏头右侧的轻量统计：增删行数 + 意见数。
   原先这些信息放在独立的 .df-tabbar 里，与栏头叠成两层 34px，导致三栏顶线不齐，
   现在合并进 .wb-head 一行，栏头高度与左右两栏一致。 */
export function renderDiffMeta() {
  const change = state.activeChange;
  const findings = state.activeFindings || [];
  const open = findings.filter((f) => f.status === 'open').length;
  const stats = change
    ? `<span class="df-stats"><span class="df-add-n">+${change.added}</span><span class="df-del-n">-${change.removed}</span></span>`
    : '';
  return `${stats}<span class="df-badge ${open ? 'bad' : 'ok'}">${findings.length} 条意见</span>`;
}
