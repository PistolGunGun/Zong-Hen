/* 职责：数据加载编排（dashboard / timeline / 工作台），只落状态，不直接写视图 HTML。 */
import { $, esc, mountView } from './dom.js';
import { state } from './state.js';
import { api } from './api.js';
import { fmtTime } from './format.js';
import { toast, setProgress, setStatus } from './ui.js';
import { hydrateChrome } from './chrome.js';
import { render } from './renderer.js';
import { resetEngineForm, syncEngineForm } from './engine-form.js';

// 同一时刻在跑的同步请求数，用于避免重复切换刷新按钮的 aria-busy
let syncInflight = 0;

export async function loadAll(silent) {
  if (!silent) setProgress(true);
  syncInflight += 1;
  const refreshBtn = $('#btnRefresh');
  if (refreshBtn) refreshBtn.setAttribute('aria-busy', 'true');
  try {
    const [dash, tl, reposSnap] = await Promise.all([
      api('/api/dashboard'),
      api('/api/timeline?limit=20'),
      // 协同区仓库快照：单仓库模式下与旧行为一致，多仓库模式下驱动仓库区块与过滤
      api('/api/repos').catch(() => null),
    ]);
    state.data = dash;
    state.timeline = tl.events || [];
    if (reposSnap) state.repos = reposSnap;
    // 工作台数据独立加载：失败不阻塞整体同步
    try {
      await loadWorkbench(true);
    } catch {
      /* 保持上一次的变更快照 */
    }
    // 趋势页可见时才读趋势，其他视图不会多打这个请求
    if (state.view === 'trend') {
      try {
        await loadTrend(state.trendDays);
      } catch {
        /* 保持上一次的趋势快照，不阻塞整体同步 */
      }
    }
    // 设置页可见时才读引擎配置与状态，其他视图不会多打这两个本地请求
    if (state.view === 'settings') {
      try {
        await loadEngines({ resetForm: !state.engineForm });
      } catch {
        /* 保持上一次的引擎快照，不阻塞整体同步 */
      }
    }
    hydrateChrome();
    render();
    setStatus(`已同步 · ${fmtTime(Date.now())}`);
  } catch (err) {
    setStatus(`同步失败：${err.message}`);
    if (!state.data) {
      mountView(
        'error',
        `<div class="empty"><strong>无法连接本地 daemon</strong>${esc(err.message)}<br>请先运行 node packages/daemon/bin/zonghen.js 或使用启动脚本。</div>`,
      );
    }
    toast(`同步失败：${err.message}`, 'err');
  } finally {
    setProgress(false);
    syncInflight = Math.max(0, syncInflight - 1);
    if (refreshBtn && syncInflight === 0) refreshBtn.removeAttribute('aria-busy');
  }
}

/**
 * SSE 增量刷新：只重取 dashboard（必要时补工作台变更），不再每次事件都重打所有接口。
 * kind: 'dashboard' | 'changes'
 * 设置页有未提交表单，增量刷新直接跳过，避免覆盖用户输入。
 */
export async function refreshScoped(kind = 'dashboard') {
  if (state.view === 'settings') return;
  try {
    const dash = await api('/api/dashboard');
    if (dash) state.data = dash;
  } catch {
    return; // 增量刷新失败保留上一份快照，等下一次全量同步兜底
  }
  if (kind === 'changes') {
    try {
      await loadWorkbench(true);
    } catch {
      /* 保持上一次的变更快照 */
    }
  }
  if (state.view === 'trend') {
    try {
      await loadTrend(state.trendDays);
    } catch {
      /* 保持上一次的趋势快照 */
    }
  }
  hydrateChrome();
  render();
  setStatus(`已同步 · ${fmtTime(Date.now())}`);
}

/** 读审查引擎配置与就绪状态（GET /api/config + GET /api/engines）；失败向上抛给调用方提示 */
export async function loadEngines(opt = {}) {
  const { resetForm = false } = opt;
  const [cfg, eng] = await Promise.all([api('/api/config'), api('/api/engines')]);
  state.engines = eng;
  state.engineConfig = cfg;
  state.engineError = '';
  if (resetForm) resetEngineForm(cfg);
  else syncEngineForm(cfg);
  return { cfg, eng };
}

export async function loadWorkbench(keepActive) {
  const list = await api(`/api/changes?limit=40${repoQuery()}`);
  state.changes = list.changes || [];
  let id = keepActive === false ? null : state.activeChangeId;
  if (!id || !state.changes.some((c) => c.id === id)) {
    id = state.changes.length ? state.changes[0].id : null;
  }
  if (!id) {
    state.activeChangeId = null;
    state.activeChange = null;
    state.activeFindings = [];
    return;
  }
  const detail = await api(`/api/changes/${encodeURIComponent(id)}`);
  state.activeChangeId = id;
  state.activeChange = detail.change || null;
  state.activeFindings = detail.findings || [];
}

/** 读审查趋势（GET /api/history/trend?days=）；days 缺省沿用当前区间 */
export async function loadTrend(days) {
  const n = Math.max(1, Math.min(365, Number(days) || state.trendDays || 14));
  const res = await api(`/api/history/trend?days=${n}`);
  state.trend = res;
  state.trendDays = res?.range?.days || n;
  return res;
}

/** 导出趋势报告（POST /api/history/report 落盘一份 Markdown），返回服务端给出的文件路径 */
export async function exportTrendReport(days) {
  const n = Math.max(1, Math.min(365, Number(days) || state.trendDays || 14));
  const res = await api(`/api/history/report?days=${n}`, { method: 'POST', body: {} });
  return res;
}

// ---------------- 协同区多仓库 ----------------
/**
 * 列表请求的仓库过滤参数（拼在 query 后面）：
 * - 单仓库模式（或接口未就绪）一律不传，保持既有响应与界面
 * - all 不限仓库；coop 传空值表示只看协同区级条目；仓库名精确匹配
 */
function repoQuery() {
  const snap = state.repos || (state.data && state.data.repos) || null;
  const mode = (snap && snap.mode) || 'single';
  if (mode !== 'multi' && mode !== 'empty') return '';
  const filter = state.repoFilter || 'all';
  if (filter === 'all') return '';
  if (filter === 'coop') return '&repo=';
  return `&repo=${encodeURIComponent(filter)}`;
}

/** 读门禁：name 为空取整体门禁（GET /api/gate），否则取单仓库门禁（GET /api/gate?repo=） */
export async function loadGate(name) {
  const repo = String(name || '').trim();
  const res = repo ? await api(`/api/gate?repo=${encodeURIComponent(repo)}`) : await api('/api/gate');
  state.gateRepo = repo ? { repo, ...res } : null;
  return state.gateRepo;
}
