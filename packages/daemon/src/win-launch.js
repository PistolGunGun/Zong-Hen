/**
 * Windows 启动器安全解析（R09 / 第八节 8.1）。
 *
 * 三个模块都需要「把可执行文件与参数分开、永不经过 shell」这一条规则：
 *  - providers.js：唤醒 Claude Code / Codex / Trae 等外部 CLI；
 *  - checkers.js：跑仓库内的静态检查命令（命令与参数部分来自配置，文件路径来自仓库内容）；
 *  - worktree.js：跑配置的验证命令；
 *  - selfcheck.js：跑本地 eslint。
 *
 * 规则只有一份，避免某个调用点自己发明「少量字符替换」的伪转义：
 *  1. 不是 shell 启动器（.exe 等）→ 直接可执行，参数原样进 argv；
 *  2. .cmd / .bat → 先找同目录 / 上级的官方 .exe 入口；
 *  3. 找不到 exe 时读启动脚本，要求它转发 %* 且能解析出**唯一**真实 node 入口，
 *     转成 [node, cli.js, ...args] 的结构化启动；
 *  4. 以上都不成立 → 明确拒绝（unsafe_launcher），绝不静默降级成 shell:true。
 */
import fs from 'node:fs';
import path from 'node:path';

export const WINDOWS_SHELL_LAUNCHERS = new Set(['.cmd', '.bat']);

/** 只有「存在且是普通文件」才算找到可用入口（目录、坏链接一律不算） */
export function fileExists(target) {
  try {
    return Boolean(target) && fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * npm 风格启动器的参数桥接。
 *
 * Windows 上 `claude.cmd` / `codex.cmd` / `.bin/eslint.cmd` 这类文件不是可执行映像，
 * 只能由 cmd.exe 解释；一旦经由 cmd 传参，「少量字符替换」永远无法保证任务正文不被当成语法
 * （cmd 的 %VAR% 展开与引号语义都不是可转义的）。
 *
 * 因此这里不猜转义，而是**绕过 shell**：读取启动脚本，找出它真正转发的 node 入口，
 * 直接以 [node, cli.js, ...args] 的结构化方式启动。参数从头到尾都是 argv 元素。
 * 找不到可验证的入口时返回 ok:false —— 明确拒绝，绝不静默降级为 shell:true。
 */
export function bridgeWindowsShim(shimPath, args) {
  const dir = path.dirname(shimPath);
  let text = '';
  try {
    if (fs.statSync(shimPath).size > 64 * 1024) {
      return { ok: false, code: 'unsafe_launcher', error: `启动脚本过大，拒绝解析：${shimPath}` };
    }
    text = fs.readFileSync(shimPath, 'utf8');
  } catch (err) {
    return { ok: false, code: 'unsafe_launcher', error: `启动脚本不可读：${String(err?.message || err)}` };
  }
  if (!text.includes('%*')) {
    return {
      ok: false,
      code: 'unsafe_launcher',
      error: `启动脚本没有转发参数（缺少 %*）：${shimPath}，无法确认参数会原样传给 CLI，拒绝执行`,
    };
  }
  // 只认显式的 node 脚本引用：%~dp0 / %dp0% 展开后必须是真实存在的文件
  const expanded = text.replace(/%~dp0/gi, `${dir}\\`).replace(/%dp0%/gi, `${dir}\\`);
  const tokens = [...expanded.matchAll(/"?([^"\r\n]*?\.(?:js|cjs|mjs))"?/gi)].map((m) => m[1].trim());
  const scripts = [];
  for (const token of tokens) {
    if (!token || /%/.test(token)) continue;
    const resolved = path.resolve(dir, token);
    if (fileExists(resolved) && !scripts.includes(resolved)) scripts.push(resolved);
  }
  if (scripts.length !== 1) {
    return {
      ok: false,
      code: 'unsafe_launcher',
      error:
        scripts.length === 0
          ? `拒绝以 ${path.extname(shimPath)} 启动器执行 ${shimPath}：未找到可验证的 node 入口脚本，该入口只能经 cmd.exe 解释参数，无法保证参数安全`
          : `拒绝以 ${path.extname(shimPath)} 启动器执行 ${shimPath}：解析出多个候选入口（${scripts.join(', ')}），无法确定唯一安全入口`,
    };
  }
  // 解释器优先用脚本里声明的 node.exe；缺失时回退到当前进程的 node
  const exeMatch = expanded.match(/"?([^"\r\n]*?[\\/]node\.exe)"?/i);
  const interpreter = exeMatch && fileExists(exeMatch[1].trim()) ? exeMatch[1].trim() : process.execPath;
  return {
    ok: true,
    executable: interpreter,
    args: [scripts[0], ...args],
    bridge: 'node-shim',
    resolvedFrom: shimPath,
  };
}

/**
 * 历史配置里常把可执行文件路径连引号一起写进 command（那是给 shell 用的写法）。
 * 现在不经过 shell，引号对 CreateProcess 没有意义，只会让路径变成不存在的文件名，
 * 因此在这里剥掉一层包引号 —— 这一步不会改变任何参数语义，也不构成「转义」。
 */
function unquotePath(target) {
  const raw = String(target || '').trim();
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).trim();
  return raw;
}

/**
 * 启动器解析：先找官方 .exe 入口，再尝试 node 参数桥接，最后明确拒绝。
 * 永远不返回「用 shell 跑字符串」这条路径。
 */
export function resolveLaunchTarget(executablePath, args = []) {
  const target = unquotePath(executablePath);
  if (!target) return { ok: false, code: 'launcher_missing', error: '未解析出可执行文件路径' };
  if (process.platform !== 'win32') return { ok: true, executable: target, args: [...args], bridge: null };
  const ext = path.extname(target).toLowerCase();
  if (!WINDOWS_SHELL_LAUNCHERS.has(ext)) return { ok: true, executable: target, args: [...args], bridge: null };
  const base = path.basename(target, path.extname(target));
  const dir = path.dirname(target);
  for (const candidate of [
    path.join(dir, `${base}.exe`),
    path.join(dir, '..', `${base}.exe`),
    path.join(dir, '..', `${path.basename(dir)}.exe`),
  ]) {
    if (fileExists(candidate)) {
      return { ok: true, executable: path.resolve(candidate), args: [...args], bridge: 'official-exe', resolvedFrom: target };
    }
  }
  return bridgeWindowsShim(target, args);
}

/** 在 PATH 里找裸命令名（win32）：.exe 优先，其次才是 .cmd / .bat（后者继续走参数桥接） */
function whichOnWindows(name) {
  const dirs = [];
  const rawPath = process.env.Path || process.env.PATH || '';
  for (const dir of rawPath.split(path.delimiter)) {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  // 先找真实可执行映像，避免把 .cmd 当成首选入口
  for (const dir of dirs) {
    for (const ext of exts) {
      if (!/^\.(exe|com)$/i.test(ext)) continue;
      const candidate = path.join(dir, `${name}${ext.toLowerCase()}`);
      if (fileExists(candidate)) return candidate;
    }
    const direct = path.join(dir, name);
    if (fileExists(direct)) return direct;
  }
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext.toLowerCase()}`);
      if (fileExists(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 通用入口：接受绝对路径、相对路径或裸命令名（node / git / eslint）。
 * 裸命令名只在 win32 下需要额外解析，避免把 npm 这类 .cmd 直接交给 spawn 得到 ENOENT。
 */
export function resolveLauncher(command, args = []) {
  const target = unquotePath(command);
  if (!target) return { ok: false, code: 'launcher_missing', error: '未解析出可执行文件路径' };
  if (process.platform !== 'win32') return { ok: true, executable: target, args: [...args], bridge: null };
  if (path.isAbsolute(target) || /[\\/]/.test(target)) return resolveLaunchTarget(target, args);
  const found = whichOnWindows(target);
  if (!found) {
    return { ok: false, code: 'launcher_not_found', error: `在 PATH 中找不到可执行文件：${target}` };
  }
  return resolveLaunchTarget(found, args);
}
