import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { addedLinesOf, runHeuristics, runLlmReview, runStatic } from './checkers.js';
import { writeRulesFiles } from './rules.js';
import { RepoRegistry, resolveScope } from './repos.js';
import { applyEdits, backupFile, describeEdits, findFinding, requestFix } from './fixer.js';
import { describeSelfCheck, runSelfCheck } from './selfcheck.js';
import { LlmBudget } from './limiter.js';
import { createCostLedger } from './cost.js';
import {
  PATH_POLICY,
  PATH_REJECT,
  READ_REJECT,
  buildStructuredContext,
  readVerifiedWorkspaceFile,
  renderStructuredContextForLlm,
  resolveWorkspacePath,
  sameWorkspacePath,
  workspacePathPolicy,
} from './context.js';
import { createConcurrencyGate } from './concurrency.js';
import { CATEGORY_VALUES, SEVERITY_VALUES, isValidCategory, isValidSeverity } from './engines.js';
import {
  ACTIVE_STATUSES,
  DEFAULT_RULES_PATH,
  ENGINE_STATUS,
  FINDING_STATUS,
  contentHash,
  findingFingerprint,
  makeId,
  severityRank,
} from '../../core/protocol.js';

/** 单次注入的结论条数上限：防止一次请求把内存索引打爆 */
const MAX_INJECT_FINDINGS = 200;

/** 这些严重度不自动判修复：必须转 pending_verification，由验证结果或人工确认收口 */
const VERIFY_SEVERITIES = new Set(['blocker', 'major']);

/**
 * 一条意见是否已被「有效验证」解除阻塞（R31）。
 *
 * 四个条件全部满足才算有效，缺任一条都继续阻塞：
 *   1. 存在验证记录；
 *   2. 验证结论是通过（failed / timeout / skipped 都不算）；
 *   3. 记录带代码版本指纹——没有版本就无法证明验证的是当前代码；
 *   4. 记录版本与意见当前针对的版本一致——版本不符说明验证证据已失效。
 *
 * 不复用 lastVerifiedContentHash：那是「自动转待验证时记下的新版本身份」，
 * 不是「有人验证过并且通过了」，拿它放行等于把未验证当成已验证。
 */
function verificationReleaseState(finding) {
  const verification = finding?.verification;
  if (!verification || typeof verification !== 'object') {
    return { released: false, reason: 'no_verification' };
  }
  const status = String(verification.status || '').trim().toLowerCase();
  if (status !== 'passed') {
    return { released: false, reason: `verification_${status || 'unknown'}` };
  }
  const verifiedHash = String(verification.contentHash || '').trim();
  const findingHash = String(finding?.contentHash || '').trim();
  if (!verifiedHash) return { released: false, reason: 'verification_without_version' };
  if (!findingHash || verifiedHash !== findingHash) {
    return { released: false, reason: 'verification_version_mismatch' };
  }
  return { released: true, reason: 'verification_passed' };
}

/** 阻塞原因口径（R31）：门禁回传里带上，排查时不必再猜「为什么这条还拦着」 */
function blockReasonOf(finding) {
  const status = String(finding?.status || '').trim().toLowerCase() || FINDING_STATUS.OPEN;
  if (status !== FINDING_STATUS.PENDING_VERIFICATION) return `status_${status}`;
  const release = verificationReleaseState(finding);
  if (release.released) return 'verification_passed';
  if (release.reason === 'no_verification') return 'pending_without_verification';
  return `pending_${release.reason}`;
}

/** finding.source → 审查引擎名；返回 null 表示该来源不参与自动关闭（外部注入通道） */
function engineOfSource(source) {
  const value = String(source || '')
    .trim()
    .toLowerCase();
  if (value === 'llm') return 'llm';
  if (value === 'eslint' || value === 'tsc' || value === 'static') return 'static';
  if (value === 'heuristic') return 'heuristics';
  return null;
}

/** 本次审查针对的代码版本指纹：优先完整内容，其次 diff */
function inputContentHash(input) {
  const content = String(input?.content || '');
  if (content.trim()) return contentHash(content);
  const diff = String(input?.diff || '');
  return diff.trim() ? contentHash(diff) : '';
}

/**
 * 审查依据的「文件版本状态」三态（R11）。
 *
 * 旧实现是 `try { 读文件比对 Hash } catch { return false }`：把「读不出来」当成
 * 「文件没变」，等于系统在完全无法确认当前代码是否仍是本轮审查的那份代码时，
 * 依然宣称结论有效，于是文件被删、权限不足、路径非法都可能继续触发自动关闭。
 *
 * 现在把「能不能确认」和「有没有变化」分开：
 *   valid        可读且指纹一致 → 允许继续走自动关闭判断
 *   stale        可读但指纹不同 → 结论针对旧代码，不得关闭
 *   unverifiable 不存在 / 不可读 / 路径非法 → 无法确认，同样不得关闭，并给出原因
 */
export const FILE_STATE = { VALID: 'valid', STALE: 'stale', UNVERIFIABLE: 'unverifiable' };

/**
 * 审查对象的来源（R30）。
 *
 * pre-commit 门禁送审的是 Git Index 里的暂存内容（`git show :<file>`），而审查结束时
 * 的版本校验原先读工作区磁盘文件。用户「暂存 A → 再改 A → 提交」时两份内容不同，
 * 整轮结论被判 stale 后不写 Finding，门禁再按 Finding 表判 pass，等于把未审查的代码放过去。
 *
 * 现在审查来源随请求一起传递：
 *   worktree 保存/手动审查，校验工作区文件（R11 原有语义，不变）
 *   index    pre-commit 送审，校验同一份 Index 内容，保证「审的是什么，签的就是什么」
 */
export const REVIEW_SOURCE = { WORKTREE: 'worktree', INDEX: 'index' };

function normalizeReviewSource(value) {
  return String(value || '').trim().toLowerCase() === REVIEW_SOURCE.INDEX
    ? REVIEW_SOURCE.INDEX
    : REVIEW_SOURCE.WORKTREE;
}

/** 把根目录相对路径归一成 git 认识的格式，并拒绝越界 */
function indexRelPath(rootPath, file) {
  const rootAbs = path.resolve(rootPath);
  const abs = path.isAbsolute(file) ? path.resolve(file) : path.resolve(rootAbs, file);
  const rel = path.relative(rootAbs, abs).split(path.sep).join('/');
  if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    return { ok: false, abs, rel, error: '路径不在仓库根目录内' };
  }
  return { ok: true, abs, rel, error: null };
}

/**
 * 读取 Git Index 中该文件的暂存内容。
 *
 * 读不到（文件未入暂存区、git 不可用、仓库状态异常）一律返回失败，由上层判为
 * unverifiable：无法确认提交内容时不能假定「没变化」，这与 R11 的 fail-closed 口径一致。
 */
function readIndexContent(rootPath, file) {
  const loc = indexRelPath(rootPath, file);
  if (!loc.ok) return { ok: false, reason: 'invalid_path', error: loc.error, path: loc.abs, rel: loc.rel };
  try {
    const content = execFileSync('git', ['-c', 'core.quotepath=false', 'show', ':' + loc.rel], {
      cwd: path.resolve(rootPath),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, content, path: loc.abs, rel: loc.rel, reason: null, error: null };
  } catch (err) {
    const stderr = String(err?.stderr || '');
    // 「不在暂存区」与「读不出来」要分开报：前者是用户没 git add，后者是环境问题
    const missing = /does not exist|exists on disk, but not in|not in the index|path .* is in the index/i.test(stderr);
    return {
      ok: false,
      reason: missing ? 'index_missing' : 'index_unreadable',
      error: (stderr || String(err?.message || err)).trim().slice(0, 300),
      path: loc.abs,
      rel: loc.rel,
    };
  }
}

export function fileVersionState(change) {
  const expected = String(change?.contentHash || '');
  // 没有指纹就没有可比对的版本证据：保持既有语义（只能依赖序号判定），
  // 自动关闭另有 R06 的「两侧 Hash 必须都存在」硬条件兜底。
  if (!expected) return { state: FILE_STATE.VALID, reason: 'no_version_evidence', error: null, path: null };
  const rawFile = change?.file;
  const rootPath = change?.rootPath;
  if (typeof rawFile !== 'string' || !rawFile.trim() || typeof rootPath !== 'string' || !rootPath.trim()) {
    return {
      state: FILE_STATE.UNVERIFIABLE,
      reason: 'invalid_path',
      error: '缺少 rootPath 或 file，无法定位文件',
      path: null,
    };
  }
  let abs = null;
  try {
    abs = path.isAbsolute(rawFile) ? rawFile : path.join(rootPath, rawFile);
    if (!abs || abs.includes('\0')) throw new Error('路径包含非法字符');
  } catch (err) {
    return { state: FILE_STATE.UNVERIFIABLE, reason: 'invalid_path', error: String(err?.message || err), path: null };
  }
  // R30：pre-commit 送审的审查对象是 Git Index，版本校验必须比同一份 Index 内容。
  // 若仍读工作区，「暂存后又改文件」会让整轮结论被判过期而不写 Finding，门禁随即放行。
  const reviewSource = normalizeReviewSource(change?.reviewSource);
  if (reviewSource === REVIEW_SOURCE.INDEX) {
    const idx = readIndexContent(rootPath, rawFile);
    if (!idx.ok) {
      return {
        state: FILE_STATE.UNVERIFIABLE,
        reason: idx.reason,
        error: idx.error,
        path: idx.path || null,
        reviewSource,
      };
    }
    const indexHash = contentHash(idx.content);
    if (indexHash !== expected) {
      // 审查期间暂存区被改写：本轮结论对应的是旧暂存内容，不得用于本次提交
      return { state: FILE_STATE.STALE, reason: 'content_changed', error: null, path: idx.path, reviewSource };
    }
    return { state: FILE_STATE.VALID, reason: 'index_hash_match', error: null, path: idx.path, reviewSource };
  }

  let actual = '';
  try {
    actual = contentHash(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    const code = String(err?.code || '');
    const reason =
      code === 'ENOENT'
        ? 'file_missing'
        : code === 'EACCES' || code === 'EPERM'
          ? 'permission_denied'
          : code === 'EISDIR' || code === 'ENOTDIR'
            ? 'not_a_file'
            : 'read_error';
    return { state: FILE_STATE.UNVERIFIABLE, reason, error: String(err?.message || err), path: abs };
  }
  if (actual !== expected) return { state: FILE_STATE.STALE, reason: 'content_changed', error: null, path: abs };
  return { state: FILE_STATE.VALID, reason: 'hash_match', error: null, path: abs };
}

const ENGINE_STATUS_VALUES = new Set(Object.values(ENGINE_STATUS));

/** 引擎执行状态归一：缺失、拼错、空值一律按失败处理（R01） */
function normalizeEngineStatus(raw) {
  const value = String(raw || '').trim();
  return ENGINE_STATUS_VALUES.has(value) ? value : ENGINE_STATUS.FAILED;
}

/**
 * 审查回合完整性（R01 第 10 条）：把「单个引擎结果」与「整轮审查是否完整」分开算。
 *  - 只有**实际启用**的引擎参与统计：未启用（无 linter、无 LLM Key）不算残缺；
 *  - 任一启用引擎 failed/timeout → 整轮 failed；
 *  - 否则有 partial/skipped → 整轮 partial；
 *  - 全部启用引擎 complete 且至少一个 → complete。
 * 整轮不完整时不得据本轮结论自动关闭任何历史 Finding。
 */
export function computeTurnStatus(engines = {}, enabled = {}) {
  const values = Object.entries(engines)
    .filter(([name]) => enabled[name] !== false)
    .map(([, status]) => normalizeEngineStatus(status));
  if (values.length === 0) return ENGINE_STATUS.SKIPPED;
  if (values.some((v) => v === ENGINE_STATUS.FAILED || v === ENGINE_STATUS.TIMEOUT)) {
    return ENGINE_STATUS.FAILED;
  }
  if (values.some((v) => v === ENGINE_STATUS.PARTIAL || v === ENGINE_STATUS.SKIPPED)) {
    return ENGINE_STATUS.PARTIAL;
  }
  return ENGINE_STATUS.COMPLETE;
}

/**
 * 文件级写锁（R02）。
 *
 * 「这一轮还作数吗」的判断与「写 Finding / 自动关闭」之间必须是原子的，
 * 否则两个并发回合（旧版本慢、新版本快）会交叉执行：A 判完「我还有效」→ B 写入新 Finding
 * → A 的 autoResolve 把 B 刚发现的问题关掉。daemon 是单进程事件循环，用 Promise 链
 * 把同一文件（同 repo+file）的临界区串行化即可，不需要引入文件锁或数据库事务。
 */
const fileLocks = new Map();

/**
 * 文件级串行执行（R02 串行语义 + R12 清理）。
 *
 * 串行：同 key 的回合排在同一个 Promise 链上；不同 key 各自独立，仍然并行。
 * 清理：只有当链尾还是自己那一环时才删除记录——
 *   - 后面已有人排队（map 里已是别人的 tail）→ 不删，否则后排队列会被拆散；
 *   - 新建立的锁记录 → 值不是自己，同样不会被误删；
 *   - 本次任务抛错 → tail 已把异常吞掉并 resolve，队列继续往下走，最后由最后一环负责删除。
 * 这样长期运行不会让曾经审查过的每个文件路径都永久留在 Map 里。
 */
export function withFileLock(key, fn) {
  const prev = fileLocks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  fileLocks.set(key, tail);
  return run.finally(() => {
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  });
}

/** 观测用：长期运行后锁表是否真的被清空（R12 回归测试与运行诊断共用） */
export function fileLockStats() {
  return { size: fileLocks.size, keys: [...fileLocks.keys()] };
}

/** 带 HTTP 状态码的业务错误：server 层据此返回 400 而不是 500 */
function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/** 同文件同规则同语义同档行号视为同一条，只保留最严重的那条（repo 参与指纹，多仓库同路径不碰撞） */
function mergeByFingerprint(findings, changeId = null, repo = null) {
  const merged = new Map();
  for (const f of findings) {
    const f2 = { ...f, changeId: f.changeId ?? changeId ?? null, repo: f.repo ?? repo ?? null };
    const fp = findingFingerprint(f2);
    const prev = merged.get(fp);
    if (!prev || severityRank(f2.severity) < severityRank(prev.severity)) {
      merged.set(fp, f2);
    }
  }
  return merged;
}

function normalizePath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .toLowerCase();
}

/** LLM 意见的"坑位"：同一仓库同一文件同一行只能站一条意见 */
export function llmSlotKey(finding) {
  const repo = normalizePath(finding?.repo);
  const file = normalizePath(finding?.file);
  const line = Number.isFinite(Number(finding?.line)) ? Number(finding.line) : -1;
  return `${repo}|${file}|${line}`;
}

/**
 * 同一行只留一条 LLM 意见。
 * 模型对同一处代码常给出互相矛盾的建议（先嫌过滤太宽、改完又嫌太窄），
 * 只按 fingerprint 去重挡不住这种抖动，这里按行保先到的一条，其余丢弃。
 * 非 llm 来源（启发式/静态）不受影响。
 */
export function dedupeLlmFindings(merged, openFindings = []) {
  const taken = new Set();
  for (const f of openFindings) {
    if (String(f?.source || '') === 'llm') taken.add(llmSlotKey(f));
  }
  const dropped = [];
  for (const [fp, f] of [...merged]) {
    if (String(f?.source || '') !== 'llm') continue;
    const key = llmSlotKey(f);
    if (taken.has(key)) {
      merged.delete(fp);
      dropped.push(f);
      continue;
    }
    taken.add(key);
  }
  return dropped;
}

/** 门禁自己回灌的规则文件不能再被审查，否则会形成「意见写进文件→文件又被审查」的自激循环 */
export function isGateArtifact(file, config) {
  const target = normalizePath(file);
  if (!target) return false;
  const inject = normalizePath(config?.rules?.injectPath || DEFAULT_RULES_PATH);
  return target === inject || target.endsWith(`/${inject}`);
}

/**
 * 审查编排：一次变更 → 三层检查 → 去重入库 → 自动闭环 → 规则回灌 → 广播。
 * 静态与 LLM 并行跑，任一层失败都不影响其他层出结果。
 */
export function createReviewer({ config, store, onEvent }) {
  const slots = new Map(); // key -> { running, latest }
  const budget = new LlmBudget(config.budget);
  // 成本账本：只对经过 daemon 的调用记账，系统外用量单独标 untracked
  const cost = createCostLedger(config);
  const registry = new RepoRegistry({ config, store, ttlMs: config?.repos?.cacheTtlMs });
  // 任务级并发闸门（阶段 8.3）：限制「同时在跑的完整审查任务数」。
  // 与 LLM 并发闸门分工不同：LLM 闸门只管模型调用那一瞬间，静态检查、上下文采集、
  // 规则回灌这些重活不受它约束，只限 LLM 时多文件一起进来仍会把机器打满。
  const taskGate = createConcurrencyGate({
    limit: config?.budget?.maxConcurrentTasks ?? 4,
    maxQueue: config?.budget?.maxQueueLength ?? 50,
    waitTimeoutMs: config?.budget?.taskWaitTimeoutMs ?? 30000,
  });

  /**
   * 带并发闸门的审查入口。
   * 拿不到槽位时不能静默放行（否则等于没有闸门），也不能让调用方无限挂着，
   * 一律走 skippedSummary 显式降级留痕，与队列满的处理保持一致。
   */
  async function reviewChange(input) {
    if (!input?.file) throw new Error('file 必填');
    const slot = await taskGate.acquire();
    if (!slot.ok) {
      return skippedSummary(
        { ...input, id: input.id || makeId('c') },
        `审查任务并发已满（上限 ${config?.budget?.maxConcurrentTasks ?? 4}），本次审查被降级跳过，代码未被审查，请稍后重新保存该文件`,
        { taskGateBusy: true, degradedReason: slot.reason || 'concurrency_limited' },
      );
    }
    try {
      return await runReviewChange(input);
    } finally {
      // 无论成功、失败还是抛错都必须归还槽位，否则并发槽位会被永久占死
      slot.release();
    }
  }

  async function runReviewChange(input) {
    // file 必填的校验放在外层入口，这里再做一次防御，避免内部调用绕过入口时炸在更深处
    if (!input?.file) throw new Error('file 必填');
    // 协同区多仓库：解析本次变更归属哪个仓库；单仓库模式下恒为 repo=null，行为与旧版一致
    const scope = await resolveScope(registry, input);
    if (!scope.ok) throw httpError(400, scope.error, scope.code || 'repo_not_found');
    const file = scope.file || input.file;

    const change = {
      file,
      repo: scope.repo || null,
      repoName: scope.repoName || null,
      rootPath: scope.rootPath || config.workspace,
      workspace: config.workspace,
      language: input.language || guessLanguage(file),
      diff: input.diff || '',
      content: input.content || '',
      trigger: input.trigger || 'save',
      agent: input.agent || 'trae',
      // R30：审查对象来源（worktree / index），决定版本校验比工作区还是比暂存区
      reviewSource: normalizeReviewSource(input.reviewSource),
      // 版本信息：记录本次审查针对的代码版本，并领取一个单调递增的回合序号
      contentHash: inputContentHash(input),
      baseCommit: input.baseCommit || null,
      headCommit: input.headCommit || null,
      seq: store.nextSeq(),
    };

    // 门禁产物直通：规则回灌文件由门禁自己写入，再送去审查只会自激循环
    if (isGateArtifact(change.file, config)) {
      const record = store.recordChange({ ...change, id: input.id || makeId('c') });
      const summary = {
        changeId: record.id,
        file: change.file,
        repo: change.repo,
        repoName: change.repoName,
        rootPath: change.rootPath,
        created: 0,
        updated: 0,
        resolved: 0,
        resolvedFindings: [],
        skipped: 0,
        notes: ['门禁产物：跳过审查'],
        context: null,
        contextNote: null,
        rulesPath: config?.rules?.injectPath || DEFAULT_RULES_PATH,
        rulesPaths: [],
        findings: [],
      };
      onEvent?.({ type: 'findings', changeId: record.id, file: change.file, repo: change.repo, summary });
      return summary;
    }

    // 变更级上下文补全（第十二阶段 13 项）：任何失败都只降级为 note，不影响审查主链路
    if (config.context.enabled) {
      try {
        const structured = buildStructuredContext({
          config,
          store,
          change,
          options: { radius: config.context.radius },
        });
        change.structuredContext = structured;
        if (structured.available) {
          change.context = renderStructuredContextForLlm(structured, config.context.maxChars);
          // 保留旧字段名（changedLines/spans/imports/symbols）供既有界面与调用方读取，
          // 同时新增 sections/coverage/callers/tests 等，让「13 项拿到几项」可被外部核验
          change.contextSummary = {
            changedLines: structured.changeLines?.changedLines?.length || 0,
            spans: structured.changeLines?.spans?.length || 0,
            imports: structured.changeLines?.imports?.length || 0,
            symbols: (structured.functions || []).map((s) => s.name),
            sections: structured.sections,
            coverage: structured.coverage,
            branch: structured.repo?.branch || null,
            baseCommit: structured.baseCommit || null,
            headCommit: structured.headCommit || null,
            changedFiles: structured.changedFilesTotal,
            callers: structured.callers.length,
            tests: structured.tests.length,
            codingRules: structured.codingRules.map((r) => r.file),
            historyFindings: structured.historyFindings.length,
            lastReviewAt: structured.lastReview?.ts || null,
            notes: structured.notes,
          };
        } else {
          change.contextNote = structured.reason;
        }
      } catch (err) {
        change.contextNote = `上下文补全失败：${String(err?.message || err)}`;
      }
    }

    // 落盘时剥掉 structuredContext：它含代码原文，只服务于本轮提示词，
    // 写进 changes.jsonl 会让日志体积翻几倍，也把仓库内容重复固化一份
    const { structuredContext: _structuredForPrompt, ...changeToRecord } = change;
    const record = store.recordChange({ ...changeToRecord, id: input.id || makeId('c') });

    const notes = [];
    const findings = [];
    let heuristicsStatus = ENGINE_STATUS.SKIPPED;

    if (config.heuristics.enabled) {
      try {
        findings.push(...runHeuristics(change));
        heuristicsStatus = ENGINE_STATUS.COMPLETE;
      } catch (err) {
        notes.push(`heuristics: 异常 ${String(err?.message || err)}`);
        heuristicsStatus = ENGINE_STATUS.FAILED;
      }
    }

    // 静态层与 LLM 层并行：各自独立记录执行状态，任何一层失败都不构成「问题消失」的证据
    const [staticRes, llmRes] = await Promise.all([
      observeEngine('static', Boolean(config.static?.enabled), () => runStatic(config, change)),
      observeEngine('llm', Boolean(config.llm?.enabled), () => runLlmWithBudget(change)),
    ]);

    findings.push(...staticRes.findings, ...llmRes.findings);
    notes.push(...staticRes.notes, ...llmRes.notes);

    // 本轮各引擎执行状态：只有 complete 才允许据此关闭旧意见
    const engines = {
      heuristics: heuristicsStatus,
      static: staticRes.status,
      llm: llmRes.status,
    };
    // 整轮审查完整性：单个引擎失败不丢弃其他引擎已成功的结论，但整轮不算完整（R01 第 10 条）
    const turnStatus = computeTurnStatus(engines, {
      heuristics: Boolean(config.heuristics.enabled),
      static: Boolean(config.static?.enabled),
      llm: Boolean(config.llm?.enabled),
    });

    // 跨来源去重：同一文件同一行同一类问题只留最严重的一条
    const merged = mergeByFingerprint(findings, record.id, change.repo);

    // LLM 抖动抑制：同一行已经站了一条 LLM 意见时，不再收第二条（模型会给出互斥建议）
    const droppedLlm = dedupeLlmFindings(merged, store.listFindings({ status: FINDING_STATUS.OPEN }));
    if (droppedLlm.length) {
      notes.push(`llm: 同一行已有意见，丢弃 ${droppedLlm.length} 条互斥建议`);
    }

    change.changeId = record.id;

    // R02：有效性判断、Finding 写入、自动关闭必须在同一个临界区内完成。
    // 否则「判完还有效」和「真正写入」之间可能被更新的回合插入，过期结论仍会污染最新 Finding。
    const outcome = await withFileLock(`${change.repo || ''}::${change.file}`, async () => {
      const invalidBefore = reviewValidity(change);
      if (invalidBefore.code) {
        return {
          stale: true,
          staleReason: invalidBefore.code,
          result: null,
          resolved: [],
          rules: null,
          diagnostics: invalidBefore,
        };
      }
      const written = store.upsertFindings([...merged.values()], {
        changeId: record.id,
        repo: change.repo,
        rootPath: change.rootPath,
        seq: change.seq,
        contentHash: change.contentHash,
        baseCommit: change.baseCommit,
        headCommit: change.headCommit,
      });
      // 写入后立刻再确认：审查期间文件又被改动/被删/读不出来，或已被新回合接管，
      // 后续自动关闭与规则回灌一律作废（R11：unverifiable 与 stale 同样不得关闭）
      const invalidAfter = reviewValidity(change);
      const autoResolved = invalidAfter.code
        ? []
        : autoResolve(change, merged, {
            skipLlmSlots: new Set(droppedLlm.map((f) => llmSlotKey(f))),
            engines,
            turnStatus,
          });
      // 规则回灌同属状态变更：过期回合不得把本轮的结论固化进规则文件
      const ruleWrite = invalidAfter.code ? null : safeWriteRules(change);
      return {
        stale: Boolean(invalidAfter.code),
        staleReason: invalidAfter.code || null,
        result: written,
        resolved: autoResolved,
        rules: ruleWrite,
        diagnostics: invalidAfter,
      };
    });

    // 过期回合不会有写入结果，但下游统计（created/updated/reopened）仍需要完整形状：
    // 缺字段会让落盘与广播直接抛 TypeError，把「已正确隔离」变成「审查崩溃」
    const result = outcome.result || { created: [], updated: [], skipped: 0, staleSkipped: 0, reopened: [] };
    if (result.staleSkipped) {
      notes.push(`已丢弃 ${result.staleSkipped} 条过期审查结果（旧回合不得覆盖新回合）`);
    }
    const resolved = outcome.resolved || [];
    // 审查版本一致性：审完时文件已被改动，说明这批结论针对的是旧代码，标记 stale 供上层隔离
    const stale = outcome.stale;
    // R11 诊断：文件状态原因与错误原文必须随审查记录一起保留，便于事后判断
    // 「为什么这轮没有关闭任何问题」——是代码变了，还是根本读不到文件。
    const versionDiagnostics = outcome.diagnostics?.version || null;
    const fileState = versionDiagnostics?.state || null;
    const fileStateReason = versionDiagnostics?.reason || null;
    const fileStateError = versionDiagnostics?.error || null;
    if (stale) {
      notes.push(
        outcome.staleReason === 'content_unverifiable'
          ? `无法确认本轮审查针对的文件状态（${fileState || 'unverifiable'} / ${fileStateReason || 'unknown'}${fileStateError ? `：${fileStateError}` : ''}），本轮结论不得用于自动关闭 Finding，仅保存审查记录`
          : `本回合结论已过期（${outcome.staleReason}），仅保存审查记录，未修改任何 Finding`,
      );
    }
    // 过期回合不回灌规则：rulesPath 置空，不把旧结论固化进规则文件
    const rules = outcome.rules || { rulesPath: null, rulesPaths: [] };

    // 补齐这一轮的最终结论：下一次审查的「上一次审查结论」直接读这条记录，
    // 不必再翻全量 history 反推——旧写法下 change 只有局部字段，反推会漏引擎状态与降级说明
    store.updateChange(record.id, {
      startedAt: record.ts,
      engines,
      // 整轮完整性必须与单引擎状态一起落盘：上层（门禁/报告/自动关闭）才能判断
      // 这一轮到底算不算「完整审查」，而不是自己再从 engines 里猜一遍
      turnStatus,
      created: result.created.length,
      updated: result.updated.length,
      // 回归计数同样要落盘：门禁与报告需要知道这一轮把多少历史问题重新打开了
      reopened: result.reopened.length,
      resolved: resolved.length,
      pendingVerification: (change.pendingVerification || []).length,
      skipped: result.skipped,
      staleSkipped: result.staleSkipped || 0,
      stale,
      // R11：把「文件状态能不能确认」连同原因一起落盘，供门禁/报告/排查使用
      fileState,
      fileStateReason,
      fileStateError,
      degraded: false,
      contextSummary: change.contextSummary || null,
      contextNote: change.contextNote || null,
      notes,
    });

    const summary = {
      changeId: record.id,
      // 回合序号必须对外可见：调用方要靠它判断这一轮是否已被更新回合接管
      seq: change.seq ?? null,
      file: change.file,
      repo: change.repo,
      repoName: change.repoName,
      rootPath: change.rootPath,
      created: result.created.length,
      updated: result.updated.length,
      reopened: result.reopened.length,
      reopenedFindings: result.reopened,
      resolved: resolved.length,
      resolvedFindings: resolved,
      pendingVerification: (change.pendingVerification || []).length,
      pendingVerificationFindings: change.pendingVerification || [],
      staleSkipped: result.staleSkipped || 0,
      stale,
      // R11：valid / stale / unverifiable + 原因，调用方不必再从 stale 布尔值猜
      fileState,
      fileStateReason,
      fileStateError,
      engines,
      turnStatus,
      contentHash: change.contentHash || null,
      skipped: result.skipped,
      notes,
      context: change.contextSummary || null,
      contextNote: change.contextNote || null,
      rulesPath: rules.rulesPath,
      rulesPaths: rules.rulesPaths,
      findings: [...result.created, ...result.updated].sort(
        (a, b) => severityRank(a.severity) - severityRank(b.severity),
      ),
    };

    onEvent?.({ type: 'findings', changeId: record.id, file: change.file, repo: change.repo, summary });
    return summary;
  }

  /**
   * B 通道注入：Assistant 侧（或任意具备语义审查能力的 agent）把结论直接投进来。
   * 走与内部审查完全一致的链路：指纹去重 → upsertFindings 入库 → 自动闭环 → 规则回灌 → 广播。
   * 校验失败抛带 status=400 的错误，由 server 层原样回给调用方。
   */
  async function injectFindings(input = {}) {
    const fileInput = String(input?.file || '').trim();
    if (!fileInput) throw httpError(400, 'file 必填', 'file_required');

    const rawFindings = input?.findings;
    if (!Array.isArray(rawFindings) || rawFindings.length === 0) {
      throw httpError(400, 'findings 必须是非空数组', 'findings_required');
    }
    if (rawFindings.length > MAX_INJECT_FINDINGS) {
      throw httpError(400, `findings 单次最多 ${MAX_INJECT_FINDINGS} 条`, 'findings_too_many');
    }

    const requestedChangeId = input?.changeId ? String(input.changeId) : null;
    const existingChange = requestedChangeId ? store.getChange(requestedChangeId) : null;

    // 仓库归属：显式 repo > 关联变更的归属；单仓库模式恒为 repo=null（与旧行为一致）
    const scope = await resolveScope(registry, {
      repo: input?.repo ?? existingChange?.repo ?? undefined,
      rootPath: input?.rootPath ?? existingChange?.rootPath ?? undefined,
      file: fileInput,
    });
    if (!scope.ok) throw httpError(400, scope.error, scope.code || 'repo_not_found');
    const file = scope.file || fileInput;

    const normalized = rawFindings.map((raw, idx) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw httpError(400, `findings[${idx}] 必须是对象`, 'invalid_finding');
      }
      const severity = String(raw.severity || '')
        .trim()
        .toLowerCase();
      if (!isValidSeverity(severity)) {
        throw httpError(
          400,
          `findings[${idx}].severity 非法：${raw.severity ?? '(缺失)'}，可选 ${[...SEVERITY_VALUES].join('/')}`,
          'invalid_severity',
        );
      }
      const category = String(raw.category || '')
        .trim()
        .toLowerCase();
      if (!isValidCategory(category)) {
        throw httpError(
          400,
          `findings[${idx}].category 非法：${raw.category ?? '(缺失)'}，可选 ${[...CATEGORY_VALUES].join('/')}`,
          'invalid_category',
        );
      }
      const message = String(raw.message || '').trim();
      if (!message) throw httpError(400, `findings[${idx}].message 必填`, 'invalid_message');

      let line = null;
      if (raw.line !== undefined && raw.line !== null && String(raw.line).trim() !== '') {
        line = Number(raw.line);
        if (!Number.isFinite(line) || line <= 0) {
          throw httpError(400, `findings[${idx}].line 非法：${raw.line}`, 'invalid_line');
        }
      }

      return {
        file,
        line,
        severity,
        category,
        message,
        suggestion: String(raw.suggestion || '').trim(),
        rule: String(raw.ruleId || raw.rule || '')
          .trim()
          .toLowerCase(),
        source: 'assistant',
        changeId: requestedChangeId,
        repo: scope.repo || null,
        rootPath: scope.rootPath || null,
      };
    });

    const change = existingChange;
    const changeId = change?.id || requestedChangeId;

    const merged = mergeByFingerprint(normalized, changeId, scope.repo || null);
    const result = store.upsertFindings([...merged.values()], {
      changeId,
      repo: scope.repo || null,
      rootPath: scope.rootPath || null,
    });

    // 自动闭环只在能确认覆盖范围时才做：有真实变更记录、文件一致且同属一个仓库
    const resolved =
      change &&
      normalizePath(change.file) === normalizePath(file) &&
      String(change.repo || '').toLowerCase() === String(scope.repo || '').toLowerCase()
        ? autoResolve(change, merged)
        : [];
    const rules = safeWriteRules({ repo: scope.repo || null, rootPath: scope.rootPath || null });

    const summary = {
      source: 'assistant',
      changeId,
      file,
      repo: scope.repo || null,
      repoName: scope.repoName || null,
      rootPath: scope.rootPath || null,
      created: result.created.length,
      updated: result.updated.length,
      // 回归：修好过的问题又出现，计入阻塞而不是静默跳过
      reopened: result.reopened.length,
      reopenedFindings: result.reopened,
      resolved: resolved.length,
      resolvedFindings: resolved,
      skipped: result.skipped,
      rulesPath: rules.rulesPath,
      rulesPaths: rules.rulesPaths,
      findings: [...result.created, ...result.updated, ...result.reopened].sort(
        (a, b) => severityRank(a.severity) - severityRank(b.severity),
      ),
    };

    onEvent?.({ type: 'findings', changeId, file, repo: summary.repo, summary });
    return summary;
  }

  /**
   * 引擎执行观察器：把「跑了但没结论」和「根本没跑成功」区分开。
   * 只有 complete 才允许后续据此关闭旧意见；超时单独标出，便于诊断与成本统计。
   */
  async function observeEngine(name, enabled, run) {
    if (!enabled) {
      return {
        findings: [],
        notes: [`${name}: 未启用`],
        status: ENGINE_STATUS.SKIPPED,
        error: null,
      };
    }
    try {
      const res = await run();
      const engineNotes = Array.isArray(res?.notes) ? res.notes : [];
      const findingsOut = Array.isArray(res?.findings) ? res.findings : [];
      // R01：只看结构化状态。缺失或未知状态一律按失败处理，绝不从 notes 文本反推
      const status = normalizeEngineStatus(res?.status);
      let error = res?.error || null;
      if (status !== ENGINE_STATUS.COMPLETE) {
        if (!engineNotes.length) engineNotes.push(`${name}: 引擎状态 ${status}`);
        if (!error) {
          error = { code: 'ENGINE_INCOMPLETE', message: engineNotes.join('；') || `引擎状态 ${status}` };
        }
      } else {
        error = null;
      }
      return { findings: findingsOut, notes: engineNotes, status, error };
    } catch (err) {
      const message = String(err?.message || err);
      const timeout = Boolean(err?.timeout) || /timeout|timed? ?out|超时|ETIMEDOUT/i.test(message);
      return {
        findings: [],
        notes: [`${name}: 异常 ${message}`],
        status: timeout ? ENGINE_STATUS.TIMEOUT : ENGINE_STATUS.FAILED,
        error: { code: timeout ? 'ENGINE_TIMEOUT' : 'ENGINE_ERROR', message },
      };
    }
  }

  /** LLM 层受并发与小时预算约束；超预算只降级，不影响启发式与静态检查 */
  async function runLlmWithBudget(change) {
    const ticket = budget.tryAcquire();
    if (!ticket.ok) {
      return {
        findings: [],
        notes: [`llm: 跳过（${ticket.reason}）`],
        status: ENGINE_STATUS.SKIPPED,
        error: { code: 'BUDGET_EXCEEDED', message: String(ticket.reason || '预算不足') },
      };
    }
    const estimatedTokens =
      Math.ceil(String(change.diff || change.content || '').length / 4 + String(change.context || '').length / 4) + 800;
    let spent = estimatedTokens;
    const startedAt = Date.now();
    try {
      const result = await runLlmReview(config, change);
      // 有真实用量就按真实值记账：估算偏差会让小时预算失准
      const real = Number(result?.usage?.totalTokens);
      if (Number.isFinite(real) && real > 0) spent = real;
      cost.record({
        agent: 'review-agent',
        provider: config.llm?.provider,
        model: config.llm?.model,
        inputTokens: Number(result?.usage?.promptTokens) || 0,
        outputTokens: Number(result?.usage?.completionTokens) || 0,
        durationMs: Date.now() - startedAt,
        estimated: !Number(result?.usage?.totalTokens),
        taskId: change.taskId || null,
        reviewId: change.id || null,
        file: change.file,
        repo: change.repo || null,
        outcome: Array.isArray(result?.findings) ? 'ok' : 'unknown',
        note: result?.truncated ? '输入按单任务预算截断' : null,
      });
      if (Number.isFinite(real) && real > 0 && real > budget.maxTokensPerTask) {
        result.notes = Array.isArray(result.notes) ? result.notes : [];
        result.notes.push(
          `llm: 单次审查消耗 ${real} token，已超过单任务上限 ${budget.maxTokensPerTask}，请拆分文件后再审`,
        );
      }
      return result;
    } catch (err) {
      cost.record({
        agent: 'review-agent',
        provider: config.llm?.provider,
        model: config.llm?.model,
        inputTokens: 0,
        outputTokens: 0,
        durationMs: Date.now() - startedAt,
        estimated: true,
        taskId: change.taskId || null,
        reviewId: change.id || null,
        file: change.file,
        repo: change.repo || null,
        outcome: 'failed',
        note: String(err?.message || err).slice(0, 200),
      });
      const message = String(err?.message || err);
      const aborted = err?.name === 'AbortError' || Boolean(err?.timeout) || /timeout|超时/i.test(message);
      return {
        findings: [],
        notes: [`llm: 异常 ${message}`],
        status: aborted ? ENGINE_STATUS.TIMEOUT : ENGINE_STATUS.FAILED,
        error: { code: aborted ? 'LLM_TIMEOUT' : 'LLM_ERROR', message },
      };
    } finally {
      budget.release(ticket.entry, spent);
    }
  }

  /**
   * 本轮审查是否仍然有效（R02 + R11）。code 为 null 表示有效，否则给出失效原因码。
   *
   * 三类都必须查，缺一不可：
   *  - content_changed：审查期间目标文件内容已变（本轮结论针对的是旧代码）；
   *  - content_unverifiable：文件不存在/被删/权限不足/路径非法/读取异常，无法确认审查依据（R11）；
   *  - superseded_by_newer_turn：同文件已有更大序号的回合接管（新回合可能先完成并写入 Finding）。
   * 只在审查结束时查一次，挡不住后两种竞争，因此这里要连序号一起比，并带回 fileState 诊断。
   */
  function reviewValidity(change) {
    // R11：文件状态先判。只有 valid 才允许继续做序号判定与后续自动关闭。
    const version = fileVersionState(change);
    if (version.state === FILE_STATE.STALE) return { code: 'content_changed', version };
    if (version.state === FILE_STATE.UNVERIFIABLE) return { code: 'content_unverifiable', version };
    const latest = store.latestSeqForFile(change.file, change.repo);
    if (latest > Number(change.seq || 0)) return { code: 'superseded_by_newer_turn', version };
    return { code: null, version };
  }

  /**
   * 审查回合自动闭环（升级版）。
   * 只有在同时满足以下全部条件时才允许关闭或转待验证：
   *   1. 该意见的来源引擎本轮完整跑完（complete）——失败、超时、跳过、额度不足都不算；
   *   2. 该意见所在行确实在本轮检查范围内（diff 覆盖行 / 全文复检）；
   *   3. 代码版本相对该意见首次出现时已经变化——同版本「未复现」只是抖动；
   * 并且：blocker / major 不直接判 fixed，一律转 pending_verification，由验证或人工确认收口。
   * B 通道（assistant）等外部注入来源不参与自动关闭。
   */
  function autoResolve(change, merged, options = {}) {
    if (!config.loop.autoResolve) return [];
    const { skipLlmSlots = null, engines = {}, turnStatus = null } = options;
    // R01 第 8 条：整轮审查不完整（partial/skipped/failed/timeout）时，一律没有自动关闭资格
    if (turnStatus && turnStatus !== ENGINE_STATUS.COMPLETE) return [];
    // R02：本回合必须仍是该文件最新有效回合，否则（新回合已接管）不得关闭任何 Finding
    const turnSeq = Number(change?.seq);
    if (Number.isFinite(turnSeq) && turnSeq > 0 && store.latestSeqForFile(change.file, change.repo) > turnSeq) {
      return [];
    }
    const covered = coveredLinesOf(change);
    if (covered.set.size === 0) return [];

    const fresh = new Set([...merged.values()].map((f) => f.fingerprint || findingFingerprint(f)));
    const open = store.listFindings({
      status: ACTIVE_STATUSES,
      file: change.file,
      repo: change.repo || null,
    });
    const resolved = [];
    const pending = [];
    for (const f of open) {
      if (fresh.has(f.fingerprint)) continue;
      // 被抖动抑制丢掉的同位置 LLM 意见：旧意见保持原状，不能当成「已修复」关掉
      if (skipLlmSlots?.size && String(f.source || '') === 'llm' && skipLlmSlots.has(llmSlotKey(f))) continue;

      const engine = engineOfSource(f.source);
      if (!engine) continue;
      // 本轮该引擎没跑完整 → 没有资格判定旧问题消失
      if (engines[engine] !== ENGINE_STATUS.COMPLETE) continue;

      const line = Number(f.line);
      if (!Number.isFinite(line) || line <= 0) continue;
      if (!covered.set.has(line)) continue;

      // R06：自动关闭必须保守。两侧 Hash 都存在且明确不同，才能证明代码确实变了。
      // 任一侧缺失（历史 Finding 无 Hash / 本轮无 Hash）或两侧相同 → 证据不足，继续保留。
      const findingHash = String(f.contentHash || '');
      const changeHash = String(change.contentHash || '');
      if (!findingHash || !changeHash || findingHash === changeHash) continue;

      const severity = String(f.severity || '').toLowerCase();
      const needVerify = VERIFY_SEVERITIES.has(severity);
      const cause = covered.mode === 'diff' ? '差异范围内未复现' : '全文复检未复现';
      const next = store.setStatus(f.id, needVerify ? FINDING_STATUS.PENDING_VERIFICATION : FINDING_STATUS.FIXED, {
        by: `review:${engine}`,
        reason: needVerify ? `${cause}，重大问题待验证确认` : cause,
        changeId: change.changeId || null,
        contentHash: change.contentHash || null,
      });
      if (next) {
        (needVerify ? pending : resolved).push(next);
        onEvent?.({
          type: needVerify ? 'finding-pending-verification' : 'finding-resolved',
          finding: next,
          reason: needVerify ? `${cause}，重大问题待验证确认` : cause,
        });
      }
    }
    if (pending.length) {
      change.pendingVerification = pending;
    }
    return resolved;
  }

  function coveredLinesOf(change) {
    const diff = String(change.diff || '');
    if (diff.trim()) {
      return { mode: 'diff', set: new Set(addedLinesOf(diff).map((l) => l.line)) };
    }
    const count = String(change.content || '').split('\n').length;
    const set = new Set();
    for (let i = 1; i <= count; i += 1) set.add(i);
    return { mode: 'full', set };
  }

  function safeWriteRules(options = {}) {
    try {
      const res = writeRulesFiles(config, store, {
        repo: options.repo || null,
        repoRoot: options.rootPath || null,
      });
      return { rulesPath: res.primary, rulesPaths: res.written };
    } catch (err) {
      const message = `rules 写入失败：${String(err?.message || err)}`;
      return { rulesPath: message, rulesPaths: [] };
    }
  }

  /**
   * 同一文件的审查队列：串行执行 + 中间版本合并（防抖）。
   * 高频保存时如果每个版本都排队跑一遍，既烧模型配额，也会让中间版本的结论盖住最终结论。
   * 规则：正在跑的版本不打断（打断会留下半截结论），排队中的旧版本一旦来了新版本就直接作废，
   * 并留下一条可追溯的「被取代」变更记录，避免用户以为那次保存没被处理过。
   */
  function queueKey(change) {
    const repo = String(change?.repo || '')
      .trim()
      .toLowerCase();
    return `${repo}::${String(change?.file || '')}`;
  }

  /**
   * 本次审查没有真正执行时，必须留下可追溯的变更记录并把原因写进 notes。
   * 绝不返回一个「看起来成功、实际没审查」的空结果——那正是把降级当通过的典型错误。
   */
  function skippedSummary(change, reason, extra = {}) {
    const record = store.recordChange({
      ...change,
      id: change.id,
      seq: store.nextSeq(),
      ...extra,
    });
    const summary = {
      source: 'queue',
      changeId: record.id,
      file: change.file,
      repo: change.repo || null,
      repoName: change.repoName || null,
      rootPath: change.rootPath || config.workspace,
      created: 0,
      updated: 0,
      resolved: 0,
      resolvedFindings: [],
      skipped: 1,
      degraded: true,
      degradedReason: reason,
      notes: [reason],
      findings: [],
      ...extra,
    };
    onEvent?.({ type: 'findings', changeId: record.id, file: change.file, repo: change.repo, summary });
    return summary;
  }

  function staleSummary(change, nextId) {
    return skippedSummary(change, `该版本在排队期间被更新的版本取代（${nextId}），跳过审查只留痕`, {
      superseded: true,
      supersededBy: nextId,
    });
  }

  async function drain(slot, key) {
    slot.running = true;
    try {
      while (slot.latest) {
        const entry = slot.latest;
        slot.latest = null;
        try {
          const result = await reviewChange(entry.change);
          // 跑的过程中又来了新版本：结论照实返回，但必须标出它已不是最新版本
          if (slot.latest && result && Array.isArray(result.notes)) {
            result.notes.push(
              `该结论基于已被取代的版本，更新版本（${slot.latest.change.id}）正在审查，请以最新一轮为准`,
            );
            result.supersededBy = slot.latest.change.id;
          }
          entry.waiters.forEach((w) => w.resolve(result));
        } catch (err) {
          entry.waiters.forEach((w) => w.reject(err));
        }
      }
    } finally {
      slot.running = false;
      if (!slot.latest) {
        // 收口时顺手清掉还在走的防抖计时器，避免槽位被删后仍留着空转的定时器
        if (slot.timer) clearTimeout(slot.timer);
        slot.timer = null;
        slots.delete(key);
      }
    }
  }

  function enqueue(input) {
    const key = queueKey(input);
    const change = { ...input, id: input.id || makeId('c') };
    // 先不建槽：槽位一建立就会被算进排队数，可能把自己挤掉
    let slot = slots.get(key);
    // 队列上限：防止无限增长拖垮内存与响应。同文件版本合并不算新增排队，
    // 因此只要本次不是替换旧排队项，就要先确认还有余量。
    const maxQueue = Math.max(1, Number(config?.budget?.maxQueueLength ?? 50));
    const snap = queueSnapshot();
    const queuedTotal = snap.running + snap.pending;
    if (!slot?.latest && queuedTotal >= maxQueue) {
      return Promise.resolve(
        skippedSummary(
          change,
          `审查队列已满（${queuedTotal}/${maxQueue}），本次审查被降级跳过，代码未被审查，请稍后重新保存该文件`,
          { queueFull: true },
        ),
      );
    }
    if (!slot) {
      slot = { running: false, latest: null };
      slots.set(key, slot);
    }
    // 排队中的旧版本被本次取代：立即作废，不占用模型预算
    if (slot.latest) {
      const dropped = slot.latest;
      const stale = staleSummary(dropped.change, change.id);
      dropped.waiters.forEach((w) => w.resolve(stale));
    }
    const entry = { change, waiters: [] };
    slot.latest = entry;
    const promise = new Promise((resolve, reject) => {
      entry.waiters.push({ resolve, reject });
    });
    // 时间窗防抖（阶段六 8.1）：不是每次保存都开审，而是等同一文件安静下来。
    // 未配置 review.debounceMs 时保持原有「立即开跑 + 中间版本合并」行为，避免改变既有调用方的时延预期。
    const debounceMs = Math.max(0, Number(config?.review?.debounceMs ?? 0) || 0);
    if (!slot.running) {
      if (debounceMs > 0) {
        if (slot.timer) clearTimeout(slot.timer);
        slot.timer = setTimeout(() => {
          slot.timer = null;
          if (!slot.running && slot.latest) drain(slot, key);
        }, debounceMs);
      } else {
        drain(slot, key);
      }
    } else if (slot.timer) {
      // 已在跑的版本不打断，但等待窗口里的计时继续往后顺延，等这一轮收口再统一审最新版
      clearTimeout(slot.timer);
      slot.timer = null;
    }
    return promise;
  }

  /** 队列现状：供界面与诊断查看「正在审 / 排队中」有多少，便于解释为什么结论还没来 */
  function queueSnapshot() {
    const keys = [...slots.keys()];
    return {
      keys,
      running: keys.filter((k) => slots.get(k)?.running).length,
      pending: keys.filter((k) => Boolean(slots.get(k)?.latest)).length,
      // 任务级并发闸门状态：让「并发已满导致降级」在诊断接口里可见，
      // 而不是只留一条日志让用户猜为什么代码没被审查
      tasks: taskGate.snapshot(),
    };
  }

  /**
   * 孤儿意见清理：文件被删除 / 改名 / 回滚之后，它再也不会被「再次送审」，
   * 旧逻辑下这条 open 意见会永久把门禁钉死，只能手动忽略或跳过门禁。
   * 这里在判定前核一次文件是否还存在，不存在即按「随文件消失」关闭。
   */
  function pruneOrphanFindings(items) {
    const kept = [];
    for (const f of items) {
      const rel = String(f.file || '').trim();
      // 只处理「真实审查产出」的意见（带 changeId + 仓库根）：人工/Assistant 侧注入的
      // 协同区级意见没有对应文件快照，不能因为路径查不到就被静默关闭。
      if (!rel || !f.changeId || !f.rootPath) {
        kept.push(f);
        continue;
      }
      const rootRaw = String(f.rootPath || config.workspace || '').trim();
      if (!rootRaw) {
        kept.push(f);
        continue;
      }
      const root = String(rootRaw);
      // R34：这里原来用 path.resolve + startsWith 判断「文件还在不在」，再用 existsSync 判定。
      // 两条都只看字符串/跟随链接，仓库内一个悬空符号链接就能让 existsSync 返回 false，
      // 从而把一条 open 意见当成「文件已消失」自动关闭 —— 等于用路径问题换门禁放行。
      // 改成与读取/修复同一套解析：解析不出来（越界、悬空链接、父级不可达）就保守保留。
      const resolved = resolveWorkspacePath(root, rel);
      if (!resolved.ok || resolved.exists) {
        kept.push(f);
        continue;
      }
      // 宽限期：预演送审、冒烟脚本里的 diff 描述的是尚未落盘的文件，刚产生的意见若立刻按
      // 「源文件不存在」关闭，会把本次真实阻断项吞掉，门禁等于放行。只清明显陈旧的意见。
      const graceMs = Number(config?.review?.orphanGraceMs ?? 10 * 60 * 1000);
      const lastTs = Number(f.ts) || 0;
      if (lastTs && Date.now() - lastTs < graceMs) {
        kept.push(f);
        continue;
      }
      // 兼容测试桩：store 没有 setStatus 时不做写回，仅保留该条
      const next = typeof store.setStatus === 'function' ? store.setStatus(f.id, FINDING_STATUS.FIXED) : null;
      if (next) {
        onEvent?.({
          type: 'finding-resolved',
          finding: next,
          reason: '源文件已不存在（删除/改名/回滚），自动关闭',
        });
      }
    }
    return kept;
  }

  /**
   * 门禁。
   * - 不传仓库：沿用旧逻辑，按全部未处理意见判定（单仓库模式即全部意见）；
   * - 传 repo：只按该仓库归属的意见判定，用于协同区多仓库分别把关；
   * - 传 changeId 且未传 repo：按该变更所属仓库判定。
   */
  function gate(changeId, options = {}) {
    // R31：门禁必须覆盖全部「仍在跟踪」的状态。旧实现只查 open，
    // blocker/major 一旦转 pending_verification 就从门禁消失，等于「未验证即放行」。
    const items = pruneOrphanFindings(store.listFindings({ status: ACTIVE_STATUSES }));
    // filter=null 表示不限仓库；'' 表示只看协同区级（无仓库归属）的意见
    let filter = null;
    if (options.repoProvided) {
      filter = String(options.repo || '')
        .trim()
        .toLowerCase();
    } else if (changeId) {
      const change = store.getChange(changeId);
      const repoOfChange = String(change?.repo || '').trim();
      if (repoOfChange) filter = repoOfChange.toLowerCase();
    }
    const normalizeRepo = (value) =>
      String(value || '')
        .trim()
        .toLowerCase();
    const scoped =
      filter === null
        ? items
        : items.filter((f) => {
            const byPath = normalizeRepo(f.repo);
            const byName = normalizeRepo(f.repoName);
            // 协同区级意见（无仓库归属）对每个仓库都生效，避免单仓库模式漏拦
            if (!byPath && !byName) return true;
            return byPath === filter || byName === filter;
          });
    const blocking = scoped
      .filter((f) => config.gate.blockOnSeverity.includes(f.severity) && (!changeId || f.changeId === changeId))
      // R31：只有「验证通过 + 带代码版本 + 版本与意见当前版本一致」才能解除阻塞。
      // 验证失败、缺验证记录、验证记录对应旧版本、根本没有记录，一律继续阻塞。
      .filter((f) => !verificationReleaseState(f).released)
      .map((f) => ({ ...f, blockReason: blockReasonOf(f) }));
    return {
      pass: blocking.length === 0,
      blocking,
      totalOpen: scoped.length,
      scope: filter === null ? 'all' : filter === '' ? 'coop' : 'repo',
      repo: filter === null || filter === '' ? null : filter,
      totalOpenAll: items.length,
      // R31：待验证项单独计数，便于排查「为什么被拦但列表里全是 pending」
      pendingVerificationBlocking: blocking.filter(
        (f) => String(f.status || '').trim().toLowerCase() === FINDING_STATUS.PENDING_VERIFICATION,
      ).length,
      // 回传生效的阻塞级别：排查「为什么不拦」时先看这一项，避免误判成门禁失效
      blockOnSeverity: config.gate.blockOnSeverity.slice(),
    };
  }

  /**
   * 一键修复：把一条意见交给 LLM 生成「精确替换编辑」。
   * 未 apply 时只出预览（不落盘）；apply 时先备份原文件再写盘，随后立即复检，
   * 复检后该意见不再复现即自动置为 fixed，形成「意见 → 补丁 → 复检」闭环。
   */
  async function fixFinding(input = {}) {
    let finding = findFinding(store, input.id);
    // 修复轮次上限（阶段六 6.4）：同一意见自动修了 N 轮仍没闭环，就停止自动改代码并转人工，
    // 避免「改了又改」把代码越修越乱。force=true 是人工确认后的显式强推。
    const maxRounds = Math.max(1, Number(config?.review?.maxRepairRounds ?? 3));
    const spentRounds = Number(finding.repairAttempts || 0);
    if (!input.force && spentRounds >= maxRounds) {
      const err = httpError(
        409,
        `该意见已自动修复 ${spentRounds} 轮仍未闭环（上限 ${maxRounds} 轮），已转人工处理；确认再试请传 force=true`,
        'repair_rounds_exceeded',
      );
      err.finding = finding;
      throw err;
    }
    // 注意：修复次数（repairAttempts）不在这里计数。
    // 原实现只要 apply=true 就先记一次，导致「路径越界被拒」「安全读取失败」「补丁冲突」
    // 这些一次都没改到代码的情况也会消耗轮次，几次失败后就被判为「修复轮次用尽」。
    // 计数点下沉到真正写盘之前（见下方 recheck 之后的 bumpRepairAttempt），只在
    // 路径校验、安全读取、补丁生成、写入前复算全部通过时才计入一轮。
    const rootPath = finding.rootPath || config.workspace;
    // R34：不能再用 path.join(rootPath, finding.file) 直接拼路径。
    // Finding 库里的路径本身不可信（可能被篡改、可能是历史遗留的越界值），
    // 字符串拼出来在仓库内也不代表真实目标在仓库内（符号链接可逃逸）。
    // 这里与 readWorkspaceFile 共用同一套判定，读取与写入不会出现双标。
    const target = resolveWorkspacePath(rootPath, finding.file);
    // 「父目录不存在」属于目标本身不存在（404 语义），不是安全越界：明确失败、但错误码保持兼容
    if (!target.ok && target.reason === PATH_REJECT.PARENT_MISSING) {
      throw httpError(404, `文件不存在：${finding.file}`, 'file_not_found');
    }
    if (!target.ok) {
      const err = httpError(
        403,
        `拒绝自动修复：路径越界或无法验证（${target.reason}）：${finding.file}`,
        'path_rejected',
      );
      err.finding = finding;
      err.pathReason = target.reason;
      throw err;
    }
    // 目标不存在仍走原有 404 语义；但「父目录无法证明在仓库内」已经在上一步被拒
    if (!target.exists) throw httpError(404, `文件不存在：${finding.file}`, 'file_not_found');
    // R34-NEW-3：符号链接策略显式化。读取与写入的差别不是「读松写紧」，而是业务事实：
    //   ① 仓库内普通文件（DIRECT）：读取允许，自动修复允许；
    //   ② 中间目录是仓库内符号链接、最终目标是普通文件（INTERNAL_DIR_SYMLINK）：
    //      读取允许；自动修复允许 —— 但只能写「已验证的真实目标」，写前复算引导身份一致，
    //      写后回读校验，与普通文件走的是同一条写路径，不存在「链接就近道」；
    //   ③ 最终目标本身是符号链接（INTERNAL_FILE_SYMLINK）：读取允许（内容相同），
    //      自动修复拒绝 —— 写下去改的是另一个文件，与本次审查对象不是同一个；
    //   ④ 指向仓库外的链接 / 悬空 / 循环 / 路径无法验证：resolveWorkspacePath 阶段即拒，
    //      自动修复直接失败，Finding 保持原状（孤儿清理在解析失败时同样保守保留）。
    // 剩余 TOCTOU 风险：没有任何跨平台 API 能把「一次 realpath」与「一次 write」合成原子操作，
    // 中间目录在写前复算之后仍可能被替换；本实现保证「变了就不写」，不保证「不可能变」。
    const pathPolicy = workspacePathPolicy(target);
    if (pathPolicy?.policy === PATH_POLICY.INTERNAL_FILE_SYMLINK || target.isSymlink) {
      const err = httpError(
        403,
        `拒绝自动修复：${finding.file} 是符号链接，实际写入目标为 ${target.real}，与审查目标不一致`,
        'path_rejected',
      );
      err.finding = finding;
      err.pathReason = PATH_REJECT.SYMLINK_TARGET;
      err.pathPolicy = PATH_POLICY.INTERNAL_FILE_SYMLINK;
      throw err;
    }
    // 后续读取、备份、写盘、复检统一用解析后的真实目标，保证「审查的文件 = 修复的文件」。
    // 中间目录为仓库内链接时，real 已经是链接背后的真实路径，写入落在真实文件上。
    const abs = target.real;

    // R34-NEW-4：读「修复前内容」不能再用「先 resolve 一次、再用 readFileSync(abs) 读」。
    // 那两步之间只共享一个路径字符串：校验时看的是「这串路径当时指向仓库内」，
    // 读的时候整串路径会被重新解析一次，中间目录在这期间被换成指向工作区外的符号链接，
    // readFileSync 就会读到仓库外的文件，并把它当作「修复前内容」送进 requestFix()。
    // 因此改用 readVerifiedWorkspaceFile：open 的是已验证过的真实路径（POSIX 加 O_NOFOLLOW）、
    // 打开后 fstat 核对文件身份、读完再复算一次真实目标。任一步失败都一次不读、不调 requestFix。
    // 剩余窗口如实保留：Node 没有「目录句柄 + 相对名」的跨平台 API，Windows 也没有 O_NOFOLLOW，
    // 「最后一次 realpath」到「open」之间始终存在窗口；这里保证的是「变了就不读」，
    // 而不是宣称彻底消除了 TOCTOU。
    const beforeRead = readVerifiedWorkspaceFile(rootPath, finding.file);
    if (!beforeRead.ok) {
      // 路径层面的拒绝沿用 403（与入口判定一致）；读阶段的消失/换目标/非普通文件属竞态，一律 409
      const pathLevel = beforeRead.reason === READ_REJECT.PATH_REJECTED;
      const err = httpError(
        pathLevel ? 403 : 409,
        `读取修复前内容失败，已中止自动修复：${finding.file}（${beforeRead.reason}` +
          `${beforeRead.pathReason ? ` / ${beforeRead.pathReason}` : ''}` +
          `${beforeRead.errorCode ? ` / ${beforeRead.errorCode}` : ''}）`,
        pathLevel ? 'path_rejected' : 'path_changed',
      );
      err.finding = finding;
      err.readReason = beforeRead.reason;
      err.pathReason = beforeRead.pathReason;
      err.errorCode = beforeRead.errorCode;
      throw err;
    }
    // 真正被读到的文件必须仍是入口验证过的那个：real 变了说明读到的已经不是本次审查对象
    if (!sameWorkspacePath(beforeRead.real, abs)) {
      const err = httpError(
        409,
        `修复目标在校验后发生变化，已中止：${finding.file}`,
        'path_changed',
      );
      err.finding = finding;
      err.readReason = READ_REJECT.PATH_CHANGED;
      throw err;
    }

    const before = beforeRead.text;
    const plan = await requestFix(config, finding, before);
    if (!plan.edits.length) {
      return {
        finding,
        applied: false,
        closed: false,
        edits: [],
        note: plan.note || '模型判断该意见无需改动',
      };
    }

    const patched = applyEdits(before, plan.edits);
    if (!patched.text) {
      const reason = patched.rejected.map((r) => r.reason).filter(Boolean).join('；') || '补丁无法应用';
      throw httpError(409, `补丁无法精确应用：${reason}`, 'patch_conflict');
    }

    // pathPolicy 一并回传：让调用方能看出这次修复走的是普通文件还是「中间目录为仓库内链接」，
    // 而不是只能从日志里猜（策略本身见 fixFinding 入口处的注释与 r34 专项测试）
    const base = {
      finding,
      edits: describeEdits(plan.edits),
      note: plan.note || '',
      applied: false,
      closed: false,
      pathPolicy: pathPolicy?.policy || PATH_POLICY.DIRECT,
    };
    if (!input.apply) {
      // 预览阶段只做静态自检（语法/空文件/冲突标记），能提前拦下改坏的补丁
      const preview = runSelfCheck({ rootPath, relFile: finding.file, content: patched.text, lint: false });
      return { ...base, selfCheck: preview };
    }

    // R34-S：检查与使用之间仍可能被替换（TOCTOU）——外部进程把中间目录换成符号链接，
    // 检查时的「仓库内」已经不成立。写入前重新解析一次并要求真实目标与检查时完全一致，
    // 变了就一次都不写。这里必须如实说明：这不是绝对保证，真正的原子性需要目录句柄/相对写入，
    // 当前 Node.js 跨平台能力做不到，本实现的作用是把竞态窗口压到「一次 realpath 到一次 write」之间，
    // 并保证「目标变了就不写」，而不是宣称彻底消除 TOCTOU。
    const recheck = resolveWorkspacePath(rootPath, finding.file);
    if (!recheck.ok || !sameWorkspacePath(recheck.real, target.real)) {
      const err = httpError(
        409,
        `修复目标在生成补丁期间发生变化，已中止写入：${finding.file}` +
          `${recheck.ok ? '' : `（${recheck.reason}）`}`,
        'path_changed',
      );
      err.finding = finding;
      throw err;
    }

    // 修复次数在这里才计入：安全读取已通过、补丁已生成、写入前复算仍指向同一真实目标。
    // 之前任何一步失败都不会走到这里，也就不会消耗自动修复轮次；纯预览更早在上面就 return 了。
    if (input.apply) {
      finding =
        store.bumpRepairAttempt(finding.id, {
          by: input.agent || 'auto-fix',
          reason: '应用自动修复补丁',
        }) || finding;
      // base 在补丁生成时就构造好了，这里同步一次，避免返回体/错误体里报的是旧轮次
      base.finding = finding;
    }

    const backup = backupFile(abs, config.dataDir);
    try {
      fs.writeFileSync(abs, patched.text, 'utf8');
    } catch (writeErr) {
      // 写盘失败绝不能继续往下走（否则会报告「已修复」）。已写坏的部分按备份尽力还原。
      let restored = false;
      try {
        fs.copyFileSync(backup, abs);
        restored = fs.readFileSync(abs, 'utf8') === before;
      } catch {
        restored = false;
      }
      const err = httpError(
        500,
        `写入失败（${writeErr?.code || writeErr?.message || 'unknown'}），未标记为已修复` +
          `${restored ? '；已按备份还原原文件' : `；请按备份手动回退：${backup}`}`,
        'write_failed',
      );
      err.finding = finding;
      err.backup = backup;
      err.restored = restored;
      throw err;
    }
    // R34-U：写入后回读一次，确认「真正被改的文件」就是「本次审查的那个文件」。
    // 回读不一致说明路径在校验后被换掉（符号链接/并发写入），此时既不能报告成功，
    // 也不能把意见置为 fixed。
    let written = null;
    try {
      written = fs.readFileSync(abs, 'utf8');
    } catch {
      written = null;
    }
    if (written !== patched.text) {
      const err = httpError(
        409,
        `写入后校验失败：${finding.file} 的实际内容与补丁不一致，已中止且未标记为已修复（备份：${backup}）`,
        'write_verification_failed',
      );
      err.finding = finding;
      err.backup = backup;
      throw err;
    }
    const selfCheck = runSelfCheck({
      rootPath,
      relFile: finding.file,
      content: patched.text,
      backupPath: backup,
      before,
    });
    if (!selfCheck.ok) {
      // 自检不过就不进入复检、也不置为 fixed：坏补丁留在原地，等人工按备份回退
      return {
        ...base,
        applied: true,
        closed: false,
        backup,
        selfCheck,
        review: null,
        note: `自检${describeSelfCheck(selfCheck)}；可用备份回退：${backup}`,
      };
    }
    const summary = await reviewChange({
      file: finding.file,
      repo: finding.repo || undefined,
      rootPath,
      content: patched.text,
      trigger: 'fix',
      agent: 'assistant',
    });
    const stillOpen = store.listFindings({ status: FINDING_STATUS.OPEN }).find((f) => f.id === finding.id);
    if (!stillOpen) store.setStatus(finding.id, FINDING_STATUS.FIXED);
    const next = store.listFindings({}).find((f) => f.id === finding.id) || finding;
    onEvent?.({ type: 'status', finding: next });

    return {
      ...base,
      applied: true,
      closed: !stillOpen,
      backup,
      selfCheck,
      review: {
        created: summary.created,
        updated: summary.updated,
        resolved: summary.resolved,
        notes: summary.notes,
      },
    };
  }

  return {
    reviewChange,
    fixFinding,
    injectFindings,
    enqueue,
    queueSnapshot,
    costs: (limit) => cost.summary(limit),
    gate,
    budget: () => budget.snapshot(),
    repos: (options) => registry.list(options),
    rescanRepos: () => registry.rescan(),
    registry,
  };
}

const LANG_BY_EXT = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.cs': 'csharp',
  '.php': 'php',
  '.rb': 'ruby',
  '.css': 'css',
  '.scss': 'scss',
  '.html': 'html',
  '.json': 'json',
  '.sql': 'sql',
  '.md': 'markdown',
};

function guessLanguage(file) {
  const ext = String(file || '')
    .toLowerCase()
    .slice(String(file || '').lastIndexOf('.'));
  return LANG_BY_EXT[ext] || '';
}
