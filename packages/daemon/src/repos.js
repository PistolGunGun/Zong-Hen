import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FINDING_STATUS } from '../../core/protocol.js';

/**
 * 协同区多仓库：workspace 不再必须是单个 git 仓库。
 *
 * 两种模式共存：
 * - 单仓库模式：workspace 自身就是 git 仓库根（旧行为，路径与接口完全不变）；
 * - 多仓库模式：workspace 是协同区根目录（如 E:\），一级子目录里的 git 仓库各自成仓。
 *
 * 归属约定：
 * - change / finding 的 repo 为空表示「协同区级」（单仓库模式下等价于根仓库）；
 * - file 语义始终是「所属仓库内相对路径」，无 repo 时相对 workspace 解析。
 */

export const EMPTY_HINT = '协同区内未发现 git 仓库';

/** 扫描时跳过的目录：数据目录、依赖目录与常见系统目录，避免把噪音当仓库 */
const SKIP_DIRS = new Set([
  '.git',
  '.zonghen',
  '.trae',
  '.idea',
  '.vscode',
  '.vs',
  'node_modules',
  '$RECYCLE.BIN',
  'System Volume Information',
  'Recovery',
  'Config.Msi',
]);

/**
 * git 可执行文件候选列表：优先 PATH 中的 git，再回退到常见安装位置。
 * 打包版 daemon 由 Electron 拉起，子进程 PATH 未必含 Git 安装目录，
 * 若只按 'git' 探测，会把「找不到 git」误判成「协同区内没有仓库」。
 */
let gitExecutableCache = null;

export function gitExecutableCandidates() {
  if (gitExecutableCache) return gitExecutableCache;
  const list = [];
  const fromEnv = String(process.env.ZONGHEN_GIT || '').trim();
  if (fromEnv) list.push(fromEnv);
  list.push('git');
  if (process.platform === 'win32') {
    const roots = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : '',
    ];
    for (const root of roots) {
      if (!root) continue;
      const exe = path.join(root, 'Git', 'cmd', 'git.exe');
      if (fs.existsSync(exe) && !list.includes(exe)) list.push(exe);
    }
  }
  gitExecutableCache = list;
  return list;
}

export function gitRun(cwd, args, timeoutMs = 120000) {
  const candidates = gitExecutableCandidates();
  return new Promise((resolve) => {
    const runAt = (index) => {
      execFile(
        candidates[index],
        args,
        { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          // ENOENT 表示该候选路径下没有可执行文件：换下一个候选，不当作 git 执行失败
          if (err && err.code === 'ENOENT' && index + 1 < candidates.length) {
            runAt(index + 1);
            return;
          }
          resolve({
            code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
            stdout: String(stdout || ''),
            stderr: String(stderr || '') || (err ? String(err.message || '') : ''),
          });
        },
      );
    };
    runAt(0);
  });
}

/**
 * Windows 上临时目录常以 8.3 短名出现（C:\Users\ADMINI~1\...），而 git 输出的是真实长名，
 * 直接字符串比较会误判。这里统一走 realpath 规范化，再按平台大小写规则比较。
 */
export function normPath(target) {
  const abs = path.resolve(String(target || '.'));
  let real = abs;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    // 目标尚不存在：对最近的已存在父级做 realpath，再拼回剩余路径段
    let parent = path.dirname(abs);
    const tail = [path.basename(abs)];
    let guard = 0;
    while (parent !== path.dirname(parent) && guard < 24) {
      try {
        real = path.join(fs.realpathSync.native(parent), ...tail);
        break;
      } catch {
        tail.unshift(path.basename(parent));
        parent = path.dirname(parent);
        guard += 1;
      }
    }
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function samePath(a, b) {
  if (!a || !b) return false;
  return normPath(a) === normPath(b);
}

/** 仓库根目录：git rev-parse --show-toplevel；不是仓库返回 null */
async function toplevelOf(dir) {
  if (!dir) return null;
  const res = await gitRun(dir, ['rev-parse', '--show-toplevel']);
  if (res.code !== 0) return null;
  const top = res.stdout.trim();
  return top || null;
}

export async function isGitRepo(dir) {
  return Boolean(await toplevelOf(dir));
}

/** 仓库名只用于标识与路径拼接，禁止分隔符与上跳，避免拼出越界路径 */
export function assertRepoName(name) {
  const value = String(name || '').trim();
  if (!value) throw new Error('repo 不能为空');
  if (value.length > 128) throw new Error('repo 过长（最多 128 字符）');
  if (value === '.' || value === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(value)) {
    throw new Error(`repo 含非法字符: ${name}`);
  }
  return value;
}

/** 协同区根目录自身作为仓库时的名字：E:\ → E，D:\work\coop → coop */
export function implicitRepoName(workspace) {
  const abs = path.resolve(String(workspace || '.'));
  const base = path.basename(abs);
  if (base && base !== path.sep) return base;
  const root = path.parse(abs).root.replace(/[\\/:]+/g, '');
  return root || 'workspace';
}

async function inspectRepo(workspace, rootPath, isRoot) {
  const name = isRoot ? implicitRepoName(workspace) : path.basename(rootPath);
  const info = {
    name,
    rootPath: path.resolve(rootPath),
    isRoot,
    branch: null,
    head: null,
    dirtyCount: 0,
    dirtyFiles: [],
    error: null,
    scannedAt: Date.now(),
  };

  const branch = await gitRun(rootPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch.code === 0 && branch.stdout.trim()) {
    info.branch = branch.stdout.trim();
  } else {
    // 空仓库（尚无提交）下 HEAD 不存在，退回读当前分支名
    const sym = await gitRun(rootPath, ['symbolic-ref', '--short', 'HEAD']);
    if (sym.code === 0 && sym.stdout.trim()) info.branch = sym.stdout.trim();
  }

  const head = await gitRun(rootPath, ['rev-parse', '--short', 'HEAD']);
  if (head.code === 0 && head.stdout.trim()) info.head = head.stdout.trim();

  const status = await gitRun(rootPath, ['status', '--porcelain']);
  if (status.code === 0) {
    const lines = status.stdout.split('\n').filter((l) => l.trim().length > 0);
    info.dirtyCount = lines.length;
    info.dirtyFiles = lines.slice(0, 50).map((l) => l.slice(3).trim());
  } else {
    info.error = (status.stderr || '').trim().slice(0, 200) || 'git status 失败';
  }

  if (!info.branch && info.error === null) info.error = '无法读取分支（空仓库或非 git 目录）';
  return info;
}

function listChildDirs(root) {
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    dirs.push({ name: entry.name, fullPath: path.join(root, entry.name) });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  return dirs;
}

/**
 * 扫描协同区：workspace 自身是 git 仓库根 → 单仓库模式；否则看一级子目录里的 git 仓库。
 * 任何 git 异常都降级为「空协同区」，绝不抛错打断 daemon。
 */
export async function scanRepos(workspace) {
  const root = path.resolve(String(workspace || '.'));
  let top = null;
  try {
    top = await toplevelOf(root);
  } catch {
    top = null;
  }

  if (top && samePath(top, root)) {
    const repo = await inspectRepo(root, root, true);
    return { mode: 'single', repos: [repo], hint: '', workspace: root };
  }

  const repos = [];
  for (const dir of listChildDirs(root)) {
    if (!fs.existsSync(path.join(dir.fullPath, '.git'))) continue;
    repos.push(await inspectRepo(root, dir.fullPath, false));
  }

  return {
    mode: repos.length > 0 ? 'multi' : 'empty',
    repos,
    hint: repos.length > 0 ? '' : EMPTY_HINT,
    workspace: root,
  };
}

/**
 * 仓库注册表：带 TTL 缓存 + 手动重扫。
 * 同一进程内建议共用一个实例（daemon 里同时给 server 与 reviewer）。
 */
export class RepoRegistry {
  constructor({ config, store, ttlMs } = {}) {
    this.config = config;
    this.store = store;
    this.ttlMs = Number(ttlMs ?? config?.repos?.cacheTtlMs ?? 15000);
    this.cache = null;
    this.inflight = null;
  }

  get workspace() {
    return path.resolve(String(this.config?.workspace || '.'));
  }

  invalidate() {
    this.cache = null;
  }

  /** 缓存快照（不触发扫描）：供 /health 这类高频轻量接口使用 */
  peek() {
    return this.cache ? this._snapshot() : null;
  }

  async list({ force = false } = {}) {
    const fresh = !force && this.cache && Date.now() - this.cache.scannedAt < this.ttlMs;
    if (fresh) return this._snapshot();
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      let scanned;
      try {
        scanned = await scanRepos(this.workspace);
      } catch (err) {
        scanned = {
          mode: 'empty',
          repos: [],
          hint: `${EMPTY_HINT}（扫描失败：${String(err?.message || err)}）`,
          workspace: this.workspace,
        };
      }
      this.cache = { ...scanned, scannedAt: Date.now() };
      return this._snapshot();
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async rescan() {
    this.invalidate();
    return this.list({ force: true });
  }

  _snapshot() {
    if (!this.cache) {
      return {
        mode: 'empty',
        workspace: this.workspace,
        repos: [],
        count: 0,
        hint: EMPTY_HINT,
        scannedAt: null,
        cacheTtlMs: this.ttlMs,
      };
    }
    const open = this._openFindings();
    const repos = this.cache.repos.map((repo) => ({
      ...repo,
      findingsOpen: open.filter((f) => this.belongsTo(f, repo)).length,
    }));
    return {
      mode: this.cache.mode,
      workspace: this.cache.workspace || this.workspace,
      repos,
      count: repos.length,
      hint: this.cache.hint || '',
      scannedAt: this.cache.scannedAt,
      cacheTtlMs: this.ttlMs,
    };
  }

  _openFindings() {
    try {
      return this.store ? this.store.listFindings({ status: FINDING_STATUS.OPEN }) : [];
    } catch {
      return [];
    }
  }

  /**
   * finding 归属判断：无 repo 的历史数据归到根仓库。
   * 单仓库模式下根仓库即 workspace 自身，与旧行为一致。
   */
  belongsTo(finding, repo) {
    const value = String(finding?.repo || '').trim();
    if (value) return value.toLowerCase() === String(repo.name).toLowerCase();
    return Boolean(repo.isRoot);
  }

  async find(name) {
    const wanted = String(name || '')
      .trim()
      .toLowerCase();
    if (!wanted) return null;
    const snap = await this.list();
    return snap.repos.find((r) => String(r.name).toLowerCase() === wanted) || null;
  }
}

/**
 * 把一次请求的 repo / rootPath / file 解析成「归属仓库 + 仓库根 + 仓库内相对路径」。
 * 解析失败返回 { ok:false, error }，由调用方决定 400 与提示文案。
 */
export async function resolveScope(registry, input = {}) {
  const snap = await registry.list();
  const workspace = snap.workspace;
  const requestedRepo = String(input.repo || '').trim();
  const requestedRoot = String(input.rootPath || '').trim();

  if (requestedRepo) {
    const found = snap.repos.find((r) => String(r.name).toLowerCase() === requestedRepo.toLowerCase()) || null;
    if (!found) {
      const options = snap.repos.map((r) => r.name);
      return {
        ok: false,
        code: 'repo_not_found',
        error: options.length
          ? `未找到仓库: ${requestedRepo}，可选：${options.join('、')}`
          : `未找到仓库: ${requestedRepo}（${EMPTY_HINT}）`,
        available: options,
        mode: snap.mode,
        hint: snap.hint,
      };
    }
    return {
      ok: true,
      mode: snap.mode,
      hint: snap.hint,
      repo: found.isRoot ? null : found.name,
      repoName: found.name,
      rootPath: found.rootPath,
      // 显式指定仓库时 file 原样回传（语义已是仓库内相对路径）
      file: String(input.file || '') || undefined,
      repoInfo: found,
      coop: false,
    };
  }

  if (requestedRoot) {
    const abs = path.isAbsolute(requestedRoot) ? requestedRoot : path.resolve(workspace, requestedRoot);
    const found = snap.repos.find((r) => samePath(r.rootPath, abs)) || null;
    // rootPath 就是协同区根（单仓库旧数据、协同区级变更、空协同区）时按协同区级处理，不报错
    if (!found && samePath(abs, workspace)) {
      return {
        ok: true,
        mode: snap.mode,
        hint: snap.hint,
        repo: null,
        repoName: null,
        rootPath: workspace,
        file: String(input.file || '') || undefined,
        repoInfo: null,
        coop: true,
      };
    }
    if (!found) {
      const options = snap.repos.map((r) => r.name);
      return {
        ok: false,
        code: 'repo_not_found',
        error: options.length
          ? `rootPath 不属于协同区内任何仓库: ${requestedRoot}`
          : `rootPath 不属于协同区内任何仓库: ${requestedRoot}（${EMPTY_HINT}）`,
        available: options,
        mode: snap.mode,
        hint: snap.hint,
      };
    }
    return {
      ok: true,
      mode: snap.mode,
      hint: snap.hint,
      repo: found.isRoot ? null : found.name,
      repoName: found.name,
      rootPath: found.rootPath,
      file: String(input.file || '') || undefined,
      repoInfo: found,
      coop: false,
    };
  }

  // 单仓库模式：默认落根仓库，repo 字段保持 null，历史数据与指纹完全兼容
  if (snap.mode === 'single') {
    const root = snap.repos[0];
    return {
      ok: true,
      mode: 'single',
      hint: '',
      repo: null,
      repoName: root?.name || implicitRepoName(workspace),
      rootPath: root?.rootPath || workspace,
      repoInfo: root || null,
      coop: false,
      implicit: true,
    };
  }

  // 多仓库模式：允许 file 带仓库名前缀（如 repoA/src/a.js），自动落到对应仓库
  const rawFile = String(input.file || '').replace(/\\/g, '/');
  if (rawFile) {
    const segments = rawFile.split('/').filter(Boolean);
    if (segments.length > 1) {
      const head = segments[0];
      const found = snap.repos.find((r) => String(r.name).toLowerCase() === head.toLowerCase());
      if (found) {
        return {
          ok: true,
          mode: snap.mode,
          hint: snap.hint,
          repo: found.isRoot ? null : found.name,
          repoName: found.name,
          rootPath: found.rootPath,
          file: segments.slice(1).join('/'),
          inferred: true,
          repoInfo: found,
          coop: false,
        };
      }
    }
  }

  // 多仓库模式下 file 没带仓库前缀时，按「谁真的有这个文件」定位归属仓库。
  // 否则一个明明在 A 仓库里的文件会被记成「协同区级」，而 A 的 pre-commit 门禁按 repo 过滤，
  // 看不到这条意见就等于漏审放行——「一个编一个审」最怕这种静默放行。
  if (rawFile) {
    const relInput = rawFile.replace(/^\.\//, '');
    const deepestFirst = (a, b) => b.rootPath.length - a.rootPath.length;
    let owner = null;
    if (path.isAbsolute(relInput)) {
      const absFile = path.normalize(relInput);
      owner =
        snap.repos
          .filter((r) => {
            const rel = path.relative(r.rootPath, absFile);
            return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
          })
          .sort(deepestFirst)[0] || null;
    } else {
      // 相对路径优先按「文件真实存在」判定，取最深的仓库；都不存在再看协同区根下的路径前缀
      const existsOwners = snap.repos
        .filter((r) => {
          try {
            return fs.statSync(path.join(r.rootPath, relInput)).isFile();
          } catch {
            return false;
          }
        })
        .sort(deepestFirst);
      if (existsOwners.length) {
        owner = existsOwners[0];
      } else {
        const absFile = path.resolve(workspace, relInput);
        owner =
          snap.repos
            .filter((r) => {
              const rel = path.relative(r.rootPath, absFile);
              return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
            })
            .sort(deepestFirst)[0] || null;
      }
    }
    if (owner) {
      const absFile = path.isAbsolute(relInput) ? path.normalize(relInput) : path.join(owner.rootPath, relInput);
      return {
        ok: true,
        mode: snap.mode,
        hint: snap.hint,
        repo: owner.isRoot ? null : owner.name,
        repoName: owner.name,
        rootPath: owner.rootPath,
        file: path.relative(owner.rootPath, absFile).replace(/\\/g, '/'),
        inferred: true,
        repoInfo: owner,
        coop: false,
      };
    }
  }

  // 无仓库信息：视为协同区级变更，根目录为协同区根
  return {
    ok: true,
    mode: snap.mode,
    hint: snap.hint,
    repo: null,
    repoName: null,
    rootPath: workspace,
    repoInfo: null,
    coop: true,
  };
}
