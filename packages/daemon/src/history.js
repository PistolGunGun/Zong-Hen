import fs from 'node:fs';
import path from 'node:path';
import { FINDING_STATUS, severityRank } from '../../core/protocol.js';

/**
 * 审查历史与趋势。
 *
 * 数据源刻意选择「直接读 findings.jsonl」而不是内存 store：
 * jsonl 是追加式的状态快照，同一条问题每变一次状态就追加一行，
 * 按 id 重放就能还原时间线（首次出现=发现，最后一次状态变更=处置），
 * 这样既不用改存储层，也能统计出「哪天发现、哪天修完」。
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function dayKey(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function readRows(config) {
  const file = path.join(config.dataDir, 'findings.jsonl');
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && row.id && Number.isFinite(Number(row.ts))) rows.push(row);
    } catch {
      /* 损坏行跳过，不影响统计 */
    }
  }
  return rows.sort((a, b) => Number(a.ts) - Number(b.ts));
}

function buildTimeline(rows) {
  const byId = new Map();
  for (const row of rows) {
    const ts = Number(row.ts);
    let item = byId.get(row.id);
    if (!item) {
      item = {
        id: row.id,
        file: row.file,
        rule: row.rule,
        severity: row.severity,
        category: row.category,
        createdTs: ts,
        transitions: [{ status: row.status, ts }],
        finalStatus: row.status,
        finalTs: ts,
      };
      byId.set(row.id, item);
      continue;
    }
    const last = item.transitions[item.transitions.length - 1];
    if (last.status !== row.status) item.transitions.push({ status: row.status, ts });
    else last.ts = ts;
    item.finalStatus = row.status;
    item.finalTs = ts;
  }
  return [...byId.values()];
}

function lastTransitionTs(item, status) {
  for (let i = item.transitions.length - 1; i >= 0; i -= 1) {
    if (item.transitions[i].status === status) return item.transitions[i].ts;
  }
  return null;
}

/**
 * @param {object} config
 * @param {object} options { days = 14, now = Date.now() }
 */
export function buildTrend(config, options = {}) {
  const days = Math.max(1, Math.min(365, Number(options.days) || 14));
  const now = Number(options.now) || Date.now();
  const from = now - days * DAY_MS;

  const timeline = buildTimeline(readRows(config));

  const byDay = new Map();
  const ensureDay = (key) => {
    if (!byDay.has(key)) byDay.set(key, { date: key, created: 0, resolved: 0, dismissed: 0 });
    return byDay.get(key);
  };
  // 先把区间内每一天铺满，避免折线出现断点
  for (let i = days - 1; i >= 0; i -= 1) ensureDay(dayKey(now - i * DAY_MS));

  const bySeverity = {};
  const byRule = new Map();
  const byFile = new Map();
  let openNow = 0;

  for (const item of timeline) {
    bySeverity[item.severity || 'minor'] = (bySeverity[item.severity || 'minor'] || 0) + 1;
    byRule.set(item.rule || 'unknown', (byRule.get(item.rule || 'unknown') || 0) + 1);
    byFile.set(item.file || 'unknown', (byFile.get(item.file || 'unknown') || 0) + 1);
    if (item.finalStatus === FINDING_STATUS.OPEN || item.finalStatus === FINDING_STATUS.ACKED) {
      openNow += 1;
    }
    if (item.createdTs >= from) ensureDay(dayKey(item.createdTs)).created += 1;
    const fixedTs = lastTransitionTs(item, FINDING_STATUS.FIXED);
    if (fixedTs && fixedTs >= from) ensureDay(dayKey(fixedTs)).resolved += 1;
    const dismissedTs = lastTransitionTs(item, FINDING_STATUS.DISMISSED);
    if (dismissedTs && dismissedTs >= from) ensureDay(dayKey(dismissedTs)).dismissed += 1;
  }

  const series = [...byDay.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  const totals = series.reduce(
    (acc, d) => ({
      created: acc.created + d.created,
      resolved: acc.resolved + d.resolved,
      dismissed: acc.dismissed + d.dismissed,
    }),
    { created: 0, resolved: 0, dismissed: 0 },
  );

  const sortDesc = (map, limit) =>
    [...map.entries()]
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1))
      .slice(0, limit);

  return {
    range: { days, from, to: now, fromDate: dayKey(from), toDate: dayKey(now) },
    totals: { ...totals, openNow, tracked: timeline.length },
    byDay: series,
    bySeverity,
    topRules: sortDesc(byRule, 10),
    topFiles: sortDesc(byFile, 10),
    // 最近 20 条热点问题，报告里给读者一眼看到「还有哪些没处理」
    openTop: timeline
      .filter((i) => i.finalStatus === FINDING_STATUS.OPEN || i.finalStatus === FINDING_STATUS.ACKED)
      .sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || b.createdTs - a.createdTs)
      .slice(0, 20)
      .map((i) => ({
        file: i.file,
        rule: i.rule,
        severity: i.severity,
        createdDate: dayKey(i.createdTs),
      })),
  };
}

export function renderTrendMarkdown(config, trend) {
  const lines = [
    '# ZongHen 审查趋势报告',
    '',
    `- 生成时间：${new Date(trend.range.to).toLocaleString('zh-CN')}`,
    `- 统计区间：${trend.range.fromDate} ~ ${trend.range.toDate}（${trend.range.days} 天）`,
    `- 累计跟踪问题：${trend.totals.tracked} 条`,
    '',
    '## 总览',
    '',
    '| 指标 | 数值 |',
    '| --- | ---: |',
    `| 区间内新发现 | ${trend.totals.created} |`,
    `| 区间内已修复 | ${trend.totals.resolved} |`,
    `| 区间内已忽略 | ${trend.totals.dismissed} |`,
    `| 当前未处理 | ${trend.totals.openNow} |`,
    '',
    '## 每日趋势',
    '',
    '| 日期 | 新发现 | 已修复 | 已忽略 |',
    '| --- | ---: | ---: | ---: |',
    ...trend.byDay.map((d) => `| ${d.date} | ${d.created} | ${d.resolved} | ${d.dismissed} |`),
    '',
    '## 严重级别分布',
    '',
    '| 级别 | 数量 |',
    '| --- | ---: |',
    ...Object.entries(trend.bySeverity)
      .sort((a, b) => severityRank(a[0]) - severityRank(b[0]))
      .map(([k, v]) => `| ${k} | ${v} |`),
    '',
    '## 高频规则 Top 10',
    '',
    '| 规则 | 次数 |',
    '| --- | ---: |',
    ...trend.topRules.map((r) => `| ${r.key} | ${r.count} |`),
    '',
    '## 问题集中文件 Top 10',
    '',
    '| 文件 | 次数 |',
    '| --- | ---: |',
    ...trend.topFiles.map((r) => `| ${r.key} | ${r.count} |`),
    '',
  ];

  if (trend.openTop.length) {
    lines.push('## 当前未处理（按严重级别）', '', '| 级别 | 文件 | 规则 | 发现日期 |', '| --- | --- | --- | --- |');
    for (const f of trend.openTop) {
      lines.push(`| ${f.severity} | ${f.file} | ${f.rule} | ${f.createdDate} |`);
    }
    lines.push('');
  }

  // 一句可执行的判断，省得读者自己算
  const net = trend.totals.created - trend.totals.resolved;
  lines.push(
    '## 结论',
    '',
    net > 0
      ? `区间内新发现比修复多 ${net} 条，问题在累积：建议优先清理高频规则命中的文件。`
      : net === 0
        ? '区间内新发现与修复持平，质量处于守势平衡。'
        : `区间内修复比新发现多 ${-net} 条，问题在收敛。`,
    '',
  );
  return lines.join('\n');
}

export function writeTrendReport(config, trend) {
  const dir = path.join(config.dataDir, 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date(trend.range.to);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const file = path.join(dir, `review-trend-${stamp}.md`);
  fs.writeFileSync(file, renderTrendMarkdown(config, trend), 'utf8');
  return file;
}
