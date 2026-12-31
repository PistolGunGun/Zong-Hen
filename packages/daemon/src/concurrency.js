/**
 * 任务级并发闸门（第六阶段 8.3「最大并发任务数」）。
 *
 * 与 LLM 并发（budget.maxConcurrentLlm）的分工：
 * - LLM 并发管的是「同时在跑几条模型调用」，只约束模型调用那一刻；
 * - 任务并发管的是「同时有几个审查任务在跑」，一次审查里包含启发式、静态检查、
 *   上下文补全、模型调用、规则回灌等全部环节，槽位占用时间远长于单次模型调用。
 * 二者不能互相替代：只限 LLM 并发时，几十个文件的静态检查仍会同时铺开把机器打满。
 *
 * 拿不到槽位时的处理原则（与队列满一致）：绝不静默放行，也不无限等待，
 * 而是给出明确降级结果并留痕，由调用方回给用户。
 */

/**
 * @param {object} options
 * @param {number} options.limit 同时执行的任务数上限，最小 1
 * @param {number} options.maxQueue 等待队列上限，0 表示不排队（拿不到立即降级）
 * @param {number} options.waitTimeoutMs 排队等待上限，0 表示不等待
 */
export function createConcurrencyGate({ limit = 4, maxQueue = 50, waitTimeoutMs = 30000 } = {}) {
  const cap = Math.max(1, Math.floor(Number(limit) || 1));
  const queueCap = Math.max(0, Math.floor(Number(maxQueue) || 0));
  const waitMs = Math.max(0, Math.floor(Number(waitTimeoutMs) || 0));
  let active = 0;
  const waiters = [];

  function snapshot() {
    return {
      limit: cap,
      active,
      queued: waiters.length,
      maxQueue: queueCap,
      waitTimeoutMs: waitMs,
    };
  }

  /** 归还槽位：先减计数再唤醒下一个等待者，避免唤醒瞬间超额 */
  function makeSlot() {
    let released = false;
    return {
      ok: true,
      release() {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
        const next = waiters.shift();
        if (next) next();
      },
    };
  }

  function reject(reason) {
    return { ok: false, reason };
  }

  /**
   * 申请槽位。返回 { ok: true, release() } 或 { ok: false, reason }。
   * 用 Promise 统一两种结果，调用方只写一条分支。
   */
  function acquire() {
    if (active < cap) {
      active += 1;
      return Promise.resolve(makeSlot());
    }
    if (waiters.length >= queueCap) {
      return Promise.resolve(reject(`并发任务已达上限（${cap}），等待队列已满（${waiters.length}/${queueCap}）`));
    }
    if (waitMs <= 0) {
      return Promise.resolve(reject(`并发任务已达上限（${cap}），未开启等待`));
    }
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        resolve(reject(`并发任务已达上限（${cap}），等待 ${waitMs}ms 仍未拿到槽位`));
      }, waitMs);
      const waiter = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        active += 1;
        resolve(makeSlot());
      };
      waiters.push(waiter);
    });
  }

  return {
    acquire,
    snapshot,
    /** 正在执行的任务数（诊断用） */
    get active() {
      return active;
    },
    /** 正在排队等槽位的任务数（诊断用） */
    get queued() {
      return waiters.length;
    },
  };
}
