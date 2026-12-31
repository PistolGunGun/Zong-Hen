import { spawn } from 'node:child_process';
import { resolveLauncher } from './win-launch.js';
import fs from 'node:fs';
import path from 'node:path';
import { assertRepoName, gitRun, isGitRepo, normPath } from './repos.js';

/**
 * worktree 隔离：让 Trae 在一个独立分支/目录里写，外部助手在另一个只读视角验证。
 * 所有落盘路径都锁死在 <workspace>/.zonghen/wt/ 之下，越界直接拒绝。
 *
 * 协同区多仓库：
 * - 单仓库模式路径保持 <workspace>/.zonghen/wt/<task>（老结构，兼容既有数据）；
 * - 多仓库模式路径为 <workspace>/.zonghen/wt/<repo>/<task>，用 `git -C <repoRoot>` 落地，
 *   不污染各仓库自身的工作树。
 */

const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;

export { gitRun, isGitRepo };

export function assertTaskId(taskId) {
  const id = String(taskId || '');
  if (!ID_RE.test(id)) throw new Error('taskId 仅允许字母、数字、下划线和短横线（1-48 位）');
  return id;
}

export function worktreeRoot(config) {
  return path.join(config.workspace, config.worktree.dir);
}

/** 单仓库：<root>/<task>；多仓库：<root>/<repo>/<task> */
export function worktreePathOf(config, taskId, repo) {
  assertTaskId(taskId);
  const root = worktreeRoot(config);
  if (repo === undefined || repo === null || repo === '') return path.join(root, taskId);
  return path.join(root, assertRepoName(repo), taskId);
}

export function assertInside(root, target) {
  const r = normPath(root);
  const t = normPath(target);
  if (t !== r && !t.startsWith(r + path.sep)) {
    throw new Error(`路径越界，拒绝操作: ${path.resolve(target)}`);
  }
  return path.resolve(target);
}

/** git 命令的落点：指定仓库根存在时以仓库根为 cwd，否则退回 workspace（单仓库模式） */
function gitRootOf(config, options = {}) {
  const raw = options.repoRoot ? String(options.repoRoot) : '';
  return raw ? path.resolve(raw) : path.resolve(config.workspace);
}

export async function createWorktree(config, taskId, baseRef = 'HEAD', options = {}) {
  if (!config.worktree.enabled) throw new Error('worktree 隔离已在配置中禁用');
  const id = assertTaskId(taskId);
  const repo = options.repo ? assertRepoName(options.repo) : null;
  const gitRoot = gitRootOf(config, options);
  if (!(await isGitRepo(gitRoot))) {
    throw new Error(
      repo
        ? `仓库 ${repo} 不是 git 仓库，worktree 隔离不可用（请先 git init）`
        : '工作区不是 git 仓库，worktree 隔离不可用（请先 git init）',
    );
  }
  const dir = worktreePathOf(config, id, repo);
  if (fs.existsSync(dir)) throw new Error(`worktree 目录已存在: ${dir}`);

  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const branch = `assistant/${id}`;
  const res = await gitRun(gitRoot, ['worktree', 'add', '-b', branch, dir, baseRef]);
  if (res.code !== 0) {
    throw new Error(`git worktree add 失败: ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
  }
  invalidateWorktreeCache();
  const result = { taskId: id, dir, branch, baseRef };
  if (repo) {
    result.repo = repo;
    result.rootPath = gitRoot;
  }
  return result;
}

/* worktree 列表缓存：git worktree list 与 git 仓库探测都是子进程，dashboard 每次聚合都要跑。
   以仓库 .git 目录及其关键 ref 文件的 mtime 作为指纹，仓库无变化时直接复用上次结果；
   createWorktree / removeWorktree 成功后主动清缓存，避免读到脏数据。 */
const WT_CACHE_TTL_MS = 30000;
const wtCache = new Map();

function worktreeStamp(gitRoot) {
  const gitPath = path.join(gitRoot, '.git');
  let stamp = 0;
  const touch = (target) => {
    try {
      stamp = Math.max(stamp, fs.statSync(target).mtimeMs);
    } catch {
      /* 文件缺失按 0 处理，不影响指纹可用性 */
    }
  };
  touch(gitPath);
  try {
    if (fs.statSync(gitPath).isDirectory()) {
      for (const rel of ['HEAD', 'index', 'packed-refs', 'refs', 'worktrees']) touch(path.join(gitPath, rel));
    }
  } catch {
    /* 非 git 仓库时没有 .git，指纹保持 0，交给 isGitRepo 判定 */
  }
  return stamp;
}

function invalidateWorktreeCache() {
  wtCache.clear();
}

export async function listWorktrees(config, options = {}) {
  const repo = options.repo ? assertRepoName(options.repo) : null;
  const gitRoot = gitRootOf(config, options);
  const stamp = worktreeStamp(gitRoot);
  const cacheKey = `${normPath(gitRoot)}::${repo || ''}`;
  const hit = wtCache.get(cacheKey);
  if (hit && hit.stamp === stamp && Date.now() - hit.at < WT_CACHE_TTL_MS) {
    return hit.items.map((it) => ({ ...it }));
  }
  if (!(await isGitRepo(gitRoot))) return [];
  const res = await gitRun(gitRoot, ['worktree', 'list', '--porcelain']);
  if (res.code !== 0) return [];
  const root = path.resolve(worktreeRoot(config));
  const items = [];
  let cur = null;
  for (const line of res.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) items.push(cur);
      cur = { path: line.slice(9).trim() };
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice(7).trim();
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice(5).trim();
    }
  }
  if (cur) items.push(cur);
  const result = items
    .filter((it) => {
      try {
        assertInside(root, it.path);
        return true;
      } catch {
        return false;
      }
    })
    .map((it) => {
      // Windows 上 workspace 可能由 8.3 短名传入，而 git 输出真实长名：
      // 必须两侧都走 normPath 再算相对路径，否则会算出 ..\..\ 导致 taskId 解析错乱
      const parts = path.relative(normPath(root), normPath(it.path)).split(path.sep).filter(Boolean);
      const entry = { ...it };
      if (repo) {
        // 多仓库：<repo>/<task>
        entry.repo = repo;
        entry.taskId = parts[1] || null;
      } else {
        entry.taskId = parts[0];
      }
      return entry;
    })
    .filter((it) => (repo ? it.repo === repo : true));
  wtCache.set(cacheKey, { stamp, at: Date.now(), items: result });
  return result.map((it) => ({ ...it }));
}

export async function removeWorktree(config, taskId, options = {}) {
  const { deleteBranch = true } = options;
  const id = assertTaskId(taskId);
  const repo = options.repo ? assertRepoName(options.repo) : null;
  const gitRoot = gitRootOf(config, options);
  const dir = assertInside(path.resolve(worktreeRoot(config)), worktreePathOf(config, id, repo));
  const notes = [];

  if (fs.existsSync(dir)) {
    const res = await gitRun(gitRoot, ['worktree', 'remove', '--force', dir]);
    if (res.code !== 0) {
      notes.push(`git worktree remove 失败，改走目录清理: ${(res.stderr || '').trim().slice(0, 200)}`);
    }
  }
  if (fs.existsSync(dir)) {
    // 二次确认仍在受控目录内才允许物理删除
    assertInside(path.resolve(worktreeRoot(config)), dir);
    fs.rmSync(dir, { recursive: true, force: true });
    notes.push('已清理残留目录');
  }
  await gitRun(gitRoot, ['worktree', 'prune']);

  if (deleteBranch) {
    const res = await gitRun(gitRoot, ['branch', '-D', `assistant/${id}`]);
    if (res.code !== 0) notes.push(`分支删除跳过: ${(res.stderr || '').trim().slice(0, 160)}`);
  }
  invalidateWorktreeCache();
  const result = { taskId: id, dir, notes };
  if (repo) {
    result.repo = repo;
    result.rootPath = gitRoot;
  }
  return result;
}

/** 在指定 worktree（或主工作区 / 指定仓库根）跑验证命令，返回结构化结果 */
export async function verifyIn(config, taskId, options = {}) {
  const repo = options.repo ? assertRepoName(options.repo) : null;
  const cwd = taskId
    ? worktreePathOf(config, taskId, repo)
    : options.repoRoot
      ? path.resolve(options.repoRoot)
      : config.workspace;
  if (!fs.existsSync(cwd)) throw new Error(`目录不存在: ${cwd}`);
  const commands = config.verify.commands || [];
  if (commands.length === 0) {
    return { ok: true, skipped: true, note: '未配置 verify.commands，跳过验证', cwd, results: [] };
  }

  const results = [];
  for (const command of commands) {
    const started = Date.now();
    const res = await runSpawn(command, cwd, config.verify.timeoutMs);
    // R32：只有真实、明确的退出码 0 才算验证通过。信号终止（exitCode 为 null）、
    // 超时、spawn 失败都不是 0，旧实现把它们归一成 0 会让验证结果伪通过。
    const passed = res.exitCode === 0 && !res.signal && !res.timedOut && !res.spawnError;
    results.push({
      name: command.name || command.command,
      code: res.code,
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: Boolean(res.timedOut),
      spawnError: res.spawnError || null,
      ok: passed,
      durationMs: Date.now() - started,
      output: `${res.stdout}\n${res.stderr}`.trim().slice(0, 4000),
    });
    if (!passed && command.blocking !== false) break;
  }
  return {
    ok: results.every((r) => r.ok),
    skipped: false,
    cwd,
    results,
  };
}

/**
 * 执行一条配置的验证命令（R09 / 第八节 8.1）。
 *
 * 旧实现在 Windows 下开 shell：config.verify.commands 是用户配置，和被审查代码同属外部输入，
 * 一旦拼进命令行就会被 cmd 二次解释。这里改成「可执行文件 + 参数数组 + shell:false」，
 * .cmd / .bat 交给 win-launch 做参数桥接，桥接不成立就返回 126 明确失败，不静默退回 shell。
 */
function runSpawn(command, cwd, timeoutMs = 300000) {
  return new Promise((resolve) => {
    const target = resolveLauncher(command.command, (command.args || []).map((a) => String(a)));
    if (!target.ok) {
      resolve({
        // code 保留 126 供旧调用方判断失败；exitCode 为 null 明确表示「没有拿到退出码」
        code: 126,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: `[${target.code}] ${target.error}`,
        stdout: '',
        stderr: `[${target.code}] ${target.error}`,
      });
      return;
    }
    const child = spawn(target.executable, target.args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill();
      // R32：超时不是「退出码 124 的正常退出」，exitCode 必须为 null；
      // code 仍保留 124，供 verifications.statusOf 判成 TIMEOUT（不改变该语义）。
      resolve({
        code: 124,
        exitCode: null,
        signal: null,
        timedOut: true,
        spawnError: null,
        stdout,
        stderr: `${stderr}\n[超时 ${timeoutMs}ms]`,
      });
    }, timeoutMs);

    child.stdout?.on('data', (d) => (stdout += d.toString()));
    child.stderr?.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        code: 127,
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: String(err?.message || err),
        stdout,
        stderr: String(err?.message || err),
      });
    });
    child.on('close', (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // R32：被信号终止时 code 为 null，绝不能补成 0——那会让上层把「被杀掉」当成成功。
      const exitCode = Number.isInteger(code) ? code : null;
      resolve({
        code: exitCode,
        exitCode,
        signal: signal || null,
        timedOut: false,
        spawnError: null,
        stdout,
        stderr,
      });
    });
  });
}
