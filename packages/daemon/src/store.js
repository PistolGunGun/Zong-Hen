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
 * 对外诊断里的路径占位符（R33-NEW-1）。
 * 诊断必须能说清「哪个文件的第几行坏了」，但不需要说明「这台机器的哪个目录」；
 * 统一替换成这个占位符，避免用户目录、项目目录、盘符随 API/日志/界面外泄。
 */
const DIAG_PATH_PLACEHOLDER = '<path>';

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
/**
 * Store 读取状态（R33）。
 *
 * 旧实现 _readLines() 是 `try { ... } catch { return [] }`：任何异常都退化成空数组，
 * 于是「文件读不到」「权限不足」「磁盘 I/O 失败」和「文件里确实没有数据」在调用方看来完全一致。
 * Finding 索引静默变空 → 门禁查不到阻塞项 → 判定 pass：把读失败伪装成「没有问题」，
 * 比漏报更危险。因此读取结果必须显式带状态，不允许用空数组承载未知。
 */
export const STORE_READ_STATE = Object.freeze({
  MISSING: 'missing',
  READABLE: 'readable',
  READ_FAILED: 'read_failed',
  INVALID_DATA: 'invalid_data',
});

/** 不可信读取状态：既不能当空库，也不能当完整库 */
const UNTRUSTED_READ_STATES = new Set([STORE_READ_STATE.READ_FAILED, STORE_READ_STATE.INVALID_DATA]);

/**
 * Store 可用性（R33-NEW-1）。
 *
 * 只有两个数据文件都可信时才可能是 READY。区分两种降级原因不是为了好看：
 * - DEGRADED_READ_FAILED：文件读不到，历史里到底有什么完全未知，任何写入都可能覆盖或
 *   基于不完整的历史分配序号；
 * - DEGRADED_INVALID_DATA：文件读到但有损坏行或非法记录结构，历史里已知存在不可解析部分，
 *   此时内存索引一定不完整，序号与去重判断同样不可信。
 * 两种都必须让写入与序号分配失败关闭，区别只在排查方向。
 */
export const STORE_STATE = Object.freeze({
  READY: 'ready',
  DEGRADED_READ_FAILED: 'degraded_read_failed',
  DEGRADED_INVALID_DATA: 'degraded_invalid_data',
  // R37-25-02：写入失败导致的降级。与读取降级分开，因为排查方向完全不同：
  // 读取降级是「磁盘上有什么不知道」，写入降级是「磁盘与内存现在是否一致不知道」。
  DEGRADED_WRITE_FAILED: 'degraded_write_failed',
});

/** 记录级异常类型：区分「连 JSON 都不成立」和「JSON 成立但记录结构非法」 */
export const STORE_RECORD_ERROR = Object.freeze({
  INVALID_JSON: 'invalid_json',
  INVALID_RECORD: 'invalid_record',
});

/** 普通记录：排除 null、数组、字符串、数字等「JSON 合法但不是对象」的形态 */
function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 诊断用的错误摘要。
 *
 * 诊断要能定位故障（错误码 + 可读原因），但不该把用户的绝对路径带进接口响应。
 * 这里只保留错误语义，把绝对路径统一换成占位符，并截断过长内容。
 *
 * R33-19（第十九轮定向修复）：原实现用 `[^\s'"]` 取路径主体，遇到空格即停止匹配，
 * 含空格的目录（`D:\My Projects\...`、`/home/user name/...`、`\\srv\team share\...`）
 * 只脱敏了首段，后半段（项目名、用户名尾段、共享名）照样外泄。
 *
 * 现改为「路径段 + 结束边界」模型，而不是放宽成一个大正则：
 * - 路径段内部允许空格，但只有「整段 token 之后紧跟分隔符」时才把这段算进路径；
 *   于是 `D:\My Projects\ZongHen\data.jsonl because access was denied` 会在
 *   `data.jsonl` 处收尾，后面的 `because access was denied` 原样保留；
 * - 引号包裹的内容先整体判定（Node 的 fs 错误固定是 `..., open '...'` 形式），
 *   避免空格带来的边界歧义；
 * - 替换顺序为 引号 → file:// → UNC → 盘符 → 相对路径 → POSIX，
 *   保证 UNC 不被当成 POSIX、盘符不被截断、混合斜杠不残留。
 * - 判定只认结构特征（盘符+分隔符、`\\` 开头、`/` 开头、`./`、`../`、`file://`），
 *   所以 `C: drive information is unavailable`、`file format is invalid`、
 *   `The user name contains spaces` 这类普通文本不会被误伤。
 */

/**
 * R33-25（第二十一轮）：路径脱敏由「正则 + 描述词截断」改为「结构扫描 + 安全降级」。
 *
 * 旧策略的根本缺陷是把英文描述词表当成路径结束判据：合法目录名只要与描述词同名
 * （`D:\data\my error`、`D:\data\my file`、`D:\data\my and folder`），就会被判成句子边界，
 * 路径提前收尾，后半段原样进诊断响应；同时还有固定的空格段上限（3 段），更长的路径同样残留。
 * 继续扩充词表只是把缺陷推给下一个词，收敛不了。
 *
 * 新策略两步，都不依赖词表：
 *
 * ① 结构扫描（决定路径范围的上界，安全优先）
 *    - 起点只认结构信号：`X:\`、`X:/`、`\\host`、`/`、`./`、`../`、`file://`；
 *    - 从起点逐字符往后走，空格、括号、方括号、逗号、冒号都是合法文件名的一部分；
 *    - 只在明确的句子边界停下：引号/换行、未配对的 `)` `]` `}`、`,` `;` `:` `.` 后紧跟空格或串尾，
 *      以及「空格之后出现新的路径起点」。
 *    扫描得到的是路径**可能的最长范围**：宁可多吞，也不让路径片段落在外面。
 *
 * ② 尾部描述裁剪（在①的范围内做可读性优化，条件不满足就放弃）
 *    - 只有路径尾部是「两个及以上连续描述词」时，才把这段还给文本；
 *    - 单个描述词一律不裁 —— `D:\data\my error` 里 `error` 就是目录名的一部分，
 *      裁掉它等于把路径留给诊断响应，这正是旧策略翻车的地方；
 *    - 裁剪点必须落在合法路径末尾（不能停在裸分隔符上），否则放弃裁剪。
 *
 * 取舍写在明处：路径不泄露 > 诊断文本完整。被判为「可能属于路径」的内容一律脱敏，
 * 代价是 `D:\data\my folder permission denied` 这类输入的描述会被一并吞掉。
 */

/** 引号包裹的内容（单引号或双引号），用于整体判定与整体替换 */
const RE_QUOTED = /'([^'\r\n]*)'|"([^"\r\n]*)"/g;

/**
 * R33-21-01：不再保留描述词表。
 *
 * 词表无法区分「合法目录名」与「错误描述」：`D:\data\my permission denied` 与
 * `D:\data\my folder permission denied` 结构同形，前者的两个词就是目录名本身，
 * 后者才是错误描述。只要用词表裁剪，前一种输入必然留下路径片段——等于用泄露换可读性。
 * 因此尾部边界只由结构事实决定（见 scanPathBodyEnd），判不出来时整体并入路径。
 */

/**
 * 路径起点：只认结构，不认关键词。
 * 前置 `(?<![\w.:\/])` 挡住 URL（`https://host/a/b`）与 MIME（`application/json`）里
 * 不作为路径起点的斜杠；`file:` 单独一个分支，替换时连协议前缀一起吞掉。
 */
const RE_PATH_START = /(?<![\w.:\/])(?:file:\/{2,3}|\\\\|[A-Za-z]:[\\/]|\.\.?[\\/]|\/(?!\/))/gi;

/**
 * 多路径之间的连接词：只用于识别「两条路径中间的语法连接词」，
 * `.../a.js and .../b.js` 里的 `and` 留给文本，不并入路径。
 * 这是语法判定而非描述词截断：路径内部的 `and`（`D:\data\my and folder`）后面不接新路径起点，
 * 照常并入路径，不会因为撞词表被截断。
 */
const PATH_JOIN_WORDS = new Set(['and', 'or', 'nor', 'but', 'then']);

/** 分组起始符到配对闭合符的映射：混合括号路径必须按类型配对（R33-24-01） */
const BRACKET_CLOSER = Object.freeze({ '(': ')', '[': ']', '{': '}' });

/**
 * 下标 index 处是否是一条新路径的起点（判断「空格之后是不是下一条路径」）。
 * URL 也算起点：`.../a.js and https://x/y` 里的 `and` 是连接词，URL 不是路径。
 */
function isPathStartAt(text, index) {
  if (index >= text.length) return false;
  if (text.startsWith('\\\\', index)) return true;
  if (text[index] === '/') return true;
  if (/^[A-Za-z]:[\\/]/.test(text.slice(index, index + 3))) return true;
  if (text[index] === '.' && /^\.\.?[\\/]/.test(text.slice(index, index + 3))) return true;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text.slice(index, index + 48))) return true;
  return false;
}

/**
 * 逗号/分号/冒号之后（已经跟了空格）还有没有路径内部的分隔符。
 * 有 → 标点属于文件名（`\\srv\share, old;team\a.jsonl`）；没有 → 标点是句子标点。
 * 遇到「空格之后的新路径起点」立即收手，`a.jsonl; /tmp/b` 里的分号不会被当成路径内标点。
 */
function hasSeparatorAhead(text, from) {
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '\n' || ch === '\r') return false;
    if (ch === '\\' || ch === '/') {
      const prev = text[i - 1];
      if (i === from || prev === ' ' || prev === '\t') return false;
      return true;
    }
  }
  return false;
}

/**
 * 从 bodyStart 开始扫描路径主体，返回路径「可能结束」的位置。
 *
 * 边界只认结构，且分「分组外」与「分组内」两套规则。
 *
 * 分组外（不在任何括号/方括号/花括号内）：
 * - 引号/换行、不在任何分组内的孤立 `)` `]` `}`、`,` `;` `:` `.` 之后紧跟空格或串尾；
 * - 空格之后出现新的路径起点；
 * - 末段已带扩展名时，其后的孤立词视为描述（`... d.jsonl failed`）——
 *   这条依赖「扩展名」这个结构事实，不是靠词表猜；
 * - 空格之后紧跟 `(` `[` `{` 一律并入路径：`report.json (final)`、
 *   `report.json [backup]` 都可能是完整文件名，仅凭「有扩展名 + 括号闭合 +
 *   闭合后是边界」无法证明路径已经结束（R33-22-01 / R33-22-02）。
 *
 * 分组内（有类型的括号分组栈非空）：
 * - 除引号与换行外一律按路径内容吞掉：空格、标点、扩展名都不构成边界。
 *   括号里的任何字符都可能是路径名的一部分，提前收手就是把路径片段漏进诊断响应；
 * - 分组按类型配对：只有与栈顶配对的闭合符才闭合分组，其他类型的闭合符属于路径名字符。
 *   若改用三个独立深度计数器，`(a]secret).json` 里的 `]` 会被当成边界提前截断，
 *   路径尾部 `secret).json` 整段漏进诊断响应（R33-24-01）。
 *
 * 未闭合的括号同样吞到串尾；识别不出的内容一律留在路径内。
 * 取舍固定为「宁可多吞描述，不可漏出路径」，不靠任何描述词表猜边界。
 */
function scanPathBodyEnd(text, bodyStart) {
  const length = text.length;
  let index = bodyStart;
  // 有类型分组栈：只有与栈顶配对的闭合符才闭合分组。
  // 混合括号下其他类型的闭合符属于路径名字符，不能当边界（R33-24-01）。
  const groupStack = [];
  let hasExtension = false;
  const insideGroup = () => groupStack.length > 0;
  while (index < length) {
    const ch = text[index];
    if (ch === "'" || ch === '"' || ch === '\n' || ch === '\r') break;
    if (ch === ' ' || ch === '\t') {
      let next = index;
      while (next < length && (text[next] === ' ' || text[next] === '\t')) next += 1;
      if (next >= length) {
        index = next;
        break;
      }
      // 分组内：空格与后续词都是路径名的一部分，不做任何边界判断
      if (insideGroup()) {
        index = next;
        continue;
      }
      // 分组外的括号族起始符：默认属于路径名（`report.json (final)`、`report.json [backup]`）
      if (text[next] === '(' || text[next] === '[' || text[next] === '{') {
        index = next;
        continue;
      }
      if (isPathStartAt(text, next)) break;
      let wordEnd = next;
      while (wordEnd < length && text[wordEnd] !== ' ' && text[wordEnd] !== '\t'
        && text[wordEnd] !== "'" && text[wordEnd] !== '"') wordEnd += 1;
      const word = text.slice(next, wordEnd);
      // 词尾紧跟分隔符：是含空格的目录名（`My Projects\src`），属于路径
      if (text[wordEnd] === '\\' || text[wordEnd] === '/') {
        index = next;
        continue;
      }
      // 末段已带扩展名，后面又出现不接分隔符的孤立词：是描述，还给文本
      if (hasExtension) break;
      // 两条路径中间的连接词（`a.js and D:\b.js`）：留给文本
      if (PATH_JOIN_WORDS.has(word.toLowerCase())) {
        let afterWord = wordEnd;
        while (afterWord < length && (text[afterWord] === ' ' || text[afterWord] === '\t')) afterWord += 1;
        if (afterWord > wordEnd && afterWord < length && isPathStartAt(text, afterWord)) break;
      }
      index = next;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      groupStack.push(BRACKET_CLOSER[ch]);
      index += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (groupStack.length > 0) {
        // 分组内：与栈顶配对才闭合分组，不配对的闭合符是路径名字符
        if (groupStack[groupStack.length - 1] === ch) groupStack.pop();
        index += 1;
        continue;
      }
      // 无分组时的孤立闭合符：`)` `]` 直接结束路径，`}` 沿用逗号族边界规则
      if (ch !== '}') break;
      const next = index + 1;
      if (next >= length || text[next] === ' ' || text[next] === '\t') {
        if (!hasSeparatorAhead(text, next)) break;
      }
      index += 1;
      continue;
    }
    // 分组内：标点与扩展名都不构成边界
    if (insideGroup()) {
      index += 1;
      continue;
    }
    if (ch === ',' || ch === ';' || ch === ':') {
      const next = index + 1;
      if (next >= length || text[next] === ' ' || text[next] === '\t') {
        if (!hasSeparatorAhead(text, next)) break;
      }
    } else if (ch === '.') {
      const next = index + 1;
      if (next >= length || text[next] === ' ' || text[next] === '\t') break;
      hasExtension = true;
    } else if (ch === '\\' || ch === '/') {
      hasExtension = false;
    }
    index += 1;
  }
  return index;
}

/** 逐条定位路径并替换成 `<path>`：结构扫描定范围，不做词表裁剪（R33-21-01） */
function redactPaths(text) {
  let output = '';
  let cursor = 0;
  RE_PATH_START.lastIndex = 0;
  let match = RE_PATH_START.exec(text);
  while (match !== null) {
    const start = match.index;
    if (start < cursor) {
      match = RE_PATH_START.exec(text);
      continue;
    }
    const bodyStart = start + match[0].length;
    const end = scanPathBodyEnd(text, bodyStart);
    if (end <= bodyStart) {
      match = RE_PATH_START.exec(text);
      continue;
    }
    output += `${text.slice(cursor, start)}<path>`;
    cursor = end;
    RE_PATH_START.lastIndex = end;
    match = RE_PATH_START.exec(text);
  }
  output += text.slice(cursor);
  return output;
}

/**
 * 引号里的内容是否整体是文件系统路径。
 * 只认结构特征，不认关键词，避免把普通文本（含引号的英文句子）整体抹掉。
 */
function looksLikeFilesystemPath(value) {
  const text = String(value ?? '').trim();
  if (!text) return false;
  if (/^[A-Za-z]:[\\/]/.test(text)) return true; // C:\ 或 C:/
  if (/^\\\\[^\\/]/.test(text)) return true; // \\server
  if (/^file:\/{2,3}/i.test(text)) return true; // file://
  if (/^\.\.?[\\/]/.test(text)) return true; // ../ 或 ./
  if (/^\/(?!\/)/.test(text)) return true; // /home 等 POSIX 绝对路径
  return false;
}

function sanitizeErrorMessage(message) {
  let text = String(message ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  text = text.replace(RE_QUOTED, (whole, single, double) =>
    looksLikeFilesystemPath(single ?? double ?? '') ? '<path>' : whole,
  );
  // 结构扫描 + 尾部描述裁剪，边界判据与取舍见 redactPaths 上方说明
  text = redactPaths(text);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/**
 * Finding 记录结构校验（R33-NEW-2）。
 *
 * JSON.parse 成功只说明这一行是合法 JSON，`null`、`[...]`、`{"message":"missing id"}`、
 * `{"id":123}` 同样能解析。旧实现 `if (!f || !f.id) continue` 把这些记录静默跳过，
 * 结果就是「文件里有东西，索引里没有」——又回到了读失败伪装成没问题。
 *
 * 校验边界刻意收在「记录身份 + 关键结构字段」：
 * - id 是记录身份，必须是非空字符串，缺失或类型错误即不可信；
 * - fingerprint/file/status 参与去重与定位，存在时必须是字符串；
 * - 行号字段存在时必须是数字（或数字字符串，兼容旧库）；
 * - 序号类字段（lastSeenSeq/seq）保持宽容：脏值按 0 处理（seqOf 已兜底），
 *   不能因为历史序号不干净就把整条意见丢掉。
 */
export function validateFindingRecord(raw) {
  if (!isPlainRecord(raw)) {
    const actual = raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw;
    return {
      ok: false,
      errorCode: STORE_RECORD_ERROR.INVALID_RECORD,
      errorMessage: `finding 记录不是对象（实际 ${actual}）`,
    };
  }
  if (typeof raw.id !== 'string' || raw.id.trim() === '') {
    const actual = raw.id === undefined ? 'undefined' : `${typeof raw.id}`;
    return {
      ok: false,
      errorCode: STORE_RECORD_ERROR.INVALID_RECORD,
      errorMessage: `finding 记录缺少合法的 id（id 实际 ${actual}）`,
    };
  }
  for (const key of ['fingerprint', 'file', 'status']) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      return {
        ok: false,
        errorCode: STORE_RECORD_ERROR.INVALID_RECORD,
        errorMessage: `finding 记录字段 ${key} 类型非法（实际 ${typeof value}）`,
      };
    }
  }
  for (const key of ['line', 'lineStart', 'lineEnd', 'endLine']) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    const numeric = typeof value === 'number' ? Number.isFinite(value) : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
    if (!numeric) {
      return {
        ok: false,
        errorCode: STORE_RECORD_ERROR.INVALID_RECORD,
        errorMessage: `finding 记录字段 ${key} 不是合法行号（实际 ${typeof value}）`,
      };
    }
  }
  return { ok: true, errorCode: null, errorMessage: null };
}

/** Change 记录结构校验（R33-NEW-2）：id 为审查回合身份，缺失/类型错误同样不可静默跳过 */
export function validateChangeRecord(raw) {
  if (!isPlainRecord(raw)) {
    const actual = raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw;
    return {
      ok: false,
      errorCode: STORE_RECORD_ERROR.INVALID_RECORD,
      errorMessage: `change 记录不是对象（实际 ${actual}）`,
    };
  }
  if (typeof raw.id !== 'string' || raw.id.trim() === '') {
    const actual = raw.id === undefined ? 'undefined' : `${typeof raw.id}`;
    return {
      ok: false,
      errorCode: STORE_RECORD_ERROR.INVALID_RECORD,
      errorMessage: `change 记录缺少合法的 id（id 实际 ${actual}）`,
    };
  }
  for (const key of ['file', 'repo']) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      return {
        ok: false,
        errorCode: STORE_RECORD_ERROR.INVALID_RECORD,
        errorMessage: `change 记录字段 ${key} 类型非法（实际 ${typeof value}）`,
      };
    }
  }
  return { ok: true, errorCode: null, errorMessage: null };
}

/**
 * Store 数据不可读或不完整。
 *
 * 单独的错误类型是为了让调用方（门禁、接口）能区分「里面没有数据」和「读不出来」，
 * 从而失败关闭，而不是继续按空库判定。
 */
export class StoreUnavailableError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'StoreUnavailableError';
    this.code = 'store_unavailable';
    this.readState = detail.readState || STORE_READ_STATE.READ_FAILED;
    // 可用性状态与读取状态分开：读取状态说「哪个文件怎么坏的」，可用性说「Store 还能不能用」
    this.storeState = detail.storeState || STORE_STATE.DEGRADED_READ_FAILED;
    this.file = detail.file || '';
    this.line = detail.line ?? null;
    this.byteOffset = detail.byteOffset ?? null;
    this.errors = Array.isArray(detail.errors) ? detail.errors : [];
    // R37-25-02：写入失败明细单独挂，调用方不必解析 message 才能拿到错误码
    this.writeFailure = detail.writeFailure || null;
  }
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.findingsFile = path.join(dataDir, 'findings.jsonl');
    this.changesFile = path.join(dataDir, 'changes.jsonl');
    this.byFingerprint = new Map();
    this.changes = new Map();
    // R37-25-02：写入失败状态只存在于本进程生命周期内；重建 Store 时由 _replay() 以磁盘为准重置
    this.writeFailure = null;
    fs.mkdirSync(dataDir, { recursive: true });
    this._replay();
  }

  /**
   * 回放两个数据文件并确定 Store 可用性（R33-NEW-1/NEW-2/NEW-3）。
   *
   * 关键点：
   * - Findings 与 Changes 两个文件都必须检查，只查一个会让另一个文件的坏数据继续参与序号判断；
   * - JSON 合法但结构非法（null、数组、缺 id、id 类型错误）不再 `continue` 静默跳过，
   *   而是带着文件名与行号进入诊断，并把该文件标记为 INVALID_DATA；
   * - 合法记录仍然保留在内存索引里供诊断与人工排查，但索引不完整这一事实必须能从
   *   readState/degraded 看出来，查询与写入据此失败关闭；
   * - 全程只读：不重建、不覆盖、不删除、不「修复」原始 JSONL。
   */
  _replay() {
    let maxSeq = 0;
    const errors = [];
    const findingsRead = this._readLines(this.findingsFile);
    const changesRead = this._readLines(this.changesFile);
    errors.push(...findingsRead.errors, ...changesRead.errors);

    for (const entry of findingsRead.entries) {
      const verdict = validateFindingRecord(entry.value);
      if (!verdict.ok) {
        errors.push({
          file: path.basename(this.findingsFile),
          line: entry.line,
          byteOffset: entry.byteOffset,
          state: STORE_READ_STATE.INVALID_DATA,
          errorCode: verdict.errorCode,
          errorMessage: verdict.errorMessage,
        });
        continue;
      }
      try {
        const f = entry.value;
        // 旧库里的记录只有 message/suggestion 与单一 ts：回放时在内存里补齐标准字段，
        // 但不回写磁盘——旧行保持原样可追溯，指纹与修复通道也不因字段补充而漂移
        const normalized = normalizeFindingShape(f);
        this.byFingerprint.set(f.fingerprint || findingFingerprint(normalized), normalized);
        // R04：审查序号必须跨重启单调递增，否则新回合会被当成过期结果丢弃
        maxSeq = Math.max(maxSeq, seqOf(normalized.lastSeenSeq), seqOf(f.lastSeenSeq));
      } catch (err) {
        // 结构校验通过但归一化失败（例如状态字段无法归一）：同样属于数据不可信，记位置不静默丢弃
        errors.push({
          file: path.basename(this.findingsFile),
          line: entry.line,
          byteOffset: entry.byteOffset,
          state: STORE_READ_STATE.INVALID_DATA,
          errorCode: STORE_RECORD_ERROR.INVALID_RECORD,
          errorMessage: sanitizeErrorMessage((err && err.message) || err) || 'finding 记录归一化失败',
        });
      }
    }

    for (const entry of changesRead.entries) {
      const verdict = validateChangeRecord(entry.value);
      if (!verdict.ok) {
        errors.push({
          file: path.basename(this.changesFile),
          line: entry.line,
          byteOffset: entry.byteOffset,
          state: STORE_READ_STATE.INVALID_DATA,
          errorCode: verdict.errorCode,
          errorMessage: verdict.errorMessage,
        });
        continue;
      }
      const c = entry.value;
      this.changes.set(c.id, c);
      maxSeq = Math.max(maxSeq, seqOf(c.seq), seqOf(c.lastSeenSeq));
    }

    const findingsState = this._fileStateOf(findingsRead.state, errors, this.findingsFile);
    const changesState = this._fileStateOf(changesRead.state, errors, this.changesFile);
    this.readState = {
      findings: findingsState,
      changes: changesState,
      // 任一文件不可信，整个 Store 都不能被当成完整数据库
      degraded: UNTRUSTED_READ_STATES.has(findingsState) || UNTRUSTED_READ_STATES.has(changesState),
      storeState: this._storeStateOf(findingsState, changesState),
      files: {
        findings: this._fileDiagnostic(this.findingsFile, findingsState, findingsRead, errors),
        changes: this._fileDiagnostic(this.changesFile, changesState, changesRead, errors),
      },
      errors,
    };
    // 多个历史来源都要看：只恢复其中一个会让另一种记录把序号拉回低位
    this._seq = Math.max(seqOf(this._seq), maxSeq);
  }

  /** 文件级读取状态：读取本身失败优先；读到但记录有问题则降级为 INVALID_DATA */
  _fileStateOf(readState, errors, file) {
    if (readState === STORE_READ_STATE.READ_FAILED || readState === STORE_READ_STATE.MISSING) return readState;
    const name = path.basename(file);
    return errors.some((item) => item.file === name) ? STORE_READ_STATE.INVALID_DATA : STORE_READ_STATE.READABLE;
  }

  /**
   * 由两个文件的读取状态推导 Store 可用性。
   * 读取失败优先于数据损坏：读不到的破坏面更大（连有多少记录都不知道）。
   */
  _storeStateOf(findingsState, changesState) {
    const states = [findingsState, changesState];
    if (states.includes(STORE_READ_STATE.READ_FAILED)) return STORE_STATE.DEGRADED_READ_FAILED;
    if (states.includes(STORE_READ_STATE.INVALID_DATA)) return STORE_STATE.DEGRADED_INVALID_DATA;
    return STORE_STATE.READY;
  }

  /**
   * 单个数据文件的诊断明细（R33-NEW-3）。
   * 字段固定为 file（文件名，不含目录）、state、errorCode（原始系统错误码）、
   * errorMessage（脱敏摘要）、line/byteOffset（行级异常位置），便于差分定位，
   * 不允许压成一句「读取失败」。
   */
  _fileDiagnostic(file, state, read, errors) {
    const name = path.basename(file);
    const fileErrors = errors.filter((item) => item.file === name);
    if (state === STORE_READ_STATE.READ_FAILED) {
      return {
        file: name,
        state,
        errorCode: String((read.error && read.error.code) || 'UNKNOWN'),
        errorMessage: sanitizeErrorMessage(read.error && read.error.message) || '数据文件读取失败',
        line: null,
        byteOffset: null,
        errorCount: fileErrors.length,
      };
    }
    if (state === STORE_READ_STATE.MISSING) {
      return {
        file: name,
        state,
        errorCode: String((read.error && read.error.code) || 'ENOENT'),
        errorMessage: '数据文件尚不存在（正常空 Store 初始化）',
        line: null,
        byteOffset: null,
        errorCount: 0,
      };
    }
    const first = fileErrors[0];
    return {
      file: name,
      state,
      errorCode: first ? first.errorCode : null,
      errorMessage: first ? first.errorMessage : null,
      line: first ? first.line : null,
      byteOffset: first ? first.byteOffset : null,
      errorCount: fileErrors.length,
    };
  }

  /**
   * 读取 JSONL 并返回显式状态：{ state, entries, errors, error }。
   *
   * 语义约束（R33 / R33-NEW-3）：
   * - state 只可能是 MISSING / READABLE / READ_FAILED / INVALID_DATA；
   * - 正常空文件是 READABLE，不是读取失败；
   * - entries 只包含能被 JSON.parse 的行（带行号与字节偏移），不代表记录结构合法——
   *   结构校验在 _replay 里做，两层都要留痕；
   * - errors 逐条记录异常行：file（文件名）、line、byteOffset、state、errorCode、errorMessage，
   *   既不删除、也不改写、更不重建原始数据。
   */
  _readLines(file) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      return { state: this._readStateOfError(file, err), entries: [], errors: [], error: err };
    }
    const entries = [];
    const errors = [];
    const name = path.basename(file);
    let byteOffset = 0;
    const raw = text.split('\n');
    for (let index = 0; index < raw.length; index += 1) {
      const line = raw[index];
      const lineStart = byteOffset;
      byteOffset += Buffer.byteLength(line, 'utf8') + 1;
      if (line.trim().length === 0) continue;
      try {
        entries.push({ line: index + 1, byteOffset: lineStart, value: JSON.parse(line) });
      } catch (err) {
        // 只记录不修复：损坏行可能承载未知但有用的信息，删掉就再也查不出来
        errors.push({
          file: name,
          line: index + 1,
          byteOffset: lineStart,
          state: STORE_READ_STATE.INVALID_DATA,
          errorCode: STORE_RECORD_ERROR.INVALID_JSON,
          errorMessage: sanitizeErrorMessage((err && err.message) || err) || 'JSON 解析失败',
        });
      }
    }
    return {
      state: errors.length ? STORE_READ_STATE.INVALID_DATA : STORE_READ_STATE.READABLE,
      entries,
      errors,
      error: null,
    };
  }

  /**
   * 把读取异常翻译成读取状态。
   *
   * 只有「文件条目确实不存在 + 父目录结构正常」才算 MISSING（尚未初始化的空 Store）；
   * ENOTDIR / EACCES / EPERM / EIO / EMFILE / ENFILE 等一律 READ_FAILED——
   * 这些情况下文件可能就摆在原处，只是读不到，当成不存在等于假装数据没了。
   * ENOENT 也要再核验一次：悬空符号链接的目录条目在、内容读不到，不能当成 MISSING。
   */
  _readStateOfError(file, err) {
    const code = String((err && err.code) || '');
    if (code !== 'ENOENT') return STORE_READ_STATE.READ_FAILED;
    try {
      fs.lstatSync(file);
      // 条目在，但读不到内容：悬空链接/特殊文件，不是「尚未初始化」
      return STORE_READ_STATE.READ_FAILED;
    } catch (lstatErr) {
      if (String((lstatErr && lstatErr.code) || '') !== 'ENOENT') return STORE_READ_STATE.READ_FAILED;
    }
    let parent;
    try {
      parent = fs.statSync(path.dirname(file));
    } catch {
      // 父目录查不到（不存在、被删、路径组件异常）：不是正常初始化，不能当成空 Store
      return STORE_READ_STATE.READ_FAILED;
    }
    return parent.isDirectory() ? STORE_READ_STATE.MISSING : STORE_READ_STATE.READ_FAILED;
  }

  /**
   * 读取状态不可信时拒绝作答。
   *
   * 关键调用链：_readLines → _replay → Finding 索引 → listFindings → reviewer.gate。
   * 只要这里抛错，门禁就拿不到「0 条阻塞项」的结论，接口回落 500，
   * 编方提交被拦截（失败关闭），不会因为读不到数据而默认放行。
   */
  _assertReadable(operation = 'read') {
    this._raiseIfDegraded(operation);
  }

  /**
   * 写入与序号分配前的可用性门禁（R33-NEW-1）。
   *
   * 为什么写入也要拦：Store 不可用时历史数据未知或不完整，此时
   * - nextSeq() 分配出来的序号可能小于真实历史最大值 → 新回合被当成过期结果；
   * - upsertFindings 会按不完整索引判定「新问题」→ 同一问题重复入库、旧结论被覆盖；
   * - updateChange/setStatus/bumpRepairAttempt 会把决定写进一个已经不可信的库。
   * 因此一律失败关闭，不允许用空数组/0/null 之类返回值伪装成功。
   * readDiagnostics() 例外：诊断是排查入口，必须始终可读。
   */
  _assertReady(operation = 'write') {
    this._raiseIfDegraded(operation);
  }

  /**
   * 统一的拒绝出口：错误里带 Store 可用性、逐文件状态与脱敏原因，
   * 但不带绝对路径（诊断要能定位，接口不该泄露目录结构）。
   */
  _raiseIfDegraded(operation) {
    const state = this.readState || {};
    if (!state.degraded) return;
    // R37-25-02：写入失败优先报 —— 磁盘与内存的关系未知，比「读不到」更需要立即停手，
    // 若落到下面的读取分支会报成 degraded_read_failed，误导排查方向。
    if (state.storeState === STORE_STATE.DEGRADED_WRITE_FAILED || this.writeFailure) {
      const failure = this.writeFailure || state.writeFailure || {};
      const file = failure.file || '';
      const code = failure.errorCode ? `[${failure.errorCode}]` : '';
      const reason = failure.operation === 'serialize' ? '记录序列化失败' : '数据文件写入失败';
      throw new StoreUnavailableError(
        `Store 不可用（状态 ${STORE_STATE.DEGRADED_WRITE_FAILED}）：${file}${code} ${reason}` +
          `${failure.errorSummary ? `：${failure.errorSummary}` : ''}；拒绝执行 ${operation}`,
        {
          readState: state.findings || STORE_READ_STATE.READABLE,
          storeState: STORE_STATE.DEGRADED_WRITE_FAILED,
          file,
          writeFailure: { ...failure },
        },
      );
    }
    const untrusted = ['findings', 'changes'].filter((key) => UNTRUSTED_READ_STATES.has(state[key]));
    const storeState = state.storeState || STORE_STATE.DEGRADED_READ_FAILED;
    const detail = untrusted.map((key) => `${key}=${state[key]}`).join(', ');
    const reasons = untrusted
      .map((key) => {
        const info = (state.files || {})[key];
        if (!info) return null;
        const code = info.errorCode ? `[${info.errorCode}]` : '';
        const at = info.line ? ` 第 ${info.line} 行` : '';
        return `${info.file}${at}${code} ${info.errorMessage || ''}`.trim();
      })
      .filter(Boolean)
      .join('；');
    throw new StoreUnavailableError(
      `Store 不可用（状态 ${storeState}，${detail}）${reasons ? `：${reasons}` : ''}；拒绝执行 ${operation}`,
      {
        readState: state[untrusted[0]] || STORE_READ_STATE.READ_FAILED,
        storeState,
        file: untrusted[0] === 'changes' ? path.basename(this.changesFile) : path.basename(this.findingsFile),
        errors: state.errors || [],
      },
    );
  }

  /** 诊断入口：显式暴露读取状态与损坏行位置，供调用方区分「读失败」和「正常空库」 */
  readDiagnostics() {
    const state = this.readState || {};
    return {
      // R33-NEW-1（第十八轮收紧）：诊断要能定位「坏的是哪个文件」，但不能把本机绝对路径
      // （用户目录、项目目录、盘符）原样透出去 —— 诊断接口会经 API/日志/界面流转。
      // 目录一律换成固定占位符：不再输出最后一级目录名 —— 数据目录名可能由用户自定义、
      // 也可能等于项目名/仓库名，属于不必要的信息暴露；具体是哪个文件已由 files 的
      // basename、错误码、行号与字节偏移表达，定位能力不因此下降。
      dataDir: DIAG_PATH_PLACEHOLDER,
      findings: state.findings || STORE_READ_STATE.MISSING,
      changes: state.changes || STORE_READ_STATE.MISSING,
      degraded: Boolean(state.degraded),
      // 可用性状态：读失败与数据损坏分开报，调用方不必自己从两个文件状态里推
      storeState: state.storeState || STORE_STATE.READY,
      // 写入/序号是否可用：等价于 !degraded，显式给出来省得调用方自己取反算错
      writable: !state.degraded,
      // R37-25-02：写入失败明细 —— file 只给 basename，errorSummary 已脱敏，不含绝对路径
      writeFailure: this.writeFailure
        ? { ...this.writeFailure }
        : state.writeFailure
          ? { ...state.writeFailure }
          : null,
      // 逐文件诊断：file / state / errorCode / errorMessage / line / byteOffset / errorCount
      files: {
        findings: { ...(state.files && state.files.findings) },
        changes: { ...(state.files && state.files.changes) },
      },
      errors: (state.errors || []).map((item) => ({ ...item })),
      indexed: { findings: this.byFingerprint.size, changes: this.changes.size },
    };
  }

  /**
   * 进入写入失败（降级）状态（R37-25-02）。
   *
   * 为什么必须锁定整个 Store，而不是只让这一次调用失败：
   * appendFileSync 抛错时，进程内无法判断它到底写了没有 —— 可能一个字节都没落盘，
   * 也可能已经写进去才报错（EIO、磁盘配额、杀软拦截都可能这样）。既然结果不确定，
   * 就不能继续拿内存索引回答查询：内存里可能多出磁盘没有的记录，也可能少了磁盘已有的记录。
   * 因此这里一次性做四件事：
   * - 记录失败文件（basename）、失败环节、原始错误码与脱敏摘要，供 readDiagnostics 定位；
   * - 把 readState 标记为 degraded 且 storeState=DEGRADED_WRITE_FAILED，让所有读写入口失败关闭；
   * - 不碰内存索引（由各写入方法保证：先写盘成功，才 set Map）；
   * - 只保留 readDiagnostics() 可用，它不读索引，只报状态。
   * 恢复只有一条路：重新构造 Store，由 _replay() 以磁盘为准重建索引（R37-25-04）。
   */
  _enterWriteFailure(file, err, operation) {
    const serializeFailed = operation === 'serialize';
    // 序列化失败与磁盘追加失败必须分开：前者一个字节都没写，后者可能已经写进去了
    const errorCode = serializeFailed ? 'SERIALIZE_FAILED' : String((err && err.code) || 'UNKNOWN');
    const errorSummary =
      sanitizeErrorMessage((err && err.message) || err) || (serializeFailed ? '记录序列化失败' : '数据文件写入失败');
    const failure = {
      file: path.basename(String(file || '')),
      operation: serializeFailed ? 'serialize' : 'append',
      errorCode,
      errorSummary,
    };
    this.writeFailure = failure;
    const state = this.readState || {};
    state.degraded = true;
    state.storeState = STORE_STATE.DEGRADED_WRITE_FAILED;
    state.writeFailure = { ...failure };
    this.readState = state;
    return new StoreUnavailableError(
      `Store 不可用（状态 ${STORE_STATE.DEGRADED_WRITE_FAILED}）：${failure.file} ` +
        `${serializeFailed ? '记录序列化失败' : '写入失败'}[${errorCode}] ${errorSummary}；` +
        '已停止提供读写，需重新初始化 Store',
      {
        readState: state.findings || STORE_READ_STATE.READABLE,
        storeState: STORE_STATE.DEGRADED_WRITE_FAILED,
        file: failure.file,
        writeFailure: failure,
      },
    );
  }

  /**
   * 唯一的磁盘追加出口（R37-25-01）。
   * 成功返回之前不许动内存索引：调用方必须先把记录写进磁盘，拿到正常返回后才有资格 set Map。
   * 失败一律抛出并锁定 Store，绝不用「吞掉异常 + 返回成功」把写入失败伪装成写成功。
   */
  _append(file, obj) {
    // 已降级的 Store 不再接受任何写入：继续追加只会加深磁盘与内存的分歧
    this._assertReady('write');
    let payload;
    try {
      payload = JSON.stringify(obj) + '\n';
    } catch (err) {
      throw this._enterWriteFailure(file, err, 'serialize');
    }
    try {
      fs.appendFileSync(file, payload, 'utf8');
    } catch (err) {
      throw this._enterWriteFailure(file, err, 'append');
    }
  }

  recordChange(change) {
    // R33-NEW-1：数据不可信时写盘 = 往不确定的历史上追加，先失败关闭
    this._assertReady('recordChange');
    const record = { ...change, id: change.id || makeId('c'), ts: Date.now() };
    // R37-25-01：先写盘再提交内存 —— 顺序反了会出现「内存里有、磁盘上没有」的幽灵记录
    this._append(this.changesFile, record);
    this.changes.set(record.id, record);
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
    this._assertReady('updateChange');
    if (!id || !patch || typeof patch !== 'object') return null;
    const current = this.changes.get(id) || {};
    const next = { ...current, ...patch, id, ts: Number(patch.ts) || Date.now() };
    this._append(this.changesFile, next);
    this.changes.set(id, next);
    return next;
  }

  /**
   * 单调递增的审查回合序号。
   * 用于「旧审查结果不得覆盖新审查结果」的先后判断：同一指纹的两批结论，
   * 序号小的那批即使晚到磁盘也不能覆盖序号大的那批。
   */
  nextSeq() {
    // R33-NEW-1：历史最大序号可能藏在读不到/读坏的数据里，
    // 此时分配出来的序号可能小于真实最大值，让新回合被误判为过期结果。
    // 门禁必须在自增之前，拒绝时不得改动内存里的 _seq。
    this._assertReady('nextSeq');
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
    this._assertReadable('latestSeqForFile');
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
    // 索引不完整时「不存在同指纹」不代表真的不存在，写入会制造重复与覆盖，直接拒绝
    this._assertReady('upsertFindings');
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
          this._append(this.findingsFile, next);
          this.byFingerprint.set(fp, next);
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
        this._append(this.findingsFile, next);
        this.byFingerprint.set(fp, next);
        updated.push(next);
      } else {
        this._append(this.findingsFile, finding);
        this.byFingerprint.set(fp, finding);
        created.push(finding);
      }
    }
    return { created, updated, skipped, reopened, staleSkipped };
  }

  listFindings(filter = {}) {
    this._assertReadable('listFindings');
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
    this._assertReady('setStatus');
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
        this._append(this.findingsFile, next);
        this.byFingerprint.set(fp, next);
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
    this._assertReady('bumpRepairAttempt');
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
        this._append(this.findingsFile, next);
        this.byFingerprint.set(fp, next);
        return next;
      }
    }
    return null;
  }

  getChange(id) {
    this._assertReadable('getChange');
    return this.changes.get(id) || null;
  }

  /** 按时间倒序返回最近的变更记录（供协同台时间线与总览使用）。 */
  listChanges({ limit = 50, repo } = {}) {
    this._assertReadable('listChanges');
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
    // 读不到数据时返回 total:0 等于告诉调用方「没有问题」，比报错危险得多
    this._assertReady('stats');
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
