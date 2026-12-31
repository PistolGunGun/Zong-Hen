/**
 * 统一任务生命周期（对应升级清单 4.3：任务状态必须唯一、可追溯、转换合法）。
 *
 * 设计取舍：
 * - 复用 Store 的 JSONL 思路：追加写 task-events.jsonl，重放得到当前态，不引入数据库；
 * - 状态转换只允许白名单内的边，越界直接抛错，避免出现「completed 又回到 running」这种账实不符；
 * - 每次转换都落一条带 reason 的事件，谁在什么时候把任务推向什么状态可回查；
 * - 字段不齐时如实留 null，不靠默认值把「没记录」伪装成「有记录」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { makeId } from '../../core/protocol.js';

export const TASK_STATUS = {
  CREATED: 'created',
  QUEUED: 'queued',
  CLAIMED: 'claimed',
  RUNNING: 'running',
  REVIEW_PENDING: 'review_pending',
  REVIEWING: 'reviewing',
  CHANGES_REQUESTED: 'changes_requested',
  VERIFYING: 'verifying',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
};

export const TASK_STATUSES = Object.values(TASK_STATUS);

/** 合法转换白名单：只写能走通的路，写不出来的路就是不被允许的 */
export const TASK_TRANSITIONS = {
  created: ['queued', 'cancelled'],
  queued: ['claimed', 'cancelled', 'expired'],
  claimed: ['running', 'failed', 'cancelled', 'expired'],
  running: ['review_pending', 'verifying', 'failed', 'cancelled', 'expired'],
  review_pending: ['reviewing', 'failed', 'cancelled', 'expired'],
  reviewing: ['changes_requested', 'verifying', 'failed', 'cancelled', 'expired'],
  changes_requested: ['claimed', 'running', 'failed', 'cancelled', 'expired'],
  verifying: ['completed', 'failed', 'cancelled', 'expired'],
  completed: [],
  failed: ['queued'],
  cancelled: [],
  expired: ['queued'],
};

export const TERMINAL_TASK_STATUSES = Object.values(TASK_STATUS).filter(
  (s) => (TASK_TRANSITIONS[s] || []).length === 0,
);

export function canTransition(from, to) {
  if (!TASK_STATUSES.includes(from) || !TASK_STATUSES.includes(to)) return false;
  return (TASK_TRANSITIONS[from] || []).includes(to);
}

function eventsPath(config) {
  return path.join(config.dataDir, 'task-events.jsonl');
}

/**
 * 事件文件读取状态。
 *
 * 「文件不存在」和「文件读不出来」在运维上是完全不同的两件事：前者是没有记录，
 * 后者是「有没有记录不知道」。历史实现把两者都吞成空数组，健康视图于是把
 * 读取失败报成零异常——这正是 R27 要修掉的伪装。
 */
export const EVENT_READ_STATE = {
  READABLE: 'readable',
  MISSING: 'missing',
  READ_FAILED: 'read_failed',
};

/** 回放层认的事件类型。类型之外的记录一律算未知，不允许静默当成已处理 */
export const EVENT_TYPES = {
  CREATED: 'created',
  STATUS: 'status',
  PATCH: 'patch',
};

const KNOWN_EVENT_TYPES = Object.values(EVENT_TYPES);

/**
 * 单条事件在回放层的归属。除 APPLIED 之外都是「被忽略」的类别，
 * 且一条事件只能落进一个类别，避免同一行被重复计数。
 */
export const EVENT_KIND = {
  APPLIED: 'applied',
  IGNORED_NO_KEY: 'ignoredNoKey',
  IGNORED_BAD_LINE: 'ignoredBadLine',
  ORPHAN_REFERENCES: 'orphanReferences',
  UNKNOWN_EVENT_TYPES: 'unknownEventTypes',
};

function readEventsWithState(config) {
  const file = eventsPath(config);
  try {
    return {
      raw: fs.readFileSync(file, 'utf8'),
      readState: EVENT_READ_STATE.READABLE,
      readError: null,
    };
  } catch (err) {
    const code = err && err.code ? String(err.code) : '';
    // ENOENT / ENOTDIR 只有在「事件文件自己不存在」时才能算没有记录。
    // 路径对不上的 ENOENT、以及 EACCES/EPERM/EIO 等一律算读取失败，
    // 否则「没读到」会被伪装成「没有异常」。
    const errPath = err && err.path ? path.resolve(String(err.path)) : null;
    const sameTarget = !errPath || errPath === path.resolve(file);
    if ((code === 'ENOENT' || code === 'ENOTDIR') && sameTarget) {
      return { raw: '', readState: EVENT_READ_STATE.MISSING, readError: null };
    }
    return {
      raw: '',
      readState: EVENT_READ_STATE.READ_FAILED,
      readError: {
        code: code || null,
        message: String((err && err.message) || err || 'unknown read error').slice(0, 300),
      },
    };
  }
}

/** 逐行解析 JSONL：半行直接跳过，一条脏数据不该让整个任务台账读不出来 */
function parseEventLines(raw) {
  const events = [];
  let badLine = 0;
  for (const line of String(raw || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      badLine += 1;
    }
  }
  return { events, badLine };
}

function readEvents(config) {
  return parseEventLines(readEventsWithState(config).raw).events;
}

/**
 * 单条事件的回放归属。
 *
 * replayTasks 与 scanEventIntegrity 必须共用本函数：两边各写一套判断，迟早会
 * 出现「统计说没事、回放其实丢了事件」这种对不上的情况。
 */
export function classifyEvent(ev, tasks) {
  if (!ev || typeof ev !== 'object') return EVENT_KIND.IGNORED_NO_KEY;
  if (!ev.taskId) return EVENT_KIND.IGNORED_NO_KEY;
  if (!KNOWN_EVENT_TYPES.includes(ev.type)) return EVENT_KIND.UNKNOWN_EVENT_TYPES;
  if (ev.type === EVENT_TYPES.CREATED) return EVENT_KIND.APPLIED;
  // 没有 created 记录的状态 / patch 事件是脏数据，不凭空造任务
  return tasks && tasks.has(ev.taskId) ? EVENT_KIND.APPLIED : EVENT_KIND.ORPHAN_REFERENCES;
}

function appendEvent(config, event) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.appendFileSync(eventsPath(config), `${JSON.stringify(event)}\n`, 'utf8');
}

/**
 * 事件流完整性统计。
 *
 * 回放层必须跳过脏数据，否则一条坏行就能让整个任务台账读不出来。但跳过不能让脏数据
 * 永远隐身，也不能只统计「无主键」和「坏行」两种——回放层还会忽略「没有 created
 * 记录的状态/patch 事件」和「未知事件类型」，漏报这两类等于声称台账干净。
 *
 * 分类口径与 replayTasks 共用 classifyEvent / applyEvent，杜绝统计与回放各说各话。
 */
export function scanEventIntegrity(config) {
  const { raw, readState, readError } = readEventsWithState(config);
  const { events, badLine } = parseEventLines(raw);
  const tasks = new Map();
  let ignoredNoKey = 0;
  let orphanReferences = 0;
  let unknownEventTypes = 0;
  let appliedEvents = 0;
  for (const ev of events) {
    const kind = classifyEvent(ev, tasks);
    if (kind === EVENT_KIND.APPLIED) {
      appliedEvents += 1;
      // 同步推进任务表，后续事件才能判断「有没有 created 记录」，与回放完全同源
      applyEvent(tasks, ev);
      continue;
    }
    if (kind === EVENT_KIND.IGNORED_NO_KEY) ignoredNoKey += 1;
    else if (kind === EVENT_KIND.ORPHAN_REFERENCES) orphanReferences += 1;
    else unknownEventTypes += 1;
  }
  return {
    // total = 非空行数（含坏行），与历史口径保持一致
    total: events.length + badLine,
    ignoredNoKey,
    ignoredBadLine: badLine,
    orphanReferences,
    unknownEventTypes,
    appliedEvents,
    readState,
    readError,
    // 读取失败时一个字节都没检查过，必须显式标记为「不可检查」，不能报成零异常
    checkable: readState !== EVENT_READ_STATE.READ_FAILED,
  };
}

/** 把一条事件应用到任务表。回放与完整性扫描共用，保证两边看到的是同一套演化规则 */
function applyEvent(tasks, ev) {
  const prev = tasks.get(ev.taskId) || null;
  if (ev.type === EVENT_TYPES.CREATED) {
    tasks.set(ev.taskId, {
      taskId: ev.taskId,
      taskType: ev.taskType || null,
      title: ev.title || null,
      repositoryId: ev.repositoryId || null,
      repoPath: ev.repoPath || null,
      assignedAgent: ev.assignedAgent || null,
      baseCommit: ev.baseCommit || null,
      headCommit: null,
      worktreePath: ev.worktreePath || null,
      branchName: ev.branchName || null,
      attemptCount: 0,
      leaseExpiresAt: null,
      status: TASK_STATUS.CREATED,
      result: null,
      error: null,
      verificationResult: null,
      createdAt: ev.at,
      updatedAt: ev.at,
      startedAt: null,
      completedAt: null,
      history: [{ status: TASK_STATUS.CREATED, at: ev.at, reason: ev.reason || null }],
    });
    return;
  }
  if (!prev) return; // 没创建事件的状态事件视为脏数据，不凭空造任务
  if (ev.type === EVENT_TYPES.STATUS) {
    prev.status = ev.status;
    prev.updatedAt = ev.at;
    if (ev.status === TASK_STATUS.RUNNING && !prev.startedAt) prev.startedAt = ev.at;
    if (TERMINAL_TASK_STATUSES.includes(ev.status)) prev.completedAt = ev.at;
    prev.history.push({ status: ev.status, at: ev.at, reason: ev.reason || null });
  } else if (ev.type === EVENT_TYPES.PATCH) {
    Object.assign(prev, ev.patch || {});
    prev.updatedAt = ev.at;
  }
}

/** 重放事件流得到当前任务表 */
export function replayTasks(config) {
  const tasks = new Map();
  for (const ev of readEvents(config)) {
    if (classifyEvent(ev, tasks) !== EVENT_KIND.APPLIED) continue;
    applyEvent(tasks, ev);
  }
  return tasks;
}

export function createTask(config, input = {}) {
  const taskId = String(input.taskId || makeId('task'));
  const tasks = replayTasks(config);
  if (tasks.has(taskId)) throw new Error(`任务 ${taskId} 已存在`);
  const at = new Date().toISOString();
  appendEvent(config, {
    type: 'created',
    taskId,
    taskType: input.taskType || null,
    title: input.title || null,
    repositoryId: input.repositoryId || null,
    repoPath: input.repoPath || null,
    assignedAgent: input.assignedAgent || null,
    baseCommit: input.baseCommit || null,
    worktreePath: input.worktreePath || null,
    branchName: input.branchName || null,
    reason: input.reason || null,
    at,
  });
  return replayTasks(config).get(taskId) || null;
}

export function getTask(config, taskId) {
  if (!taskId) return null;
  return replayTasks(config).get(String(taskId)) || null;
}

export function listTasks(config, options = {}) {
  const limit = Math.min(Number(options.limit) || 100, 500);
  let rows = [...replayTasks(config).values()];
  if (options.status) rows = rows.filter((t) => t.status === options.status);
  if (options.agent) rows = rows.filter((t) => t.assignedAgent === options.agent);
  if (options.repositoryId) rows = rows.filter((t) => t.repositoryId === options.repositoryId);
  rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return rows.slice(0, limit);
}

/** 状态转换唯一入口：不合法就抛，不静默降级成「看起来成功」 */
export function transitionTask(config, taskId, to, options = {}) {
  const task = getTask(config, taskId);
  if (!task) {
    const err = new Error(`任务 ${taskId} 不存在`);
    err.code = 'task_not_found';
    throw err;
  }
  if (!TASK_STATUSES.includes(to)) {
    const err = new Error(`未知任务状态：${to}`);
    err.code = 'invalid_status';
    throw err;
  }
  if (!canTransition(task.status, to)) {
    const err = new Error(`任务 ${taskId} 不能从 ${task.status} 转为 ${to}`);
    err.code = 'illegal_transition';
    err.from = task.status;
    err.to = to;
    throw err;
  }
  appendEvent(config, {
    type: 'status',
    taskId,
    status: to,
    reason: options.reason || null,
    at: new Date().toISOString(),
  });
  return getTask(config, taskId);
}

/** 更新可写字段（不改状态），用于回填 commit、验证结果、租约等 */
export function patchTask(config, taskId, patch = {}, options = {}) {
  const task = getTask(config, taskId);
  if (!task) {
    const err = new Error(`任务 ${taskId} 不存在`);
    err.code = 'task_not_found';
    throw err;
  }
  const allowed = [
    'headCommit',
    'baseCommit',
    'worktreePath',
    'branchName',
    'assignedAgent',
    'leaseExpiresAt',
    'attemptCount',
    'result',
    'error',
    'verificationResult',
  ];
  const clean = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (allowed.includes(k)) clean[k] = v;
  }
  if (Object.keys(clean).length === 0) return task;
  appendEvent(config, {
    type: 'patch',
    taskId,
    patch: clean,
    reason: options.reason || null,
    at: new Date().toISOString(),
  });
  return getTask(config, taskId);
}

/** 幂等推进：目标态已达成就直接返回，避免调用方被迫处理「已经在了」这种噪声 */
export function ensureTaskStatus(config, taskId, to, options = {}) {
  const task = getTask(config, taskId);
  if (!task) return null;
  if (task.status === to) return task;
  if (!canTransition(task.status, to)) return task;
  return transitionTask(config, taskId, to, options);
}

/**
 * 任务状态计数。
 *
 * 第二个参数可直接传入已经回放好的完整任务表，让调用方（健康视图）只回放一次事件流；
 * 不传时行为与历史完全一致，仍然是「按 config 现场回放」。
 */
export function taskStats(config, tasks) {
  const counts = {};
  for (const status of TASK_STATUSES) counts[status] = 0;
  const source = tasks instanceof Map ? tasks : replayTasks(config);
  for (const t of source.values()) {
    counts[t.status] = (counts[t.status] || 0) + 1;
  }
  return counts;
}
