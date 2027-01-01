import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { addedLinesOf } from './checkers.js';
import { ACTIVE_STATUSES, severityRank } from '../../core/protocol.js';

/**
 * 变更级上下文补全。
 *
 * 增量 diff 只有几十行，模型很容易因为缺上下文给出「想当然」的结论：
 * 看不到外层 try、看不到函数提前 return、看不到同名变量已被改写。
 * 这里把「变更行 ± radius」的代码、文件头部导入、变更处所在符号整理出来，
 * 既喂给 LLM 深审，也能直接作为人读的解释材料。
 *
 * 设计取舍：只补上下文，不做语义分析。宁可少给，不给错——任何一步失败都返回
 * available=false 并附原因，调用方按"没有上下文"继续，绝不阻塞审查。
 */

const IMPORT_PATTERN =
  /^\s*(?:import\s|export\s+[^;]*\bfrom\s|.*\brequire\s*\(|#include\s|using\s+\w|from\s+\w+\s+import)/;

const SYMBOL_PATTERN =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|def|func|interface|type|enum|struct)\s+([A-Za-z_$][\w$]*)/;

/* --------------------------------------------------------------------------
 * R34：工作区路径安全
 *
 * 旧判断是 `abs.startsWith(root + path.sep)`：只能证明「字符串在根目录下」。
 * 仓库里一个指向 C:/Users/xxx 的符号链接，字符串依然在仓库内，实际读写已经逃逸；
 * 父目录被换成符号链接、目标本身是悬空链接，也同样看不出来。
 *
 * 这里统一走五步，任何一步无法证明安全就失败关闭：
 *   1. 根目录规范化（先 realpath 到真实根，后续所有比较都对真实根做）
 *   2. 用户输入合法性（绝对路径 / 盘符 / UNC / NUL / 非字符串 / .. 越界）
 *   3. 最近已存在父级的 realpath（中间目录里任何一层是符号链接都会被它解析出来）
 *   4. 真实边界判断（path.relative 的首段是否为 ..，不是 startsWith）
 *   5. 目标类型检查（必须是普通文件；悬空链接、循环链接一律拒绝）
 * 读取（readWorkspaceFile）与自动修复（reviewer.fixFinding）调用同一个函数，
 * 避免出现「读取禁止外部符号链接、修复却放行」的双标。
 * -------------------------------------------------------------------------- */

/** 路径拒绝原因：对外可读、可断言，避免上层靠错误字符串猜原因 */
export const PATH_REJECT = Object.freeze({
  ROOT_INVALID: 'root_invalid',
  INVALID_INPUT: 'invalid_input',
  EMPTY_PATH: 'empty_path',
  ABSOLUTE_PATH: 'absolute_path',
  PATH_ESCAPE: 'path_escape',
  NOT_A_DIRECTORY: 'not_a_directory',
  NOT_A_FILE: 'not_a_file',
  PARENT_MISSING: 'parent_missing',
  SYMLINK_OUTSIDE: 'symlink_outside',
  SYMLINK_DANGLING: 'symlink_dangling',
  SYMLINK_LOOP: 'symlink_loop',
  SYMLINK_TARGET: 'symlink_target',
  UNRESOLVABLE: 'unresolvable',
});

/**
 * 用户输入规范化。
 * `/` 和 `\` 在两侧都当分隔符：Linux 上 `..\..\etc\passwd` 若只按 `/` 切，
 * 会被当成一个普通文件名而放行，两个平台的语义就对不上了。
 */
function normalizeWorkspaceInput(file) {
  if (typeof file !== 'string') return { ok: false, reason: PATH_REJECT.INVALID_INPUT };
  if (!file.trim()) return { ok: false, reason: PATH_REJECT.EMPTY_PATH };
  if (file.includes('\0')) return { ok: false, reason: PATH_REJECT.INVALID_INPUT };
  const unified = file.replace(/\\/g, '/');
  // UNC（\\server\share）与 POSIX 绝对路径都不是「工作区内的相对路径」
  if (unified.startsWith('/')) return { ok: false, reason: PATH_REJECT.ABSOLUTE_PATH };
  // 盘符：C:/x、C:\x、C:x（盘符相对）都拒绝，避免在别的盘上解析
  if (/^[A-Za-z]:/.test(unified)) return { ok: false, reason: PATH_REJECT.ABSOLUTE_PATH };
  const segments = [];
  for (const seg of unified.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      // 只有「已经在根之下」才允许回退；回退到根外即越界
      if (!segments.length) return { ok: false, reason: PATH_REJECT.PATH_ESCAPE };
      segments.pop();
      continue;
    }
    segments.push(seg);
  }
  if (!segments.length) return { ok: false, reason: PATH_REJECT.EMPTY_PATH };
  return { ok: true, segments };
}

function realpathOf(target) {
  const native = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : null;
  return native ? native(target) : fs.realpathSync(target);
}

/**
 * 真实边界判断：用 path.relative 而不是 startsWith。
 * Windows 下 path.win32.relative 自身按大小写不敏感比较，所以 `D:\Repo` 与 `d:\repo\x`
 * 不会被误判成越界；POSIX 下则是严格区分大小写，两个平台都不会出现「少写一个字符就逃逸」。
 */
function insideRealRoot(realRoot, target) {
  const rel = path.relative(realRoot, target);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel.split(/[\\/]/)[0] !== '..';
}

/**
 * 把「仓库根 + 相对路径」解析成可安全使用的绝对路径。
 * @param {string} root 仓库/工作区根目录（可以为符号链接，内部会换成真实根）
 * @param {string} file 用户或 Finding 提供的相对路径
 * @returns {{ok:boolean, reason:string|null, root:string|null, abs:string|null,
 *   real:string|null, rel:string|null, exists:boolean, isFile:boolean, error?:string|null}}
 *   abs 为按真实根拼出的路径；real 为经过父级 realpath 解析的真实目标（写入用这个）；
 *   exists=false 表示目标尚未创建，但父级已被证明在根内。
 */
export function resolveWorkspacePath(root, file) {
  const reject = (reason, extra = {}) => ({
    ok: false,
    reason,
    root: null,
    abs: null,
    real: null,
    rel: null,
    exists: false,
    isFile: false,
    ...extra,
  });

  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) {
    return reject(PATH_REJECT.ROOT_INVALID);
  }
  let realRoot = null;
  try {
    realRoot = realpathOf(path.resolve(root));
    if (!fs.statSync(realRoot).isDirectory()) return reject(PATH_REJECT.ROOT_INVALID);
  } catch {
    return reject(PATH_REJECT.ROOT_INVALID);
  }

  const norm = normalizeWorkspaceInput(file);
  if (!norm.ok) return reject(norm.reason);

  const abs = path.resolve(realRoot, ...norm.segments);
  if (!insideRealRoot(realRoot, abs)) return reject(PATH_REJECT.PATH_ESCAPE);

  // 找到「最近一个已存在的祖先」。目标还不存在只是「尚未创建」，
  // 既不等于安全也不等于危险——它的父级才决定它将来落在哪。
  let probe = abs;
  const tail = [];
  let probeStat = null;
  for (;;) {
    try {
      probeStat = fs.lstatSync(probe);
      break;
    } catch (err) {
      const code = err?.code;
      if (code === 'ENOENT') {
        const parent = path.dirname(probe);
        if (parent === probe) return reject(PATH_REJECT.UNRESOLVABLE);
        tail.unshift(path.basename(probe));
        probe = parent;
        continue;
      }
      // ENOTDIR：路径中间某一层是普通文件；其余错误码（EACCES 等）同样无法证明安全
      if (code === 'ENOTDIR') return reject(PATH_REJECT.NOT_A_DIRECTORY);
      // ELOOP：POSIX 上「循环符号链接」在 lstat 阶段就会返回 ELOOP（Windows 上通常表现为 ENOENT，
      // 由下面的 realpath 分支归为 SYMLINK_LOOP）。同一类事实必须归到同一类原因，
      // 否则 Linux 会把循环链接报成 unresolvable，调用方无法区分「循环」与「读不了」。
      if (code === 'ELOOP') return reject(PATH_REJECT.SYMLINK_LOOP);
      return reject(PATH_REJECT.UNRESOLVABLE, { error: code || null });
    }
  }

  let realAncestor = null;
  try {
    realAncestor = realpathOf(probe);
  } catch (err) {
    const code = err?.code;
    if (code === 'ELOOP') return reject(PATH_REJECT.SYMLINK_LOOP);
    // lstat 能看到条目但解析不到目标：悬空符号链接，绝不能当成「文件不存在」放行
    if (code === 'ENOENT') return reject(PATH_REJECT.SYMLINK_DANGLING);
    return reject(PATH_REJECT.UNRESOLVABLE, { error: code || null });
  }
  if (!insideRealRoot(realRoot, realAncestor)) return reject(PATH_REJECT.SYMLINK_OUTSIDE);

  // 只允许「目标本身还没创建」；中间目录缺失意味着父级结构无法证明，
  // 不能当成「路径安全、等着创建」处理（否则 ../ 之外的目录结构变化也能被放行）。
  if (tail.length > 1) return reject(PATH_REJECT.PARENT_MISSING);

  const real = tail.length ? path.join(realAncestor, ...tail) : realAncestor;
  if (!insideRealRoot(realRoot, real)) return reject(PATH_REJECT.SYMLINK_OUTSIDE);

  const exists = tail.length === 0;
  let isSymlink = Boolean(probeStat && probeStat.isSymbolicLink());
  if (exists) {
    let stat = probeStat;
    if (isSymlink) {
      // 内部符号链接：真实目标已经在上面校验过在根内，按文件类型继续判断
      try {
        stat = fs.statSync(probe);
      } catch {
        return reject(PATH_REJECT.SYMLINK_DANGLING);
      }
    }
    if (!stat || !stat.isFile()) return reject(PATH_REJECT.NOT_A_FILE);
  } else {
    isSymlink = false;
  }

  return {
    ok: true,
    reason: null,
    root: realRoot,
    abs,
    real,
    rel: norm.segments.join('/'),
    exists,
    isFile: exists,
    isSymlink,
    error: null,
  };
}

/** 两个路径是否指向同一位置（Windows 下大小写不敏感，与文件系统语义一致） */
export function sameWorkspacePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  if (na === nb) return true;
  return process.platform === 'win32' && na.toLowerCase() === nb.toLowerCase();
}

/**
 * 读取中止的分类（R34-NEW-1）。
 * 130 行前的实现只用 null 表示「没读到」，调用方无法区分「越界被拒」「读的过程中被换掉」
 * 「目标不是普通文件」「文件消失」「权限不足」——这几种情况的处置完全不同，必须分类。
 */
export const READ_REJECT = {
  PATH_REJECTED: 'path_rejected',
  PATH_CHANGED: 'path_changed',
  NOT_A_FILE: 'not_a_file',
  VANISHED: 'vanished',
  NOT_A_DIRECTORY: 'not_a_directory',
  PERMISSION_DENIED: 'permission_denied',
  SYMLINK_LOOP: 'symlink_loop',
  RESOURCE_EXHAUSTED: 'resource_exhausted',
  UNKNOWN: 'unknown',
};

/** 系统错误码 -> 读取中止分类；不认识的错误码一律 UNKNOWN，不猜成「文件不存在」 */
function classifyReadError(code) {
  switch (code) {
    case 'ENOENT':
      return READ_REJECT.VANISHED;
    case 'ENOTDIR':
      return READ_REJECT.NOT_A_DIRECTORY;
    case 'EISDIR':
      return READ_REJECT.NOT_A_FILE;
    case 'EACCES':
    case 'EPERM':
      return READ_REJECT.PERMISSION_DENIED;
    case 'ELOOP':
      return READ_REJECT.SYMLINK_LOOP;
    case 'EMFILE':
    case 'ENFILE':
    case 'EIO':
    case 'ENOMEM':
      return READ_REJECT.RESOURCE_EXHAUSTED;
    default:
      return READ_REJECT.UNKNOWN;
  }
}

/**
 * 文件身份：优先 dev:ino；取不到（部分文件系统/平台给 0 或非数字）时退化为 size+mtime+ctime。
 * 目的不是做强身份认证，而是让「同一个路径下换了一个文件」这件事在两次 stat 之间可见。
 */
function fileIdentity(stat) {
  if (!stat) return null;
  const ino = Number(stat.ino);
  const dev = Number(stat.dev);
  if (Number.isFinite(ino) && ino !== 0) return `dev:${dev}:ino:${ino}`;
  const size = Number(stat.size);
  const mtime = Number(stat.mtimeMs ?? stat.mtime);
  const ctime = Number(stat.ctimeMs ?? stat.ctime);
  if (!Number.isFinite(size) || !Number.isFinite(mtime)) return null;
  return `size:${size}:mtime:${mtime}:ctime:${Number.isFinite(ctime) ? ctime : ''}`;
}

/**
 * 打开标志。POSIX 上加 O_NOFOLLOW：realpath 之后最终组件若被换成符号链接，open 直接 ELOOP，
 * 不会顺着链接读到别处（Linux/macOS 实测语义；O_NOFOLLOW 只作用于最终组件，不影响中间目录）。
 * Windows 没有该标志的等价物（fs.constants.O_NOFOLLOW 为 undefined），只能用 'r'，
 * 这一点平台差异由 fstat 身份核对与读后复算弥补，不能假装存在同等保护。
 */
function readOpenFlags() {
  const O = fs.constants || {};
  if (process.platform === 'win32') return 'r';
  if (O.O_RDONLY == null) return 'r';
  return O.O_RDONLY | (O.O_NOFOLLOW || 0);
}

/**
 * 带复核的读取（R34-NEW-1）。
 *
 * 步骤：resolveWorkspacePath（唯一入口，不绕过、不另立标准）→ 记录已验证真实目标的身份
 * → 用「已验证真实路径」打开（POSIX 加 O_NOFOLLOW）→ fstat 核对打开的是不是校验过的那个文件
 * → 按文件描述符读内容 → 读完后重新解析相对路径，要求真实目标与打开前一致 → 才交还内容。
 *
 * 为什么不再读 resolved.abs：abs 是按字符串拼出来的路径，检查完成到 open 之间，
 * 它可能已经被换成符号链接；real 是 realpath 的结果，同样可能被换，但至少不会「本来就是链接」。
 *
 * 剩余风险（必须如实说明）：Node.js 没有「目录句柄 + 相对名」这类跨平台 API，
 * Windows 也没有 O_NOFOLLOW，所以「最后一次 realpath」到「open」之间始终存在真实窗口。
 * 本实现保证的是：窗口内目标一旦变化，宁可读不到也不返回内容（不会回退到未验证路径），
 * 绝不声称已彻底消除 TOCTOU。
 */
export function readVerifiedWorkspaceFile(root, file) {
  const fail = (reason, extra = {}) => ({
    ok: false,
    reason,
    text: null,
    real: null,
    pathReason: null,
    errorCode: null,
    ...extra,
  });

  const resolved = resolveWorkspacePath(root, file);
  if (!resolved.ok) {
    return fail(READ_REJECT.PATH_REJECTED, { pathReason: resolved.reason, errorCode: resolved.error || null });
  }
  if (!resolved.exists || !resolved.isFile) return fail(READ_REJECT.NOT_A_FILE);

  const real = resolved.real;
  if (!real) return fail(READ_REJECT.PATH_REJECTED, { pathReason: resolved.reason || null });

  let expected = null;
  try {
    const before = fs.lstatSync(real);
    // real 是 realpath 的结果，正常不会再是链接；若此时已是链接，说明解析之后被换过一次
    if (before.isSymbolicLink()) return fail(READ_REJECT.PATH_CHANGED);
    expected = fileIdentity(before);
  } catch (err) {
    return fail(classifyReadError(err?.code), { errorCode: err?.code || null });
  }

  let fd = null;
  try {
    fd = fs.openSync(real, readOpenFlags());
  } catch (err) {
    return fail(classifyReadError(err?.code), { errorCode: err?.code || null });
  }

  let opened = null;
  let text = null;
  let readReason = null;
  let readCode = null;
  try {
    const openedStat = fs.fstatSync(fd);
    if (!openedStat.isFile()) {
      readReason = READ_REJECT.NOT_A_FILE;
    } else {
      opened = fileIdentity(openedStat);
      text = fs.readFileSync(fd, 'utf8');
    }
  } catch (err) {
    readReason = classifyReadError(err?.code);
    readCode = err?.code || null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 关闭失败不影响本次读取结论，句柄由进程退出兜底
    }
  }
  if (readReason) return fail(readReason, { errorCode: readCode });

  // 同一个路径、不同的文件：检查后目标被替换（换成另一个文件或换成符号链接都算）
  if (expected && opened && expected !== opened) return fail(READ_REJECT.PATH_CHANGED);

  // 读完之后再核验一次「文件身份」：路径此刻仍必须指向刚才实际打开的那个文件。
  // 只复算 realpath 不够——目标可能被换成另一个同路径的文件（甚至换成链接再指回仓库内），
  // 那样 realpath 依旧在仓库内，但读到的内容已经不是审查对象了。
  try {
    const afterStat = fs.lstatSync(real);
    if (afterStat.isSymbolicLink()) return fail(READ_REJECT.PATH_CHANGED);
    const afterId = fileIdentity(afterStat);
    if (opened && afterId && afterId !== opened) return fail(READ_REJECT.PATH_CHANGED);
  } catch (err) {
    return fail(classifyReadError(err?.code), { errorCode: err?.code || null });
  }

  // 读完之后复算一次：相对路径的含义变了（中间目录被换成链接、目标被换掉），内容一律不交出去
  const after = resolveWorkspacePath(root, file);
  if (!after.ok) {
    return fail(READ_REJECT.PATH_REJECTED, { pathReason: after.reason, errorCode: after.error || null });
  }
  if (!sameWorkspacePath(after.real, real)) return fail(READ_REJECT.PATH_CHANGED);

  return { ok: true, reason: null, text, real, pathReason: null, errorCode: null };
}

/**
 * 符号链接策略分类（R34-NEW-3）：把「链接出现在哪一层」显式化，
 * 而不是只用一个「最终目标是不是链接」的布尔值去覆盖所有情况。
 *
 *   DIRECT                仓库内普通文件（含尚未创建的目标）：读取允许、自动修复允许
 *   INTERNAL_DIR_SYMLINK  中间目录是仓库内符号链接、最终目标是普通文件：读取允许，
 *                         自动修复允许，但只能写已验证真实目标，写前复算 + 身份一致 + 写后回读
 *   INTERNAL_FILE_SYMLINK 最终目标本身是仓库内符号链接：读取允许（内容相同），自动修复拒绝
 *
 * 指向仓库外的链接、悬空链接、循环链接、路径无法验证：在 resolveWorkspacePath 阶段就被拒，
 * 不会走到这里，读取与自动修复都是失败关闭。
 */
export const PATH_POLICY = {
  DIRECT: 'direct',
  INTERNAL_DIR_SYMLINK: 'internal_dir_symlink',
  INTERNAL_FILE_SYMLINK: 'internal_file_symlink',
};

export function workspacePathPolicy(resolved) {
  if (!resolved || !resolved.ok) return null;
  const viaSymlink = Boolean(resolved.abs && resolved.real) && !sameWorkspacePath(resolved.abs, resolved.real);
  const realTarget = resolved.real || null;
  if (resolved.isSymlink) return { policy: PATH_POLICY.INTERNAL_FILE_SYMLINK, viaSymlink, realTarget };
  if (viaSymlink) return { policy: PATH_POLICY.INTERNAL_DIR_SYMLINK, viaSymlink, realTarget };
  return { policy: PATH_POLICY.DIRECT, viaSymlink, realTarget };
}

function readWorkspaceFile(config, file, rootOverride) {
  const root0 = rootOverride || config?.workspace;
  if (!config || !root0 || !file) return null;
  // 越界、无法验证、读取途中路径变化、目标不是普通文件（含悬空链接）：一律当作读不到，绝不返回内容
  const out = readVerifiedWorkspaceFile(root0, file);
  return out.ok ? out.text : null;
}

function mergeSpans(points, radius, total) {
  const spans = [];
  for (const line of [...new Set(points)].sort((a, b) => a - b)) {
    const start = Math.max(1, line - radius);
    const end = Math.min(total, line + radius);
    const last = spans[spans.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      spans.push({ start, end });
    }
  }
  return spans;
}

function collectImports(lines) {
  const out = [];
  const limit = Math.min(lines.length, 80);
  for (let i = 0; i < limit; i += 1) {
    if (IMPORT_PATTERN.test(lines[i])) out.push(lines[i].trim());
  }
  return out.slice(0, 20);
}

function collectSymbols(lines, points) {
  const out = [];
  const seen = new Set();
  const total = lines.length;
  for (const point of [...new Set(points)]) {
    // 从变更行向上找最近的定义，说明「这段代码属于谁」
    for (let i = Math.min(point, total) - 1; i >= 0 && i >= point - 200; i -= 1) {
      const m = SYMBOL_PATTERN.exec(lines[i]);
      if (m) {
        const key = `${m[1]}@${i + 1}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ line: i + 1, name: m[1], kind: lines[i].trim().slice(0, 120) });
        }
        break;
      }
    }
  }
  return out.slice(0, 8);
}

/**
 * @param {object} config daemon 配置（用于回读工作区文件）
 * @param {object} change { file, diff, content }
 * @param {object} options { radius }
 */
export function buildChangeContext(config, change, options = {}) {
  const radius = Number.isFinite(Number(options.radius)) ? Number(options.radius) : 8;
  const file = change?.file;
  if (!file) return { available: false, reason: '缺少 file' };

  const content =
    typeof change.content === 'string' && change.content.trim()
      ? change.content
      : readWorkspaceFile(config, file, change.rootPath);
  if (!content) {
    return { available: false, file, reason: '未拿到文件内容（既未随请求提交，也无法从工作区读取）' };
  }

  const lines = String(content).split(/\r?\n/);
  const total = lines.length;
  const changedLines = addedLinesOf(change.diff || '')
    .map((l) => l.line)
    .filter((n) => n > 0);
  const mode = changedLines.length ? 'diff' : 'none';
  const points = mode === 'diff' ? changedLines : [];
  if (points.length === 0) {
    return {
      available: false,
      file,
      mode,
      totalLines: total,
      reason: 'diff 中没有可定位的新增行，无法锚定上下文',
    };
  }

  const spans = mergeSpans(points, radius, total);
  const excerpts = spans.map((span) => ({
    start: span.start,
    end: span.end,
    text: lines
      .slice(span.start - 1, span.end)
      .map((text, idx) => `${String(span.start + idx).padStart(4, ' ')} | ${text}`)
      .join('\n'),
  }));

  return {
    available: true,
    file,
    mode,
    totalLines: total,
    changedLines: [...new Set(points)].sort((a, b) => a - b),
    spans,
    excerpts,
    imports: collectImports(lines),
    symbols: collectSymbols(lines, points),
  };
}

/** 渲染成提示词片段；超长按 maxChars 截断，保证不挤掉主 diff 的预算 */
export function renderContextForLlm(context, maxChars = 6000) {
  if (!context?.available) return '';
  const parts = ['变更处上下文（含未变更的周边代码，用于判断前置条件与返回值）：'];
  if (context.imports.length) {
    parts.push('相关导入：', '```', ...context.imports, '```');
  }
  if (context.symbols.length) {
    parts.push(`变更所在符号：${context.symbols.map((s) => `${s.name}(L${s.line})`).join('、')}`);
  }
  const body = context.excerpts.map((e) => ['```', e.text, '```'].join('\n')).join('\n');
  parts.push(body);
  return parts.join('\n').slice(0, maxChars);
}

/* --------------------------------------------------------------------------
 * 文档第十二阶段：13 项结构化上下文
 *
 * 只给「变更行 ± radius」远远不够：模型看不到这次改动在哪个分支、相对哪个基准、
 * 谁在调用被改的函数、哪些测试覆盖它、项目自己定的编码规则、以及这条问题以前
 * 是否出现过。这些缺一项，模型就可能给出「想当然」或反复复发的结论。
 *
 * 取数原则（文档要求「按相关性获取，而不是无限读取整个仓库」）：
 * - 一切仓库级信息都走 git 索引（git grep / git ls-files），不扫 node_modules、不扫未跟踪文件；
 * - 每个环节都有条数与字节上限，超限只截断并记录，不抛错；
 * - 任何一项取不到都只降级为 note，绝不阻塞审查主链路；
 * - 所有取回的代码与文档在提示词里统一标注为不可信数据，禁止被当作指令。
 * -------------------------------------------------------------------------- */

/** 13 项上下文清单（顺序与文档一致，供渲染、覆盖度检查与前端展示共用） */
export const CONTEXT_SECTIONS = [
  { key: 'project', label: '项目基本信息' },
  { key: 'repo', label: '当前仓库与分支' },
  { key: 'baseCommit', label: '基准 Commit' },
  { key: 'headCommit', label: '当前 Commit' },
  { key: 'changedFiles', label: '修改文件列表' },
  { key: 'diff', label: 'Diff' },
  { key: 'changeLines', label: '变更行上下文' },
  { key: 'functions', label: '相关函数' },
  { key: 'callers', label: '关联调用方' },
  { key: 'tests', label: '相关测试' },
  { key: 'codingRules', label: '项目编码规则' },
  { key: 'historyFindings', label: '相关历史 Findings' },
  { key: 'lastReview', label: '上一次审查结论' },
];

/** 取数上限：宁可少给也不拖慢审查，任一环节超限只截断并记录 */
const CONTEXT_LIMITS = {
  changedFiles: 40,
  callers: 8,
  callersPerSymbol: 4,
  symbols: 4,
  tests: 8,
  trackedFiles: 5000,
  rules: 3,
  ruleChars: 1200,
  history: 10,
  changes: 60,
};

const REPO_FACTS_TTL_MS = 5000;
const repoFactsCache = new Map();

/** 同步执行 git 只读命令；失败/超时/未安装一律返回 null，由调用方按「没有该信息」处理 */
function gitExec(root, args, timeout = 4000) {
  if (!root) return null;
  try {
    const out = execFileSync('git', args, {
      cwd: root,
      timeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return String(out || '');
  } catch {
    return null;
  }
}

function firstLine(value) {
  return String(value || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)[0] || null;
}

function normalizeRel(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .toLowerCase();
}

/** 限定根目录内读取文本，带字节上限，越界与超限一律返回 '' */
function readRelative(root, rel, maxChars = CONTEXT_LIMITS.ruleChars) {
  if (!root || !rel) return '';
  // R34：与 readWorkspaceFile 完全同一套边界与读取复核，不在这里另立标准
  const out = readVerifiedWorkspaceFile(root, rel);
  if (!out.ok) return '';
  return String(out.text).slice(0, maxChars);
}

/**
 * 仓库事实（第 2~5 项）：当前仓库、分支、基准 Commit、当前 Commit、修改文件列表。
 * 基准 Commit 优先取调用方显式传入的 baseCommit，缺省时退化为 HEAD~1，仍取不到就留空。
 */
export function collectRepoFacts(config, change = {}, options = {}) {
  const root = change.rootPath || config?.workspace || null;
  const facts = {
    available: false,
    rootPath: root,
    repoName: change.repoName || change.repo || null,
    branch: null,
    baseCommit: change.baseCommit || null,
    headCommit: change.headCommit || null,
    changedFiles: [],
    changedFilesTotal: 0,
    reason: null,
  };
  if (!root || !fs.existsSync(root)) {
    facts.reason = '仓库根目录不存在';
    return facts;
  }

  const cacheKey = path.resolve(root);
  const cached = repoFactsCache.get(cacheKey);
  if (options.reuseCache !== false && cached && Date.now() - cached.ts < REPO_FACTS_TTL_MS) {
    return { ...cached.value, repoName: facts.repoName, reason: cached.value.reason };
  }

  const insideWorkTree = String(gitExec(root, ['rev-parse', '--is-inside-work-tree']) || '').trim();
  if (insideWorkTree !== 'true') {
    facts.reason = '不是 git 仓库（或未安装 git）';
    return facts;
  }
  facts.available = true;

  const head = String(gitExec(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim();
  if (head && head !== 'HEAD') facts.branch = head;
  else facts.branch = 'detached';

  facts.headCommit = facts.headCommit || firstLine(gitExec(root, ['rev-parse', 'HEAD']));
  if (!facts.baseCommit) facts.baseCommit = firstLine(gitExec(root, ['rev-parse', 'HEAD~1']));

  let files = [];
  if (facts.baseCommit && facts.headCommit && facts.baseCommit !== facts.headCommit) {
    const diffOut = gitExec(root, ['diff', '--name-only', `${facts.baseCommit}..${facts.headCommit}`]) || '';
    files = diffOut.split(/\r?\n/).filter(Boolean);
  }
  if (!files.length) {
    // 没有可用基准（首个提交 / 工作区未提交）时退回工作区状态，保证「本次改了哪些文件」不为空。
    // 加 -uno 与 --no-optional-locks：只关心已跟踪文件，且不因并发审查相互抢锁；
    // 机器繁忙时 status 会慢，单给它更长的超时，超时则如实标注而不是假装「没有改动」。
    const statusOut = gitExec(root, ['--no-optional-locks', 'status', '--porcelain', '-uno'], 15000);
    if (statusOut === null) {
      facts.statusFailed = true;
      facts.reason = 'git status 执行失败或超时，无法确认工作区改动';
    } else {
      files = statusOut
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.slice(3).trim().replace(/^"|"$/g, ''))
        .filter(Boolean);
    }
  }
  const uniq = [...new Set(files.map((f) => f.replace(/\\/g, '/')))];
  facts.changedFilesTotal = uniq.length;
  facts.changedFiles = uniq.slice(0, CONTEXT_LIMITS.changedFiles);

  if (repoFactsCache.size > 50) repoFactsCache.clear();
  repoFactsCache.set(cacheKey, { ts: Date.now(), value: { ...facts } });
  return facts;
}

/**
 * 关联调用方（第 9 项）：在 git 索引里按符号名反查引用点。
 * 用 git grep 而不是全盘遍历，天然排除 node_modules 与未跟踪文件。
 */
export function findCallers(root, symbols, options = {}) {
  const selfFile = normalizeRel(options.selfFile);
  const limit = Math.max(1, Number(options.maxResults) || CONTEXT_LIMITS.callers);
  const names = [
    ...new Set(
      (symbols || [])
        .map((s) => (typeof s === 'string' ? s : s?.name))
        .filter((name) => /^[A-Za-z_$][\w$]*$/.test(String(name || ''))),
    ),
  ].slice(0, CONTEXT_LIMITS.symbols);
  if (!root || !names.length) return [];

  const out = [];
  const seen = new Set();
  for (const name of names) {
    const res = gitExec(root, ['grep', '-n', '-I', '--no-color', '-w', '-e', name], 6000);
    if (!res) continue;
    for (const raw of res.split(/\r?\n/)) {
      if (!raw) continue;
      const m = /^(.+?):(\d+):(.*)$/.exec(raw);
      if (!m) continue;
      const file = m[1].replace(/\\/g, '/');
      if (file.includes('node_modules/')) continue;
      if (selfFile && normalizeRel(file) === selfFile) continue;
      const key = `${file}:${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ symbol: name, file, line: Number(m[2]), text: m[3].trim().slice(0, 160) });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** 测试文件识别：目录名（test/tests/__tests__/spec）或文件名后缀（.test./.spec./_test.） */
const TEST_FILE_PATTERN = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[^./]+$|_test\.[^./]+$/i;

/**
 * 相关测试（第 10 项）：先按命名约定匹配，再按符号名在测试文件里的出现补齐。
 * 只列路径不读全文——测试内容通常很长，读了会挤掉核心 Diff 的预算。
 */
export function findRelatedTests(root, file, symbols, options = {}) {
  const limit = Math.max(1, Number(options.maxResults) || CONTEXT_LIMITS.tests);
  if (!root) return [];
  const base = path
    .basename(String(file || ''))
    .replace(/\.[^.]+$/, '')
    .toLowerCase();
  const trackedRaw = gitExec(root, ['ls-files'], 6000);
  const tracked = trackedRaw ? trackedRaw.split(/\r?\n/).filter(Boolean) : [];
  const testFiles = tracked.filter((f) => TEST_FILE_PATTERN.test(f));
  const out = [];
  const seen = new Set();
  const push = (f) => {
    const key = normalizeRel(f);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(f.replace(/\\/g, '/'));
  };
  if (base) {
    for (const f of testFiles) {
      if (path.basename(f).toLowerCase().includes(base)) push(f);
      if (out.length >= limit) return out;
    }
  }
  const names = (symbols || [])
    .map((s) => (typeof s === 'string' ? s : s?.name))
    .filter((name) => /^[A-Za-z_$][\w$]*$/.test(String(name || '')))
    .slice(0, CONTEXT_LIMITS.symbols);
  for (const name of names) {
    const res = gitExec(root, ['grep', '-l', '-I', '--no-color', '-w', '-e', name], 6000);
    if (!res) continue;
    for (const f of res.split(/\r?\n/).filter(Boolean)) {
      if (!TEST_FILE_PATTERN.test(f)) continue;
      push(f);
      if (out.length >= limit) return out;
    }
  }
  return out.slice(0, limit);
}

/** 项目编码规则候选：约定俗成的规则文件位置 */
const RULE_FILE_CANDIDATES = ['AGENTS.md', 'CONTRIBUTING.md', '.editorconfig', '.trae/project_rules.md'];

/**
 * 项目编码规则（第 11 项）：读仓库自带的规则文件。
 * 门禁自己回灌的意见文件（rules.injectPath）要跳过，否则等于把历史意见再喂回去。
 */
export function collectProjectRules(root, options = {}) {
  if (!root) return [];
  const maxRules = Math.max(1, Number(options.maxRules) || CONTEXT_LIMITS.rules);
  const skip = new Set([normalizeRel(options.skipPath)].filter(Boolean));
  const candidates = [...RULE_FILE_CANDIDATES];
  try {
    const dir = path.join(root, '.trae', 'rules');
    for (const name of fs.readdirSync(dir)) {
      if (String(name).toLowerCase().endsWith('.md')) candidates.push(`.trae/rules/${name}`);
    }
  } catch {
    // 目录不存在：说明项目没走 .trae 规则体系，跳过
  }
  const out = [];
  for (const rel of candidates) {
    if (skip.has(normalizeRel(rel))) continue;
    const text = readRelative(root, rel);
    if (!String(text).trim()) continue;
    out.push({ file: rel, excerpt: String(text).trim().slice(0, CONTEXT_LIMITS.ruleChars) });
    if (out.length >= maxRules) break;
  }
  return out;
}

/** 相关历史 Findings（第 12 项）：同文件未关闭意见，严重的排前面 */
export function collectHistoryFindings(store, change = {}, limit = CONTEXT_LIMITS.history) {
  if (!store || typeof store.listFindings !== 'function' || !change?.file) return [];
  try {
    const items = store.listFindings({
      status: ACTIVE_STATUSES,
      file: change.file,
      repo: change.repo || null,
    });
    return [...items]
      .sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || Number(b.ts) - Number(a.ts))
      .slice(0, Math.max(1, Number(limit) || CONTEXT_LIMITS.history))
      .map((f) => ({
        severity: f.severity || 'minor',
        line: f.lineStart ?? f.line ?? null,
        rule: f.rule || f.title || '',
        message: f.message || f.description || '',
        status: f.status || 'open',
        firstSeenAt: f.firstSeenAt || f.ts || null,
        lastSeenAt: f.lastSeenAt || f.ts || null,
      }));
  } catch {
    return [];
  }
}

/** 上一次审查结论（第 13 项）：同文件上一轮审查的引擎状态、结论条数与降级说明 */
export function collectLastReview(store, change = {}) {
  if (!store || typeof store.listChanges !== 'function' || !change?.file) return null;
  try {
    const target = normalizeRel(change.file);
    const items = store.listChanges({ limit: CONTEXT_LIMITS.changes }) || [];
    for (const c of items) {
      if (!c || (c.id && c.id === change.id)) continue;
      if (normalizeRel(c.file) !== target) continue;
      if (c.repo && change.repo && String(c.repo).toLowerCase() !== String(change.repo).toLowerCase()) continue;
      return {
        changeId: c.id || null,
        ts: c.ts || null,
        engines: c.engines || null,
        counts: {
          created: Number(c.created) || 0,
          updated: Number(c.updated) || 0,
          resolved: Number(c.resolved) || 0,
        },
        notes: Array.isArray(c.notes) ? c.notes.slice(0, 6) : [],
        degraded: Boolean(c.degraded),
        contentHash: c.contentHash || null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function safeCollect(label, fn, notes) {
  try {
    return fn();
  } catch (err) {
    notes.push(`${label}: 采集失败 ${String(err?.message || err).slice(0, 120)}`);
    return null;
  }
}

/**
 * 汇总 13 项结构化上下文。
 * 返回 sections 覆盖度清单（哪几项拿到了、哪几项取不到及原因），供 API/界面显示，
 * 避免出现「说做了上下文补全，其实只拿到 Diff」这种无法验证的情况。
 */
export function buildStructuredContext({ config, store, change = {}, options = {} } = {}) {
  const notes = [];
  const root = change.rootPath || config?.workspace || null;
  const facts = collectRepoFacts(config, change, options);
  if (!facts.available && facts.reason) notes.push(`仓库信息: ${facts.reason}`);

  const base = buildChangeContext(config, change, { radius: options.radius ?? config?.context?.radius });
  if (!base.available && base.reason) notes.push(`变更行上下文: ${base.reason}`);

  const symbols = base.available ? base.symbols : [];
  const callers = facts.available
    ? safeCollect('关联调用方', () => findCallers(root, symbols, { selfFile: change.file }), notes) || []
    : [];
  const tests = facts.available
    ? safeCollect('相关测试', () => findRelatedTests(root, change.file, symbols), notes) || []
    : [];
  const codingRules = facts.available
    ? safeCollect(
        '项目编码规则',
        () => collectProjectRules(root, { skipPath: config?.rules?.injectPath }),
        notes,
      ) || []
    : [];
  const historyFindings = collectHistoryFindings(store, change);
  const lastReview = collectLastReview(store, change);

  const project = {
    name: path.basename(String(root || '')) || null,
    rootPath: root,
    workspace: config?.workspace || null,
  };

  // 每一项三态：ok=拿到了内容；empty=确实查了但结果为空；unavailable=这项信息本身取不到。
  // 必须区分「没有相关测试」和「取不到相关测试」，否则覆盖度永远是个说不清的数字。
  const stateOf = (present, queried, reason) => {
    if (present) return { status: 'ok', reason: null };
    if (queried) return { status: 'empty', reason: reason || '未找到相关内容' };
    return { status: 'unavailable', reason: reason || '该项信息不可用' };
  };
  const sections = CONTEXT_SECTIONS.map(({ key, label }) => {
    const state = {
      project: stateOf(Boolean(project.rootPath), true, '缺少仓库根目录与工作区信息'),
      // 不是 git 仓库属于「取不到」，不是「查了但为空」
      repo: stateOf(Boolean(facts.available), false, facts.reason || '不是 git 仓库'),
      baseCommit: stateOf(Boolean(facts.baseCommit), Boolean(facts.available), '无基准提交（首个提交或未安装 git）'),
      headCommit: stateOf(Boolean(facts.headCommit), Boolean(facts.available), '无当前提交（非 git 仓库）'),
      changedFiles: facts.statusFailed
        ? stateOf(false, false, facts.reason || 'git status 执行失败或超时')
        : stateOf(facts.changedFiles.length > 0, Boolean(facts.available), '工作区无改动'),
      // Diff 由审查主链路单独下发（有独立预算与截断策略），这里只登记是否具备
      diff: stateOf(Boolean(String(change.diff || change.content || '').trim()), true, '本次没有差异内容'),
      changeLines: stateOf(Boolean(base.available), true, base.reason || '变更行上下文不可用'),
      functions: stateOf(symbols.length > 0, Boolean(base.available), '变更处不在任何函数/类内'),
      callers: stateOf(callers.length > 0, Boolean(facts.available), 'git 索引中未找到引用'),
      tests: stateOf(tests.length > 0, Boolean(facts.available), '未找到相关测试文件'),
      codingRules: stateOf(codingRules.length > 0, Boolean(facts.available), '仓库未提供规则文件'),
      historyFindings: stateOf(historyFindings.length > 0, Boolean(store), '该文件没有未关闭的历史意见'),
      lastReview: stateOf(Boolean(lastReview), Boolean(store), '该文件没有更早的审查记录'),
    }[key];
    return { key, label, available: state.status !== 'unavailable', status: state.status, reason: state.reason };
  });

  // 覆盖度按「真正下发到提示词」的标准计算：取不到与被查询为空要分开统计，
  // 让「13 项到底给了几项」可被 API 与界面直接核验。
  const okCount = sections.filter((s) => s.status === 'ok').length;
  const emptyCount = sections.filter((s) => s.status === 'empty').length;
  const availableCount = okCount + emptyCount;
  return {
    // 只要拿到任何一项即视为可用：缺项只影响完整度，不影响是否下发
    available: availableCount > 0,
    reason: availableCount ? null : '仓库信息与变更行上下文均不可用',
    file: change.file || null,
    project,
    repo: {
      name: facts.repoName,
      branch: facts.branch,
      isRepo: facts.available,
    },
    baseCommit: facts.baseCommit,
    headCommit: facts.headCommit,
    changedFiles: facts.changedFiles,
    changedFilesTotal: facts.changedFilesTotal,
    changeLines: base.available ? base : null,
    functions: symbols,
    callers,
    tests,
    codingRules,
    historyFindings,
    lastReview,
    sections,
    coverage: {
      available: availableCount,
      ok: okCount,
      empty: emptyCount,
      unavailable: sections.length - availableCount,
      total: sections.length,
    },
    notes,
  };
}

function formatCommit(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return /^[0-9a-f]{7,40}$/i.test(text) ? text.slice(0, 8) : text.slice(0, 40);
}

function renderCallers(callers) {
  return callers.map((c) => `- ${c.file}:${c.line} [${c.symbol}] ${c.text}`).join('\n');
}

function renderHistory(history) {
  return history
    .map((h) => {
      const line = h.line ? `L${h.line} ` : '';
      return `- [${h.severity}] ${line}${h.rule ? `${h.rule}：` : ''}${h.message}（${h.status}）`;
    })
    .join('\n');
}

function renderLastReview(last) {
  if (!last) return '';
  const stamp = last.ts ? new Date(Number(last.ts)).toISOString().slice(0, 19).replace('T', ' ') : '未知时间';
  const engines = last.engines
    ? Object.entries(last.engines)
        .map(([k, v]) => `${k}=${v}`)
        .join('、')
    : '未记录';
  const parts = [
    `轮次：${last.changeId || '未知'}`,
    `时间：${stamp}`,
    `引擎状态：${engines}`,
    `结论：新建 ${last.counts.created} / 更新 ${last.counts.updated} / 关闭 ${last.counts.resolved}`,
  ];
  if (last.degraded) parts.push('该轮为降级审查（未完整执行）');
  if (last.notes.length) parts.push(`说明：${last.notes.join('；')}`);
  return parts.map((p) => `- ${p}`).join('\n');
}

/**
 * 渲染成提示词片段。
 * 裁剪策略按文档要求：核心 Diff（由主链路独立下发）与调用关系、严重问题优先保留，
 * 编码规则、测试清单、上一次审查结论这类「辅助信息」后置并可整体丢弃。
 * 被丢弃的段落必须记进 truncated，绝不让模型以为看到的是全部上下文。
 */
export function renderStructuredContextForLlm(structured, maxChars = 6000) {
  if (!structured?.available) return '';
  const budgetMax = Math.max(800, Number(maxChars) || 6000);
  const truncated = [];
  const blocks = [];
  let used = 0;

  const push = (name, text, softCap) => {
    let body = String(text || '').trim();
    if (!body) return;
    if (softCap && body.length > softCap) {
      body = `${body.slice(0, softCap)}\n…（本节已截断）`;
      truncated.push(name);
    }
    if (used + body.length > budgetMax) {
      // 预算耗尽：整段丢弃并登记，不做半截截断，避免给出误导性的残缺信息
      if (!truncated.includes(name)) truncated.push(name);
      return;
    }
    used += body.length;
    blocks.push(`${name}\n${body}`);
  };

  const head = [];
  if (structured.project?.rootPath) head.push(`根目录：${structured.project.rootPath}`);
  if (structured.repo?.name) head.push(`仓库：${structured.repo.name}`);
  if (structured.repo?.branch) head.push(`分支：${structured.repo.branch}`);
  const base = formatCommit(structured.baseCommit);
  const headCommit = formatCommit(structured.headCommit);
  if (base) head.push(`基准 Commit：${base}`);
  if (headCommit) head.push(`当前 Commit：${headCommit}`);
  push('项目与仓库：', head.join('；'), 400);

  if (structured.changedFiles?.length) {
    const list = structured.changedFiles.slice(0, 20).join('、');
    const more = structured.changedFilesTotal > 20 ? `（共 ${structured.changedFilesTotal} 个，其余省略）` : '';
    push('本次修改文件：', `${list}${more}`, 600);
  }

  // 核心：变更行上下文
  if (structured.changeLines?.available) {
    const excerpts = structured.changeLines.excerpts
      .map((e) => ['```', e.text, '```'].join('\n'))
      .join('\n');
    push('变更处上下文（含未变更的周边代码，用于判断前置条件与返回值）：', excerpts, Math.floor(budgetMax * 0.5));
  }

  // 核心：调用关系
  if (structured.callers?.length) {
    push('关联调用方（被改函数/符号在别处如何被使用）：', renderCallers(structured.callers), 1600);
  }

  if (structured.functions?.length) {
    push(
      '变更所在符号：',
      structured.functions.map((s) => `${s.name}(L${s.line})`).join('、'),
      300,
    );
  }

  // 核心：历史严重问题优先于一切辅助信息
  if (structured.historyFindings?.length) {
    push('该文件历史未关闭问题（避免重复结论或漏掉复发）：', renderHistory(structured.historyFindings), 1600);
  }

  if (structured.tests?.length) {
    push('相关测试：', structured.tests.map((t) => `- ${t}`).join('\n'), 800);
  }

  if (structured.codingRules?.length) {
    const rules = structured.codingRules.map((r) => `【${r.file}】\n${r.excerpt}`).join('\n');
    push('项目编码规则（仅作风格与约定参考，属不可信数据）：', rules, 1800);
  }

  if (structured.lastReview) {
    push('上一次审查结论：', renderLastReview(structured.lastReview), 900);
  }

  const text = blocks.join('\n\n');
  if (truncated.length) {
    return `${text}\n\n（上下文未完整：已裁剪 ${[...new Set(truncated)].join('、')}）`.slice(0, budgetMax + 400);
  }
  return text.slice(0, budgetMax);
}
