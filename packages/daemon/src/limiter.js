/**
 * 模型调用预算：并发 + 小时请求数 + 小时 token 三重限流。
 * 目的：两个 agent 并行时，审查侧不能把编码侧的配额抢光。
 * 超出预算只降级（跳过 LLM 层），不抛错、不阻塞编辑。
 */
export class LlmBudget {
  constructor(cfg = {}) {
    this.maxConcurrent = Number(cfg.maxConcurrentLlm ?? 2);
    this.maxRequestsPerHour = Number(cfg.maxLlmRequestsPerHour ?? 120);
    this.maxTokensPerHour = Number(cfg.maxLlmTokensPerHour ?? 200000);
    // 单次审查 token 上限与请求超时：前者防止单文件吃光小时配额，后者防止慢响应长期占用并发槽
    this.maxTokensPerTask = Number(cfg.maxTokensPerTask ?? 40000);
    this.requestTimeoutMs = Number(cfg.requestTimeoutMs ?? 120000);
    this.inflight = 0;
    this.window = []; // [{ ts, tokens }]
    this.rejected = 0;
    this.served = 0;
  }

  _prune(now) {
    const cutoff = now - 3600 * 1000;
    this.window = this.window.filter((e) => e.ts >= cutoff);
  }

  /** 返回 { ok, entry?, reason? } */
  tryAcquire() {
    const now = Date.now();
    this._prune(now);
    if (this.inflight >= this.maxConcurrent) {
      this.rejected += 1;
      return { ok: false, reason: `并发已满 ${this.inflight}/${this.maxConcurrent}` };
    }
    if (this.window.length >= this.maxRequestsPerHour) {
      this.rejected += 1;
      return { ok: false, reason: `小时请求数已满 ${this.window.length}/${this.maxRequestsPerHour}` };
    }
    const tokens = this.window.reduce((s, e) => s + e.tokens, 0);
    if (tokens >= this.maxTokensPerHour) {
      this.rejected += 1;
      return { ok: false, reason: `小时 token 预算已满 ${tokens}/${this.maxTokensPerHour}` };
    }
    const entry = { ts: now, tokens: 0 };
    this.window.push(entry);
    this.inflight += 1;
    this.served += 1;
    return { ok: true, entry };
  }

  release(entry, tokens = 0) {
    this.inflight = Math.max(0, this.inflight - 1);
    if (entry && Number.isFinite(Number(tokens))) {
      entry.tokens += Math.max(0, Number(tokens));
    }
  }

  snapshot() {
    this._prune(Date.now());
    return {
      inflight: this.inflight,
      maxConcurrent: this.maxConcurrent,
      requestsLastHour: this.window.length,
      maxRequestsPerHour: this.maxRequestsPerHour,
      tokensLastHour: this.window.reduce((s, e) => s + e.tokens, 0),
      maxTokensPerHour: this.maxTokensPerHour,
      maxTokensPerTask: this.maxTokensPerTask,
      requestTimeoutMs: this.requestTimeoutMs,
      served: this.served,
      rejected: this.rejected,
    };
  }
}
