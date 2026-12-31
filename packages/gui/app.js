/* 纵横（ZongHen）协同台入口（ESM）
   数据全部来自 daemon 本地接口；页面只做呈现与动作下发。
   渲染与数据加载已按职责拆到 js/ 下的模块，本文件只负责装配与事件委托。 */
import { $, content, nav } from './js/dom.js';
import { state } from './js/state.js';
import { TOKEN, refreshToken } from './js/api.js';
import { toast, tickClock, setPill } from './js/ui.js';
import { loadAll, loadEngines, refreshScoped, loadTrend } from './js/data.js';
import { render } from './js/renderer.js';
import { setEngineField } from './js/engine-form.js';
import {
  actDispatchDelete,
  actDispatchSubmit,
  actDispatchWake,
  actEngineReload,
  actEngineSave,
  actEngineToggle,
  actFinding,
  actHooks,
  actGateRepo,
  actRepoFilter,
  actRepoScan,
  actTrendDays,
  actTrendReport,
  actVerify,
  actWorktreeCreate,
  actWorktreeRemove,
  copyRules,
  copyFixCommand,
  openChange,
} from './js/actions.js';

// ---------------- 事件 ----------------
nav.addEventListener('click', async (e) => {
  const btn = e.target.closest('.nav-item');
  if (!btn) return;
  state.view = btn.dataset.view;
  render();
  content.scrollTop = 0;
  // 进入设置页时实时读一次引擎配置与状态，避免卡片停在“读取中”
  // 进入趋势页时实时读一次区间数据，避免卡片停在初始快照
  if (state.view === 'trend') {
    try {
      await loadTrend(state.trendDays);
    } catch (err) {
      toast(`趋势读取失败：${err.message}`, 'err');
    }
    if (state.view === 'trend') render();
  }
  if (state.view === 'settings') {
    try {
      await loadEngines({ resetForm: !state.engineForm });
    } catch (err) {
      state.engineError = err.message;
    }
    if (state.view === 'settings') render();
  }
});

content.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'refresh') return loadAll();
  if (act === 'wb-open') return openChange(el.dataset.id);
  if (act === 'goto') {
    state.view = el.dataset.view;
    return render();
  }
  if (act === 'finding') return actFinding(el.dataset.id, el.dataset.status);
  // 有审查意见时可一键拿修复命令：单条给 data-id，整列表给 data-ids（逗号分隔）
  if (act === 'copy-fix') return copyFixCommand(el.dataset.ids || el.dataset.id || '');
  if (act === 'sev') {
    state.reviewFilter.severity = el.dataset.val;
    return render();
  }
  if (act === 'dispatch-submit') return actDispatchSubmit();
  if (act === 'dispatch-wake') return actDispatchWake(el.dataset.id);
  if (act === 'dispatch-delete') return actDispatchDelete(el.dataset.id);
  if (act === 'worktree-create') return actWorktreeCreate();
  if (act === 'worktree-remove') return actWorktreeRemove(el.dataset.task);
  if (act === 'verify') return actVerify(el.dataset.task);
  if (act === 'hooks-install') return actHooks(true);
  if (act === 'hooks-uninstall') return actHooks(false);
  // 协同区多仓库：手动重扫、按仓库筛选、查看单仓库门禁
  // 审查趋势：切区间、导出报告
  if (act === 'trend-days') return actTrendDays(el.dataset.val);
  if (act === 'trend-report') return actTrendReport();
  if (act === 'repo-scan') return actRepoScan();
  if (act === 'repo-filter') return actRepoFilter(el.dataset.val, el.dataset.view || '');
  if (act === 'gate-repo') return actGateRepo(el.dataset.val);
  if (act === 'copy-rules') return copyRules();
  if (act === 'engine-toggle') return actEngineToggle(el.dataset.engine, el.dataset.val === 'on');
  if (act === 'engine-save') return actEngineSave();
  if (act === 'engine-reload') return actEngineReload();
  if (act === 'save-token') {
    localStorage.setItem('mo_token', $('#tokenInput').value.trim());
    toast('已保存，刷新后生效', 'ok');
    return;
  }
});

// 引擎参数就地写进草稿，不重渲染：保住输入焦点与滚动位置
content.addEventListener('input', (e) => {
  if (state.view !== 'settings') return;
  const el = e.target;
  if (!el || !el.id) return;
  const field = { llmBaseUrl: 'baseUrl', llmModel: 'model', llmApiKey: 'apiKey' }[el.id];
  if (!field) return;
  setEngineField(field, el.value);
  const hint = $('#engineHint');
  if (hint) hint.textContent = '有未保存改动';
});

$('#btnRefresh').addEventListener('click', () => loadAll());
/* 标题栏一体化：右上窗口控件的底色/符号色跟随当前主题，避免与自绘标题栏出现色差补丁 */
const THEME_KEY = 'mo_theme';
const mediaDark = matchMedia('(prefers-color-scheme: dark)');
const effectiveTheme = () => document.documentElement.dataset.theme || (mediaDark.matches ? 'dark' : 'light');
/* 记住手动选择的主题：下次启动 theme-boot.js 会在首帧前读出来，避免先闪一下系统主题 */
const persistTheme = (theme) => {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* 存储不可用时仅本次生效 */
  }
};
const syncTitlebarTheme = () => {
  const api = window.assistantDesktop;
  if (!api || typeof api.setTitlebarTheme !== 'function') return;
  try {
    api.setTitlebarTheme(effectiveTheme());
  } catch {
    /* 非桌面壳环境忽略 */
  }
};
/* 首帧主题按钮状态与当前皮肤对齐（theme-boot.js 可能已经设过 data-theme） */
{
  const btnTheme = $('#btnTheme');
  if (btnTheme) btnTheme.setAttribute('aria-pressed', String(effectiveTheme() === 'dark'));
}
syncTitlebarTheme();
mediaDark.addEventListener('change', () => {
  if (!document.documentElement.dataset.theme) syncTitlebarTheme();
});
$('#btnTheme').addEventListener('click', (e) => {
  const root = document.documentElement;
  const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  persistTheme(next);
  e.currentTarget.setAttribute('aria-pressed', String(next === 'dark'));
  syncTitlebarTheme();
});

// SSE：Trae 侧一有动作就刷新当前视图
let sseTimer = null;
// 重连定时器：同一次断线只排一次重连，避免 onerror 连环触发堆出多条连接
let sseReconnectTimer = null;
// 每个事件影响的数据范围，未列出的一律只刷 dashboard
let ssePending = null;
const SSE_REFRESH_KIND = {
  findings: 'changes',
  status: 'dashboard',
  dispatch: 'changes',
  'dispatch-claim': 'changes',
  'dispatch-complete': 'changes',
  'dispatch-wake': 'changes',
  'dispatch-delete': 'changes',
  'worktree-created': 'changes',
  'worktree-removed': 'changes',
  'hook-installed': 'full',
  repos: 'full',
  config: 'full',
  report: 'dashboard',
  verify: 'dashboard',
};

async function connectSSE() {
  if (!window.EventSource) return;
  // 连接前同步一次 token：daemon 重启会换 token，否则重连将反复 401 永不恢复
  await refreshToken();
  const url = TOKEN ? `/api/events?token=${encodeURIComponent(TOKEN)}` : '/api/events';
  let es;
  try {
    es = new EventSource(url);
  } catch {
    return;
  }
  es.onmessage = (ev) => {
    let data = null;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!data || data.type === 'hello') return;
    const label = {
      findings: '收到新审查意见',
      status: '意见状态已更新',
      dispatch: '任务已派发',
      'dispatch-claim': 'Trae 已领取任务',
      'worktree-created': '工作区已创建',
      'worktree-removed': '工作区已移除',
      verify: '验证已完成',
      report: '报告已生成',
    }[data.type];
    if (label) toast(label, 'info');
    // 按事件类型只刷新必要数据：配置/仓库变化走全量，其余走 dashboard（+ 工作台变更）增量
    const kind = SSE_REFRESH_KIND[data.type] || 'dashboard';
    if (kind === 'full') ssePending = 'full';
    else if (kind === 'changes' && ssePending !== 'full') ssePending = 'changes';
    else if (!ssePending) ssePending = 'dashboard';
    clearTimeout(sseTimer);
    sseTimer = setTimeout(() => {
      const pending = ssePending || 'dashboard';
      ssePending = null;
      if (pending === 'full') loadAll(true);
      else refreshScoped(pending);
    }, 400);
  };
  es.onerror = async () => {
    setPill($('#pillDaemon'), 'warn', '实时连接断开');
    try {
      es.close();
    } catch {
      /* ignore */
    }
    if (sseReconnectTimer) return;
    // 先用最新 token 再重连：daemon 重启后旧 token 必然 401
    await refreshToken();
    sseReconnectTimer = setTimeout(() => {
      sseReconnectTimer = null;
      connectSSE();
    }, 4000);
  };
}

// ---------------- 启动 ----------------
tickClock();
setInterval(tickClock, 30000);
loadAll();
connectSSE();
// 兜底轮询走增量刷新：SSE 异常时的保底通道，15s 一次确保回执/领取状态及时可见
setInterval(() => refreshScoped('changes'), 15000);
