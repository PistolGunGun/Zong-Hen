/**
 * 统一事件体系（第十四阶段）：
 * - 所有对外事件都收敛到 EVENT 常量里的规范名，避免出现 dispatch / dispatch-claim / task-status 各说各话；
 * - 每个事件都尽量带上 taskId / repoId / agentId / reviewId / verificationId 与时间戳，便于问题追踪；
 * - 落盘与推送前一律脱敏，禁止出现 API Key、Token、Authorization 等凭据明文。
 *
 * 设计取舍：不改动原有 SSE channel（前端按 channel 分流已存在），只在事件对象上补
 * `event`（规范名）与 `corr`（关联字段）两个字段，保证向后兼容。
 */

export const EVENT = {
  DAEMON_STARTED: 'daemon_started',
  TASK_CREATED: 'task_created',
  TASK_QUEUED: 'task_queued',
  TASK_CLAIMED: 'task_claimed',
  AGENT_STARTED: 'agent_started',
  AGENT_HEARTBEAT: 'agent_heartbeat',
  REVIEW_STARTED: 'review_started',
  REVIEW_COMPLETED: 'review_completed',
  FINDING_CREATED: 'finding_created',
  FINDING_UPDATED: 'finding_updated',
  FINDING_RESOLVED: 'finding_resolved',
  VERIFICATION_STARTED: 'verification_started',
  VERIFICATION_COMPLETED: 'verification_completed',
  TASK_COMPLETED: 'task_completed',
  TASK_FAILED: 'task_failed',
  TASK_RETRIED: 'task_retried',
  WORKTREE_CREATED: 'worktree_created',
  WORKTREE_REMOVED: 'worktree_removed',
};

/** 任务状态 → 规范事件名。未覆盖的状态不外推事件。 */
const STATUS_EVENT = {
  queued: EVENT.TASK_QUEUED,
  claimed: EVENT.TASK_CLAIMED,
  running: EVENT.AGENT_STARTED,
  completed: EVENT.TASK_COMPLETED,
  failed: EVENT.TASK_FAILED,
  retried: EVENT.TASK_RETRIED,
  cancelled: EVENT.TASK_FAILED,
};

/** 通道名 → 规范事件名（用于与任务状态无关的通道）。 */
const CHANNEL_EVENT = {
  'worktree-created': EVENT.WORKTREE_CREATED,
  'worktree-removed': EVENT.WORKTREE_REMOVED,
  'dispatch-heartbeat': EVENT.AGENT_HEARTBEAT,
  'dispatch-claim': EVENT.TASK_CLAIMED,
  findings: EVENT.FINDING_UPDATED,
  'finding-resolved': EVENT.FINDING_RESOLVED,
  verify: EVENT.VERIFICATION_COMPLETED,
};

/** 关联字段统一放在 corr 下，取不到就是 null，不编造。 */
const CORR_KEYS = ['taskId', 'repoId', 'agentId', 'reviewId', 'verificationId'];

/** 敏感键名：命中即整体替换为 ***，不做任何部分回显。 */
const SECRET_KEY_RE = /(api[-_]?key|token|authorization|password|secret|cookie|credential)/i;

const REDACTED = '***';

/**
 * 递归脱敏：只处理普通对象与数组，函数、循环引用一律安全跳过。
 * 深度上限防止超大嵌套结构拖垮事件推送。
 */
export function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 8) return '[depth-limit]';
  if (Array.isArray(value)) return value.slice(0, 500).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) ? REDACTED : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

function pickCorr(payload = {}) {
  const corr = {};
  for (const key of CORR_KEYS) {
    const v = payload?.[key] ?? payload?.task?.[key] ?? null;
    corr[key] = v === undefined ? null : v;
  }
  return corr;
}

/**
 * 把 (channel, payload) 规范化为统一事件对象。
 * 规范名解析顺序：显式 payload.event → 任务状态映射 → 通道映射 → channel 下划线化兜底。
 */
export function normalizeEvent(channel, payload = {}, now = () => new Date().toISOString()) {
  const status = payload?.status || payload?.task?.status || null;
  const explicit = typeof payload?.event === 'string' && payload.event ? payload.event : null;
  const event =
    explicit ||
    STATUS_EVENT[status] ||
    CHANNEL_EVENT[channel] ||
    String(channel || 'unknown').replace(/[-.]/g, '_');

  return {
    ...redact(payload),
    channel,
    event,
    ts: payload?.ts || now(),
    corr: pickCorr(payload),
  };
}

/** 只保留规范名集合内的判断，便于测试与前端过滤。 */
export function isKnownEvent(name) {
  return Object.values(EVENT).includes(name);
}