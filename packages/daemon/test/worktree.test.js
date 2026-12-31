/**
 * worktree.js 单元测试。
 *
 * 覆盖：taskId 校验、worktree 路径推导、assertInside 越界保护（含 Windows 8.3
 * 短路径与 junction 逃逸）、git 仓库判定、worktree 创建/列举/回收、verifyIn 执行。
 *
 * 全部使用 node:test + node:assert，零第三方依赖。
 * 所有 git 操作都在系统临时目录内独立初始化的一次性仓库中完成，绝不触碰项目仓库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertInside,
  assertTaskId,
  createWorktree,
  gitRun,
  isGitRepo,
  listWorktrees,
  removeWorktree,
  verifyIn,
  worktreePathOf,
  worktreeRoot,
} from '../src/worktree.js';

const NODE_EXE = process.platform === 'win32' ? `"${process.execPath}"` : process.execPath;

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言结果 */
  }
}

/** 归一化比较：Windows 下 8.3 短名与长名指向同一路径 */
function samePath(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync.native(p).toLowerCase();
    } catch {
      return path.resolve(p).toLowerCase();
    }
  };
  return real(a) === real(b);
}

function mkConfig(workspace, over = {}) {
  return {
    workspace,
    worktree: { enabled: true, dir: '.zonghen/wt', ...(over.worktree || {}) },
    verify: { timeoutMs: 20000, commands: [], ...(over.verify || {}) },
  };
}

/** 在临时目录建一个带一次提交的独立仓库，返回仓库根路径 */
async function makeRepo() {
  const dir = mkTmp('zonghen-wt-');
  const init = await gitRun(dir, ['init', '-q']);
  assert.equal(init.code, 0, `git init 失败: ${init.stderr}`);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.zonghen/\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const a = 1;\n', 'utf8');
  await gitRun(dir, ['add', '.']);
  const commit = await gitRun(dir, [
    '-c',
    'user.name=assistant-test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-q',
    '-m',
    'init',
  ]);
  assert.equal(commit.code, 0, `git commit 失败: ${commit.stderr}`);
  return dir;
}

/* ------------------------------------------------------------------ */
/* taskId 与路径推导                                                    */
/* ------------------------------------------------------------------ */

test('assertTaskId：合法 id 原样返回，非法 id 一律拒绝', () => {
  assert.equal(assertTaskId('task_1-abc'), 'task_1-abc');
  assert.equal(assertTaskId('A'.repeat(48)), 'A'.repeat(48));

  const bad = ['', null, undefined, 'a b', 'a/b', 'a\\b', '..', '../etc', 'a.b', '任务', 'A'.repeat(49)];
  for (const id of bad) {
    assert.throws(() => assertTaskId(id), /taskId 仅允许/, `应拒绝 taskId: ${String(id)}`);
  }
});

test('worktreeRoot / worktreePathOf：锁定在 <workspace>/.zonghen/wt 下', () => {
  const ws = path.join('C:', 'demo', 'repo');
  const config = mkConfig(ws);
  assert.equal(worktreeRoot(config), path.join(ws, '.zonghen', 'wt'));
  assert.equal(worktreePathOf(config, 't1'), path.join(ws, '.zonghen', 'wt', 't1'));
  assert.throws(() => worktreePathOf(config, '../escape'), /taskId 仅允许/);

  const custom = mkConfig(ws, { worktree: { dir: 'custom-wt' } });
  assert.equal(worktreeRoot(custom), path.join(ws, 'custom-wt'));
});

/* ------------------------------------------------------------------ */
/* assertInside：越界保护与 realpath 规范化                              */
/* ------------------------------------------------------------------ */

test('assertInside：子路径与根本身通过，越界与前缀混淆被拒绝', async () => {
  const repo = await makeRepo();
  const outside = mkTmp('zonghen-outside-');
  try {
    const root = path.join(repo, '.zonghen', 'wt');
    fs.mkdirSync(path.join(root, 'demo'), { recursive: true });

    assert.equal(assertInside(root, path.join(root, 'demo')), path.resolve(root, 'demo'));
    assert.equal(assertInside(root, root), path.resolve(root));
    // 尚不存在的深层子路径也应放行（走父级 realpath + 拼回尾段）
    assert.equal(
      assertInside(root, path.join(root, 'demo', 'deep', 'file.js')),
      path.resolve(root, 'demo', 'deep', 'file.js'),
    );

    assert.throws(() => assertInside(root, path.join(root, '..', 'config.json')), /路径越界/);
    assert.throws(() => assertInside(root, `${root}-evil`), /路径越界/);
    assert.throws(() => assertInside(root, outside), /路径越界/);
  } finally {
    rmTmp(outside);
    rmTmp(repo);
  }
});

test('assertInside：Windows 8.3 短名与长名、大小写差异视为同一路径', async () => {
  const repo = await makeRepo();
  try {
    const root = path.join(repo, '.zonghen', 'wt');
    fs.mkdirSync(path.join(root, 'demo'), { recursive: true });

    // os.tmpdir() 在 Windows 上通常是 8.3 短名（C:\Users\ADMINI~1\...），
    // realpath 会解析成真实长名，两者必须被判定为同一路径。
    const longRepo = fs.realpathSync.native(repo);
    if (longRepo !== repo) {
      const longRoot = path.join(longRepo, '.zonghen', 'wt');
      assert.equal(assertInside(root, path.join(longRoot, 'demo')), path.resolve(longRoot, 'demo'));
      assert.equal(assertInside(longRoot, path.join(root, 'demo')), path.resolve(root, 'demo'));
      // 大小写差异同样不应误判（Windows 路径大小写不敏感）
      assert.equal(assertInside(root.toUpperCase(), path.join(root, 'demo')), path.resolve(root, 'demo'));
    }

    // 归一化后落在根外的相对路径必须被拒绝（防止 .. 逃逸）
    assert.throws(() => assertInside(root, path.join(root, 'demo', '..', '..', 'repo-file.js')), /路径越界/);
  } finally {
    rmTmp(repo);
  }
});

/* ------------------------------------------------------------------ */
/* git 仓库判定                                                         */
/* ------------------------------------------------------------------ */

test('isGitRepo：仓库内为 true，普通目录为 false', async () => {
  const repo = await makeRepo();
  const plain = mkTmp('zonghen-plain-');
  try {
    assert.equal(await isGitRepo(repo), true);
    assert.equal(await isGitRepo(plain), false);
    assert.equal(await isGitRepo(path.join(plain, 'not-exist')), false);
  } finally {
    rmTmp(repo);
    rmTmp(plain);
  }
});

/* ------------------------------------------------------------------ */
/* createWorktree                                                       */
/* ------------------------------------------------------------------ */

test('createWorktree：在临时仓库内创建独立分支与目录', async () => {
  const repo = await makeRepo();
  try {
    const config = mkConfig(repo);
    const res = await createWorktree(config, 'task_1');

    assert.equal(res.taskId, 'task_1');
    assert.equal(res.branch, 'assistant/task_1');
    assert.equal(res.baseRef, 'HEAD');
    assert.equal(res.dir, worktreePathOf(config, 'task_1'));
    assert.equal(fs.existsSync(res.dir), true);
    assert.equal(fs.existsSync(path.join(res.dir, 'app.js')), true);

    const branch = await gitRun(repo, ['branch', '--list', 'assistant/task_1']);
    assert.match(branch.stdout, /assistant\/task_1/);

    const listed = await listWorktrees(config);
    const target = listed.find((it) => samePath(it.path, res.dir));
    assert.ok(target, 'listWorktrees 应包含新建的 worktree');
    assert.match(target.branch, /assistant\/task_1$/);
  } finally {
    rmTmp(repo);
  }
});

test('createWorktree：禁用、非法 id、非 git 仓库、目录重复、坏 baseRef 均报错', async () => {
  const repo = await makeRepo();
  const plain = mkTmp('zonghen-plain-');
  try {
    await assert.rejects(createWorktree(mkConfig(repo, { worktree: { enabled: false } }), 'task_1'), /已在配置中禁用/);
    await assert.rejects(createWorktree(mkConfig(repo), '../escape'), /taskId 仅允许/);
    await assert.rejects(createWorktree(mkConfig(plain), 'task_1'), /不是 git 仓库/);

    const config = mkConfig(repo);
    await createWorktree(config, 'dup');
    await assert.rejects(createWorktree(config, 'dup'), /worktree 目录已存在/);

    await assert.rejects(createWorktree(config, 'badref', 'no-such-ref'), /git worktree add 失败/);
    assert.equal(fs.existsSync(worktreePathOf(config, 'badref')), false);
  } finally {
    rmTmp(repo);
    rmTmp(plain);
  }
});

test('listWorktrees：非 git 工作区返回空数组', async () => {
  const plain = mkTmp('zonghen-plain-');
  try {
    assert.deepEqual(await listWorktrees(mkConfig(plain)), []);
  } finally {
    rmTmp(plain);
  }
});

/* ------------------------------------------------------------------ */
/* removeWorktree                                                       */
/* ------------------------------------------------------------------ */

test('removeWorktree：回收目录并删除分支', async () => {
  const repo = await makeRepo();
  try {
    const config = mkConfig(repo);
    const created = await createWorktree(config, 'gone');

    const res = await removeWorktree(config, 'gone');
    assert.equal(res.taskId, 'gone');
    assert.equal(fs.existsSync(created.dir), false);

    const branch = await gitRun(repo, ['branch', '--list', 'assistant/gone']);
    assert.equal(branch.stdout.trim(), '');
    assert.deepEqual(res.notes, []);

    const listed = await listWorktrees(config);
    assert.equal(listed.length, 0, 'worktree 根下已无残留条目（主工作区不在该根内，被过滤）');
  } finally {
    rmTmp(repo);
  }
});

test('removeWorktree：deleteBranch=false 保留分支；未创建的 id 不抛错', async () => {
  const repo = await makeRepo();
  try {
    const config = mkConfig(repo);
    const created = await createWorktree(config, 'keeptask');
    await removeWorktree(config, 'keeptask', { deleteBranch: false });

    assert.equal(fs.existsSync(created.dir), false);
    const branch = await gitRun(repo, ['branch', '--list', 'assistant/keeptask']);
    assert.match(branch.stdout, /assistant\/keeptask/);

    const missing = await removeWorktree(config, 'never-created');
    assert.equal(missing.taskId, 'never-created');
    assert.equal(missing.notes.length, 1);
    assert.match(missing.notes[0], /分支删除跳过/);
  } finally {
    rmTmp(repo);
  }
});

test('removeWorktree：非法 taskId 被拒绝，缺失元数据的残留目录被清理', async () => {
  const repo = await makeRepo();
  try {
    const config = mkConfig(repo);

    await assert.rejects(removeWorktree(config, '../escape'), /taskId 仅允许/);
    await assert.rejects(removeWorktree(config, 'a/b'), /taskId 仅允许/);

    // 目录存在但 git 不认识它（无 worktree 元数据）：git remove 失败后走 fs.rmSync 兜底
    const stale = worktreePathOf(config, 'stale');
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, 'leftover.txt'), 'x', 'utf8');

    const res = await removeWorktree(config, 'stale', { deleteBranch: false });
    assert.equal(fs.existsSync(stale), false);
    assert.ok(
      res.notes.some((n) => /worktree remove|已清理残留目录/.test(n)),
      `未记录兜底清理说明: ${JSON.stringify(res.notes)}`,
    );
  } finally {
    rmTmp(repo);
  }
});

/* ------------------------------------------------------------------ */
/* verifyIn                                                             */
/* ------------------------------------------------------------------ */

test('verifyIn：未配置命令时跳过，目录不存在时报错', async () => {
  const repo = await makeRepo();
  try {
    const config = mkConfig(repo);
    const skipped = await verifyIn(config, null);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.ok, true);
    assert.match(skipped.note, /未配置 verify.commands/);
    assert.equal(skipped.cwd, repo);

    await assert.rejects(verifyIn(mkConfig(repo), 'missing'), /目录不存在/);
  } finally {
    rmTmp(repo);
  }
});

test('verifyIn：命令成功返回 ok，失败按 blocking 决定是否中断', async () => {
  const repo = await makeRepo();
  try {
    const okScript = path.join(repo, 'verify-ok.mjs');
    const failScript = path.join(repo, 'verify-fail.mjs');
    fs.writeFileSync(okScript, "console.log('ok');\n", 'utf8');
    fs.writeFileSync(failScript, 'process.exit(3);\n', 'utf8');

    const okRes = await verifyIn(
      mkConfig(repo, {
        verify: { commands: [{ name: 'ok', command: NODE_EXE, args: [okScript] }] },
      }),
      null,
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.skipped, false);
    assert.equal(okRes.results.length, 1);
    assert.equal(okRes.results[0].code, 0);
    assert.equal(okRes.results[0].name, 'ok');
    assert.match(okRes.results[0].output, /ok/);

    const blocked = await verifyIn(
      mkConfig(repo, {
        verify: {
          commands: [
            { name: 'fail', command: NODE_EXE, args: [failScript] },
            { name: 'after', command: NODE_EXE, args: [okScript] },
          ],
        },
      }),
      null,
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.results.length, 1, '默认 blocking 应中断后续命令');
    assert.equal(blocked.results[0].code, 3);

    const nonBlocking = await verifyIn(
      mkConfig(repo, {
        verify: {
          commands: [
            { name: 'fail', command: NODE_EXE, args: [failScript], blocking: false },
            { name: 'after', command: NODE_EXE, args: [okScript] },
          ],
        },
      }),
      null,
    );
    assert.equal(nonBlocking.ok, false);
    assert.equal(nonBlocking.results.length, 2);
    assert.equal(nonBlocking.results[1].code, 0);
  } finally {
    rmTmp(repo);
  }
});

test('verifyIn：在指定 worktree 目录内执行命令', async () => {
  const repo = await makeRepo();
  try {
    const config = mkConfig(repo);
    const created = await createWorktree(config, 'verifywt');
    const script = path.join(repo, 'where.mjs');
    fs.writeFileSync(script, 'console.log(process.cwd());\n', 'utf8');

    const res = await verifyIn(
      { ...config, verify: { timeoutMs: 20000, commands: [{ command: NODE_EXE, args: [script] }] } },
      'verifywt',
    );
    assert.equal(res.skipped, false);
    assert.equal(res.ok, true);
    assert.equal(path.resolve(res.cwd), path.resolve(created.dir));
    assert.match(res.results[0].output.toLowerCase(), /verifywt/);
  } finally {
    rmTmp(repo);
  }
});
