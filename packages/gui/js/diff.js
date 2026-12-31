/* 职责：统一 diff 文本解析与严重度图标常量。 */

export const SEV_ICON = { blocker: '⛔', major: '⚠', minor: '•', info: 'ℹ' };
export const DIFF_MAX_ROWS = 4000;

export function parseDiff(diff) {
  const rows = [];
  let oldNo = 0;
  let newNo = 0;
  for (const raw of String(diff || '').split('\n')) {
    if (/^@@/.test(raw)) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
      }
      rows.push({ kind: 'hunk', text: raw });
      continue;
    }
    if (/^(diff |index |new file |deleted file |similarity |rename )/.test(raw) || /^(\+\+\+|---) /.test(raw)) {
      rows.push({ kind: 'meta', text: raw });
      continue;
    }
    const mark = raw[0];
    if (mark === '+') {
      rows.push({ kind: 'add', old: '', new: newNo || 0, text: raw.slice(1) });
      newNo += 1;
    } else if (mark === '-') {
      rows.push({ kind: 'del', old: oldNo || 0, new: '', text: raw.slice(1) });
      oldNo += 1;
    } else {
      rows.push({ kind: 'ctx', old: oldNo || 0, new: newNo || 0, text: raw.startsWith(' ') ? raw.slice(1) : raw });
      if (oldNo) oldNo += 1;
      if (newNo) newNo += 1;
    }
  }
  return rows;
}
