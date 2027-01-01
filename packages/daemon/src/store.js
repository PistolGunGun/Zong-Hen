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
 * R33-P2-3：路径内部可以包含括号、方括号、逗号、分号（都是合法文件名字符）。
 * token 只排除空白、引号与路径分隔符，边界改由「分隔符结构 + 末段形态 + 结束边界」三层判定，
 * 不再用字符黑名单截断 —— 否则含括号/逗号的路径只会脱敏前半段，后半段照样进诊断响应。
 */
const PATH_TOKEN = String.raw`[^\s\\/'"\r\n]+`;
/**
 * 路径段内的空格空隙：空格之后不能是新路径的起点（`\\`、`/`、`X:\`），
 * 否则 `open D:\a\b.jsonl and D:\c\d.jsonl failed` 会把两条路径连同中间的词吞成一段。
 */
const PATH_GAP = String.raw`[ ]+(?!\\\\|[\\/]|[A-Za-z]:[\\/])`;
/** 中间段：允许内部空格与合法标点，但必须由分隔符收尾，才认为「这段属于路径」 */
const PATH_SEGMENT = String.raw`${PATH_TOKEN}(?:${PATH_GAP}${PATH_TOKEN})*`;
/**
 * 末段·以扩展名收尾：普通描述不会以 `.jsonl` 这类扩展名结尾，
 * 因此允许含空格与标点（`file (1).jsonl`、`data file.jsonl`）。
 */
const PATH_TAIL_EXT = String.raw`(?:${PATH_TOKEN}(?:${PATH_GAP}${PATH_TOKEN})+\.[A-Za-z0-9]{1,12}|${PATH_TOKEN}\.[A-Za-z0-9]{1,12})`;
/**
 * R33-P2-3（第三次修复）：末段内部合法标点的三种「明确闭合」形态。
 * 只有标点成对出现（`report(final)`、`report[backup]`）或用逗号/分号把多个名字连成一个名字
 * （`report,secret`）时，才判定标点属于路径；标点之后若是空格，说明它是句子标点，
 * 交给 PATH_TRAIL 原样输出（`report.jsonl, permission denied` → `<path>, permission denied`）。
 */
const PATH_ATOM_CHAR = String.raw`[^\s\\/'"\r\n()\[\],;:]`;
const PATH_TAIL_PAREN = String.raw`(?:${PATH_ATOM_CHAR}*\([^\s\\/'"]*\))`;
const PATH_TAIL_BRACKET = String.raw`(?:${PATH_ATOM_CHAR}*\[[^\s\\/'"]*\])`;
const PATH_TAIL_JOIN = String.raw`(?:${PATH_ATOM_CHAR}+(?:[,;:]${PATH_ATOM_CHAR}+)+)`;
/**
 * 常见错误描述词：空格段命中这些词即判定为自然语言描述，不并入路径。
 *
 * R33-24（第二十轮）在原表基础上补充 access / is / are / was / were / be / been / has / have / had。
 * 补充依据只有两类：本轮必须覆盖的错误文本形态（`access failed`、`is missing`、`was not found`），
 * 以及 Node 文件系统错误消息里固定的系动词与助动词。这不是通用英文词表 ——
 * `my`、`data`、`backup`、`folder`、`Project` 这类常见目录名刻意不进表，
 * 否则合法目录名会被当成描述词截断，路径后半段反而漏出去。
 */
const PATH_DESC_WORDS = String.raw`not|found|denied|permission|failed|failure|error|missing|invalid|unknown|refused|unavailable|exists|and|or|but|cannot|unable|already|locked|timeout|directory|file|too|many|because|while|when|expected|actual|then|also|after|before|again|retry|aborted|access|is|are|was|were|be|been|has|have|had`;
/** 描述词负向前瞻：只有整词命中才算描述（`is` 不该命中 `island`），词后必须紧跟边界 */
const PATH_TAIL_WORD = String.raw`(?!(?:${PATH_DESC_WORDS})(?=$|[\s,;:)\]'"{}]))`;
/** 末段名字：允许体内出现标点，但末字符不得是句子标点（`,;:)]}.`），标点留给 PATH_TRAIL */
const PATH_NAME_SEG = String.raw`(?:[^\s\\/'"\r\n]*[^\s\\/'"\r\n,;:)\]\.])`;
/**
 * 末段·含空格但无扩展名（Windows / UNC）。
 *
 * R33-24（第二十轮）：原实现要求空格段的第一个字符不是小写字母，靠大小写区分「路径」与「自然语言」。
 * 这个前提不成立 —— Windows 文件系统允许目录名以任意大小写开头，于是
 * `D:\Users\alice\my folder` 只脱敏到 `my`，`folder` 直接进了诊断响应（`<path> folder`）。
 *
 * 现改为与 POSIX 末段同一套判据，不再看大小写：
 * - 空格段命中描述词（`permission`、`access`、`is`…）即停止并入，描述原样保留；
 * - 空格段之后紧跟路径分隔符，说明是下一段目录或下一条路径的起点，同样停止；
 * - 最多并入 3 个空格段：`D:\data\my big long folder` 这类三段以上英文目录名不会在中间被截断，
 *   而描述侧仍由描述词表兜住（`is missing`、`was not found`、`access failed` 均在第一个描述词处停止）。
 *
 * 能力边界：无引号、无扩展名的 Windows 路径与自然语言之间本就存在固有歧义。实测取舍是
 * 「宁可多并入，也不少并入」—— `D:\data\my folder backup` 会被整体当成路径（描述被并入），
 * 而 `D:\data\my folder extra words here` 在第三段之后收尾、尾部 `here` 仍会残留。
 * 两侧都无法做到同时正确，具体边界见本阶段报告「已知限制」。
 */
const PATH_TAIL_SPACED = String.raw`(?:${PATH_TOKEN}(?:${PATH_GAP}${PATH_TAIL_WORD}${PATH_NAME_SEG}(?![ ]*[\\/])){1,3})`;
/** 末段·裸名：最后一个字符不能是结束标点，标点留给 PATH_TRAIL 原样输出 */
const PATH_TAIL_BARE = String.raw`(?:[^\s\\/'"\r\n,;:)\]]*[^\s\\/'"\r\n,;:)\]\.])`;
/** 路径之后的结束标点：属于句子而不属于路径，替换时原样保留 */
const PATH_TRAIL = String.raw`[,;:)\].]*`;
/** 路径结束边界：空白、引号、括号、逗号分号冒号句号或串尾 */
const PATH_END = String.raw`(?=$|[\s'"()\[\]{},;.:])`;
/** Windows / UNC / 相对路径的末段：按「扩展名 → 成对标点 → 逗号分号连接 → 空格段 → 裸名」依次尝试 */
const PATH_TAIL_WIN = String.raw`(?:${PATH_TAIL_EXT}|${PATH_TAIL_PAREN}|${PATH_TAIL_BRACKET}|${PATH_TAIL_JOIN}|${PATH_TAIL_SPACED}|${PATH_TAIL_BARE})`;
/**
 * R33-P2-4（第三次修复）：POSIX 末段的连续空格段。
 * 第 1 个空格段无条件并入（`/report backup`、`/tmp/project backup`、`/My Folder`），
 * 但其后若紧跟路径分隔符说明下一条路径要开始，就停止并入（`/root and /home/...` 中的 `and`）。
 * 空格段若命中常见错误描述词（`permission`、`denied`、`failed`、`and`…），判定为自然语言描述并停止并入，
 * 因此 `/tmp/My Project permission denied` 只脱敏到 `My Project`，`permission denied` 原样保留。
 * 短段（`/tmp/a b c`）、大写段、含标点段（`final.json`、`(old)`、`[backup]`）照常并入。
 *
 * R33-24：描述词表与 PATH_NAME_SEG 已上移到 PATH_TAIL_SPACED 之前 —— Windows / UNC 末段
 * 与 POSIX 末段现在共用同一份边界判据，不再各自维护一套。
 */
const PATH_TAIL_FIRST_SEG = String.raw`(?:${PATH_GAP}${PATH_TAIL_WORD}${PATH_NAME_SEG}(?![ ]*[\\/]))`;
const PATH_TAIL_MORE_SEG = String.raw`(?:${PATH_GAP}${PATH_TAIL_WORD}${PATH_NAME_SEG}(?![ ]*[\\/]))`;
const PATH_TAIL_POSIX_SEG = String.raw`${PATH_TAIL_FIRST_SEG}?${PATH_TAIL_MORE_SEG}{0,2}`;
const PATH_TAIL_POSIX = String.raw`(?:${PATH_TAIL_EXT}|${PATH_TAIL_PAREN}|${PATH_TAIL_BRACKET}|${PATH_TAIL_JOIN}|${PATH_NAME_SEG}${PATH_TAIL_POSIX_SEG})`;

/** 引号包裹的内容（单引号或双引号），用于整体判定与整体替换 */
const RE_QUOTED = /'([^'\r\n]*)'|"([^"\r\n]*)"/g;
/** file:// 与 file:/// 形式：前缀和路径主体一起替换，避免留下 `fil<path>` 这种残形 */
const RE_FILE_URL = new RegExp(
  String.raw`\bfile:\/{2,3}(?:[A-Za-z]:[\\/](?:${PATH_SEGMENT}[\\/])*${PATH_TAIL_WIN}|(?:${PATH_SEGMENT}\/)*${PATH_TAIL_POSIX})(${PATH_TRAIL})${PATH_END}`,
  'gi',
);
/** UNC：`\\host\share\...`，host 段不含分隔符，其后允许含空格的共享名与子目录 */
const RE_UNC = new RegExp(
  String.raw`\\\\${PATH_TOKEN}[\\/](?:${PATH_SEGMENT}[\\/])*${PATH_TAIL_WIN}(${PATH_TRAIL})${PATH_END}`,
  'g',
);
/** Windows 盘符：要求 `X:` 后紧跟分隔符，且前面不是字母数字（排除 `file:` 之类的冒号词） */
const RE_DRIVE = new RegExp(
  String.raw`(?<![A-Za-z0-9])[A-Za-z]:[\\/](?:${PATH_SEGMENT}[\\/])*${PATH_TAIL_WIN}(${PATH_TRAIL})${PATH_END}`,
  'g',
);
/** 相对路径：`../` 与 `./` 开头，只有带分隔符时才判定为路径 */
const RE_RELATIVE = new RegExp(
  String.raw`(?<![\w\\])\.\.?[\\/](?:${PATH_SEGMENT}[\\/])*${PATH_TAIL_WIN}(${PATH_TRAIL})${PATH_END}`,
  'g',
);
/**
 * POSIX 绝对路径（R33-P2-4）：
 * ① 多级 + 末段（末段可含空格）；② 单级 `/root`、`/tmp`；③ 以分隔符结尾的目录 `/root/`。
 * 前置 `(?<![\w.:\/])` 同时挡住 URL（`//host/path`）与 `application/json` 这类词内斜杠。
 */
const RE_POSIX = new RegExp(
  String.raw`(?<![\w.:\/])(?:\/(?:${PATH_SEGMENT}\/)+${PATH_TAIL_POSIX}|\/${PATH_TAIL_POSIX}|(?:\/${PATH_SEGMENT}\/)+)(${PATH_TRAIL})${PATH_END}`,
  'g',
);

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
  // 路径本体换成 <path>，路径之外的结束标点（逗号、分号、右括号、句号）原样还回去
  const redact = (whole, trail) => `<path>${trail ?? ''}`;
  text = text.replace(RE_FILE_URL, redact);
  text = text.replace(RE_UNC, redact);
  text = text.replace(RE_DRIVE, redact);
  text = text.replace(RE_RELATIVE, redact);
  text = text.replace(RE_POSIX, redact);
  // 兜底：顺序替换后可能残留的「盘符 + 分隔符」片段（例如被引号截断的半段）再收一次，同样不吃尾标点
  text = text.replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/](?:[^\s'"()\[\],;]*[^\s'"()\[\],;.])?/g, '<path>');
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
  }
}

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
      // 逐文件诊断：file / state / errorCode / errorMessage / line / byteOffset / errorCount
      files: {
        findings: { ...(state.files && state.files.findings) },
        changes: { ...(state.files && state.files.changes) },
      },
      errors: (state.errors || []).map((item) => ({ ...item })),
      indexed: { findings: this.byFingerprint.size, changes: this.changes.size },
    };
  }

  _append(file, obj) {
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  }

  recordChange(change) {
    // R33-NEW-1：数据不可信时写盘 = 往不确定的历史上追加，先失败关闭
    this._assertReady('recordChange');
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
    this._assertReady('updateChange');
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
        this.byFingerprint.set(fp, next);
        this._append(this.findingsFile, next);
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
