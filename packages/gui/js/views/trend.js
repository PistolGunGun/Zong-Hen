/* 职责：审查趋势视图（近 N 天新增/修复/忽略、热点规则与文件、未处理热点）。 */
import { esc } from '../dom.js';
import { ruleName, sevClass, sevLabel } from '../labels.js';
import { state } from '../state.js';
import { pageHead } from './page-head.js';

const DAY_OPTIONS = [7, 14, 30];

/** 把 [7,14,30] 渲染成分段按钮，当前天数高亮 */
function daySeg() {
  const cur = state.trendDays || 14;
  const buttons = DAY_OPTIONS.map(
    (d) =>
      `<button type="button" class="${cur === d ? 'on' : ''}" data-act="trend-days" data-val="${d}" aria-pressed="${cur === d}">${d} 天</button>`,
  ).join('');
  return `<div class="seg" role="group" aria-label="统计区间">${buttons}</div>`;
}

/** 每日一行的条形：宽度按当日最大值归一，避免绝对数值差异把短柱压没 */
function dayRows(byDay) {
  if (!byDay.length) return `<div class="empty"><strong>区间内暂无数据</strong>审查产生意见后按天统计。</div>`;
  const max = byDay.reduce((m, d) => Math.max(m, d.created + d.resolved + d.dismissed), 0) || 1;
  return `<div class="list">${byDay
    .map((d) => {
      const total = d.created + d.resolved + d.dismissed;
      const w = Math.round((total / max) * 100);
      return `
        <div class="row">
          <div class="row-main">
            <div class="row-title mono">${esc(d.date)}</div>
            <div class="row-sub muted">新增 ${d.created} · 修复 ${d.resolved} · 忽略 ${d.dismissed}</div>
            <div class="tbar-track" aria-hidden="true"><i class="tbar" style="width:${w}%"></i></div>
          </div>
          <div class="row-actions"><span class="mono">${total}</span></div>
        </div>`;
    })
    .join('')}</div>`;
}

/** 计数排行：topRules / topFiles 共用 */
function rankList(items, emptyText, hrefAct, keyLabel) {
  if (!items.length) return `<div class="empty"><strong>暂无</strong>${esc(emptyText)}</div>`;
  const max = items[0].count || 1;
  return `<div class="list">${items
    .map(
      (i) => `
        <div class="row">
          <div class="row-main">
            <div class="row-title ${hrefAct === 'trend-file' ? 'mono' : ''}">${esc(keyLabel ? keyLabel(i.key) : i.key)}</div>
            <div class="tbar-track" aria-hidden="true"><i class="tbar" style="width:${Math.round((i.count / max) * 100)}%"></i></div>
          </div>
          <div class="row-actions"><span class="mono">${i.count}</span></div>
        </div>`,
    )
    .join('')}</div>`;
}

export function renderTrend() {
  const t = state.trend;
  if (!t) {
    return `
      ${pageHead('审查趋势', '按天统计新增 / 修复 / 忽略，定位高频规则与文件', daySeg())}
      <div class="card"><div class="card-head"><h2>正在读取趋势</h2></div>
        <div class="empty"><strong>正在读取</strong>数据来自本地审查流水。</div></div>`;
  }
  const { totals = {}, range = {}, bySeverity = {} } = t;
  const sev = (k) => Number(bySeverity[k] || 0);
  return `
    ${pageHead(
      '审查趋势',
      `区间 ${esc(range.fromDate || '')} ~ ${esc(range.toDate || '')}（${esc(String(range.days || state.trendDays || 14))} 天）`,
      `${daySeg()}
       <button type="button" class="btn sm" data-act="trend-report">导出报告</button>
       <button type="button" class="btn sm" data-act="refresh">刷新</button>`,
    )}

    <div class="card">
      <div class="card-head"><h2>区间概览</h2></div>
      <div class="kpi-row cols-4">
        <div class="kpi"><div class="k">新增意见</div><div class="v">${totals.created || 0}</div></div>
        <div class="kpi"><div class="k">已修复</div><div class="v">${totals.resolved || 0}</div></div>
        <div class="kpi"><div class="k">已忽略</div><div class="v">${totals.dismissed || 0}</div></div>
        <div class="kpi"><div class="k">当前未处理</div><div class="v">${totals.openNow || 0}</div></div>
      </div>
      <div class="kv mt-12">
        <div class="k">累计跟踪</div><div class="v">${totals.tracked || 0} 条</div>
        <div class="k">阻塞级</div><div class="v">${sev('blocker')}</div>
        <div class="k">严重级</div><div class="v">${sev('major')}</div>
        <div class="k">轻微级</div><div class="v">${sev('minor')}</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>每日趋势</h2></div>
      ${dayRows(t.byDay || [])}
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head"><h2>高频规则</h2></div>
        ${rankList(t.topRules || [], '还没有命中过规则', null, ruleName)}
      </div>
      <div class="card">
        <div class="card-head"><h2>高频文件</h2></div>
        ${rankList(t.topFiles || [], '还没有可统计的文件')}
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>未处理热点 ${(t.openTop || []).length}</h2></div>
      ${
        (t.openTop || []).length
          ? `<div class="list">${t.openTop
              .map(
                (i) => `
        <div class="row">
          <span class="sev ${esc(sevClass(i.severity))}">${esc(sevLabel(i.severity))}</span>
          <div class="row-main">
            <div class="row-title mono">${esc(i.file || '')}</div>
            <div class="row-sub muted">${esc(ruleName(i.rule))} · ${esc(i.createdDate || '')}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn sm" data-act="goto" data-view="review">去处理</button>
          </div>
        </div>`,
              )
              .join('')}</div>`
          : `<div class="empty"><strong>没有未处理意见</strong>门禁当前不受阻塞。</div>`
      }
    </div>`;
}
