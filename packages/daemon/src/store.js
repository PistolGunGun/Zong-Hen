import fs from 'node:fs';
import path from 'node:path';
import {
  ACTIVE_STATUSES,
  FINDING_STATUS,
  findingFingerprint,
  isTerminalStatus,
  makeId,
  normalizeStatus,
  severityRank,
} from '../../core/protocol.js';
import { translateEslintMessage } from './eslint-messages.js';

/** 允许写入的状态全集：脏状态直接拒绝，避免污染门禁判定 */
const VALID_STATUSES = Object.values(FINDING_STATUS);

/**
 * 审查意见标准字段（文档 6.2「每条 Finding 至少包含」）。
 * 导出成常量而不是散落在各处手写，是为了让测试能一次性校验结构完整度，
 * 也避免以后新增字段时漏掉某条写入路径。
 */
export const FINDING_STANDARD_FIELDS = [
  'findingId',
  'fingerprint',
  'title',
  'description',
  'severity',
  'category',
  'file',
  'lineStart',
  'lineEnd',
  'evidence',
  'reproduction',
  'impact',
  'recommendation',
  'sourceEngine',
  'firstSeenAt',
  'lastSeenAt',
  'status',
];

function toPositiveLine(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : null;
}

/**
 * 把任意来源的原始意见归一成标准结构。
 *
 * 为什么不直接在 upsertFindings 里拼对象：历史 findings.jsonl 里存的是旧结构
 * （只有 message/suggestion、单行号、单一 ts），启动回放时必须能在内存里补齐标准字段，
 * 否则「结构标准化」只对新数据生效，旧库依旧是残缺的。归一函数同时服务写入与回放两条路径。
 *
 * 铁律：只做派生，不做编造。
 * - title/description 从既有 rule/message 派生，不生成新语义；
 * - evidence/reproduction 缺失时留空字符串，绝不拿 message 硬填成「证据」；
 * - lineEnd 缺省等于 lineStart（单行问题），不猜多行范围。
 */
export function normalizeFindingShape(raw = {}, meta = {}) {
  const now = Date.now();
  const id = raw.id || makeId('f');
  const lineStart = toPositiveLine(raw.lineStart) ?? toPositiveLine(raw.line);
  const lineEnd = toPositiveLine(raw.lineEnd) ?? toPositiveLine(raw.endLine) ?? lineStart;
  const message = String(raw.message || raw.description || '').trim();
  const rule = String(raw.rule || '').trim();
  const suggestion = String(raw.suggestion || raw.recommendation || '').trim();
  const title = String(raw.title || '').trim() || rule || message.slice(0, 40) || '未命名问题';
  const status = normalizeStatus(raw.status || FINDING_STATUS.OPEN);
  const ts = Number(raw.ts) || now;
  const firstSeenAt = Number(raw.firstSeenAt) || ts;
  const lastSeenAt = Number(raw.lastSeenAt) || ts;
  const seq = Number.isFinite(meta.seq) ? Number(meta.seq) : null;
  return {
    // 先铺开原始记录：修复轮次、reopenedFrom 等历史字段不能被归一过程顺手丢掉
    ...raw,
    id,
    // findingId 是对外契约字段，内部主键仍用 id：两者保持同值，旧代码读 id 不受影响
    findingId: String(raw.findingId || id),
    changeId: raw.changeId || meta.changeId || null,
    // 协同区多仓库：repo 为 null 表示协同区级（单仓库模式下等价于根仓库）
    repo: raw.repo || meta.repo || null,
    rootPath: raw.rootPath || meta.rootPath || null,
    file: raw.file,
    line: lineStart,
    lineStart,
    lineEnd,
    endLine: lineEnd,
    severity: raw.severity || 'minor',
    category: raw.category || 'logic',
    rule,
    title: title.slice(0, 80),
    message,
    description: String(raw.description || '').trim() || message,
    suggestion,
    recommendation: String(raw.recommendation || '').trim() || suggestion,
    // 证据 / 复现 / 影响：缺失就是缺失，留空由门禁与界面显示「未提供证据」
    evidence: String(raw.evidence || '').trim(),
    reproduction: String(raw.reproduction || '').trim(),
    impact: String(raw.impact || '').trim(),
    source: raw.source || 'heuristic',
    // 产出该意见的审查引擎，供结构标准化后按引擎追责与统计。
    // 旧记录没写来源时如实标 unknown，不拿 'heuristic' 冒充（那是 source 字段的历史默认值）
    sourceEngine: String(raw.sourceEngine || raw.source || meta.engine || 'unknown'),
    verification: raw.verification || null,
    // 版本信息：判断「意见针对的代码版本」与「本轮审查版本」是否同一份
    contentHash: raw.contentHash || meta.contentHash || null,
    baseCommit: raw.baseCommit || meta.baseCommit || null,
    headCommit: raw.headCommit || meta.headCommit || null,
    lastSeenSeq: seq ?? raw.lastSeenSeq ?? null,
    firstSeenAt,
    lastSeenAt,
    statusHistory: Array.isArray(raw.statusHistory) && raw.statusHistory.length
      ? raw.statusHistory
      : [{ status, ts, by: raw.source || meta.changeId || 'store' }],
    status,
    ts,
  };
}

/** 历史池里存的是 eslint 英文原文，出口统一换成中文展示，原始数据保持可追溯 */
function localizeFinding(finding) {
  if (String(finding?.source || '') !== 'eslint') return finding;
  const message = translateEslintMessage(finding.message);
  return message === finding.message ? finding : { ...finding, message };
}

/** 任意历史记录里的审查序号 → 非负整数；缺失/脏数据一律按 0，不阻塞启动也不抬高序号 */
function seqOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 极简持久化：append-only JSONL + 内存索引。
 * 不引入数据库依赖，方便随项目一起拷走。
 */
export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.findingsFile = path.join(dataDir, 'findings.jsonl');
    this.changesFile = path.join(dataDir, 'changes.jsonl');
    this.byFingerprint = new Map();
    this.changes = new Map();
    fs.mkdirSync(dataDir, { recursive: true });
    this._replay();
  }

  _replay() {
    let maxSeq = 0;
    for (const line of this._readLines(this.findingsFile)) {
      try {
        const f = JSON.parse(line);
        if (!f || !f.id) continue;
        // 旧库里的记录只有 message/suggestion 与单一 ts：回放时在内存里补齐标准字段，
        // 但不回写磁盘——旧行保持原样可追溯，指纹与修复通道也不因字段补充而漂移
        const normalized = normalizeFindingShape(f);
        this.byFingerprint.set(f.fingerprint || findingFingerprint(normalized), normalized);
        // R04：审查序号必须跨重启单调递增，否则新回合会被当成过期结果丢弃
        maxSeq = Math.max(maxSeq, seqOf(normalized.lastSeenSeq), seqOf(f.lastSeenSeq));
      } catch {
        /* 跳过损坏行，绝不因为脏数据阻断启动 */
      }
    }
    for (const line of this._readLines(this.changesFile)) {
      try {
        const c = JSON.parse(line);
        if (c && c.id) this.changes.set(c.id, c);
        maxSeq = Math.max(maxSeq, seqOf(c?.seq), seqOf(c?.lastSeenSeq));
      } catch {
        /* ignore */
      }
    }
    // 多个历史来源都要看：只恢复其中一个会让另一种记录把序号拉回低位
    this._seq = Math.max(seqOf(this._seq), maxSeq);
  }

  _readLines(file) {
    try {
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0);
    } catch {
      return [];
    }
  }

  _append(file, obj) {
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  }

  recordChange(change) {
    const record = { ...change, id: change.id || makeId('c'), ts: Date.now() };
    this.changes.set(record.id, record);
    this._append(this.changesFile, record);
    return record;
  }

  /**
   * 就地更新一条审查回合（用于「上一轮审查结论」需要完整计数与降级说明的场景）。
   *
   * 为什么必须有它：change 是 append-only 的，一轮审查从「开始」到「出结论」会分几次写盘，
   * 如果每次都 append 一条只有局部字段的记录，回放时就分不清哪条才是这一轮的最终结论。
   * 这里保持同 id 覆盖并补写一条完整记录，语义上以最后一条同 id 记录为准。
   */
  updateChange(id, patch = {}) {
    if (!id || !patch || typeof patch !== 'object') return null;
    const current = this.changes.get(id) || {};
    const next = { ...current, ...patch, id, ts: Number(patch.ts) || Date.now() };
    this.changes.set(id, next);
    this._append(this.changesFile, next);
    return next;
  }

  /**
   * 单调递增的审查回合序号。
   * 用于「旧审查结果不得覆盖新审查结果」的先后判断：同一指纹的两批结论，
   * 序号小的那批即使晚到磁盘也不能覆盖序号大的那批。
   */
  nextSeq() {
    this._seq = (this._seq || 0) + 1;
    return this._seq;
  }

  /**
   * 某个文件当前已落盘的最大审查序号（R02）。
   *
   * 同一文件可能存在多个回合：审查回合在开始时就 recordChange 落盘，
   * 因此若这里返回的序号大于本轮序号，说明已经有更新的回合接管了这个文件，
   * 本轮结论属于过期结果，不得再改动 Finding。
   */
  latestSeqForFile(file, repo = null) {
    const targetFile = String(file || '');
    if (!targetFile) return 0;
    const targetRepo = repo ? String(repo) : null;
    let max = 0;
    for (const c of this.changes.values()) {
      if (String(c?.file || '') !== targetFile) continue;
      // 单仓库模式下 repo 为 null，此时不按 repo 过滤，避免历史记录 repo 字段缺失导致漏判
      if (targetRepo && c?.repo && String(c.repo) !== targetRepo) continue;
      max = Math.max(max, seqOf(c?.seq));
    }
    return max;
  }

  /**
   * 写入一批 findings，按指纹去重。
   * 返回 { created, updated, skipped, reopened }
   *
   * 「已存在」按状态分三种处理：
   * - DISMISSED：用户明确忽略过，不再复活，避免反复打扰；
   * - FIXED：修好后同一问题又出现属于回归，必须重新打开，否则改回旧代码门禁会失守；
   * - OPEN / ACKED：就地更新，保持原有待办语义。
   */
  upsertFindings(rawFindings, meta = {}) {
    const created = [];
    const updated = [];
    const reopened = [];
    let skipped = 0;
    let staleSkipped = 0;
    const seq = Number.isFinite(meta.seq) ? Number(meta.seq) : null;
    for (const raw of rawFindings) {
      // 统一走标准结构归一：所有写入路径（四通道引擎 / B 通道注入 / 修复回写）产出的
      // 意见都具备同一套字段，不再依赖各调用方自觉补字段
      const finding = normalizeFindingShape(raw, { ...meta, seq });
      const fp = findingFingerprint(finding);
      finding.fingerprint = fp;
      const existing = this.byFingerprint.get(fp);
      if (existing) {
        // 旧审查结果不得覆盖新审查结果：本次回合序号早于已记录的最新序号时整条丢弃
        if (seq !== null && Number.isFinite(existing.lastSeenSeq) && seq < existing.lastSeenSeq) {
          staleSkipped += 1;
          continue;
        }
        const existingStatus = normalizeStatus(existing.status);
        if (existingStatus === FINDING_STATUS.DISMISSED || existingStatus === FINDING_STATUS.FALSE_POSITIVE) {
          // 用户主动忽略 / 判为误报的问题不再复活，避免反复打扰
          skipped += 1;
          continue;
        }
        if (existingStatus === FINDING_STATUS.FIXED) {
          // 回归：上次已判定修好，本次同样的问题又出现，重新打开并让门禁拦住
          const next = {
            ...existing,
            ...finding,
            id: existing.id,
            status: FINDING_STATUS.OPEN,
            reopenedFrom: FINDING_STATUS.FIXED,
            firstSeenAt: existing.firstSeenAt || existing.ts || Date.now(),
            statusHistory: [...(existing.statusHistory || []), { status: FINDING_STATUS.OPEN, ts: Date.now(), by: 'regression' }],
            ts: Date.now(),
          };
          this.byFingerprint.set(fp, next);
          this._append(this.findingsFile, next);
          reopened.push(next);
          continue;
        }
        // 其余状态就地更新；pending_verification 的问题再次复现 → 直接回 open（验证未通过）
        const nextStatus =
          existingStatus === FINDING_STATUS.PENDING_VERIFICATION ? FINDING_STATUS.OPEN : existingStatus;
        const next = {
          ...existing,
          ...finding,
          id: existing.id,
          status: nextStatus,
          firstSeenAt: existing.firstSeenAt || existing.ts || Date.now(),
          statusHistory:
            nextStatus === existingStatus
              ? existing.statusHistory || []
              : [...(existing.statusHistory || []), { status: nextStatus, ts: Date.now(), by: 'reappeared' }],
          ts: Date.now(),
        };
        this.byFingerprint.set(fp, next);
        this._append(this.findingsFile, next);
        updated.push(next);
      } else {
        this.byFingerprint.set(fp, finding);
        this._append(this.findingsFile, finding);
        created.push(finding);
      }
    }
    return { created, updated, skipped, reopened, staleSkipped };
  }

  listFindings(filter = {}) {
    let items = [...this.byFingerprint.values()];
    if (filter.status) {
      const wanted = Array.isArray(filter.status) ? filter.status : [filter.status];
      const normalized = wanted.map((s) => normalizeStatus(s));
      items = items.filter((f) => normalized.includes(normalizeStatus(f.status)));
    }
    if (filter.file) {
      const key = String(filter.file).replace(/\\/g, '/').toLowerCase();
      items = items.filter((f) =>
        String(f.file || '')
          .replace(/\\/g, '/')
          .toLowerCase()
          .endsWith(key),
      );
    }
    if (filter.changeId) {
      items = items.filter((f) => f.changeId === filter.changeId);
    }
    // repo 过滤：字符串按仓库名精确匹配（不区分大小写），null / '' 只取协同区级数据
    if (Object.prototype.hasOwnProperty.call(filter, 'repo') && filter.repo !== undefined) {
      const wanted = String(filter.repo || '')
        .trim()
        .toLowerCase();
      items = items.filter(
        (f) =>
          String(f.repo || '')
            .trim()
            .toLowerCase() === wanted,
      );
    }
    if (filter.minSeverity) {
      const limit = severityRank(filter.minSeverity);
      items = items.filter((f) => severityRank(f.severity) <= limit);
    }
    if (filter.since) {
      items = items.filter((f) => Number(f.ts) >= Number(filter.since));
    }
    items.sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || Number(b.ts) - Number(a.ts));
    if (filter.limit) items = items.slice(0, Number(filter.limit));
    return items.map(localizeFinding);
  }

  /**
   * 状态流转：带来源与原因，写进 statusHistory，保证每条结论都能追溯「谁在什么时候改的、为什么」。
   * 非法状态直接拒绝，避免脏状态污染门禁判定。
   */
  setStatus(id, status, extra = {}) {
    const nextStatus = normalizeStatus(status);
    if (!VALID_STATUSES.includes(nextStatus)) {
      throw new Error(`非法 finding 状态：${status}`);
    }
    for (const [fp, f] of this.byFingerprint) {
      if (f.id === id) {
        const now = Date.now();
        const entry = { status: nextStatus, ts: now, by: extra.by || 'manual', reason: extra.reason || '' };
        const next = {
          ...f,
          ...('changeId' in extra ? { lastVerifiedChangeId: extra.changeId } : {}),
          ...('contentHash' in extra ? { lastVerifiedContentHash: extra.contentHash } : {}),
          status: nextStatus,
          statusHistory: [...(f.statusHistory || []), entry],
          lastSeenAt: now,
          ts: now,
        };
        this.byFingerprint.set(fp, next);
        this._append(this.findingsFile, next);
        return next;
      }
    }
    return null;
  }

  /**
   * 修复轮次计数（阶段六 6.4）：同一条意见反复修不动时会来回打转，
   * 这里把「自动修复尝试次数」累计到意见上，供调用方在超限后转人工。
   * 只记数、不改状态——计数本身不能把意见推进成已修复。
   */
  bumpRepairAttempt(id, extra = {}) {
    for (const [fp, f] of this.byFingerprint) {
      if (f.id === id) {
        const now = Date.now();
        const attempts = Number(f.repairAttempts || 0) + 1;
        const history = Array.isArray(f.repairHistory) ? f.repairHistory : [];
        const next = {
          ...f,
          repairAttempts: attempts,
          repairHistory: [...history, { ts: now, by: extra.by || 'auto', reason: extra.reason || '' }],
          ts: now,
        };
        this.byFingerprint.set(fp, next);
        this._append(this.findingsFile, next);
        return next;
      }
    }
    return null;
  }

  getChange(id) {
    return this.changes.get(id) || null;
  }

  /** 按时间倒序返回最近的变更记录（供协同台时间线与总览使用）。 */
  listChanges({ limit = 50, repo } = {}) {
    let items = [...this.changes.values()];
    if (repo !== undefined) {
      const wanted = String(repo || '')
        .trim()
        .toLowerCase();
      items = items.filter(
        (c) =>
          String(c.repo || '')
            .trim()
            .toLowerCase() === wanted,
      );
    }
    items = items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return Number.isFinite(limit) && limit > 0 ? items.slice(0, limit) : items;
  }

  stats() {
    const items = [...this.byFingerprint.values()];
    const bySeverity = {};
    let active = 0;
    let open = 0;
    let pendingVerification = 0;
    let verifiedFixed = 0;
    for (const f of items) {
      const status = normalizeStatus(f.status);
      if (ACTIVE_STATUSES.includes(status)) {
        active += 1;
        bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
      }
      if (status === FINDING_STATUS.OPEN) open += 1;
      if (status === FINDING_STATUS.PENDING_VERIFICATION) pendingVerification += 1;
      if (isTerminalStatus(status) && status === FINDING_STATUS.FIXED) verifiedFixed += 1;
    }
    return {
      total: items.length,
      open,
      active,
      pendingVerification,
      fixed: verifiedFixed,
      bySeverity,
      changes: this.changes.size,
    };
  }
}
