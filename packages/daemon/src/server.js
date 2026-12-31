import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FINDING_STATUS, PROTOCOL_VERSION } from '../../core/protocol.js';
import { renderRulesBlock } from './rules.js';
import { createWorktree, listWorktrees, removeWorktree, verifyIn, worktreeRoot } from './worktree.js';
import { ensureGateRunner, hookStatus, installPreCommitHook, uninstallPreCommitHook } from './hooks.js';
import { buildTrend, renderTrendMarkdown, writeTrendReport } from './history.js';
import {
  bindWorktreeToTask,
  claimDispatchTask,
  completeDispatchTask,
  heartbeatDispatchTask,
  deleteDispatchTask,
  dispatchTask,
  listDispatchTasks,
  listProviders,
  leaseStateOf,
  LEASE_STATE,
  wakeTask,
} from './providers.js';
import { buildChangeContext } from './context.js';
import { createLogger, errorInfo } from './logger.js';
import { applyEnginePatch, engineStatus, publicEngineConfig } from './engines.js';
import { getLlmHealth } from './health.js';
import { saveUserConfig } from './config.js';
import { scanDispatchRecovery, summarizeRecovery } from './recovery.js';
import { headCommitOf, listVerifications, recordVerification, statusOf } from './verifications.js';
import {
  getTask,
  listTasks,
  replayTasks,
  scanEventIntegrity,
  taskStats,
  transitionTask,
} from './tasks.js';
import { EMPTY_HINT, RepoRegistry, resolveScope } from './repos.js';

// 前端静态目录：packages/gui（与本文件同仓，零依赖，不需要构建）
const GUI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../gui');

/**
 * 版本号：优先读仓根 package.json；打包后若根 package.json 不在同级，则退到 desktop 包。
 * 之前 GUI 顶栏写死 v0.4.0，升版本后与实际不符，这里由 daemon 统一给出唯一真源。
 */
const APP_VERSION = (() => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = ['../../../package.json', '../../desktop/package.json'];
  for (const rel of candidates) {
    try {
      const version = JSON.parse(fs.readFileSync(path.resolve(here, rel), 'utf8')).version;
      if (version) return String(version);
    } catch {
      /* 候选缺失就换下一个，最终返回空串由前端隐藏 */
    }
  }
  return '';
})();

/** dashboard 载荷补版本号：缓存对象不重复展开 */
function withVersion(payload) {
  if (!payload || payload.version === APP_VERSION) return payload;
  return { ...payload, version: APP_VERSION };
}
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// diff 行统计：供工作台的变更列表展示 +N/-M，不解析内容语义
function diffStats(diff) {
  if (typeof diff !== 'string' || !diff) return { added: 0, removed: 0, lines: 0 };
  let added = 0;
  let removed = 0;
  let lines = 0;
  for (const line of diff.split('\n')) {
    if (
      !line ||
      line.startsWith('+++') ||
      line.startsWith('---') ||
      line.startsWith('diff ') ||
      line.startsWith('index ')
    ) {
      continue;
    }
    lines += 1;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed, lines };
}

function changeSummary(change) {
  const stats = diffStats(change.diff);
  return {
    id: change.id,
    file: change.file,
    // 多仓库：repo 为 null 表示协同区级变更（单仓库模式恒为 null，与旧响应兼容）
    repo: change.repo || null,
    ts: change.ts,
    trigger: change.trigger || null,
    agent: change.agent || null,
    language: change.language || null,
    added: stats.added,
    removed: stats.removed,
    lines: stats.lines,
    hasDiff: Boolean(change.diff),
  };
}

// 详情按需给 diff 正文，超长截断，避免一次性把大文件塞进前端
const DIFF_MAX = 200000;
function changeDetail(change) {
  const base = changeSummary(change);
  const raw = typeof change.diff === 'string' ? change.diff : '';
  return {
    ...base,
    diff: raw.length > DIFF_MAX ? `${raw.slice(0, DIFF_MAX)}\n... (diff 已截断，共 ${raw.length} 字符)` : raw,
    truncated: raw.length > DIFF_MAX,
    contextSummary: change.contextSummary || null,
    contextNote: change.contextNote || null,
  };
}

/**
 * 本地 HTTP 服务。仅监听 127.0.0.1，默认无鉴权（本机场景），
 * 配置了 token 后所有 /api 请求需带 x-zonghen-token。
 */
export function createServer({ config, store, reviewer, logger }) {
  // 崩溃日志：与 daemon 入口共用同一套落盘规则（.zonghen/logs/，按日期分文件、5MB 轮转、保留 7 天）
  const log = logger || createLogger({ dataDir: config.dataDir, processType: 'daemon' });
  const sseClients = new Set();

  // 协同区多仓库：复用 reviewer 里的注册表，保证 server 与 reviewer 看到同一份仓库快照
  const registry = reviewer?.registry || new RepoRegistry({ config, store, ttlMs: config?.repos?.cacheTtlMs });
  const repoList = (options) => registry.list(options);
  const repoRescan = () => registry.rescan();

  /**
   * 读取请求里显式给出的仓库归属。
   * 未传 repo 时返回 { provided:false }，交给调用方按旧逻辑（协同区级 / 全部）处理。
   */
  async function repoScopeOf(url, body = {}) {
    const raw = body?.repo ?? url?.searchParams?.get('repo') ?? undefined;
    const rootPath = body?.rootPath ?? url?.searchParams?.get('rootPath') ?? undefined;
    if (raw === undefined && rootPath === undefined) return { provided: false, repo: null, rootPath: null };
    const scope = await resolveScope(registry, { repo: raw, rootPath, file: body?.file });
    if (!scope.ok) return { provided: true, error: scope };
    return { provided: true, scope, repo: scope.repo, rootPath: scope.rootPath, file: scope.file };
  }

  const DASHBOARD_TTL_MS = 500;
  let dashboardCache = { at: 0, payload: null };
  let dashboardInflight = null;

  /** 状态变化统一从 broadcast 出口失效缓存，保证前端 SSE 触发后立即读到新值 */
  function invalidateDashboard() {
    dashboardCache = { at: 0, payload: null };
  }

  /**
   * dashboard 聚合：仓库扫描、逐仓库 worktree/hook 是主要耗时点。
   * 仓库清单先发起，与其他聚合项并行；多仓库的 listWorktrees 用 Promise.all 并发，不再逐个串行 await。
   */
  async function buildDashboard() {
    const safe = (fn, fallback = null) => {
      try {
        return fn();
      } catch {
        return fallback;
      }
    };
    const reposTask = repoList({}).catch(() => ({ mode: 'unknown', repos: [], hint: '', count: 0 }));
    const baseTask = Promise.all([
      Promise.resolve().then(() => safe(() => store.stats(), { total: 0, open: 0, bySeverity: {}, changes: 0 })),
      Promise.resolve().then(() => safe(() => store.listFindings({ status: FINDING_STATUS.OPEN, limit: 500 }), [])),
      Promise.resolve().then(() => safe(() => buildTrend(config, { days: 7 }), null)),
      Promise.resolve().then(() => safe(() => reviewer.gate(null), { ok: true, degraded: true })),
      Promise.resolve().then(() => safe(() => store.listChanges({ limit: 12 }), [])),
      Promise.resolve().then(() => safe(() => listProviders(config), { providers: [] })),
      Promise.resolve().then(() =>
        safe(() => listDispatchTasks(config, { limit: 12 }), { dir: '', count: 0, tasks: [] }),
      ),
      Promise.resolve().then(() => safe(() => reviewer.budget(), {})),
    ]);
    const reposSnap = await reposTask;
    const multi = reposSnap.mode === 'multi';
    const worktreesTask = multi
      ? Promise.all(
          reposSnap.repos.map((repo) =>
            listWorktrees(config, { repo: repo.name, repoRoot: repo.rootPath })
              .then((list) => list.map((it) => ({ ...it, repo: repo.name })))
              .catch(() => []),
          ),
        ).then((groups) => groups.flat())
      : listWorktrees(config).catch(() => []);
    const [stats, openFindings, trend, gate, changes, providers, dispatch, budget] = await baseTask;
    const worktrees = await worktreesTask;
    const hooksInfo = multi
      ? (() => {
          const items = reposSnap.repos.map((repo) => ({
            ...hookStatus(config, { repo: repo.name, rootPath: repo.rootPath }),
            repo: repo.name,
          }));
          return {
            installed: items.length > 0 && items.every((it) => it.installed),
            // 装了但 runner 丢失、或没传仓库名，同样属于门禁不生效，不能只看 installed
            healthy: items.length > 0 && items.every((it) => it.healthy),
            problems: items.flatMap((it) => (it.problems || []).map((p) => `${it.repo}: ${p}`)),
            repos: items,
          };
        })()
      : safe(() => hookStatus(config), { installed: false, healthy: false, problems: [] });
    return {
      ok: true,
      protocol: PROTOCOL_VERSION,
      workspace: config.workspace,
      llmEnabled: Boolean(config.llm.enabled && config.llm.apiKey && config.llm.model),
      // 工作台/设置页需要真实健康态，否则 key 失效时两处仍显示「已接入」
      llmHealth: getLlmHealth(),
      rulesPath: config.rules?.injectPath || null,
      stats,
      openFindings,
      blockers: openFindings.filter((f) => f.severity === 'blocker').length,
      gate,
      changes,
      worktrees,
      repos: {
        mode: reposSnap.mode,
        count: reposSnap.count ?? reposSnap.repos.length,
        hint: reposSnap.hint || '',
        items: reposSnap.repos,
      },
      providers,
      dispatch,
      hooks: hooksInfo,
      budget,
      trend,
    };
  }

  function broadcast(event) {
    invalidateDashboard();
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  /**
   * CORS 策略：不允许所有来源。
   * - 无 Origin（本机 CLI、MCP、Electron 主进程）→ 不返回 CORS 头，浏览器本来也不会带；
   * - 本机 Origin（127.0.0.1 / localhost / ::1）→ 回显该来源，保留本地调试能力；
   * - 其它来源（任意站点 / file:// / null）→ 不回显，浏览器侧直接被拦，等价于拒绝。
   */
  function corsHeadersFor(req) {
    const origin = String(req?.headers?.origin || '');
    const headers = {
      'access-control-allow-headers': 'content-type,x-zonghen-token,authorization',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      vary: 'Origin',
    };
    if (!origin) return headers;
    try {
      const host = new URL(origin).hostname;
      if (LOCAL_HOSTS.has(host) || host === '::1' || host === '[::1]') {
        headers['access-control-allow-origin'] = origin;
      }
    } catch {
      /* 非法 Origin：不给任何允许头 */
    }
    return headers;
  }

  function send(res, code, obj) {
    // 响应头已发出（如 SSE 流）或已结束：不再重写头部，避免二次写入直接抛错断连
    if (res.headersSent || res.writableEnded) {
      try {
        res.end();
      } catch {
        /* 客户端已断开，忽略 */
      }
      return false;
    }
    const body = JSON.stringify(obj);
    try {
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        ...corsHeadersFor(res.req),
        'cache-control': 'no-store',
      });
      res.end(body);
      return true;
    } catch {
      try {
        res.destroy();
      } catch {
        /* 忽略 */
      }
      return false;
    }
  }

  /**
   * 健康视图用的辅助函数：只输出聚合数字与状态，不暴露路径、token、密钥。
   * 任何一项探测失败都必须回传成显式状态，不能让接口整体 500。
   */
  function reviewHealth() {
    try {
      const q = reviewer.queueSnapshot();
      // R28：健康统计必须基于完整任务集合。listTasks 是通用分页接口（内部上限 500），
      // 用它做统计会在任务超过 500 条时静默漏计，所以这里直接遍历回放出的完整任务表，
      // 只回放一次，counts 与租约分类共用同一份数据。listTasks 的分页上限保持不变。
      const taskMap = replayTasks(config);
      const allTasks = [...taskMap.values()];
      const counts = taskStats(config, taskMap);
      const active = allTasks.filter((t) =>
        ['claimed', 'running', 'reviewing', 'verifying'].includes(t.status),
      );
      // 过期口径与权限判定保持一致：非法日期是 unverifiable，不能靠 Date.parse 归一化算成过期。
      // R20：确认过期与无法确认必须分开报，前者是「该回收了」，后者是「得有人看一眼 claim」。
      const expiredIds = [];
      const unverifiableIds = [];
      // R26：身份维度与租约维度相互独立，不能用一个 continue 把两者绑在一起。
      // 一条任务可以同时是「没有主键的」（unidentified）和「租约过期/不可验证的」，
      // 也可以只有其中一项；互斥统计会把异常盖住，这里分开计数、分开上报。
      let unidentified = 0;
      let expiredTotal = 0;
      let unverifiableTotal = 0;
      const integrity = scanEventIntegrity(config);
      for (const t of active) {
        const { state } = leaseStateOf({ leaseExpiresAt: t.leaseExpiresAt, done: t.done });
        // 任务台账里的唯一标识字段是 taskId（历史行没有 id），两个都认
        const taskId = t.taskId || t.id || null;
        // 身份维度
        if (!taskId) unidentified += 1;
        // 租约维度：与身份是否可识别无关，必须每条 active 任务都判一次
        if (state === LEASE_STATE.EXPIRED) {
          expiredTotal += 1;
          // ID 列表里不能写 null，但计数不能因此少报
          if (taskId) expiredIds.push(taskId);
        } else if (state === LEASE_STATE.UNVERIFIABLE) {
          unverifiableTotal += 1;
          if (taskId) unverifiableIds.push(taskId);
        }
      }
      return {
        ok: true,
        queue: q,
        queueLength: q.running + q.pending,
        tasks: {
          counts,
          active: active.length,
          // 统计口径是「完整任务集合」，不是分页结果：totalTasks 供调用方自查
          totalTasks: allTasks.length,
          expired: expiredTotal,
          expiredIds: expiredIds.slice(0, 20),
          unverifiable: unverifiableTotal,
          unverifiableIds: unverifiableIds.slice(0, 20),
          unidentified,
          // 事件流里被回放层忽略的记录必须可见：跳过是为了台账可读，
          // 但「有多少条记录根本没被认出来」不能让外部毫无感知。
          orphanEvents: integrity.ignoredNoKey,
          badEventLines: integrity.ignoredBadLine,
          orphanReferences: integrity.orphanReferences,
          unknownEventTypes: integrity.unknownEventTypes,
          eventCount: integrity.total,
          // R27：读取失败一律不可当作「零异常」，单独给状态，调用方可据此告警
          eventReadState: integrity.readState,
          eventReadError: integrity.readError ? integrity.readError.code || 'read_error' : null,
          eventIntegrityCheckable: integrity.checkable,
        },
      };
    } catch (err) {
      return { ok: false, error: errorInfo(err).message };
    }
  }

  function safeCostTotals() {
    try {
      const s = reviewer.costs(500);
      return s.totals;
    } catch (err) {
      return { ok: false, error: errorInfo(err).message };
    }
  }

  function engineHealth() {
    try {
      const status = typeof reviewer.engineStatus === 'function' ? reviewer.engineStatus() : null;
      return status || { ok: true, note: '按变更逐次上报，未接入全局引擎状态' };
    } catch (err) {
      return { ok: false, error: errorInfo(err).message };
    }
  }

  function lastVerification() {
    try {
      const items = listVerifications(config, { limit: 1 });
      const last = items[0];
      if (!last) return null;
      return {
        id: last.verificationId || last.id || null,
        status: last.status || null,
        commit: last.commit || null,
        at: last.completedAt || last.startedAt || null,
        taskId: last.taskId || null,
      };
    } catch (err) {
      return { ok: false, error: errorInfo(err).message };
    }
  }

  function resourceUsage() {
    const mem = process.memoryUsage();
    return {
      uptimeSec: Math.round(process.uptime()),
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      sseClients: sseClients.size,
    };
  }

  /**
   * 请求级兜底：任何路由抛错都落崩溃日志，并尽力返回结构化错误响应，
   * 而不是让异常冒泡导致连接被直接掐断。
   */
  function failRequest(req, res, err, scope = 'http.request') {
    const file = log.error(scope, err, { method: req?.method || null, path: req?.url || null });
    if (res.headersSent || res.writableEnded) {
      try {
        res.end();
      } catch {
        /* 忽略 */
      }
      try {
        res.destroy();
      } catch {
        /* 忽略 */
      }
      return file;
    }
    send(res, 500, { ok: false, error: errorInfo(err).message, code: 'internal_error' });
    return file;
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let raw = '';
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          reject(new Error('body too large'));
          req.destroy();
          return;
        }
        raw += chunk.toString('utf8');
      });
      req.on('end', () => {
        if (!raw.trim()) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error('invalid json body'));
        }
      });
      req.on('error', reject);
    });
  }

  const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

  function securityPolicy() {
    return {
      // 配置里有 token 就必须校验；未显式配置时按 security.requireAuth（默认 true）走
      requireAuth: config.security?.requireAuth ?? Boolean(config.token),
      allowQueryToken: config.security?.allowQueryToken ?? true,
      allowRemote: config.security?.allowRemote ?? false,
    };
  }

  function hostnameOf(value) {
    const raw = String(value || '').toLowerCase();
    if (!raw) return '';
    if (raw.startsWith('[')) {
      const end = raw.indexOf(']');
      return end > 0 ? raw.slice(0, end + 1) : raw;
    }
    return raw.split(':')[0];
  }

  /**
   * 来源校验：默认只接受本机 Host / Origin，挡住 DNS rebinding 和局域网直连。
   * 需要开放时在 config.json 写 security.allowRemote=true。
   */
  function isLocalRequest(req) {
    const host = hostnameOf(req.headers.host);
    if (host && !LOCAL_HOSTS.has(host)) return false;
    const origin = String(req.headers.origin || '').toLowerCase();
    if (!origin || origin === 'null') return true;
    try {
      return LOCAL_HOSTS.has(hostnameOf(new URL(origin).host));
    } catch {
      return false;
    }
  }

  function authorized(req, url) {
    const policy = securityPolicy();
    if (!policy.allowRemote && !isLocalRequest(req)) return false;
    if (!policy.requireAuth) return true;
    // fail closed：要求鉴权但拿不到令牌时一律拒绝，不能默认放行
    if (!config.token) return false;
    if (req.headers['x-zonghen-token'] === config.token) return true;
    if (!policy.allowQueryToken) return false;
    // SSE / 静态页面无法附加自定义 header，允许 query 传递（仅本机监听）
    return url?.searchParams?.get('token') === config.token;
  }

  /**
   * 前端静态托管：/ 与 /app/* 映射到 packages/gui。
   * 页面本身不带鉴权（浏览器直接打开无法附加 header），数据仍走 /api 校验。
   */
  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const isApp = url.pathname === '/' || url.pathname === '/app' || url.pathname.startsWith('/app/');
    if (!isApp) return false;
    const rel = url.pathname.replace(/^\/app\/?/, '').replace(/^\/+/, '') || 'index.html';
    const target = path.resolve(GUI_DIR, rel);
    if (!target.startsWith(GUI_DIR + path.sep)) return false;
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      return false;
    }
    if (!stat.isFile()) return false;
    res.writeHead(200, {
      'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(target));
    return true;
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

    if (req.method === 'OPTIONS') {
      return send(res, 204, {});
    }

    if (url.pathname === '/health') {
      // 仓库信息取缓存快照，health 属高频接口，不在这里触发扫描
      const cached = registry.peek();
      const llmConfigured = Boolean(config.llm.enabled && config.llm.apiKey && config.llm.model);
      return send(res, 200, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        workspace: config.workspace,
        llmEnabled: llmConfigured,
        // 只回缓存健康态，这里不触发任何真实调用：配了但调不通时前端要能显示失败而不是绿灯
        llmHealth: llmConfigured ? getLlmHealth() : { ok: null, failures: 0, note: '', error: '' },
        repos: cached
          ? { mode: cached.mode, count: cached.count, hint: cached.hint || '' }
          : { mode: 'unknown', count: 0, hint: '' },
        stats: store.stats(),
        // 统一诊断视图：队列 / 任务 / 预算 / 成本 / 引擎 / 最近验证 / 资源
        review: reviewHealth(),
        budget: reviewer.budget(),
        costs: safeCostTotals(),
        engines: engineHealth(),
        lastVerification: lastVerification(),
        resources: resourceUsage(),
      });
    }

    // 前端页面：/ 与 /app/*（页面本身不含数据，先于鉴权返回，数据仍走 /api 校验）
    if (serveStatic(req, res, url)) return;

    if (!authorized(req, url)) {
      return send(res, 401, {
        ok: false,
        error: 'unauthorized',
        hint: '缺少或错误的 x-zonghen-token；令牌见 <workspace>/.zonghen/token',
      });
    }

    try {
      // 协同区仓库清单：GET 读缓存（可 ?scan=1 强制重扫），空协同区返回空集合 + 中文 hint
      if (url.pathname === '/api/repos' && req.method === 'GET') {
        const force = url.searchParams.get('scan') === '1';
        const snap = await repoList({ force });
        return send(res, 200, { ok: true, ...snap });
      }

      // 手动重扫：清缓存后重新识别一级子目录里的 git 仓库
      if (url.pathname === '/api/repos/scan' && req.method === 'POST') {
        const snap = await repoRescan();
        broadcast({ type: 'repos', mode: snap.mode, count: snap.count });
        return send(res, 200, { ok: true, ...snap });
      }

      // SSE：Trae 扩展订阅，实时拿到新意见
      if (url.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          ...corsHeadersFor(req),
        });
        res.write(`data: ${JSON.stringify({ type: 'hello', workspace: config.workspace })}\n\n`);
        sseClients.add(res);
        const ping = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            /* ignore */
          }
        }, 25000);
        req.on('close', () => {
          clearInterval(ping);
          sseClients.delete(res);
        });
        return;
      }

      if (url.pathname === '/api/changes' && req.method === 'GET') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 40) || 40, 1), 200);
        const scope = await repoScopeOf(url);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        const items = store.listChanges({ limit, repo: scope.provided ? scope.repo : undefined }).map(changeSummary);
        return send(res, 200, { ok: true, count: items.length, changes: items });
      }

      const changeDetailMatch = /^\/api\/changes\/([^/]+)$/.exec(url.pathname);
      if (changeDetailMatch && req.method === 'GET') {
        const change = store.getChange(decodeURIComponent(changeDetailMatch[1]));
        if (!change) return send(res, 404, { ok: false, error: 'change not found' });
        const findings = store.listFindings({ changeId: change.id, limit: 500 });
        return send(res, 200, { ok: true, change: changeDetail(change), findings });
      }

      if (url.pathname === '/api/changes' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body.file) return send(res, 400, { ok: false, error: 'file 必填' });
        const summary = await reviewer.reviewChange(body);
        return send(res, 200, { ok: true, ...summary });
      }

      // 异步投递：Trae 保存即返回，审查在后台完成，结果走 SSE
      if (url.pathname === '/api/changes/async' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body.file) return send(res, 400, { ok: false, error: 'file 必填' });
        reviewer.enqueue(body).catch(() => undefined);
        return send(res, 202, { ok: true, queued: true });
      }

      if (url.pathname === '/api/findings' && req.method === 'GET') {
        const q = url.searchParams;
        const scope = await repoScopeOf(url);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        const items = store.listFindings({
          status: q.get('status') || undefined,
          file: q.get('file') || undefined,
          changeId: q.get('changeId') || undefined,
          minSeverity: q.get('minSeverity') || undefined,
          since: q.get('since') || undefined,
          // ?repo= 空值表示只取协同区级（无仓库归属）的意见；不传则不限仓库
          repo: scope.provided ? scope.repo : undefined,
          limit: q.get('limit') || undefined,
        });
        return send(res, 200, { ok: true, count: items.length, findings: items });
      }

      // 各审查引擎的开关与就绪状态（B 通道 assistant / D 通道 llmApi / 内置 heuristics / static）
      if (url.pathname === '/api/engines' && req.method === 'GET') {
        return send(res, 200, { ok: true, ...engineStatus(config) });
      }

      // 设置页读取引擎配置：apiKey 只回掩码与是否已填，明文不出进程
      if (url.pathname === '/api/config' && req.method === 'GET') {
        return send(res, 200, { ok: true, ...publicEngineConfig(config) });
      }

      // 设置页保存引擎开关与 D 通道参数：只合并传入字段，config.json 其余内容原样保留
      if (url.pathname === '/api/config' && req.method === 'POST') {
        const body = await readBody(req);
        const patch = {};
        if (body && typeof body.assistant === 'object' && typeof body.assistant.enabled === 'boolean') {
          patch.assistant = { enabled: body.assistant.enabled };
        }
        if (body && typeof body.llm === 'object') {
          const llm = {};
          if (typeof body.llm.enabled === 'boolean') llm.enabled = body.llm.enabled;
          if (typeof body.llm.baseUrl === 'string') {
            const value = body.llm.baseUrl.trim();
            if (value && !/^https?:\/\/\S+$/i.test(value)) {
              return send(res, 400, {
                ok: false,
                code: 'invalid_base_url',
                error: 'baseUrl 需要以 http:// 或 https:// 开头',
              });
            }
            llm.baseUrl = value;
          }
          if (typeof body.llm.model === 'string') llm.model = body.llm.model.trim();
          // apiKey 传空串表示“保持原值”，避免把脱敏回显当成明文写回
          if (typeof body.llm.apiKey === 'string' && body.llm.apiKey.trim()) {
            llm.apiKey = body.llm.apiKey.trim();
          }
          if (Object.keys(llm).length) patch.llm = llm;
        }
        if (!Object.keys(patch).length) {
          return send(res, 400, { ok: false, code: 'empty_patch', error: '没有可保存的字段' });
        }
        try {
          saveUserConfig(config.workspace, patch);
        } catch (err) {
          return send(res, 500, {
            ok: false,
            code: 'config_write_failed',
            error: `写入 config.json 失败：${err.message}`,
          });
        }
        // 落盘成功后让运行中的进程立即生效，省去重启
        applyEnginePatch(config, patch);
        const engines = engineStatus(config);
        broadcast({ type: 'config', engines });
        return send(res, 200, { ok: true, ...publicEngineConfig(config), engines });
      }

      // B 通道：Assistant 侧注入语义审查结论（受 assistant.enabled 控制，走与内部审查一致的入库链路）
      if (url.pathname === '/api/findings' && req.method === 'POST') {
        if (!engineStatus(config).assistant.enabled) {
          return send(res, 403, {
            ok: false,
            code: 'assistant_disabled',
            error:
              '外部助手注入通道未启用（assistant.enabled=false），可在 .zonghen/config.json 开启或设置 ZONGHEN_ASSISTANT_ENGINE=1',
          });
        }
        const body = await readBody(req);
        try {
          const summary = await reviewer.injectFindings(body);
          return send(res, 200, { ok: true, ...summary });
        } catch (err) {
          if (err?.status) {
            return send(res, err.status, { ok: false, code: err.code || 'invalid_request', error: err.message });
          }
          throw err;
        }
      }

      const ackMatch = /^\/api\/findings\/([^/]+)\/status$/.exec(url.pathname);
      if (ackMatch && req.method === 'POST') {
        const body = await readBody(req);
        const status = body.status || FINDING_STATUS.ACKED;
        const next = store.setStatus(decodeURIComponent(ackMatch[1]), status);
        if (!next) return send(res, 404, { ok: false, error: 'not found' });
        broadcast({ type: 'status', finding: next });
        return send(res, 200, { ok: true, finding: next });
      }

      // 一键修复：默认只出补丁预览，body.apply=true 才落盘并复检
      const fixMatch = /^\/api\/findings\/([^/]+)\/fix$/.exec(url.pathname);
      if (fixMatch && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        try {
          const result = await reviewer.fixFinding({
            id: decodeURIComponent(fixMatch[1]),
            apply: Boolean(body?.apply),
          });
          return send(res, 200, { ok: true, ...result });
        } catch (err) {
          return send(res, err?.status || 500, {
            ok: false,
            code: err?.code || 'fix_failed',
            error: String(err?.message || err),
          });
        }
      }

      if (url.pathname === '/api/gate' && req.method === 'GET') {
        const scope = await repoScopeOf(url);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        const result = reviewer.gate(url.searchParams.get('changeId') || null, {
          repoProvided: scope.provided,
          repo: scope.repo,
        });
        // 空协同区不报错：给出空门禁结果 + 中文 hint，供前端友好提示
        const snap = registry.peek();
        return send(res, 200, {
          ok: true,
          ...result,
          mode: snap?.mode || 'unknown',
          hint: snap?.hint || (snap?.mode === 'empty' ? EMPTY_HINT : ''),
        });
      }

      // ---------------- v0.2 worktree 隔离 ----------------
      if (url.pathname === '/api/worktrees' && req.method === 'GET') {
        const scope = await repoScopeOf(url);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        const snap = await repoList({});
        // 单仓库模式：与旧响应完全一致；多仓库：按仓库逐个列举后合并
        if (!scope.provided && snap.mode === 'multi') {
          const items = [];
          for (const repo of snap.repos) {
            const list = await listWorktrees(config, { repo: repo.name, repoRoot: repo.rootPath }).catch(() => []);
            for (const it of list) items.push({ ...it, repo: repo.name });
          }
          return send(res, 200, {
            ok: true,
            mode: snap.mode,
            count: items.length,
            root: worktreeRoot(config),
            worktrees: items,
            repos: snap.repos.map((r) => r.name),
            hint: snap.hint || '',
          });
        }
        const items = await listWorktrees(config, scope.provided ? { repo: scope.repo, repoRoot: scope.rootPath } : {});
        return send(res, 200, {
          ok: true,
          mode: snap.mode,
          count: items.length,
          root: worktreeRoot(config),
          worktrees: items,
          hint: snap.hint || '',
        });
      }

      if (url.pathname === '/api/worktrees' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body.taskId) return send(res, 400, { ok: false, error: 'taskId 必填' });
        const scope = await repoScopeOf(url, body);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        const snap = await repoList({});
        // 空协同区：没有可用的 git 仓库，直接给中文提示，不让底层旧文案暴露给用户
        if (snap.mode === 'empty') {
          return send(res, 400, {
            ok: false,
            code: 'no_repo',
            error: snap.hint || EMPTY_HINT,
            hint: snap.hint || EMPTY_HINT,
            repos: [],
          });
        }
        // 多仓库模式必须指明仓库：worktree 要落在具体仓库的分支上
        if (!scope.provided && snap.mode === 'multi') {
          return send(res, 400, {
            ok: false,
            code: 'repo_required',
            error: `协同区包含多个仓库，请指定 repo（可选：${snap.repos.map((r) => r.name).join('、')}）`,
            repos: snap.repos.map((r) => r.name),
          });
        }
        try {
          const info = await createWorktree(
            config,
            body.taskId,
            body.baseRef || 'HEAD',
            scope.provided ? { repo: scope.repo, repoRoot: scope.rootPath } : {},
          );
          broadcast({ type: 'worktree-created', ...info });
          return send(res, 200, { ok: true, ...info });
        } catch (err) {
          return send(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      const worktreeApi = /^\/api\/worktrees\/([^/]+)(?:\/remove)?$/.exec(url.pathname);
      if (worktreeApi && (req.method === 'DELETE' || req.method === 'POST')) {
        const body = req.method === 'POST' ? await readBody(req) : {};
        const scope = await repoScopeOf(url, body);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        try {
          const info = await removeWorktree(config, decodeURIComponent(worktreeApi[1]), {
            deleteBranch: url.searchParams.get('keepBranch') !== '1',
            ...(scope.provided ? { repo: scope.repo, repoRoot: scope.rootPath } : {}),
          });
          broadcast({ type: 'worktree-removed', ...info });
          return send(res, 200, { ok: true, ...info });
        } catch (err) {
          return send(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      if (url.pathname === '/api/verify' && req.method === 'POST') {
        const body = await readBody(req);
        const scope = await repoScopeOf(url, body);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        try {
          const report = await verifyIn(config, body.taskId || null, {
            ...(scope.provided ? { repo: scope.repo, repoRoot: scope.rootPath } : {}),
          });
          // 统一验证台账：即便当前没人在跑派单，验证结论也要绑定到具体 commit 才可追溯
          let verification = null;
          try {
            const totalMs = (report.results || []).reduce((sum, r) => sum + (r.durationMs || 0), 0);
            verification = recordVerification(config, {
              taskId: body.taskId || null,
              commit: body.commit || (await headCommitOf(report.cwd)),
              cwd: report.cwd || null,
              commands: config.verify.commands || [],
              exitCodes: (report.results || []).map((r) => r.code),
              stdout: (report.results || []).map((r) => `# ${r.name}\n${r.output}`).join('\n'),
              startedAt: new Date(Date.now() - totalMs).toISOString(),
              durationMs: totalMs,
              status: statusOf(report),
              note: report.skipped ? report.note : null,
            });
          } catch (err) {
            logger.warn('verify-ledger', err, { taskId: body.taskId || null });
          }
          broadcast({
            type: 'verify',
            taskId: body.taskId || null,
            repo: scope.provided ? scope.repo : null,
            ok: report.ok,
            verificationId: verification?.verificationId || null,
          });
          return send(res, 200, { ok: true, ...report, verification });
        } catch (err) {
          return send(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      if (url.pathname === '/api/verifications' && req.method === 'GET') {
        const taskId = url.searchParams.get('taskId') || null;
        const commit = url.searchParams.get('commit') || null;
        const limit = Number(url.searchParams.get('limit')) || 20;
        return send(res, 200, {
          ok: true,
          taskId,
          commit,
          verifications: listVerifications(config, { taskId, commit, limit }),
        });
      }

      // ---------------- 统一任务台账（升级清单 4.3） ----------------
      if (url.pathname === '/api/tasks' && req.method === 'GET') {
        const status = url.searchParams.get('status') || null;
        const agent = url.searchParams.get('agent') || null;
        const repositoryId = url.searchParams.get('repositoryId') || null;
        const limit = Number(url.searchParams.get('limit')) || 100;
        return send(res, 200, {
          ok: true,
          status,
          stats: taskStats(config),
          tasks: listTasks(config, { status, agent, repositoryId, limit }),
        });
      }
      if (url.pathname.startsWith('/api/tasks/') && req.method === 'GET') {
        const taskId = decodeURIComponent(url.pathname.slice('/api/tasks/'.length));
        const task = getTask(config, taskId);
        if (!task) return send(res, 404, { ok: false, code: 'task_not_found', error: `任务不存在：${taskId}` });
        return send(res, 200, { ok: true, task });
      }
      if (url.pathname === '/api/tasks/transition' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const task = transitionTask(config, body.id, body.status, { reason: body.reason || 'api' });
          broadcast('task-status', task);
          return send(res, 200, { ok: true, task });
        } catch (err) {
          const code = err?.code || 'transition_failed';
          const httpStatus = code === 'task_not_found' ? 404 : code === 'illegal_transition' ? 409 : 400;
          return send(res, httpStatus, { ok: false, code, error: String(err?.message || err), task: getTask(config, body.id) });
        }
      }

      // ---------------- v0.2 提交门禁 ----------------
      if (url.pathname === '/api/hooks' && req.method === 'GET') {
        const scope = await repoScopeOf(url);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        const snap = await repoList({});
        if (!scope.provided && snap.mode === 'multi') {
          const items = snap.repos.map((repo) => ({
            ...hookStatus(config, { repo: repo.name, rootPath: repo.rootPath }),
            repo: repo.name,
          }));
          return send(res, 200, {
            ok: true,
            mode: snap.mode,
            installed: items.length > 0 && items.every((it) => it.installed),
            repos: items,
            hint: snap.hint || '',
          });
        }
        return send(res, 200, {
          ok: true,
          mode: snap.mode,
          ...hookStatus(config, scope.provided ? { repo: scope.repo, rootPath: scope.rootPath } : {}),
          hint: snap.hint || '',
        });
      }

      if (url.pathname === '/api/hooks/install' && req.method === 'POST') {
        const body = await readBody(req);
        const scope = await repoScopeOf(url, body);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        const snap = await repoList({});
        // 多仓库模式未指定 repo：逐个仓库安装，一次性把门禁铺到整个协同区
        if (!scope.provided && snap.mode === 'multi') {
          const installed = [];
          const failed = [];
          for (const repo of snap.repos) {
            try {
              installed.push({
                ...installPreCommitHook(config, { repo: repo.name, rootPath: repo.rootPath }),
                repo: repo.name,
              });
            } catch (err) {
              failed.push({ repo: repo.name, error: String(err?.message || err) });
            }
          }
          broadcast({ type: 'hook-installed', count: installed.length, repos: installed.map((it) => it.repo) });
          return send(res, 200, { ok: true, mode: snap.mode, count: installed.length, installed, failed });
        }
        try {
          const info = installPreCommitHook(
            config,
            scope.provided ? { repo: scope.repo, rootPath: scope.rootPath } : {},
          );
          broadcast({ type: 'hook-installed', ...info });
          return send(res, 200, { ok: true, ...info });
        } catch (err) {
          return send(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      if (url.pathname === '/api/hooks/uninstall' && req.method === 'POST') {
        const body = await readBody(req);
        const scope = await repoScopeOf(url, body);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        const snap = await repoList({});
        if (!scope.provided && snap.mode === 'multi') {
          const removed = [];
          for (const repo of snap.repos) {
            try {
              removed.push({
                ...uninstallPreCommitHook(config, { repo: repo.name, rootPath: repo.rootPath }),
                repo: repo.name,
              });
            } catch (err) {
              removed.push({ repo: repo.name, removed: false, reason: String(err?.message || err) });
            }
          }
          return send(res, 200, { ok: true, mode: snap.mode, count: removed.length, removed });
        }
        try {
          return send(res, 200, {
            ok: true,
            ...uninstallPreCommitHook(config, scope.provided ? { repo: scope.repo, rootPath: scope.rootPath } : {}),
          });
        } catch (err) {
          return send(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ---------------- v0.2 预算 ----------------
      // 成本账本：明确区分已统计 / 估算 / 未统计，不让用户把系统内数字当全局成本
      if (url.pathname === '/api/costs' && req.method === 'GET') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 1000) || 1000, 1), 5000);
        return send(res, 200, { ok: true, ...reviewer.costs(limit) });
      }

      if (url.pathname === '/api/budget' && req.method === 'GET') {
        return send(res, 200, { ok: true, ...reviewer.budget(), queue: reviewer.queueSnapshot() });
      }

      if (url.pathname === '/api/stats' && req.method === 'GET') {
        return send(res, 200, { ok: true, ...store.stats() });
      }

      // ---------------- v0.4 协同台聚合（一次拿全首屏数据） ----------------
      // 单项失败不能拖垮首屏：逐个降级，前端据字段做兜底渲染
      if (url.pathname === '/api/dashboard' && req.method === 'GET') {
        // 500ms TTL + 并发去重：同一时刻多个页面/多次刷新共享一次聚合，写操作会经 broadcast 主动失效
        const fresh = url.searchParams.get('fresh') === '1';
        const cached = dashboardCache.payload && Date.now() - dashboardCache.at < DASHBOARD_TTL_MS;
        if (!fresh && cached) return send(res, 200, withVersion(dashboardCache.payload));
        if (!dashboardInflight) {
          dashboardInflight = buildDashboard()
            .then((payload) => {
              dashboardCache = { at: Date.now(), payload };
              return payload;
            })
            .finally(() => {
              dashboardInflight = null;
            });
        }
        const payload = await dashboardInflight.catch(() => null);
        if (!payload) return send(res, 500, { ok: false, error: 'dashboard 聚合失败' });
        return send(res, 200, withVersion(payload));
      }

      // 双 agent 协同时间线：变更 → 审查意见 → 派单，合并成一条流
      if (url.pathname === '/api/timeline' && req.method === 'GET') {
        const limit = Math.min(Number(url.searchParams.get('limit')) || 60, 300);
        const events = [];
        for (const c of store.listChanges({ limit: 200 })) {
          events.push({
            kind: 'change',
            ts: c.ts || 0,
            id: c.id,
            title: c.file,
            detail: `${c.agent || 'trae'} · ${c.trigger || 'save'}`,
          });
        }
        for (const f of store.listFindings({ limit: 300 })) {
          events.push({
            kind: 'finding',
            ts: f.ts || 0,
            id: f.id,
            severity: f.severity,
            status: f.status,
            title: `${f.file}${f.line ? `:${f.line}` : ''}`,
            detail: f.message || f.rule || '',
          });
        }
        for (const t of listDispatchTasks(config, { limit: 100 }).tasks) {
          events.push({
            kind: 'dispatch',
            ts: Date.parse(t.createdAt || '') || t.mtime || 0,
            id: t.id,
            title: t.title,
            detail: `${t.provider || '默认'} · ${t.claimState?.done ? '已完成' : '待领取'}`,
          });
        }
        events.sort((a, b) => b.ts - a.ts);
        return send(res, 200, { ok: true, count: events.length, events: events.slice(0, limit) });
      }

      // 派单清单（GET，读目录；POST 落任务）
      if (url.pathname === '/api/dispatch' && req.method === 'GET') {
        return send(res, 200, { ok: true, ...listDispatchTasks(config, { limit: 100 }) });
      }

      // Assistant 侧读取：直接拿到可注入 Trae 的规则文本
      // 多仓库：传 repo 只取该仓库的意见；不传则返回全量汇总（与旧行为一致）
      if (url.pathname === '/api/rules' && req.method === 'GET') {
        const scope = await repoScopeOf(url);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        const snap = await repoList({});
        if (!scope.provided) {
          return send(res, 200, {
            ok: true,
            path: config.rules.injectPath,
            text: renderRulesBlock(store.listFindings({})),
            mode: snap.mode,
            hint: snap.hint || '',
          });
        }
        const text = renderRulesBlock(store.listFindings(scope.repo ? { repo: scope.repo } : { repo: null }));
        const repoPath = scope.rootPath ? path.join(scope.rootPath, config.rules.injectPath) : config.rules.injectPath;
        return send(res, 200, {
          ok: true,
          path: config.rules.injectPath,
          repoPath,
          repo: scope.repo,
          mode: snap.mode,
          text,
        });
      }

      // ---------------- v0.3 审查历史与趋势 ----------------
      if (url.pathname === '/api/history/trend' && req.method === 'GET') {
        const days = Number(url.searchParams.get('days')) || 14;
        return send(res, 200, { ok: true, ...buildTrend(config, { days }) });
      }

      // GET 只回渲染好的 Markdown，POST 顺带落盘一份报告
      if (url.pathname === '/api/history/report' && (req.method === 'GET' || req.method === 'POST')) {
        const days = Number(url.searchParams.get('days')) || 14;
        const trend = buildTrend(config, { days });
        if (req.method === 'GET') {
          return send(res, 200, { ok: true, markdown: renderTrendMarkdown(config, trend) });
        }
        const file = writeTrendReport(config, trend);
        broadcast({ type: 'report', file });
        return send(res, 200, { ok: true, file, markdown: renderTrendMarkdown(config, trend) });
      }

      // ---------------- v0.3 provider 抽象 ----------------
      if (url.pathname === '/api/providers' && req.method === 'GET') {
        return send(res, 200, { ok: true, ...listProviders(config) });
      }

      // ---------------- v0.3 变更级上下文补全 ----------------
      if (url.pathname === '/api/context' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body.file) return send(res, 400, { ok: false, error: 'file 必填' });
        const scope = await repoScopeOf(url, body);
        if (scope.error) {
          return send(res, 400, {
            ok: false,
            code: scope.error.code,
            error: scope.error.error,
            repos: scope.error.available || [],
          });
        }
        // 指定仓库时按其根目录读文件，未指定时沿用旧逻辑（相对 workspace）
        const input = scope.provided
          ? { ...body, file: scope.file || body.file, repo: scope.repo, rootPath: scope.rootPath }
          : body;
        const ctx = buildChangeContext(config, input, { radius: body.radius });
        return send(res, 200, { ok: true, ...ctx });
      }

      // Assistant → agent 的任务派发通道：落任务文件，并给出唤醒对应 agent 的建议命令
      if (url.pathname === '/api/dispatch' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body.title) return send(res, 400, { ok: false, error: 'title 必填' });
        let result;
        try {
          result = dispatchTask(config, body);
        } catch (err) {
          return send(res, 400, { ok: false, error: String(err?.message || err) });
        }
        broadcast({ type: 'dispatch', id: result.id, file: result.file, title: body.title });
        // 任务创建即隔离：开着隔离时必须同时建好专属分支与目录并绑定，否则执行方会回主工作区改代码。
        // 失败不吞：把原因一并返回，界面能显示「这次没隔离成功」，用户可修好仓库后重新绑定。
        let worktree = null;
        let worktreeError = null;
        if (config.worktree?.enabled && body.worktree !== false) {
          try {
            worktree = await bindWorktreeToTask(config, {
              id: result.id,
              repo: body.repo,
              repoRoot: body.rootPath,
              baseRef: body.baseRef || 'HEAD',
            });
          } catch (err) {
            worktreeError = String(err?.message || err);
          }
        }
        return send(res, 200, { ok: true, ...result, worktree, worktreeError });
      }

      // 领取：执行侧 agent（Trae）通过 MCP 主动拉取一条任务并立刻开始执行
      if (url.pathname === '/api/dispatch/claim' && req.method === 'POST') {
        const body = await readBody(req);
        let result;
        try {
          result = claimDispatchTask(config, body);
        } catch (err) {
          const code =
            err?.code === 'task_not_found'
              ? 404
              : err?.code === 'no_pending_task' || err?.code === 'no_task'
                ? 200
                : err?.code === 'already_claimed' ||
                    err?.code === 'worktree_missing' ||
                    err?.code === 'claim_locked' ||
                    err?.code === 'claim_unverifiable'
                  ? 409
                  : 400;
          return send(res, code, {
            ok: false,
            code: err?.code || 'claim_failed',
            error: String(err?.message || err),
            claimState: err?.claimState || null,
            worktree: err?.worktree || null,
          });
        }
        broadcast({ type: 'dispatch-claim', id: result.id, agent: result.agent, resumed: Boolean(result.resumed) });
        return send(res, 200, { ok: true, ...result });
      }

      // 绑定 Worktree：任务创建后为它开专属分支与目录，执行方只能在里面改代码
      if (url.pathname === '/api/dispatch/worktree' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const result = await bindWorktreeToTask(config, body);
          broadcast({ type: 'dispatch-worktree', id: result.id, dir: result.dir, branch: result.branch });
          return send(res, 200, { ok: true, ...result });
        } catch (err) {
          return send(res, err?.code === 'worktree_disabled' ? 409 : 400, {
            ok: false,
            code: err?.code || 'worktree_failed',
            error: String(err?.message || err),
          });
        }
      }

      // 崩溃恢复诊断：重启后有哪些任务没跑完、哪些租约失效、哪些隔离目录丢了
      if (url.pathname === '/api/dispatch/recovery' && req.method === 'GET') {
        const report = scanDispatchRecovery(config);
        return send(res, 200, { ok: true, ...report, summary: summarizeRecovery(report) });
      }

      // 续租：执行中的任务定期心跳，避免租约过期被回收重派
      if (url.pathname === '/api/dispatch/heartbeat' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const result = heartbeatDispatchTask(config, body);
          broadcast({ type: 'dispatch-heartbeat', id: result.id, agent: result.agent });
          return send(res, 200, { ok: true, ...result });
        } catch (err) {
          return send(
            res,
            err?.code === 'task_not_found'
              ? 404
              : err?.code === 'not_owner'
                ? 403
                : err?.code === 'claim_mismatch' ||
                    err?.code === 'already_done' ||
                    err?.code === 'claim_expired' ||
                    err?.code === 'claim_unverifiable' ||
                    err?.code === 'claim_locked'
                  ? 409
                  : 400,
            {
              ok: false,
              code: err?.code || 'heartbeat_failed',
              error: String(err?.message || err),
              claimState: err?.claimState || null,
            },
          );
        }
      }

      // 回执：执行侧执行完/失败后回写状态
      if (url.pathname === '/api/dispatch/complete' && req.method === 'POST') {
        const body = await readBody(req);
        let result;
        try {
          result = completeDispatchTask(config, body);
        } catch (err) {
          return send(
            res,
            err?.code === 'task_not_found'
              ? 404
              : err?.code === 'not_owner'
                ? 403
                : err?.code === 'claim_mismatch' ||
                    err?.code === 'claim_expired' ||
                    err?.code === 'claim_unverifiable' ||
                    err?.code === 'claim_locked' ||
                    err?.code === 'final_commit_missing' ||
                    err?.code === 'final_commit_mismatch' ||
                    String(err?.code || '').startsWith('verification_')
                  ? 409
                  : 400,
            {
              ok: false,
              code: err?.code || 'complete_failed',
              error: String(err?.message || err),
              claimState: err?.claimState || null,
              verification: err?.verification || null,
            },
          );
        }
        broadcast({ type: 'dispatch-complete', id: result.id, status: result.status });
        return send(res, 200, { ok: true, ...result });
      }

      // 唤醒：派单落盘之后，把对应 agent 真的叫起来（用户点一次才发生）
      const wakeMatch = url.pathname.match(/^\/api\/dispatch\/([^/]+)\/wake$/);
      if (wakeMatch && req.method === 'POST') {
        let result;
        try {
          result = await wakeTask(config, decodeURIComponent(wakeMatch[1]));
        } catch (err) {
          const code = err?.code === 'task_not_found' ? 404 : 400;
          return send(res, code, { ok: false, code: err?.code || 'wake_failed', error: String(err?.message || err) });
        }
        broadcast({ type: 'dispatch-wake', id: result.id, ok: result.ok, code: result.code });
        if (!result.ok) return send(res, 400, { ok: false, ...result });
        return send(res, 200, { ok: true, ...result });
      }

      // 删除：清掉不再需要的派单（任务正文 + 领取记录 + 唤醒记录），清单才不会越堆越长
      const deleteMatch = url.pathname.match(/^\/api\/dispatch\/([^/]+)$/);
      if (deleteMatch && req.method === 'DELETE') {
        let result;
        try {
          result = deleteDispatchTask(config, { id: decodeURIComponent(deleteMatch[1]) });
        } catch (err) {
          const code = err?.code === 'task_not_found' ? 404 : 400;
          return send(res, code, { ok: false, code: err?.code || 'delete_failed', error: String(err?.message || err) });
        }
        broadcast({ type: 'dispatch-delete', id: result.id, count: result.count });
        return send(res, 200, { ok: true, ...result });
      }

      return send(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      return failRequest(req, res, err);
    }
  }

  // 启动自检：<dataDir>/hooks/gate.cjs 若与当前源码模板不一致（升级后未重装门禁），
  // 直接以模板重写。否则会出现"源码已修、实际提交仍跑旧 runner"的假象。
  try {
    const gate = ensureGateRunner(config, {
      onUpdate: (r) => {
        log.info?.('hooks.gate.rewritten', {
          runner: r.runner,
          size: r.size,
          previousSize: r.previousSize,
        });
      },
    });
    if (!gate.updated) log.debug?.('hooks.gate.uptodate', { runner: gate.runner, size: gate.size });
  } catch (err) {
    // 自检失败不阻塞 daemon 启动，门禁仍会在下次安装时修正
    log.warn('hooks.gate.selfcheck', err);
  }

  const server = http.createServer((req, res) => {
    // 回写阶段的错误（客户端提前断开等）不应冒泡成未捕获异常
    res.on('error', (err) => log.warn('http.response', err, { path: req.url }));
    handleRequest(req, res).catch((err) => failRequest(req, res, err));
  });

  // 协议层错误（畸形请求行 / 请求头超限等）：返回结构化 400 再断开连接
  server.on('clientError', (err, socket) => {
    log.warn('http.clientError', err);
    if (socket && socket.writable && !socket.destroyed) {
      try {
        socket.end(
          'HTTP/1.1 400 Bad Request\r\ncontent-type: application/json; charset=utf-8\r\nconnection: close\r\n\r\n' +
            JSON.stringify({ ok: false, error: 'bad request' }),
        );
      } catch {
        /* 忽略：socket 可能已被对端关闭 */
      }
    }
    try {
      socket.destroy();
    } catch {
      /* 忽略 */
    }
  });

  return { server, broadcast, sseClients };
}
