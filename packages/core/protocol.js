/**
 * 共享协议：纵横 daemon / Trae 扩展 / MCP server 三方共用的常量与工具函数。
 * 零依赖，纯 ESM。
 */

export const PROTOCOL_VERSION = '0.1.0';

export const DEFAULT_PORT = 43117;

/** 严重级别（排序用，越小越严重） */
export const SEVERITY = {
  BLOCKER: 'blocker',
  MAJOR: 'major',
  MINOR: 'minor',
  NIT: 'nit',
};

const SEVERITY_ORDER = {
  blocker: 0,
  major: 1,
  minor: 2,
  nit: 3,
};

/**
 * Finding 状态机（升级版）：
 * open → acknowledged → in_progress → pending_verification → fixed / wont_fix / false_positive
 * - pending_verification：代码上已不再复现，但还需要验证或人工确认才能收口（重大问题必须走这一步）
 * - wont_fix / false_positive：人工明确不修 / 判为误报
 * - dismissed：历史数据兼容值，语义等同 false_positive，新写入不再使用
 */
export const FINDING_STATUS = {
  OPEN: 'open',
  ACKED: 'acked',
  IN_PROGRESS: 'in_progress',
  PENDING_VERIFICATION: 'pending_verification',
  FIXED: 'fixed',
  WONT_FIX: 'wont_fix',
  FALSE_POSITIVE: 'false_positive',
  DISMISSED: 'dismissed',
};

/** 兼容旧值：老数据里写的是 acknowledged，读出时统一到 acked */
export function normalizeStatus(status) {
  const value = String(status || '')
    .trim()
    .toLowerCase();
  if (!value) return FINDING_STATUS.OPEN;
  if (value === 'acknowledged') return FINDING_STATUS.ACKED;
  return value;
}

/** 仍需继续跟踪的状态（待办、门禁、去重都按这组算） */
export const ACTIVE_STATUSES = Object.freeze([
  FINDING_STATUS.OPEN,
  FINDING_STATUS.ACKED,
  FINDING_STATUS.IN_PROGRESS,
  FINDING_STATUS.PENDING_VERIFICATION,
]);

export function isActiveStatus(status) {
  return ACTIVE_STATUSES.includes(normalizeStatus(status));
}

/** 终态：不再出现在待办里 */
export const TERMINAL_STATUSES = Object.freeze([
  FINDING_STATUS.FIXED,
  FINDING_STATUS.WONT_FIX,
  FINDING_STATUS.FALSE_POSITIVE,
  FINDING_STATUS.DISMISSED,
]);

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(normalizeStatus(status));
}

/**
 * 审查引擎本轮的执行结果。
 * 只有 complete 才允许据此判定「旧意见不再复现」；failed / timeout / skipped / partial 一律不构成修复证据。
 */
export const ENGINE_STATUS = {
  COMPLETE: 'complete',
  PARTIAL: 'partial',
  SKIPPED: 'skipped',
  FAILED: 'failed',
  TIMEOUT: 'timeout',
};

/**
 * 内容版本指纹（纯 JS，零依赖）：用于判断「意见针对的代码版本」与「本次审查版本」是否同一份。
 * 代码版本没变时，「未复现」只是抖动，不能算修好。
 */
export function contentHash(text) {
  const source = String(text || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    h1 = ((h1 ^ code) * 16777619) >>> 0;
    h2 = ((h2 + code) * 2654435761) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/** 审查类别 */
export const CATEGORY = {
  LOGIC: 'logic',
  SECURITY: 'security',
  PERF: 'perf',
  TYPE: 'type',
  TEST: 'test',
  STYLE: 'style',
  ARCH: 'arch',
};

export function severityRank(severity) {
  return SEVERITY_ORDER[severity] ?? 99;
}

function normalizeMessage(message) {
  return String(message || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 120);
}

/**
 * 去重指纹：同一文件、同一规则、语义相近的提示、相近行号视为同一条。
 * 行号按 5 行为一档聚簇，避免代码整体下移后重复报警。
 */
export function findingFingerprint(finding) {
  const file = String(finding.file || '')
    .replace(/\\/g, '/')
    .toLowerCase();
  const rule = String(finding.rule || '').toLowerCase();
  const msg = normalizeMessage(finding.message);
  const lineBucket = finding.line ? Math.floor(Number(finding.line) / 5) : -1;
  // 协同区多仓库：不同仓库可能有同名相对路径，仓库名参与指纹避免互相覆盖；
  // 无 repo（单仓库模式 / 历史数据）时保持原指纹，既有 JSONL 数据不被判成新条目
  const repo = String(finding.repo || '')
    .trim()
    .toLowerCase();
  const base = `${file}|${rule}|${msg}|${lineBucket}`;
  return repo ? `${repo}|${base}` : base;
}

/** 生成稳定 ID */
export function makeId(prefix = 'f') {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/** 规则注入文件的区块标记，扩展与 daemon 共用，保证幂等重写 */
export const RULES_MARKER_BEGIN = '<!-- ZONGHEN:BEGIN -->';
export const RULES_MARKER_END = '<!-- ZONGHEN:END -->';

export const DEFAULT_RULES_PATH = '.trae/rules/assistant-review.md';

/** 单条 finding 渲染为可直接交给 Trae agent 的待办行 */
export function renderFindingForAgent(finding) {
  // 行号取 lineStart/lineEnd（旧数据只有 line，此处自动等价）；多行问题写成 a-b 区间，
  // 让接手修复的 Agent 一眼看到范围，不必再靠 message 里的文字去找
  const start = finding.lineStart ?? finding.line;
  const end = finding.lineEnd ?? finding.line;
  const span = start && end && end !== start ? `${start}-${end}` : start;
  const loc = span ? `${finding.file}:${span}` : finding.file;
  const sev = String(finding.severity || 'minor').toUpperCase();
  const fix = finding.suggestion ? ` 修复建议：${finding.suggestion}` : '';
  // 影响只在这条意见确实写了影响时才带上，避免在待办清单里堆「影响：(无)」这类噪音
  const impact = finding.impact ? ` 影响：${finding.impact}` : '';
  // 一键修复入口：短 id 足以唯一定位；不带 apply 为预览，带 apply 落地
  const cmd = finding.id ? ` · 一键修复：\`npm run fix -- ${String(finding.id).slice(0, 8)} apply\`` : '';
  return `- [${sev}][${finding.category || 'logic'}] ${loc} ${finding.message}${fix}${impact}${cmd}`;
}
