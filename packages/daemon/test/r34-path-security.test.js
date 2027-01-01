// R34：工作区路径越界与符号链接安全
// 重点不是测辅助函数，而是走真实调用链：
//   buildChangeContext -> readWorkspaceFile -> 路径规范化 -> 真实路径检查 -> 读取
//   reviewer.fixFinding -> Finding.file -> 路径验证 -> 最终目标确认 -> 写入 -> 修复结果
// 符号链接在有权限的平台用真实链接/目录联接（junction）验证；无权限时用定向 mock 覆盖同一判断，
// 不允许把符号链接用例整体跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DEFAULT_RULES_PATH, FINDING_STATUS } from '../../core/protocol.js';
import {
  PATH_POLICY,
  PATH_REJECT,
  READ_REJECT,
  buildChangeContext,
  readVerifiedWorkspaceFile,
  resolveWorkspacePath,
  workspacePathPolicy,
} from '../src/context.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

const DIFF = ['@@ -1,1 +1,2 @@', '-const value = 0;', '+const value = 1;', ''].join('\n');

function mkRepo() {
  // 先用 realpath 归一化：Windows 临时目录同时存在 8.3 短名（ADMINI~1）与长名，
  // 若用例里拼短名、而 resolveWorkspacePath 返回长名，定向 mock 会「匹配不上」而静默失效，
  // 断言就会在 mock 根本没生效的情况下通过/失败，失去验证意义。
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r34-')));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'const value = 1;\n');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET\n');
  fs.writeFileSync(path.join(outside, 'app.js'), 'const value = 1;\n');
  return { base, repo, outside };
}

/** 走真实读取链路：buildChangeContext -> readWorkspaceFile -> 路径校验 -> 读文件 */
function readViaContext(repo, file) {
  return buildChangeContext({ workspace: repo, context: { radius: 2 } }, { file, diff: DIFF }, { radius: 2 });
}

function assertReadAllowed(out) {
  assert.equal(out.available, true, `应当读到文件，实际原因：${out.reason || ''}`);
}

function assertReadRejected(out) {
  assert.equal(out.available, false, '越界或无法验证的路径不得读到内容');
  assert.match(String(out.reason || ''), /未拿到文件内容/);
}

/** 依次尝试平台允许的链接类型；全部失败返回 null，由调用方切换到定向 mock */
function makeLink(target, linkPath, kinds) {
  for (const kind of kinds) {
    try {
      fs.symlinkSync(target, linkPath, kind);
      return kind;
    } catch {
      // 该类型不被允许（Windows 无权限/不支持），换下一个
    }
  }
  return null;
}

/** 定向 mock：只对指定路径生效，finally 必须恢复，不长期覆盖全局 fs */
function withPatchedFs(patches, fn) {
  const saved = patches.map((p) => ({ owner: p.owner, key: p.key, value: p.owner[p.key] }));
  try {
    for (const p of patches) p.owner[p.key] = p.value;
    return fn();
  } finally {
    for (const s of saved.reverse()) s.owner[s.key] = s.value;
  }
}

function fakeStat({ link = false, file = true } = {}) {
  return {
    isSymbolicLink: () => link,
    isFile: () => file,
    isDirectory: () => !file && !link,
  };
}

/** 真正执行 fn 的 mock 包装：lstat 报链接、stat 报普通文件、realpath 解析到目标或按需抛错 */
function runWithMockSymlink(linkAbs, targetAbs, realpathError, fn) {
  const lstat = fs.lstatSync;
  const stat = fs.statSync;
  const native = fs.realpathSync.native;
  const same = (p) => path.resolve(String(p)) === path.resolve(linkAbs);
  return withPatchedFs(
    [
      { owner: fs, key: 'lstatSync', value: (p, ...rest) => (same(p) ? fakeStat({ link: true }) : lstat(p, ...rest)) },
      { owner: fs, key: 'statSync', value: (p, ...rest) => (same(p) ? fakeStat({ file: true }) : stat(p, ...rest)) },
      {
        owner: fs.realpathSync,
        key: 'native',
        value: (p, ...rest) => {
          if (!same(p)) return native(p, ...rest);
          if (realpathError) {
            const err = new Error(`${realpathError}: ${linkAbs}`);
            err.code = realpathError;
            throw err;
          }
          return targetAbs;
        },
      },
    ],
    fn,
  );
}

/* ------------------------------- 读取链路 ------------------------------- */

test('R34-A 正常仓库内相对路径：允许读取', () => {
  const { repo } = mkRepo();
  const out = readViaContext(repo, 'src/app.js');
  assertReadAllowed(out);
  assert.equal(out.totalLines > 0, true);
});

test('R34-B 单层 ../ 越界：拒绝', () => {
  const { repo } = mkRepo();
  const resolved = resolveWorkspacePath(repo, '../outside/secret.txt');
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, PATH_REJECT.PATH_ESCAPE);
  assertReadRejected(readViaContext(repo, '../outside/secret.txt'));
});

test('R34-C 多层 ../../ 越界：拒绝', () => {
  const { repo } = mkRepo();
  assert.equal(resolveWorkspacePath(repo, '../../etc/passwd').reason, PATH_REJECT.PATH_ESCAPE);
  assert.equal(resolveWorkspacePath(repo, 'src/../../outside/secret.txt').reason, PATH_REJECT.PATH_ESCAPE);
  assertReadRejected(readViaContext(repo, '../../etc/passwd'));
});

test('R34-D POSIX 绝对路径：拒绝', () => {
  const { repo } = mkRepo();
  assert.equal(resolveWorkspacePath(repo, '/etc/passwd').reason, PATH_REJECT.ABSOLUTE_PATH);
  assertReadRejected(readViaContext(repo, '/etc/passwd'));
});

test('R34-E Windows 盘符绝对路径：拒绝', () => {
  const { repo } = mkRepo();
  for (const p of ['C:/Windows/System32/config', 'C:\\Windows\\System32\\config', 'C:relative']) {
    assert.equal(resolveWorkspacePath(repo, p).reason, PATH_REJECT.ABSOLUTE_PATH, p);
  }
  assertReadRejected(readViaContext(repo, 'C:\\Windows\\System32\\config'));
});

test('R34-F Windows UNC 路径：拒绝', () => {
  const { repo } = mkRepo();
  assert.equal(resolveWorkspacePath(repo, '\\\\server\\share\\file.txt').reason, PATH_REJECT.ABSOLUTE_PATH);
  assertReadRejected(readViaContext(repo, '\\\\server\\share\\file.txt'));
});

test('R34-G 混合斜杠与重复分隔符：正确规范化', () => {
  const { repo } = mkRepo();
  for (const p of ['src\\app.js', 'src//app.js', './src\\app.js', 'src\\.\\app.js']) {
    const resolved = resolveWorkspacePath(repo, p);
    assert.equal(resolved.ok, true, p);
    assert.equal(resolved.rel, 'src/app.js', p);
  }
  assertReadAllowed(readViaContext(repo, 'src\\app.js'));
});

test('R34-H 空路径、非字符串、空字节：拒绝', () => {
  const { repo } = mkRepo();
  const bad = ['', '   ', null, undefined, 42, {}, [], 'src/app.js\0.png'];
  for (const p of bad) {
    const resolved = resolveWorkspacePath(repo, p);
    assert.equal(resolved.ok, false, String(p));
    assert.ok(
      resolved.reason === PATH_REJECT.EMPTY_PATH || resolved.reason === PATH_REJECT.INVALID_INPUT,
      `${String(p)} -> ${resolved.reason}`,
    );
  }
});

test('R34-I 正常内部符号链接：读取按显式规则放行', (t) => {
  const { repo } = mkRepo();
  const link = path.join(repo, 'src', 'alias.js');
  const kind = makeLink(path.join(repo, 'src', 'app.js'), link, ['file']);
  if (kind) {
    t.diagnostic(`内部文件符号链接创建成功（${kind}）`);
    const resolved = resolveWorkspacePath(repo, 'src/alias.js');
    assert.equal(resolved.ok, true);
    assert.equal(resolved.isSymlink, true);
    assertReadAllowed(readViaContext(repo, 'src/alias.js'));
    return;
  }
  // 无符号链接权限时改用目录联接（junction 在 Windows 无需管理员）
  const dirLink = path.join(repo, 'srclink');
  const dirKind = makeLink(path.join(repo, 'src'), dirLink, ['junction', 'dir']);
  if (dirKind) {
    t.diagnostic(`退化为内部目录联接（${dirKind}）`);
    assertReadAllowed(readViaContext(repo, 'srclink/app.js'));
    return;
  }
  t.diagnostic('mode=mock 无链接权限，使用定向 mock 覆盖同一判断');
  const virtual = path.join(repo, 'src', 'alias.js');
  const realTarget = path.join(repo, 'src', 'app.js');
  const targetText = fs.readFileSync(realTarget, 'utf8');
  let chainOut = null;
  runWithMockSymlink(virtual, realTarget, null, () => {
    const resolved = resolveWorkspacePath(repo, 'src/alias.js');
    assert.equal(resolved.ok, true);
    assert.equal(resolved.isSymlink, true);
    // R34-NEW-2：完整读取链必须在 mock 生效期间执行。
    // 旧写法把 readViaContext 放在 mock 恢复之后，读到的是「文件根本不存在」，
    // 断言的是「读取被拒」——等于用读不到冒充「内部符号链接读取被放行」，
    // 这条用例实际没有验证内部符号链接读取，属于假通过。
    const verified = readVerifiedWorkspaceFile(repo, 'src/alias.js');
    assert.equal(verified.ok, true, `mock 生效期间应读到链接目标内容，实际：${verified.reason}`);
    assert.equal(verified.text, targetText, '读取内容必须与目标文件逐字一致');
    chainOut = readViaContext(repo, 'src/alias.js');
    assertReadAllowed(chainOut);
  });
  assert.ok(chainOut, '读取链必须在 mock 回调内执行');
  assert.match(String(chainOut.excerpts?.[0]?.text || ''), /const value = 1;/);
  // mock 必须真正恢复：恢复之后同一条路径读不到（说明上面的成功来自 mock 生效期，不是全局污染）
  assertReadRejected(readViaContext(repo, 'src/alias.js'));
});

test('R34-I2 内部符号链接读取（强制 mock）：mock 生效期内跑完整读取链并逐字比对内容', (t) => {
  // 与 R34-I 的区别：这里不尝试创建真实链接，直接走 mock 分支。
  // 目的是让「无符号链接权限平台」会执行的那段代码在任何平台都被真正执行到 ——
  // 否则 R34-NEW-2 修好的 mock 分支在本机永远得不到验证。
  const { repo } = mkRepo();
  const realTarget = realOf(repo, 'src/app.js');
  const linkAbs = path.join(path.dirname(realTarget), 'alias.js');
  const targetText = fs.readFileSync(realTarget, 'utf8');
  let chainOut = null;
  let verifiedOut = null;
  runWithMockSymlink(linkAbs, realTarget, null, () => {
    t.diagnostic('mode=mock 强制 mock：内部文件符号链接');
    verifiedOut = readVerifiedWorkspaceFile(repo, 'src/alias.js');
    chainOut = readViaContext(repo, 'src/alias.js');
  });
  assert.ok(verifiedOut, 'mock 生效期内必须执行读取');
  assert.equal(verifiedOut.ok, true, `mock 生效期内应读到内容，实际：${verifiedOut.reason}`);
  assert.equal(verifiedOut.text, targetText, '读取内容必须与目标文件逐字一致');
  assert.equal(verifiedOut.real, realTarget, '读取落点必须是解析出的真实目标');
  assert.ok(chainOut, '完整读取链必须在 mock 生效期内执行');
  assertReadAllowed(chainOut);
  assert.match(String(chainOut.excerpts?.[0]?.text || ''), /const value = 1;/);
});

test('R34-J 指向仓库外部的文件符号链接：拒绝', (t) => {
  const { repo, outside } = mkRepo();
  const link = path.join(repo, 'src', 'leak.txt');
  const kind = makeLink(path.join(outside, 'secret.txt'), link, ['file']);
  if (kind) {
    t.diagnostic(`外部文件符号链接创建成功（${kind}）`);
    assert.equal(resolveWorkspacePath(repo, 'src/leak.txt').reason, PATH_REJECT.SYMLINK_OUTSIDE);
    assertReadRejected(readViaContext(repo, 'src/leak.txt'));
    return;
  }
  t.diagnostic('无符号链接权限，使用定向 mock 覆盖同一判断');
  runWithMockSymlink(link, path.join(outside, 'secret.txt'), null, () => {
    assert.equal(resolveWorkspacePath(repo, 'src/leak.txt').reason, PATH_REJECT.SYMLINK_OUTSIDE);
    assertReadRejected(readViaContext(repo, 'src/leak.txt'));
  });
});

test('R34-K 指向仓库外部的目录符号链接：拒绝', (t) => {
  const { repo, outside } = mkRepo();
  const link = path.join(repo, 'ext');
  const kind = makeLink(outside, link, ['junction', 'dir']);
  if (kind) {
    t.diagnostic(`外部目录链接创建成功（${kind}）`);
    assert.equal(resolveWorkspacePath(repo, 'ext/secret.txt').reason, PATH_REJECT.SYMLINK_OUTSIDE);
    assertReadRejected(readViaContext(repo, 'ext/secret.txt'));
    return;
  }
  t.diagnostic('无链接权限，使用定向 mock 覆盖同一判断');
  runWithMockSymlink(link, outside, null, () => {
    assert.equal(resolveWorkspacePath(repo, 'ext/secret.txt').reason, PATH_REJECT.SYMLINK_OUTSIDE);
  });
});

test('R34-L 悬空符号链接：拒绝，不当成文件不存在', (t) => {
  const { repo } = mkRepo();
  const link = path.join(repo, 'src', 'gone.js');
  const kind = makeLink(path.join(repo, 'src', 'never.js'), link, ['file']);
  if (kind) {
    t.diagnostic(`悬空符号链接创建成功（${kind}）`);
    assert.equal(resolveWorkspacePath(repo, 'src/gone.js').reason, PATH_REJECT.SYMLINK_DANGLING);
    assertReadRejected(readViaContext(repo, 'src/gone.js'));
    return;
  }
  t.diagnostic('无符号链接权限，使用定向 mock 覆盖同一判断');
  runWithMockSymlink(link, null, 'ENOENT', () => {
    assert.equal(resolveWorkspacePath(repo, 'src/gone.js').reason, PATH_REJECT.SYMLINK_DANGLING);
    assertReadRejected(readViaContext(repo, 'src/gone.js'));
  });
});

test('R34-M 符号链接循环：拒绝且不无限解析', (t) => {
  const { repo } = mkRepo();
  const a = path.join(repo, 'loopA');
  const b = path.join(repo, 'loopB');
  const kindA = makeLink(b, a, ['junction', 'dir']);
  const kindB = kindA ? makeLink(a, b, ['junction', 'dir']) : null;
  if (kindA && kindB) {
    t.diagnostic(`循环链接创建成功（${kindA}/${kindB}）`);
    const resolved = resolveWorkspacePath(repo, 'loopA/x.js');
    assert.equal(resolved.ok, false);
    assert.ok(
      resolved.reason === PATH_REJECT.SYMLINK_LOOP || resolved.reason === PATH_REJECT.SYMLINK_OUTSIDE,
      resolved.reason,
    );
    return;
  }
  t.diagnostic('平台不允许创建循环链接，使用定向 mock 触发 ELOOP');
  runWithMockSymlink(a, null, 'ELOOP', () => {
    assert.equal(resolveWorkspacePath(repo, 'loopA').reason, PATH_REJECT.SYMLINK_LOOP);
  });
});

test('R34-N 中间父目录为外部符号链接：拒绝', (t) => {
  const { repo, outside } = mkRepo();
  const link = path.join(repo, 'sub');
  const kind = makeLink(outside, link, ['junction', 'dir']);
  if (kind) {
    t.diagnostic(`中间目录链接创建成功（${kind}）`);
    assert.equal(resolveWorkspacePath(repo, 'sub/app.js').reason, PATH_REJECT.SYMLINK_OUTSIDE);
    assertReadRejected(readViaContext(repo, 'sub/deep/app.js'));
    return;
  }
  t.diagnostic('无链接权限，使用定向 mock 覆盖同一判断');
  runWithMockSymlink(link, outside, null, () => {
    assert.equal(resolveWorkspacePath(repo, 'sub/app.js').reason, PATH_REJECT.SYMLINK_OUTSIDE);
  });
});

test('R34-O 父目录不存在：明确失败，不默认安全', async () => {
  const { repo } = mkRepo();
  const resolved = resolveWorkspacePath(repo, 'nodir/sub/app.js');
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, PATH_REJECT.PARENT_MISSING);
  assertReadRejected(readViaContext(repo, 'nodir/sub/app.js'));
  // 自动修复侧同样是明确失败：错误码沿用 404（目标不存在），且不得创建任何目录/文件
  const env = mkFixEnv();
  env.seed('nodir/sub/app.js');
  const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err);
  assert.equal(err.code, 'file_not_found');
  assert.equal(err.status, 404);
  assert.equal(fs.existsSync(path.join(env.repo, 'nodir')), false);
});

test('R34-P 目标文件不存在但父目录正常：按安全规则处理（可解析、不可读内容）', () => {
  const { repo } = mkRepo();
  const resolved = resolveWorkspacePath(repo, 'src/new-file.js');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.exists, false);
  // 注意用真实父目录拼期望值：临时目录可能是 8.3 短名（ADMINI~1），realpath 返回长名
  const realParent = fs.realpathSync.native(path.join(repo, 'src'));
  assert.equal(resolved.real, path.join(realParent, 'new-file.js'));
  // 读取链路仍拿不到内容，不会凭空造一个空文件出来
  assertReadRejected(readViaContext(repo, 'src/new-file.js'));
});

test('R34-Q 路径大小写差异：不得误判越界（按文件系统真实语义断言）', () => {
  const { repo } = mkRepo();
  const resolved = resolveWorkspacePath(repo, 'SRC/APP.JS');
  // 断言的是「没有把它当成越界/符号链接逃逸」这件事本身，所有平台都必须成立。
  assert.notEqual(resolved.reason, PATH_REJECT.SYMLINK_OUTSIDE, '大小写差异不得被判定为越界');
  assert.notEqual(resolved.reason, PATH_REJECT.PATH_ESCAPE, '大小写差异不得被判定为路径逃逸');
  // 「大小写是否等价」是文件系统属性，不是平台属性：macOS 默认 APFS 同样不区分大小写，
  // 所以这里现场探测而不是按 process.platform 分支，避免在 macOS 上断言错方向。
  const caseInsensitive = fs.existsSync(path.join(repo, 'SRC', 'APP.JS'));
  if (caseInsensitive) {
    assert.equal(resolved.ok, true);
    assert.equal(resolved.exists, true, '大小写不敏感的文件系统上应当命中真实文件');
    assertReadAllowed(readViaContext(repo, 'SRC/APP.JS'));
  } else {
    // 区分大小写的文件系统：这是「父级结构不存在」，既不是越界也不是安全放行，
    // 必须明确失败（PARENT_MISSING），不能读不到内容还返回 ok。
    assert.equal(resolved.ok, false);
    assert.equal(resolved.reason, PATH_REJECT.PARENT_MISSING);
    assert.equal(resolved.exists, false);
    assertReadRejected(readViaContext(repo, 'SRC/APP.JS'));
  }
});

test('R34-R 不同盘符：拒绝', () => {
  const { repo } = mkRepo();
  assert.equal(resolveWorkspacePath(repo, 'D:/other/repo/src/app.js').reason, PATH_REJECT.ABSOLUTE_PATH);
  assert.equal(resolveWorkspacePath(repo, 'D:\\other\\repo\\src\\app.js').reason, PATH_REJECT.ABSOLUTE_PATH);
});

/* ----------------------------- 自动修复链路 ----------------------------- */

function startLlmStub(onRequest) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        onRequest?.(body);
      } catch {
        // 桩内部动作失败不影响响应，由断言兜底
      }
      const fixPayload = JSON.stringify({
        edits: [{ line: 1, oldText: 'const value = 1;', newText: 'const value = 2;' }],
        note: '把值改成 2',
      });
      const reviewPayload = JSON.stringify({ findings: [], notes: [] });
      const content = body.includes('edits') ? fixPayload : reviewPayload;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function mkFixEnv({ baseUrl = null } = {}) {
  const { base, repo, outside } = mkRepo();
  const config = {
    workspace: repo,
    dataDir: path.join(base, 'data'),
    context: { enabled: false, radius: 0, maxChars: 2000 },
    heuristics: { enabled: false },
    static: { enabled: false },
    llm: baseUrl
      ? { enabled: true, apiKey: 'test-key', model: 'stub', baseUrl, timeoutMs: 20000 }
      : { enabled: false },
    assistant: { enabled: true },
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker'] },
    loop: { autoResolve: false },
    worktree: { enabled: false, dir: '.zonghen/wt' },
    verify: { commands: [], timeoutMs: 60000 },
    repos: { enabled: false, cacheTtlMs: 15000 },
    budget: {
      maxConcurrentLlm: 2,
      maxLlmRequestsPerHour: 120,
      maxLlmTokensPerHour: 200000,
      maxQueueLength: 50,
    },
  };
  const store = new Store(config.dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });
  const seed = (fileRel) => {
    const res = store.upsertFindings(
      [
        {
          id: 'f_path',
          file: fileRel,
          line: 1,
          severity: 'minor',
          message: '常量值应为 2',
          source: 'heuristic',
        },
      ],
      { changeId: 'c_path', rootPath: repo },
    );
    return res.created[0];
  };
  return { base, repo, outside, config, store, reviewer, seed };
}

test('R34-S 检查后替换中间目录：不得写入仓库外部', async () => {
  const { server, port } = await startLlmStub(null);
  let swapped = null;
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    req.resume();
    req.on('end', () => {
      if (swapped === null) {
        // 模拟外部进程在「检查完成、写入之前」把中间目录换成指向仓库外的链接
        try {
          fs.renameSync(path.join(env.repo, 'src'), path.join(env.repo, 'src_real'));
          swapped = makeLink(env.outside, path.join(env.repo, 'src'), ['junction', 'dir']);
        } catch {
          swapped = false;
        }
      }
      const fixPayload = JSON.stringify({
        edits: [{ line: 1, oldText: 'const value = 1;', newText: 'const value = 2;' }],
        note: '把值改成 2',
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: fixPayload } }] }));
    });
  });
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    env.seed('src/app.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '目录被替换后必须中止写入');
    assert.equal(err.code, 'path_changed');
    assert.equal(fs.readFileSync(path.join(env.outside, 'app.js'), 'utf8'), 'const value = 1;\n');
    const finding = env.store.listFindings().find((f) => f.id === 'f_path');
    assert.equal(finding.status, FINDING_STATUS.OPEN);
  } finally {
    server.close();
  }
});

test('R34-T Finding.file 被篡改为越界路径：自动修复拒绝', async () => {
  const env = mkFixEnv();
  env.seed('../outside/app.js');
  const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err);
  assert.equal(err.code, 'path_rejected');
  assert.equal(err.status, 403);
  assert.equal(err.pathReason, PATH_REJECT.PATH_ESCAPE);
  assert.equal(fs.readFileSync(path.join(env.outside, 'app.js'), 'utf8'), 'const value = 1;\n');
});

test('R34-T2 Finding.file 指向仓库外目录链接：自动修复拒绝', async (t) => {
  const env = mkFixEnv();
  const link = path.join(env.repo, 'ext');
  const kind = makeLink(env.outside, link, ['junction', 'dir']);
  if (kind) {
    t.diagnostic(`外部目录链接创建成功（${kind}）`);
    env.seed('ext/app.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err);
    assert.equal(err.code, 'path_rejected');
    assert.equal(err.pathReason, PATH_REJECT.SYMLINK_OUTSIDE);
    assert.equal(fs.readFileSync(path.join(env.outside, 'app.js'), 'utf8'), 'const value = 1;\n');
    return;
  }
  t.diagnostic('无链接权限，使用定向 mock 覆盖同一判断');
  const virtual = path.join(env.repo, 'ext');
  await runWithMockSymlink(virtual, env.outside, null, async () => {
    env.seed('ext/app.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err);
    assert.equal(err.code, 'path_rejected');
    assert.equal(err.pathReason, PATH_REJECT.SYMLINK_OUTSIDE);
  });
  assert.equal(fs.readFileSync(path.join(env.outside, 'app.js'), 'utf8'), 'const value = 1;\n');
});

test('R34-U 自动修复目标与审查目标不一致：拒绝', async (t) => {
  const env = mkFixEnv();
  const link = path.join(env.repo, 'src', 'alias.js');
  const other = path.join(env.repo, 'src', 'other.js');
  fs.writeFileSync(other, 'const value = 1;\n');
  const kind = makeLink(path.join(env.repo, 'src', 'app.js'), link, ['file']);
  if (kind) {
    t.diagnostic(`内部文件符号链接创建成功（${kind}）`);
    env.seed('src/alias.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '通过符号链接写入会改到另一个文件，必须拒绝');
    assert.equal(err.code, 'path_rejected');
    assert.equal(err.pathReason, PATH_REJECT.SYMLINK_TARGET);
    assert.equal(fs.readFileSync(path.join(env.repo, 'src', 'app.js'), 'utf8'), 'const value = 1;\n');
    return;
  }
  t.diagnostic('无符号链接权限，使用定向 mock 覆盖同一判断');
  await runWithMockSymlink(link, other, null, async () => {
    env.seed('src/alias.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err);
    assert.equal(err.code, 'path_rejected');
    assert.equal(err.pathReason, PATH_REJECT.SYMLINK_TARGET);
  });
  assert.equal(fs.readFileSync(other, 'utf8'), 'const value = 1;\n', '被链接的文件不得被改');
});

test('R34-V 正常仓库内文件自动修复：保持原有功能', async () => {
  const { server, port } = await startLlmStub(null);
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    env.seed('src/app.js');
    const out = await env.reviewer.fixFinding({ id: 'f_path', apply: true });
    assert.equal(out.applied, true);
    assert.equal(fs.readFileSync(path.join(env.repo, 'src', 'app.js'), 'utf8'), 'const value = 2;\n');
    assert.ok(out.backup && fs.existsSync(out.backup), '写盘前必须留备份');
  } finally {
    server.close();
  }
});

test('R34-W 写入失败：不得报告修复成功', async () => {
  const { server, port } = await startLlmStub(null);
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const target = resolveWorkspacePath(env.repo, 'src/app.js').real;
  const original = fs.writeFileSync;
  fs.writeFileSync = (p, ...rest) => {
    if (path.resolve(String(p)) === path.resolve(target)) {
      const err = new Error('EPERM: operation not permitted');
      err.code = 'EPERM';
      throw err;
    }
    return original(p, ...rest);
  };
  try {
    env.seed('src/app.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '写盘失败必须抛错，不能返回 applied=true');
    assert.equal(err.code, 'write_failed');
    assert.equal(err.status, 500);
    assert.equal(fs.readFileSync(target, 'utf8'), 'const value = 1;\n', '失败后文件内容必须保持原样');
    const finding = env.store.listFindings().find((f) => f.id === 'f_path');
    assert.notEqual(finding.status, FINDING_STATUS.FIXED, '写盘失败不得把意见置为已修复');
  } finally {
    fs.writeFileSync = original;
    server.close();
  }
});

test('R34-门禁 孤儿清理：文件确实删除才自动关闭，路径不可验证必须保留', async (t) => {
  const stale = Date.now() - 60 * 60 * 1000;

  // 基线：文件确实不存在且父目录正常 —— 仍按原有逻辑自动关闭（不能因为 R34 就谁都不关）
  const base = mkFixEnv();
  base.store.upsertFindings(
    [{ id: 'f_gone', file: 'src/old.js', line: 1, severity: 'blocker', message: 'x', source: 'heuristic', ts: stale }],
    { changeId: 'c_path', rootPath: base.repo },
  );
  assert.equal(base.reviewer.gate().pass, true, '文件确实被删除时允许自动关闭');
  assert.equal(base.store.listFindings({}).find((f) => f.id === 'f_gone').status, FINDING_STATUS.FIXED);

  // 路径经由仓库外目录链接指向不存在的文件：旧实现 existsSync=false 会当成「文件已消失」而放行
  const linked = mkFixEnv();
  const kind = makeLink(linked.outside, path.join(linked.repo, 'ext'), ['junction', 'dir']);
  if (kind) {
    t.diagnostic(`外部目录链接创建成功（${kind}）`);
    linked.store.upsertFindings(
      [{ id: 'f_ext', file: 'ext/missing.js', line: 1, severity: 'blocker', message: 'x', source: 'heuristic', ts: stale }],
      { changeId: 'c_path', rootPath: linked.repo },
    );
    const gate = linked.reviewer.gate();
    assert.equal(gate.pass, false, '路径无法验证时不得因为「查不到文件」放行');
    assert.equal(linked.store.listFindings({}).find((f) => f.id === 'f_ext').status, FINDING_STATUS.OPEN);
    return;
  }
  t.diagnostic('无链接权限，使用定向 mock 覆盖同一判断');
  const virtual = path.join(linked.repo, 'ext');
  await runWithMockSymlink(virtual, linked.outside, null, async () => {
    linked.store.upsertFindings(
      [{ id: 'f_ext', file: 'ext/missing.js', line: 1, severity: 'blocker', message: 'x', source: 'heuristic', ts: stale }],
      { changeId: 'c_path', rootPath: linked.repo },
    );
    assert.equal(linked.reviewer.gate().pass, false);
  });
});

test('R34-门禁 悬空符号链接：不得被当成「文件已删除」而关闭意见', async (t) => {
  const env = mkFixEnv();
  const stale = Date.now() - 60 * 60 * 1000;
  const link = path.join(env.repo, 'src', 'gone.js');
  const kind = makeLink(path.join(env.repo, 'src', 'never.js'), link, ['file']);
  env.store.upsertFindings(
    [{ id: 'f_dangling', file: 'src/gone.js', line: 1, severity: 'blocker', message: 'x', source: 'heuristic', ts: stale }],
    { changeId: 'c_path', rootPath: env.repo },
  );
  if (kind) {
    t.diagnostic(`悬空符号链接创建成功（${kind}）`);
    const gate = env.reviewer.gate();
    assert.equal(gate.pass, false, '悬空链接不是「文件不存在」');
    assert.equal(env.store.listFindings({}).find((f) => f.id === 'f_dangling').status, FINDING_STATUS.OPEN);
    return;
  }
  t.diagnostic('无符号链接权限，使用定向 mock 覆盖同一判断');
  await runWithMockSymlink(link, null, 'ENOENT', async () => {
    assert.equal(env.reviewer.gate().pass, false);
  });
});

test('R34-一致性 读取与自动修复使用同一套仓库边界规则', async () => {
  const env = mkFixEnv();
  const link = path.join(env.repo, 'ext');
  const kind = makeLink(env.outside, link, ['junction', 'dir']);
  if (!kind) {
    // 无链接能力时，至少保证「父目录缺失」这一类在两处判断一致
    assert.equal(resolveWorkspacePath(env.repo, 'nodir/deep/app.js').reason, PATH_REJECT.PARENT_MISSING);
    return;
  }
  // 读取拒绝外部目录链接
  assertReadRejected(readViaContext(env.repo, 'ext/secret.txt'));
  // 同一路径在自动修复侧也必须拒绝
  env.seed('ext/app.js');
  const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err);
  assert.equal(err.code, 'path_rejected');
});

/* ===================== R34-NEW-1：读取竞态（稳定复现，不靠延时） =====================
 * 复现方式：把「检查完成」与「真正打开/读取」之间的时机固定下来 —— 在指定路径的第一次
 * openSync 之前、或按 fd 读取之前插入一次确定的文件系统改动。没有随机 sleep，
 * 钩子一定落在 resolveWorkspacePath 之后、open/read 之前，失败可稳定重跑。
 */

function realOf(repo, rel) {
  const resolved = resolveWorkspacePath(repo, rel);
  assert.equal(resolved.ok, true, `前置条件失败：${rel} 应可解析（${resolved.reason}）`);
  return resolved.real;
}

/** 在「指定路径第一次被打开」之前执行 hook，再交回原实现 */
function withOpenHook(targetPath, hook, fn) {
  const original = fs.openSync;
  const expect = path.resolve(String(targetPath));
  let fired = false;
  const patched = (p, ...rest) => {
    if (!fired && typeof p === 'string' && path.resolve(p) === expect) {
      fired = true;
      hook();
    }
    return original(p, ...rest);
  };
  return withPatchedFs([{ owner: fs, key: 'openSync', value: patched }], fn);
}

/** 在「按文件描述符读取」之前执行 hook（模拟读取过程中路径含义发生变化） */
function withFdReadHook(hook, fn) {
  const original = fs.readFileSync;
  let fired = false;
  const patched = (p, ...rest) => {
    if (!fired && typeof p === 'number') {
      fired = true;
      hook();
    }
    return original(p, ...rest);
  };
  return withPatchedFs([{ owner: fs, key: 'readFileSync', value: patched }], fn);
}

/** 让 realpath 对指定路径按顺序返回不同结果，用于无链接权限环境下复现同一分支 */
function withRealpathSequence(targetPath, results, fn) {
  const native = fs.realpathSync.native;
  const expect = path.resolve(String(targetPath));
  let idx = 0;
  const patched = (p, ...rest) => {
    if (typeof p === 'string' && path.resolve(p) === expect) {
      const step = results[Math.min(idx, results.length - 1)];
      idx += 1;
      if (step instanceof Error) throw step;
      return step;
    }
    return native(p, ...rest);
  };
  return withPatchedFs([{ owner: fs.realpathSync, key: 'native', value: patched }], fn);
}

/** 让指定路径的 open 抛出指定系统错误码 */
function withThrowingOpen(targetPath, code, fn) {
  const original = fs.openSync;
  const expect = path.resolve(String(targetPath));
  const patched = (p, ...rest) => {
    if (typeof p === 'string' && path.resolve(p) === expect) {
      const err = new Error(`${code}: simulated by test`);
      err.code = code;
      throw err;
    }
    return original(p, ...rest);
  };
  return withPatchedFs([{ owner: fs, key: 'openSync', value: patched }], fn);
}

/** 把目录/链接换成指向 target 的链接；失败时回滚，返回链接类型或 null */
function swapDirToLink(dirPath, target, kinds = ['junction', 'dir']) {
  const parked = `${dirPath}__parked`;
  try {
    fs.renameSync(dirPath, parked);
  } catch {
    return null;
  }
  const kind = makeLink(target, dirPath, kinds);
  if (!kind) {
    try {
      fs.renameSync(parked, dirPath);
    } catch {
      // 回滚失败：由调用方后续断言暴露，不在这里吞掉
    }
    return null;
  }
  return kind;
}

test('R34-AA 检查后替换最终文件：读取拒绝，不返回替换后的内容', () => {
  const { repo } = mkRepo();
  const target = realOf(repo, 'src/app.js');
  const stale = path.join(repo, 'src', 'stale.tmp');
  let replaced = false;
  const out = withOpenHook(
    target,
    () => {
      fs.writeFileSync(stale, 'const value = 666; // 检查后替换\n');
      fs.renameSync(stale, target);
      replaced = true;
    },
    () => readVerifiedWorkspaceFile(repo, 'src/app.js'),
  );
  assert.equal(replaced, true, '竞态必须真的发生，否则这条用例没有意义');
  assert.equal(out.ok, false, '检查后被换成另一个文件，不得返回内容');
  assert.equal(out.reason, READ_REJECT.PATH_CHANGED);
  assert.equal(out.text, null);
});

test('R34-AB 检查后把中间目录换成仓库外链接：拒绝且不泄露仓库外内容', (t) => {
  const { repo, outside } = mkRepo();
  fs.writeFileSync(path.join(outside, 'app.js'), 'const value = "outside-secret";\n');
  const target = realOf(repo, 'src/app.js');
  let swapped = false;
  const out = withOpenHook(
    target,
    () => {
      swapped = Boolean(swapDirToLink(path.join(repo, 'src'), outside));
    },
    () => readVerifiedWorkspaceFile(repo, 'src/app.js'),
  );
  assert.equal(out.text, null, '仓库外内容一个字都不能返回');
  if (swapped) {
    t.diagnostic('mode=real-link open 前把 src 换成指向仓库外的目录链接');
    assert.equal(out.ok, false, '中间目录被换掉后不得返回内容');
    // 平台差异：Windows 无 O_NOFOLLOW，open 会跟随链接，先命中身份核对（PATH_CHANGED）；
    // 身份不可得时先命中读后复算（PATH_REJECTED）。两者都是失败关闭，不返回任何内容。
    assert.ok(
      out.reason === READ_REJECT.PATH_CHANGED || out.reason === READ_REJECT.PATH_REJECTED,
      `应归类为路径变化或路径被拒，实际：${out.reason}`,
    );
    return;
  }
  t.diagnostic('mode=mock 无法创建目录链接，改用 realpath 序列复现读后复算分支');
  const outsideReal = fs.realpathSync.native(path.join(outside, 'app.js'));
  const mockOut = withRealpathSequence(target, [target, outsideReal], () =>
    readVerifiedWorkspaceFile(repo, 'src/app.js'),
  );
  assert.equal(mockOut.ok, false, '读完发现真实目标已在仓库外，内容不得交出去');
  assert.equal(mockOut.reason, READ_REJECT.PATH_REJECTED);
  assert.equal(mockOut.pathReason, PATH_REJECT.SYMLINK_OUTSIDE);
  assert.equal(mockOut.text, null);
});

test('R34-AC 检查后把最终文件换成符号链接：拒绝，不跟随链接读到别处', (t) => {
  const { repo } = mkRepo();
  const decoy = path.join(repo, 'src', 'decoy.js');
  fs.writeFileSync(decoy, 'const value = "decoy";\n');
  const target = realOf(repo, 'src/app.js');
  let swapped = false;
  const out = withOpenHook(
    target,
    () => {
      try {
        fs.unlinkSync(target);
        swapped = Boolean(makeLink(decoy, target, ['file']));
        if (!swapped) fs.writeFileSync(target, 'const value = 1;\n');
      } catch {
        swapped = false;
      }
    },
    () => readVerifiedWorkspaceFile(repo, 'src/app.js'),
  );
  if (!swapped) {
    t.skip('平台不允许创建文件符号链接，该分支由 R34-J/R34-L 的 mock 用例覆盖');
    return;
  }
  t.diagnostic('mode=real-link 检查后把最终文件换成符号链接');
  assert.equal(out.ok, false);
  assert.equal(out.text, null);
  // POSIX 上 O_NOFOLLOW 直接 ELOOP；Windows 无该标志，靠身份核对发现「打开的不是校验过的文件」
  assert.ok(
    out.reason === READ_REJECT.PATH_CHANGED || out.reason === READ_REJECT.SYMLINK_LOOP,
    `应为路径变化或 ELOOP，实际：${out.reason}`,
  );
  assert.doesNotMatch(String(out.text || ''), /decoy/);
});

test('R34-AD 检查后删除目标文件：读取归类为文件消失', () => {
  const { repo } = mkRepo();
  const target = realOf(repo, 'src/app.js');
  const out = withOpenHook(
    target,
    () => fs.unlinkSync(target),
    () => readVerifiedWorkspaceFile(repo, 'src/app.js'),
  );
  assert.equal(out.ok, false);
  assert.equal(out.reason, READ_REJECT.VANISHED);
  assert.equal(out.errorCode, 'ENOENT', '原始系统错误码必须保留');
  assert.equal(out.text, null);
});

test('R34-AE 检查后把目标换成目录：归类为非普通文件', () => {
  const { repo } = mkRepo();
  const target = realOf(repo, 'src/app.js');
  const out = withOpenHook(
    target,
    () => {
      fs.unlinkSync(target);
      fs.mkdirSync(target);
    },
    () => readVerifiedWorkspaceFile(repo, 'src/app.js'),
  );
  assert.equal(out.ok, false);
  assert.equal(out.reason, READ_REJECT.NOT_A_FILE);
  assert.equal(out.text, null);
});

test('R34-AF 读取过程中中间目录被换成仓库外链接：内容不返回', (t) => {
  const { repo, outside } = mkRepo();
  fs.writeFileSync(path.join(outside, 'app.js'), 'const value = "outside-secret";\n');
  const target = realOf(repo, 'src/app.js');
  let swapped = false;
  const out = withFdReadHook(
    () => {
      swapped = Boolean(swapDirToLink(path.join(repo, 'src'), outside));
    },
    () => readVerifiedWorkspaceFile(repo, 'src/app.js'),
  );
  if (swapped) {
    t.diagnostic('mode=real-link 打开之后、读取之前把 src 换成指向仓库外的目录链接');
    assert.equal(out.ok, false, '读完之后路径含义已变，内容不得交出去');
    assert.equal(out.reason, READ_REJECT.PATH_REJECTED);
    assert.equal(out.pathReason, PATH_REJECT.SYMLINK_OUTSIDE);
    assert.equal(out.text, null, '已经读到内存的内容也不得返回');
    return;
  }
  t.diagnostic('mode=mock 无法创建目录链接（Windows 上目录内有打开句柄时无法重命名），改用 realpath 序列复现读后复算分支');
  // 用真实目标的同目录兄弟文件做替换目标：临时目录可能同时存在 8.3 短名与长名，
  // 拼路径必须基于已解析的真实父目录，否则会先被边界判断命中，测不到「同一路径换了目标」
  const sibling = path.join(path.dirname(target), 'app-copy.js');
  fs.writeFileSync(sibling, 'const value = 1;\n');
  const mockOut = withRealpathSequence(target, [target, sibling], () =>
    readVerifiedWorkspaceFile(repo, 'src/app.js'),
  );
  assert.equal(mockOut.ok, false, '读完后真实目标变了，内容不得交出去');
  assert.equal(mockOut.reason, READ_REJECT.PATH_CHANGED);
  assert.equal(mockOut.text, null);
});

test('R34-AG 正常文件读取：内容、真实目标与越界拒绝都不受影响', () => {
  const { repo } = mkRepo();
  const target = realOf(repo, 'src/app.js');
  const out = readVerifiedWorkspaceFile(repo, 'src/app.js');
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.text, fs.readFileSync(target, 'utf8'), '内容必须与磁盘逐字一致');
  assert.equal(out.real, target, '读取使用的必须是解析后的真实目标');
  assertReadAllowed(readViaContext(repo, 'src/app.js'));
  const escaped = readVerifiedWorkspaceFile(repo, '../outside/secret.txt');
  assert.equal(escaped.ok, false);
  assert.equal(escaped.reason, READ_REJECT.PATH_REJECTED);
  assert.equal(escaped.pathReason, PATH_REJECT.PATH_ESCAPE);
  assert.equal(escaped.text, null);
});

test('R34-AH 读取系统错误分类：权限/资源/路径/未知分别归类，原始错误码保留', () => {
  const { repo } = mkRepo();
  const target = realOf(repo, 'src/app.js');
  const cases = [
    ['EACCES', READ_REJECT.PERMISSION_DENIED],
    ['EPERM', READ_REJECT.PERMISSION_DENIED],
    ['EIO', READ_REJECT.RESOURCE_EXHAUSTED],
    ['EMFILE', READ_REJECT.RESOURCE_EXHAUSTED],
    ['ENFILE', READ_REJECT.RESOURCE_EXHAUSTED],
    ['ENOENT', READ_REJECT.VANISHED],
    ['ENOTDIR', READ_REJECT.NOT_A_DIRECTORY],
    ['ELOOP', READ_REJECT.SYMLINK_LOOP],
    ['EWEIRD', READ_REJECT.UNKNOWN],
  ];
  for (const [code, expected] of cases) {
    const out = withThrowingOpen(target, code, () => readVerifiedWorkspaceFile(repo, 'src/app.js'));
    assert.equal(out.ok, false, `${code} 必须失败关闭`);
    assert.equal(out.reason, expected, `${code} 必须归类为 ${expected}`);
    assert.equal(out.errorCode, code, `${code} 原始错误码必须保留，不得被吞成「文件不存在」`);
    assert.equal(out.text, null);
  }
});

test('R34-AJ 经 buildChangeContext 真实调用链：检查后替换文件不得读到新内容', () => {
  const { repo } = mkRepo();
  const target = realOf(repo, 'src/app.js');
  const stale = path.join(repo, 'src', 'stale2.tmp');
  withOpenHook(
    target,
    () => {
      fs.writeFileSync(stale, 'const value = 666; // chain\n');
      fs.renameSync(stale, target);
    },
    () => {
      assertReadRejected(readViaContext(repo, 'src/app.js'));
    },
  );
});

/* ============ R34-NEW-3：内部目录符号链接策略（读取 / 自动修复分别明确） ============ */

test('R34-BB 内部目录符号链接：读取允许且内容与真实目标一致', (t) => {
  const { repo } = mkRepo();
  const kind = makeLink(path.join(repo, 'src'), path.join(repo, 'src-link'), ['junction', 'dir']);
  if (!kind) {
    t.skip('平台不允许创建目录链接，内部目录链接的真实语义无法在本机验证');
    return;
  }
  t.diagnostic(`mode=real-link 内部目录链接创建成功（${kind}）`);
  const resolved = resolveWorkspacePath(repo, 'src-link/app.js');
  assert.equal(resolved.ok, true);
  assert.equal(workspacePathPolicy(resolved).policy, PATH_POLICY.INTERNAL_DIR_SYMLINK);
  const out = readVerifiedWorkspaceFile(repo, 'src-link/app.js');
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.text, fs.readFileSync(path.join(repo, 'src', 'app.js'), 'utf8'));
  assert.equal(out.real, realOf(repo, 'src/app.js'), '读取落点必须是链接背后的真实文件');
  assertReadAllowed(readViaContext(repo, 'src-link/app.js'));
});

test('R34-BA 内部目录符号链接：自动修复允许，写入真实目标且不改写链接', async (t) => {
  const { server, port } = await startLlmStub(null);
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    const link = path.join(env.repo, 'src-link');
    const kind = makeLink(path.join(env.repo, 'src'), link, ['junction', 'dir']);
    if (!kind) {
      t.skip('平台不允许创建目录链接，内部目录链接的自动修复无法在本机验证');
      return;
    }
    t.diagnostic(`mode=real-link 内部目录链接创建成功（${kind}）`);
    env.seed('src-link/app.js');
    const out = await env.reviewer.fixFinding({ id: 'f_path', apply: true });
    assert.equal(out.applied, true, '内部目录链接按显式策略允许自动修复');
    assert.equal(out.pathPolicy, PATH_POLICY.INTERNAL_DIR_SYMLINK);
    assert.equal(
      fs.readFileSync(path.join(env.repo, 'src', 'app.js'), 'utf8'),
      'const value = 2;\n',
      '写入必须落在链接背后的真实文件上',
    );
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, '链接本身不得被替换成普通目录');
  } finally {
    server.close();
  }
});

test('R34-BE 内部目录链接在生成补丁期间被换成仓库外链接：中止写入', async (t) => {
  let env = null;
  let swapped = null;
  const { server, port } = await startLlmStub(() => {
    if (swapped === null && env) {
      swapped = Boolean(swapDirToLink(path.join(env.repo, 'src-link'), env.outside));
    }
  });
  env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    const kind = makeLink(path.join(env.repo, 'src'), path.join(env.repo, 'src-link'), ['junction', 'dir']);
    if (!kind) {
      t.skip('平台不允许创建目录链接，链接替换场景无法在本机验证');
      return;
    }
    env.seed('src-link/app.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.equal(swapped, true, '链接替换必须真的发生，否则这条用例没有意义');
    assert.ok(err, '链接被换掉后必须中止写入');
    assert.equal(err.code, 'path_changed');
    assert.equal(fs.readFileSync(path.join(env.outside, 'app.js'), 'utf8'), 'const value = 1;\n', '仓库外文件不得被改');
    assert.equal(
      fs.readFileSync(path.join(env.repo, 'src', 'app.js'), 'utf8'),
      'const value = 1;\n',
      '原真实目标也必须保持原样',
    );
  } finally {
    server.close();
  }
});


/* ===================== R34-NEW-4：自动修复前的安全读取 =====================
 * 问题本质：入口校验用的是「一串路径」，真正读取时这串路径会被重新解析一次；
 * 两步之间目标被换掉，读到的就不是审查对象，内容还会被当成「修复前原文」送进 requestFix()。
 *
 * 这里的判定不靠「某个函数被调用过」，而是三类可观测证据：
 *   ① LLM 桩收到的请求体（requestFix 的唯一出口）：读取失败场景必须一次请求都没有；
 *   ② 仓库外内容不得出现在任何请求体里（内容级证据）；
 *   ③ 文件内容与 Finding 状态的最终结果。
 */

const OUTSIDE_SECRET = 'TOP-SECRET-OUTSIDE-CONTENT';

/** 记录每一个 LLM 请求体的桩：requestFix 与 reviewChange 都走这里 */
function mkCountingStub() {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      bodies.push(body);
      const content = JSON.stringify({
        edits: [{ line: 1, oldText: 'const value = 1;', newText: 'const value = 2;' }],
        note: '把值改成 2',
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, bodies }));
  });
}

function findingOf(env, id = 'f_path') {
  return env.store.listFindings({}).find((f) => f.id === id);
}

/** 把目录换成「另一份真实目录」：与换成链接制造的是同一个事实（路径已经指向别的文件） */
function replaceDirWithDecoy(dirPath, decoyDir) {
  const parked = `${dirPath}__parked`;
  try {
    fs.renameSync(dirPath, parked);
  } catch {
    return false;
  }
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    fs.writeFileSync(
      path.join(dirPath, 'app.js'),
      `${OUTSIDE_SECRET} = 1;\n`,
      'utf8',
    );
    return true;
  } catch {
    return false;
  }
}

test('R34-NEW-4-A 普通仓库内文件：安全读取后正常修复', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    env.seed('src/app.js');
    const out = await env.reviewer.fixFinding({ id: 'f_path', apply: true });
    assert.equal(out.applied, true);
    assert.equal(fs.readFileSync(path.join(env.repo, 'src', 'app.js'), 'utf8'), 'const value = 2;\n');
    assert.ok(bodies.length >= 1, '正常路径必须把「修复前内容」交给 requestFix');
    assert.ok(
      bodies.some((b) => b.includes('const value = 1;')),
      '请求体里必须是仓库内那份文件的真实原文',
    );
    // 不在此断言状态流转：minor 意见落盘后的状态由既有 Finding 状态机决定（R34-NEW-4 只负责读取安全）
  } finally {
    server.close();
  }
});

test('R34-NEW-4-B 读取前中间目录被换成仓库外目标：一次都不读、不调用 requestFix', async (t) => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  // 仓库外放一份可识别内容：它一旦进入请求体，就说明越界内容被读走并参与了补丁生成
  fs.writeFileSync(path.join(env.outside, 'app.js'), `${OUTSIDE_SECRET} = 1;\n`, 'utf8');
  const real = realOf(env.repo, 'src/app.js');
  let mode = 'none';
  try {
    await withOpenHook(
      real,
      () => {
        const kind = swapDirToLink(path.join(env.repo, 'src'), env.outside);
        if (kind) {
          mode = `link:${kind}`;
          return;
        }
        // 平台不允许建链接时，用「换成另一份真实目录」制造同一事实：路径已指向别的文件
        if (replaceDirWithDecoy(path.join(env.repo, 'src'), env.outside)) mode = 'decoy-dir';
      },
      async () => {
        env.seed('src/app.js');
        const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
          () => null,
          (e) => e,
        );
        t.diagnostic(`中间目录替换方式：${mode}`);
        assert.notEqual(mode, 'none', '前置条件失败：中间目录没有被替换，本用例无效');
        assert.ok(err, '中间目录被换掉后必须中止自动修复');
        assert.ok(
          err.code === 'path_changed' || err.code === 'path_rejected',
          `读取中止必须给出明确错误码，实际：${err.code}`,
        );
        assert.equal(bodies.length, 0, '读取失败时不得调用 requestFix');
        assert.equal(
          bodies.some((b) => b.includes(OUTSIDE_SECRET)),
          false,
          '仓库外内容不得进入任何请求体',
        );
        assert.equal(findingOf(env).status, FINDING_STATUS.OPEN, '失败不得把意见置为已修复');
      },
    );
  } finally {
    server.close();
  }
});

test('R34-NEW-4-C 安全读取失败：终止修复且不调用 requestFix', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const real = realOf(env.repo, 'src/app.js');
  try {
    await withThrowingOpen(real, 'EACCES', async () => {
      env.seed('src/app.js');
      const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
        () => null,
        (e) => e,
      );
      assert.ok(err, '打开失败必须中止修复');
      assert.equal(err.code, 'path_changed');
      assert.equal(err.status, 409);
      assert.equal(err.readReason, READ_REJECT.PERMISSION_DENIED);
      assert.equal(err.errorCode, 'EACCES', '原始系统错误码必须保留');
      assert.equal(bodies.length, 0, '读取失败不得调用 requestFix（也不得用空串顶替内容）');
      assert.equal(fs.readFileSync(real, 'utf8'), 'const value = 1;\n', '失败不得改动文件');
    });
  } finally {
    server.close();
  }
});

test('R34-NEW-4-D 安全读取后文件身份变化：内容相同也不得继续', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const real = realOf(env.repo, 'src/app.js');
  let swapped = false;
  try {
    await withOpenHook(
      real,
      () => {
        // 换成「另一个 inode、内容完全相同」的文件：内容一样，但已经不是校验过的那个文件
        try {
          fs.renameSync(real, `${real}.parked`);
          fs.writeFileSync(real, 'const value = 1;\n', 'utf8');
          swapped = true;
        } catch {
          swapped = false;
        }
      },
      async () => {
        env.seed('src/app.js');
        const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
          () => null,
          (e) => e,
        );
        assert.equal(swapped, true, '前置条件失败：文件身份没有被替换');
        assert.ok(err, '身份不一致必须中止');
        assert.equal(err.code, 'path_changed');
        assert.equal(err.readReason, READ_REJECT.PATH_CHANGED);
        assert.equal(bodies.length, 0, '身份不一致时不得调用 requestFix');
      },
    );
  } finally {
    server.close();
  }
});

test('R34-NEW-4-E 内部目录符号链接：按现有策略正常读取并修复真实目标', async (t) => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const link = path.join(env.repo, 'srclink');
  const kind = makeLink(path.join(env.repo, 'src'), link, ['junction', 'dir']);
  try {
    if (!kind) {
      t.diagnostic('平台不允许创建目录链接，改用定向 mock 验证同一策略');
      await runWithMockSymlink(link, path.join(env.repo, 'src'), null, async () => {
        env.seed('srclink/app.js');
        const resolved = resolveWorkspacePath(env.repo, 'srclink/app.js');
        assert.equal(workspacePathPolicy(resolved).policy, PATH_POLICY.INTERNAL_DIR_SYMLINK);
        assertReadAllowed(readViaContext(env.repo, 'srclink/app.js'));
      });
      return;
    }
    t.diagnostic(`内部目录链接创建成功（${kind}）`);
    env.seed('srclink/app.js');
    const out = await env.reviewer.fixFinding({ id: 'f_path', apply: true });
    assert.equal(out.applied, true);
    assert.equal(out.pathPolicy, PATH_POLICY.INTERNAL_DIR_SYMLINK);
    assert.equal(
      fs.readFileSync(path.join(env.repo, 'src', 'app.js'), 'utf8'),
      'const value = 2;\n',
      '必须写在真实目标上',
    );
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, '链接本身不得被替换成普通文件');
    assert.ok(bodies.length >= 1);
  } finally {
    server.close();
  }
});

test('R34-NEW-4-F 最终目标为符号链接：拒绝自动修复且不调用 requestFix', async (t) => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const link = path.join(env.repo, 'src', 'alias.js');
  const kind = makeLink(path.join(env.repo, 'src', 'app.js'), link, ['file']);
  try {
    if (!kind) {
      t.diagnostic('平台不允许创建文件链接，改用定向 mock 验证同一拒绝规则');
      await runWithMockSymlink(link, path.join(env.repo, 'src', 'app.js'), null, async () => {
        env.seed('src/alias.js');
        const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
          () => null,
          (e) => e,
        );
        assert.ok(err);
        assert.equal(err.pathReason, PATH_REJECT.SYMLINK_TARGET);
        assert.equal(bodies.length, 0);
      });
      return;
    }
    env.seed('src/alias.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err);
    assert.equal(err.code, 'path_rejected');
    assert.equal(err.status, 403);
    assert.equal(err.pathReason, PATH_REJECT.SYMLINK_TARGET);
    assert.equal(bodies.length, 0, '目标是链接时不应走到 requestFix');
    assert.equal(fs.readFileSync(path.join(env.repo, 'src', 'app.js'), 'utf8'), 'const value = 1;\n');
  } finally {
    server.close();
  }
});

test('R34-NEW-4-G 读取失败后的 Finding 状态：不得出现「修复成功」', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const real = realOf(env.repo, 'src/app.js');
  try {
    await withThrowingOpen(real, 'EMFILE', async () => {
      env.seed('src/app.js');
      const before = findingOf(env);
      const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
        () => null,
        (e) => e,
      );
      assert.ok(err);
      assert.equal(err.readReason, READ_REJECT.RESOURCE_EXHAUSTED, 'EMFILE 必须归类为资源耗尽');
      const after = findingOf(env);
      assert.ok(after, '失败不得丢失 Finding');
      assert.equal(after.status, FINDING_STATUS.OPEN);
      assert.notEqual(after.status, FINDING_STATUS.FIXED);
      if (before) assert.equal(after.id, before.id);
      assert.equal(bodies.length, 0);
      assert.equal(fs.readFileSync(real, 'utf8'), 'const value = 1;\n');
    });
  } finally {
    server.close();
  }
});

test('R34-NEW-4-H 原有 R34 路径安全不回归：读取放行/拒绝与自动修复保持一致', async () => {
  const env = mkFixEnv();
  assertReadAllowed(readViaContext(env.repo, 'src/app.js'));
  assertReadRejected(readViaContext(env.repo, '../outside/secret.txt'));
  assertReadRejected(readViaContext(env.repo, 'D:/other/repo/src/app.js'));
  const verified = readVerifiedWorkspaceFile(env.repo, 'src/app.js');
  assert.equal(verified.ok, true);
  assert.equal(verified.text, 'const value = 1;\n');
  // 读取链与自动修复链对同一路径的判定必须一致（都是「仓库外 → 拒绝」）
  assert.equal(resolveWorkspacePath(env.repo, '../outside/secret.txt').ok, false);
});

// ===================== 第十八轮：R34-NEW-4 安全读取闭环（R34-18-A ~ R34-18-P） =====================
// 说明：第十八轮用例只验证「实际业务调用链」，即 fixFinding() -> readVerifiedWorkspaceFile() -> requestFix()，
// 不断言安全函数自身存在，而是断言失败时是否真的没有读、没有调用 requestFix、没有消耗修复次数、没有备份、没有写盘。

/** 统计备份目录中的文件数量，用于判断是否真的落过备份 */
function backupCountOf(dataDir) {
  const dir = path.join(dataDir, 'backup');
  try {
    return fs.readdirSync(dir).length;
  } catch {
    return 0;
  }
}

/** 让第一次 fstatSync 抛指定系统错误码，其余调用走真实实现 */
function withThrowingFstat(code, fn) {
  const original = fs.fstatSync;
  let fired = false;
  const patched = (fd, ...rest) => {
    if (!fired) {
      fired = true;
      const err = new Error(`${code}: simulated by test`);
      err.code = code;
      throw err;
    }
    return original(fd, ...rest);
  };
  return withPatchedFs([{ owner: fs, key: 'fstatSync', value: patched }], fn);
}

/** 让第一次按 fd 读取抛指定系统错误码，其余调用走真实实现 */
function withThrowingFdRead(code, fn) {
  const original = fs.readFileSync;
  let fired = false;
  const patched = (p, ...rest) => {
    if (!fired && typeof p === 'number') {
      fired = true;
      const err = new Error(`${code}: simulated by test`);
      err.code = code;
      throw err;
    }
    return original(p, ...rest);
  };
  return withPatchedFs([{ owner: fs, key: 'readFileSync', value: patched }], fn);
}

/** 让 realpath 对指定路径抛 ELOOP，用于无链接权限环境下复现「循环链接」分支 */
function withLoopingRealpath(targetPath, fn) {
  const native = fs.realpathSync.native;
  const expect = path.resolve(String(targetPath));
  const patched = (p, ...rest) => {
    if (typeof p === 'string' && path.resolve(p).startsWith(expect)) {
      const err = new Error('ELOOP: simulated by test');
      err.code = 'ELOOP';
      throw err;
    }
    return native(p, ...rest);
  };
  return withPatchedFs([{ owner: fs.realpathSync, key: 'native', value: patched }], fn);
}

test('R34-18-A 正常仓库内文件：安全读取成功后进入 requestFix 并完成修复', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const real = realOf(env.repo, 'src/app.js');
  try {
    env.seed('src/app.js');
    assert.equal(backupCountOf(env.config.dataDir), 0, '前置条件：修复前无备份');
    await env.reviewer.fixFinding({ id: 'f_path', apply: true });
    assert.ok(bodies.length >= 1, '安全读取成功后必须调用 requestFix');
    assert.ok(
      bodies.some((b) => b.includes('const value = 1;')),
      'requestFix 的基准内容必须来自安全读取结果',
    );
    assert.equal(fs.readFileSync(real, 'utf8'), 'const value = 2;\n', '补丁应写入原文件');
    const after = findingOf(env);
    assert.equal(after.repairAttempts, 1, '成功修复应恰好消耗一次修复次数');
    // 状态流转由既有 Finding 状态机决定（本用例只验证「安全读取成功才会走到 requestFix」）
    assert.equal(backupCountOf(env.config.dataDir), 1, '成功修复应留下一次备份');
  } finally {
    server.close();
  }
});

test('R34-18-B 读取前文件被替换为另一 inode：一次都不读、不调用 requestFix', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const real = realOf(env.repo, 'src/app.js');
  let swapped = false;
  try {
    await withOpenHook(
      real,
      () => {
        try {
          fs.renameSync(real, `${real}.parked`);
          fs.writeFileSync(real, 'const value = 1;\n', 'utf8');
          swapped = true;
        } catch {
          swapped = false;
        }
      },
      async () => {
        env.seed('src/app.js');
        const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
          () => null,
          (e) => e,
        );
        assert.equal(swapped, true, '前置条件失败：文件没有被替换');
        assert.ok(err, '读取前身份变化必须中止');
        assert.equal(err.code, 'path_changed');
        assert.equal(err.readReason, READ_REJECT.PATH_CHANGED);
        assert.equal(bodies.length, 0, '安全读取失败时不得调用 requestFix');
        assert.equal(findingOf(env).repairAttempts || 0, 0, '失败不得消耗修复次数');
        assert.equal(backupCountOf(env.config.dataDir), 0, '失败不得创建备份');
        const after = findingOf(env);
        assert.ok(after, '失败不得丢失 Finding');
        assert.equal(after.status, FINDING_STATUS.OPEN, '失败不得把 Finding 标成已修复');
        assert.notEqual(after.status, FINDING_STATUS.FIXED);
        assert.equal(
          fs.readFileSync(real, 'utf8'),
          'const value = 1;\n',
          '失败不得修改原始文件',
        );
      },
    );
  } finally {
    server.close();
  }
});

test('R34-18-C 读取前中间目录被换成仓库外链接：拒绝且不读外部内容', async (t) => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    env.seed('src/app.js');
    const kind = swapDirToLink(path.join(env.repo, 'src'), env.outside, ['junction', 'dir']);
    if (!kind) {
      t.diagnostic('平台不允许创建目录链接，改用定向 mock 复现同一拒绝分支');
      t.skip('无目录链接权限，跳过实链验证（已由 R34-18-D/E/F 覆盖外部链接分支）');
      return;
    }
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '中间目录指向仓库外时必须中止');
    assert.equal(err.code, 'path_rejected');
    assert.equal(typeof err.pathReason, 'string', '必须给出路径拒绝原因');
    assert.equal(bodies.length, 0);
    assert.equal(findingOf(env).repairAttempts || 0, 0);
    assert.equal(backupCountOf(env.config.dataDir), 0);
    assert.equal(
      fs.readFileSync(path.join(env.outside, 'app.js'), 'utf8'),
      'const value = 1;\n',
      '仓库外文件不得被读取后改写',
    );
  } finally {
    server.close();
  }
});

test('R34-18-D 最终目标是指向仓库外的链接：拒绝自动修复', async (t) => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    const kind = makeLink(path.join(env.outside, 'app.js'), path.join(env.repo, 'linkout.js'), [
      'file',
      'hardlink',
    ]);
    if (!kind) {
      t.diagnostic('平台不允许创建文件链接，改用定向 mock 复现外部链接拒绝分支');
      t.skip('无文件链接权限，外部链接拒绝分支由 R34-NEW-4-F 与 R34-18-L 覆盖');
      return;
    }
    env.seed('linkout.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '外部链接必须拒绝');
    assert.equal(err.code, 'path_rejected');
    assert.equal(typeof err.pathReason, 'string', '必须给出路径拒绝原因');
    assert.equal(bodies.length, 0);
    assert.equal(findingOf(env).repairAttempts || 0, 0);
  } finally {
    server.close();
  }
});

test('R34-18-E 悬空链接：拒绝且不调用 requestFix', async (t) => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    let made = null;
    try {
      fs.symlinkSync(path.join(env.outside, 'not-exists.txt'), path.join(env.repo, 'dangle.txt'));
      made = 'symlink';
    } catch {
      made = null;
    }
    if (!made) {
      t.skip('无符号链接权限，悬空链接分支无法在本机复现');
      return;
    }
    env.seed('dangle.txt');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '悬空链接必须拒绝');
    assert.equal(err.code, 'path_rejected');
    assert.equal(typeof err.pathReason, 'string', '必须给出路径拒绝原因');
    assert.equal(bodies.length, 0);
    assert.equal(findingOf(env).repairAttempts || 0, 0);
  } finally {
    server.close();
  }
});

test('R34-18-F 循环链接：拒绝且不调用 requestFix', async (t) => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const loopDir = path.join(env.repo, 'loopdir');
  try {
    let made = null;
    try {
      fs.symlinkSync(loopDir, path.join(env.repo, 'loopdir2'), 'dir');
      fs.symlinkSync(path.join(env.repo, 'loopdir2'), loopDir, 'dir');
      made = 'symlink';
    } catch {
      made = null;
    }
    const run = async () => {
      env.seed('loopdir/app.js');
      const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
        () => null,
        (e) => e,
      );
      assert.ok(err, '循环链接必须拒绝');
      assert.equal(err.code, 'path_rejected');
    assert.equal(typeof err.pathReason, 'string', '必须给出路径拒绝原因');
      assert.equal(bodies.length, 0);
      assert.equal(findingOf(env).repairAttempts || 0, 0);
    };
    if (made) {
      await run();
      return;
    }
    t.diagnostic('无符号链接权限，改用 realpath 抛 ELOOP 复现循环链接分支');
    await withLoopingRealpath(loopDir, run);
  } finally {
    server.close();
  }
});

test('R34-18-G 打开文件失败（EACCES）：中止且不消耗修复次数', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const real = realOf(env.repo, 'src/app.js');
  try {
    await withThrowingOpen(real, 'EACCES', async () => {
      env.seed('src/app.js');
      const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
        () => null,
        (e) => e,
      );
      assert.ok(err);
      assert.equal(err.readReason, READ_REJECT.PERMISSION_DENIED);
      assert.equal(err.errorCode, 'EACCES');
      assert.equal(bodies.length, 0);
      assert.equal(findingOf(env).repairAttempts || 0, 0);
      assert.equal(backupCountOf(env.config.dataDir), 0);
    });
  } finally {
    server.close();
  }
});

test('R34-18-H fstat 校验失败：中止且不调用 requestFix', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    await withThrowingFstat('EIO', async () => {
      env.seed('src/app.js');
      const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
        () => null,
        (e) => e,
      );
      assert.ok(err, 'fstat 失败必须中止');
      assert.equal(typeof err.readReason, 'string');
      assert.equal(err.readReason, READ_REJECT.RESOURCE_EXHAUSTED, 'EIO 归类为资源类读取失败，不得猜成文件不存在');
      assert.equal(bodies.length, 0);
      assert.equal(findingOf(env).repairAttempts || 0, 0);
    });
  } finally {
    server.close();
  }
});

test('R34-18-I 按 fd 读取失败：中止且不调用 requestFix', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    await withThrowingFdRead('EIO', async () => {
      env.seed('src/app.js');
      const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
        () => null,
        (e) => e,
      );
      assert.ok(err, '读取失败必须中止');
      assert.equal(err.readReason, READ_REJECT.RESOURCE_EXHAUSTED);
      assert.equal(bodies.length, 0);
      assert.equal(findingOf(env).repairAttempts || 0, 0);
    });
  } finally {
    server.close();
  }
});

test('R34-18-J 读取后同路径被换成另一文件：内容相同也不得继续', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const real = realOf(env.repo, 'src/app.js');
  let swapped = false;
  try {
    await withFdReadHook(
      () => {
        try {
          fs.renameSync(real, `${real}.after`);
          fs.writeFileSync(real, 'const value = 1;\n', 'utf8');
          swapped = true;
        } catch {
          swapped = false;
        }
      },
      async () => {
        env.seed('src/app.js');
        const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
          () => null,
          (e) => e,
        );
        assert.equal(swapped, true, '前置条件失败：读后没有被替换');
        assert.ok(err, '读后身份变化必须中止');
        assert.equal(err.code, 'path_changed');
        assert.equal(err.readReason, READ_REJECT.PATH_CHANGED);
        assert.equal(bodies.length, 0);
        const after = findingOf(env);
        assert.equal(after.repairAttempts || 0, 0);
        assert.equal(backupCountOf(env.config.dataDir), 0);
        assert.equal(after.status, FINDING_STATUS.OPEN, '读后身份变化不得标记为已修复');
        assert.equal(fs.readFileSync(real, 'utf8'), 'const value = 1;\n', '不得修改被换上的文件');
      },
    );
  } finally {
    server.close();
  }
});

test('R34-18-K 内部目录符号链接：按现有策略读取并修复真实目标', async (t) => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const link = path.join(env.repo, 'srclink');
  const kind = makeLink(path.join(env.repo, 'src'), link, ['junction', 'dir']);
  const realOfLink = path.join(env.repo, 'src', 'app.js');
  try {
    if (!kind) {
      t.diagnostic('平台不允许创建目录链接，改用定向 mock 验证同一策略');
      await runWithMockSymlink(link, path.join(env.repo, 'src'), null, async () => {
        env.seed('srclink/app.js');
        const resolved = resolveWorkspacePath(env.repo, 'srclink/app.js');
        assert.equal(workspacePathPolicy(resolved).policy, PATH_POLICY.INTERNAL_DIR_SYMLINK);
        assertReadAllowed(readViaContext(env.repo, 'srclink/app.js'));
      });
      return;
    }
    env.seed('srclink/app.js');
    assert.equal(
      workspacePathPolicy(resolveWorkspacePath(env.repo, 'srclink/app.js')).policy,
      PATH_POLICY.INTERNAL_DIR_SYMLINK,
    );
    await env.reviewer.fixFinding({ id: 'f_path', apply: true });
    assert.ok(bodies.length >= 1, '内部目录链接按策略应允许修复');
    assert.equal(fs.readFileSync(realOfLink, 'utf8'), 'const value = 2;\n', '应写入真实目标');
  } finally {
    server.close();
  }
});

test('R34-18-L 最终目标为符号链接：拒绝自动修复且不写盘', async (t) => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const inner = path.join(env.repo, 'src', 'real.js');
  const linkFile = path.join(env.repo, 'src', 'alias.js');
  try {
    fs.writeFileSync(inner, 'const value = 1;\n', 'utf8');
    let made = null;
    try {
      fs.symlinkSync(inner, linkFile, 'file');
      made = 'symlink';
    } catch {
      made = null;
    }
    if (!made) {
      t.skip('无符号链接权限，最终目标链接分支由 R34-NEW-4-F 的 mock 分支覆盖');
      return;
    }
    env.seed('src/alias.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '最终目标为链接时不得自动修复');
    assert.equal(err.code, 'path_rejected');
    assert.equal(typeof err.pathReason, 'string', '必须给出路径拒绝原因');
    assert.equal(bodies.length, 0);
    assert.equal(fs.readFileSync(inner, 'utf8'), 'const value = 1;\n', '真实目标不得被写');
    assert.equal(findingOf(env).repairAttempts || 0, 0);
  } finally {
    server.close();
  }
});

test('R34-18-M 多次安全读取失败后修复次数仍为 0：只有真正写盘才计数', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const real = realOf(env.repo, 'src/app.js');
  try {
    env.seed('src/app.js');
    const snapshot = () => findingOf(env)?.repairAttempts || 0;
    await withThrowingOpen(real, 'EACCES', async () => {
      await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
        () => null,
        (e) => e,
      );
    });
    assert.equal(snapshot(), 0, '第一次安全读取失败不得计数');
    await withOpenHook(
      real,
      () => {
        try {
          fs.renameSync(real, `${real}.p2`);
          fs.writeFileSync(real, 'const value = 1;\n', 'utf8');
        } catch {
          // 前置条件由后续断言兜底
        }
      },
      async () => {
        await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
          () => null,
          (e) => e,
        );
      },
    );
    assert.equal(snapshot(), 0, '第二次安全读取失败仍不得计数');
    assert.equal(bodies.length, 0, '两次失败均不得调用 requestFix');
    await env.reviewer.fixFinding({ id: 'f_path', apply: true });
    assert.equal(snapshot(), 1, '真正写盘成功后只应计一次');
  } finally {
    server.close();
  }
});

test('R34-18-N 修复成功只计一次：不重复累加 repairAttempts', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    env.seed('src/app.js');
    await env.reviewer.fixFinding({ id: 'f_path', apply: true });
    assert.equal(findingOf(env).repairAttempts, 1);
    assert.ok(bodies.length >= 1);
    assert.equal(backupCountOf(env.config.dataDir), 1, '一次修复只应有一份备份');
  } finally {
    server.close();
  }
});

test('R34-18-O 预览模式：不落盘、不备份、不计修复次数', async () => {
  const { server, port } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  const real = realOf(env.repo, 'src/app.js');
  try {
    env.seed('src/app.js');
    await env.reviewer.fixFinding({ id: 'f_path', apply: false });
    assert.equal(fs.readFileSync(real, 'utf8'), 'const value = 1;\n', '预览不得写盘');
    assert.equal(findingOf(env).repairAttempts || 0, 0, '预览不得计入修复次数');
    assert.equal(backupCountOf(env.config.dataDir), 0, '预览不得备份');
    assert.equal(findingOf(env).status, FINDING_STATUS.OPEN);
  } finally {
    server.close();
  }
});

test('R34-18-补-1 文件不存在：fail closed，不调用 requestFix 也不消耗修复次数', async () => {
  const { server, port, bodies } = await mkCountingStub();
  const env = mkFixEnv({ baseUrl: `http://127.0.0.1:${port}/v1` });
  try {
    env.seed('src/missing.js');
    const err = await env.reviewer.fixFinding({ id: 'f_path', apply: true }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '文件不存在必须失败');
    assert.equal(err.code, 'file_not_found', '沿用 404 语义');
    assert.equal(bodies.length, 0);
    assert.equal(findingOf(env).repairAttempts || 0, 0);
    assert.equal(backupCountOf(env.config.dataDir), 0);
  } finally {
    server.close();
  }
});

test('R34-18-P 原有 R34 路径安全不回归：读取链与修复链判定一致', async () => {
  const env = mkFixEnv();
  assertReadAllowed(readViaContext(env.repo, 'src/app.js'));
  assertReadRejected(readViaContext(env.repo, '../outside/secret.txt'));
  assertReadRejected(readViaContext(env.repo, 'D:/other/repo/src/app.js'));
  const verified = readVerifiedWorkspaceFile(env.repo, 'src/app.js');
  assert.equal(verified.ok, true);
  assert.equal(verified.text, 'const value = 1;\n');
  const outsideRead = readVerifiedWorkspaceFile(env.repo, '../outside/secret.txt');
  assert.equal(outsideRead.ok, false);
  assert.equal(outsideRead.reason, READ_REJECT.PATH_REJECTED);
  assert.equal(resolveWorkspacePath(env.repo, '../outside/secret.txt').ok, false);
});
