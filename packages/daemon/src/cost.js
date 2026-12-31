import fs from 'node:fs';
import path from 'node:path';

/**
 * 双 Agent 成本账本。
 *
 * 一个必须说清楚的前提：只有经过协调系统的模型调用才能被完整统计。
 * 编码 Agent（Trae 侧）自己在编辑器里发起的调用，daemon 看不到用量，
 * 这部分只能标记为「未统计」，绝不能用系统内数字冒充全局成本。
 *
 * 记账口径：
 * - measured：上游返回了 usage，input/output token 都是真实值；
 * - estimated：上游没回 usage，按字符数估算（记录 estimated:true）；
 * - untracked：系统外调用，仅登记事件条数，不写 token。
 */

const MAX_LEDGER_BYTES = 4 * 1024 * 1024;

export function createCostLedger(config) {
  const file = path.join(config.dataDir, 'cost-ledger.jsonl');

  function ensureDir() {
    fs.mkdirSync(config.dataDir, { recursive: true });
  }

  function rotateIfNeeded() {
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_LEDGER_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* 文件不存在即无需轮转 */
    }
  }

  function append(entry) {
    ensureDir();
    rotateIfNeeded();
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  /**
   * 记一次模型调用。cost 只有在配置了单价时才是真实金额，否则留空，
   * 不允许用「tokens 乘一个猜测单价」当作真实成本对外展示。
   */
  function record(input = {}) {
    const inputTokens = Math.max(0, Number(input.inputTokens) || 0);
    const outputTokens = Math.max(0, Number(input.outputTokens) || 0);
    // 注意：Number(null) === 0，不能只用 isFinite 判断，否则「没配单价」会被当成 0 元真实成本
    const rawIn = config.cost?.pricePerInputToken;
    const rawOut = config.cost?.pricePerOutputToken;
    const priced =
      rawIn !== null && rawIn !== undefined && Number(rawIn) > 0 && rawOut !== null && rawOut !== undefined && Number(rawOut) >= 0;
    const priceIn = priced ? Number(rawIn) : 0;
    const priceOut = priced ? Number(rawOut) : 0;
    const entry = {
      ts: new Date().toISOString(),
      agent: input.agent || 'review-agent',
      provider: input.provider || config.llm?.provider || 'llm',
      model: String(input.model || config.llm?.model || 'unknown'),
      inputTokens,
      outputTokens,
      durationMs: Math.max(0, Number(input.durationMs) || 0),
      estimated: Boolean(input.estimated),
      cost: priced ? Number((inputTokens * priceIn + outputTokens * priceOut).toFixed(6)) : null,
      currency: priced ? String(config.cost?.currency || 'USD') : null,
      taskId: input.taskId || null,
      reviewId: input.reviewId || null,
      file: input.file || null,
      repo: input.repo || null,
      outcome: input.outcome || 'ok',
      note: input.note || null,
    };
    return append(entry);
  }

  /** 系统外调用（例如编码 Agent 自行调用模型）：只登记条数，不伪造 token */
  function recordUntracked(input = {}) {
    return append({
      ts: new Date().toISOString(),
      agent: input.agent || 'coding-agent',
      provider: input.provider || 'external',
      model: String(input.model || 'unknown'),
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Math.max(0, Number(input.durationMs) || 0),
      estimated: false,
      cost: null,
      currency: null,
      taskId: input.taskId || null,
      reviewId: input.reviewId || null,
      file: input.file || null,
      repo: input.repo || null,
      outcome: 'untracked',
      note: input.note || '系统外调用，用量不可观测',
    });
  }

  function readEntries(limit = 500) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const lines = raw.split('\n').filter((l) => l.trim());
      const out = [];
      for (const line of lines.slice(-Math.max(1, limit))) {
        try {
          out.push(JSON.parse(line));
        } catch {
          /* 脏行跳过：账本不能因为一行坏数据整体不可用 */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * 汇总：分开给出 measured / estimated / untracked 三档，
   * 让界面能直接告诉用户「这些是真实成本，那些只是估算，还有一部分没统计」。
   */
  function summary(limit = 1000) {
    const entries = readEntries(limit);
    const buckets = {
      measured: { calls: 0, inputTokens: 0, outputTokens: 0, cost: 0, priced: true },
      estimated: { calls: 0, inputTokens: 0, outputTokens: 0, cost: 0, priced: true },
      untracked: { calls: 0, inputTokens: 0, outputTokens: 0, cost: 0, priced: false },
    };
    const byModel = new Map();
    const byAgent = new Map();
    for (const e of entries) {
      const kind = e.outcome === 'untracked' ? 'untracked' : e.estimated ? 'estimated' : 'measured';
      const b = buckets[kind];
      b.calls += 1;
      b.inputTokens += Number(e.inputTokens) || 0;
      b.outputTokens += Number(e.outputTokens) || 0;
      if (e.cost === null || e.cost === undefined) b.priced = false;
      else b.cost = Number((b.cost + Number(e.cost)).toFixed(6));

      const mk = `${e.provider}/${e.model}`;
      const m = byModel.get(mk) || { provider: e.provider, model: e.model, calls: 0, tokens: 0, cost: 0, hasCost: true };
      m.calls += 1;
      m.tokens += (Number(e.inputTokens) || 0) + (Number(e.outputTokens) || 0);
      if (e.cost === null || e.cost === undefined) m.hasCost = false;
      else m.cost = Number((m.cost + Number(e.cost)).toFixed(6));
      byModel.set(mk, m);

      const a = byAgent.get(e.agent) || { agent: e.agent, calls: 0, tokens: 0, cost: 0, hasCost: true };
      a.calls += 1;
      a.tokens += (Number(e.inputTokens) || 0) + (Number(e.outputTokens) || 0);
      if (e.cost === null || e.cost === undefined) a.hasCost = false;
      else a.cost = Number((a.cost + Number(e.cost)).toFixed(6));
      byAgent.set(e.agent, a);
    }
    const priced = buckets.measured.priced && buckets.estimated.priced;
    return {
      ledger: file,
      window: { entries: entries.length, limit },
      buckets,
      totals: {
        trackedCalls: buckets.measured.calls + buckets.estimated.calls,
        untrackedCalls: buckets.untracked.calls,
        inputTokens: buckets.measured.inputTokens + buckets.estimated.inputTokens,
        outputTokens: buckets.measured.outputTokens + buckets.estimated.outputTokens,
        cost: priced ? Number((buckets.measured.cost + buckets.estimated.cost).toFixed(6)) : null,
        currency: priced ? String(config.cost?.currency || 'USD') : null,
      },
      byModel: [...byModel.values()].sort((x, y) => y.calls - x.calls),
      byAgent: [...byAgent.values()].sort((x, y) => y.calls - x.calls),
      disclaimer:
        '仅统计经协调系统发起的模型调用；编码 Agent 在编辑器侧自行发起的调用标记为 untracked，其 token 与费用未纳入 totals。未配置单价时 cost 为 null，不做猜测。',
    };
  }

  return { record, recordUntracked, readEntries, summary, file };
}