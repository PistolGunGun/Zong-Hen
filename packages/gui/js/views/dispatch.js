/* 职责：派单协作视图（新建任务与任务清单）。 */
import { esc } from '../dom.js';
import { state } from '../state.js';
import { pageHead } from './page-head.js';

export function renderDispatch() {
  const d = state.data;
  const providers = (d.providers && d.providers.providers) || [{ name: 'trae', label: 'Trae', available: false }];
  const tasks = (d.dispatch && d.dispatch.tasks) || [];
  const opts = providers
    .map((p) => `<option value="${esc(p.name)}">${esc(p.label || p.name)}${p.available ? '' : '（未探测到）'}</option>`)
    .join('');
  const pill = (cls, text) => `<span class="pill ${cls}"><span class="dot"></span>${esc(text)}</span>`;
  const wakePill = (t) => {
    const st = t.wakeState;
    if (st && st.ok) return pill('ok', `已唤醒 ${String(st.at || '').slice(11, 16)}`);
    if (st && !st.ok) return pill('bad', `唤醒失败：${st.error || st.code || '未知原因'}`);
    return pill('warn', '未唤醒');
  };
  // 领取状态来自 Trae 侧 agent 调 claim_dispatch_task 后落的 <id>.claim.json；
  // 回执（complete_dispatch_task）写 done/status/completedAt，所以已完成的任务要显示「已完成」而不是还挂着「已领取」
  const claimPill = (t) => {
    const c = t.claimState;
    if (!c || !c.claimedAt) return pill('warn', '待领取');
    if (c.done) {
      const failed = String(c.status || '') === 'failed';
      const at = String(c.completedAt || c.claimedAt).slice(11, 16);
      return failed ? pill('bad', `已失败 ${at}`) : pill('ok', `已完成 ${at}`);
    }
    return pill('ok', `已领取 ${String(c.claimedAt).slice(11, 16)}`);
  };
  // 回执：agent 调 complete_dispatch_task 后落的 claim.json 里带 note/status/completedAt；
  // 正文汇总到独立回执卡，任务行只保留状态胶囊，长文本不把清单撑乱
  const receipts = tasks
    .filter((t) => t.claimState && t.claimState.done)
    .map((t) => {
      const c = t.claimState;
      const rawAt = String(c.completedAt || c.claimedAt || '');
      return {
        id: t.id,
        title: t.title,
        provider: t.provider || 'trae',
        failed: String(c.status || '') === 'failed',
        rawAt,
        at: rawAt.slice(11, 16),
        note: String(c.note || c.message || c.result || '').trim(),
      };
    })
    .sort((a, b) => (a.rawAt < b.rawAt ? 1 : -1));

  return `
    ${pageHead('派单协作', null, `<button type="button" class="btn sm" data-act="refresh">刷新</button>`)}
    <div class="grid-2 dispatch-grid">
      <div class="card">
        <div class="card-head"><h2>新建任务</h2></div>
        <div class="form-grid">
          <div class="form-row req-row"><label for="dReq">任务要求</label><textarea id="dReq" placeholder="写清要做什么、验收标准与涉及文件"></textarea></div>
          <div class="form-row"><label for="dProvider">交给</label><select id="dProvider">${opts}</select></div>
          <div class="act-row">
            <button type="button" class="btn primary" data-act="dispatch-submit">派发任务</button>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h2>任务清单<span class="hint">${tasks.length}</span></h2></div>
        ${
          tasks.length
            ? `<div class="list">${tasks
                .map(
                  (t) => `
          <div class="row task-row">
            <div class="task-main">
              <div class="task-head">
                <span class="row-title" title="${esc(t.title)}">${esc(t.title)}</span>
              </div>
              <div class="task-state">
                <span class="agent-tag ${esc(t.provider || 'trae')}">${esc(t.provider || 'trae')}</span>
                <span class="row-state">${wakePill(t)}${claimPill(t)}</span>
              </div>
              <div class="task-line">
                <span class="task-key">路径</span>
                <span class="task-val mono" title="${esc(t.file)}">${esc(t.file)}</span>
              </div>
              <div class="task-line">
                <span class="task-key">命令</span>
                ${
                  t.wakeCommand
                    ? `<span class="task-val mono" title="${esc(t.wakeCommand)}">${esc(t.wakeCommand)}</span>${
                        t.providerAvailable ? '' : '<span class="task-tag">未探测到</span>'
                      }`
                    : `<span class="task-val muted">手动交接</span>`
                }
              </div>
            </div>
            <div class="task-actions">
              ${
                t.wakeCommand
                  ? `<button type="button" class="btn sm" data-act="dispatch-wake" data-id="${esc(t.id)}" title="唤醒对方，并把「领取派单 ${esc(
                      t.id,
                    )}」复制到剪切板">唤醒</button>`
                  : ''
              }
              <button type="button" class="btn sm danger" data-act="dispatch-delete" data-id="${esc(
                t.id,
              )}" title="删除这条派单（正文、领取与唤醒记录一并移除）">删除</button>
            </div>
          </div>`,
                )
                .join('')}</div>`
            : `<div class="empty"><strong>还没有任务</strong>在左侧填写后派发。</div>`
        }
      </div>
      <div class="card span-2">
        <div class="card-head"><h2>回执<span class="hint">${receipts.length}</span></h2></div>
        ${
          receipts.length
            ? `<div class="receipt-list">${receipts
                .map(
                  (r) => `
          <div class="receipt">
            <div class="receipt-head">
              <span class="receipt-tag${r.failed ? ' bad' : ''}">${r.failed ? '失败' : '完成'}</span>
              <span class="receipt-title">${esc(r.title)}</span>
              <span class="receipt-meta">${esc(r.provider)} · ${esc(r.at)}</span>
            </div>
            <div class="receipt-text${r.note ? '' : ' muted'}">${esc(r.note || '—')}</div>
          </div>`,
                )
                .join('')}</div>`
            : `<div class="empty"><strong>还没有回执</strong>执行完成后结论会汇总到这里。</div>`
        }
      </div>
      <div class="card span-2">
        <div class="card-head"><h2>交接约定</h2></div>
        <dl class="kv">
          <dt>任务位置</dt><dd class="mono wrap-any">${esc((d.dispatch && d.dispatch.dir) || '')}</dd>
          <dt>领取方式</dt><dd>在 Trae 对话里粘贴「领取派单 &lt;任务ID&gt;」，agent 调 claim_dispatch_task 按 id 领到对应任务正文并直接执行；不带 id 时领取最新一条待领取任务</dd>
          <dt>审查回灌</dt><dd class="mono wrap-any">${esc(d.rulesPath || '—')}</dd>
          <dt>隔离方式</dt><dd>每个任务一个 git worktree，互不污染主分支</dd>
        </dl>
      </div>
    </div>`;
}
