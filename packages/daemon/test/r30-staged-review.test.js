/**
 * R30 回归测试：pre-commit 的审查对象与版本校验必须针对同一份 Git Index 内容。
 *
 * 旧实现：送审内容取 `git show :<file>`（暂存区），但审查结束时的版本校验读工作区磁盘文件。
 * 「改 A → git add A → 再改 A（不重新 add）→ commit」时两份内容不同，整轮结论被判 stale
 * 后直接返回、不写 Finding，门禁再按 Finding 表判 pass，等于把未审查的代码提交上去。
 *
 * 现在审查来源随请求传递：reviewSource=index 时校验同一份 Index 内容，worktree 模式保持
 * R11 原有语义（校验工作区文件）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { DEFAULT_RULES_PATH, contentHash } from '../../core/protocol.js';
import { FILE_STATE, REVIEW_SOURCE, createReviewer, fileVersionState } from '../src/reviewer.js';
import { Store } from '../src/store.js';

const HAS_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch {
    return false;
  }
})();

const SKIP = HAS_GIT ? false : '本机没有可用的 git，无法构造暂存区';

/** 暂存版（含 debugger，会产生 blocker，用于验证「结论真的落进了 Finding」） */
const STAGED = 'const a = 1;\ndebugger;\n';
/** 暂存之后又改的工作区内容 */
const REWORKED = 'const a = 2;\n';
/** 暂存区被改写后的内容 */
const REWRITTEN = 'const a = 3;\n';

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r30-${tag}-`));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.email=r30@test', '-c', 'user.name=r30', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function mkConfig(workspace) {
  const dataDir = path.join(workspace, '.zonghen');
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    workspace,
    dataDir,
    host: '127.0.0.1',
    port: 0,
    token: '',
    heuristics: { enabled: true },
    static: { enabled: false, commands: [], timeoutMs: 15000 },
    llm: { enabled: false, apiKey: '', model: '', baseUrl: 'http://127.0.0.1:1/v1', timeoutMs: 3000 },
    assistant: { enabled: true },
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker', 'major'] },
    budget: { maxLlmCallsPerHour: 60, maxLlmTokensPerHour: 200000, maxConcurrentTasks: 8 },
    loop: { autoResolve: true },
    context: { enabled: false, radius: 1, maxChars: 6000 },
    review: {},
  };
}

/** 建一个只有一次提交的临时仓库，返回根目录 */
function mkRepo(tag) {
  const root = mkTmp(tag);
  git(root, ['init', '-q']);
  return root;
}

function indexState(root, file, expectedContent) {
  return fileVersionState({
    rootPath: root,
    file,
    contentHash: contentHash(expectedContent),
    reviewSource: REVIEW_SOURCE.INDEX,
  });
}

/* ------------------------------ 单元层 ------------------------------ */

test('R30-A 正常暂存后提交：索引与工作区一致 → valid', { skip: SKIP }, () => {
  const root = mkRepo('a');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    git(root, ['add', 'a.js']);
    const state = indexState(root, 'a.js', STAGED);
    assert.equal(state.state, FILE_STATE.VALID);
    assert.equal(state.reason, 'index_hash_match');
    assert.equal(state.error, null);
  } finally {
    rmTmp(root);
  }
});

test('R30-B 暂存后再次修改工作区：审查结论仍对应提交内容 → valid', { skip: SKIP }, () => {
  const root = mkRepo('b');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    git(root, ['add', 'a.js']);
    // 暂存后又改工作区但不重新 add：提交的仍是 STAGED
    fs.writeFileSync(path.join(root, 'a.js'), REWORKED, 'utf8');

    const byIndex = indexState(root, 'a.js', STAGED);
    assert.equal(byIndex.state, FILE_STATE.VALID, '审查对象是暂存区，提交内容没变就不能判过期');

    // 对照组：工作区模式（保存/手动审查）比对的是磁盘，此时确实是 stale
    const byWorktree = fileVersionState({
      rootPath: root,
      file: 'a.js',
      contentHash: contentHash(STAGED),
      reviewSource: REVIEW_SOURCE.WORKTREE,
    });
    assert.equal(byWorktree.state, FILE_STATE.STALE, '两种来源必须区分开，不能混用');
  } finally {
    rmTmp(root);
  }
});

test('R30-C 暂存区内容发生变化：旧结论必须失效', { skip: SKIP }, () => {
  const root = mkRepo('c');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    git(root, ['add', 'a.js']);
    // 审查结束后暂存区被改写（换了内容并重新 add）
    fs.writeFileSync(path.join(root, 'a.js'), REWRITTEN, 'utf8');
    git(root, ['add', 'a.js']);

    const state = indexState(root, 'a.js', STAGED);
    assert.equal(state.state, FILE_STATE.STALE);
    assert.equal(state.reason, 'content_changed');
  } finally {
    rmTmp(root);
  }
});

test('R30-D 文件不在暂存区：无法确认提交内容 → unverifiable/index_missing', { skip: SKIP }, () => {
  const root = mkRepo('d');
  try {
    fs.writeFileSync(path.join(root, 'new.js'), STAGED, 'utf8');
    // 只写盘、不 git add：本次提交里没有这个文件的内容
    const state = indexState(root, 'new.js', STAGED);
    assert.equal(state.state, FILE_STATE.UNVERIFIABLE);
    assert.equal(state.reason, 'index_missing');
  } finally {
    rmTmp(root);
  }
});

test('R30-E 文件从暂存区移除后不得再凭旧结论放行', { skip: SKIP }, () => {
  const root = mkRepo('e');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    git(root, ['add', 'a.js']);
    assert.equal(indexState(root, 'a.js', STAGED).state, FILE_STATE.VALID);

    git(root, ['rm', '--cached', '-q', 'a.js']);
    const afterRemove = indexState(root, 'a.js', STAGED);
    assert.equal(afterRemove.state, FILE_STATE.UNVERIFIABLE);
    assert.equal(afterRemove.reason, 'index_missing');
  } finally {
    rmTmp(root);
  }
});

test('R30-F 工作区文件被删除但仍在暂存区：提交内容仍可核对 → valid', { skip: SKIP }, () => {
  const root = mkRepo('f');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    git(root, ['add', 'a.js']);
    fs.unlinkSync(path.join(root, 'a.js'));

    assert.equal(
      indexState(root, 'a.js', STAGED).state,
      FILE_STATE.VALID,
      '暂存区还有这份内容，提交的就是它，不能因为工作区文件没了就判不可核对',
    );
    const byWorktree = fileVersionState({
      rootPath: root,
      file: 'a.js',
      contentHash: contentHash(STAGED),
      reviewSource: REVIEW_SOURCE.WORKTREE,
    });
    assert.equal(byWorktree.state, FILE_STATE.UNVERIFIABLE);
  } finally {
    rmTmp(root);
  }
});

test('R30-G 文件重命名：新路径按暂存内容核对，旧路径判为不在暂存区', { skip: SKIP }, () => {
  const root = mkRepo('g');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    git(root, ['add', 'a.js']);
    git(root, ['mv', 'a.js', 'b.js']);

    assert.equal(indexState(root, 'b.js', STAGED).state, FILE_STATE.VALID);
    const old = indexState(root, 'a.js', STAGED);
    assert.equal(old.state, FILE_STATE.UNVERIFIABLE);
    assert.equal(old.reason, 'index_missing');
  } finally {
    rmTmp(root);
  }
});

test('R30-H 多文件提交：逐文件判定，一个变了一个没变', { skip: SKIP }, () => {
  const root = mkRepo('h');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    fs.writeFileSync(path.join(root, 'b.js'), 'const b = 1;\n', 'utf8');
    git(root, ['add', 'a.js', 'b.js']);
    // 只改 b.js 的暂存内容
    fs.writeFileSync(path.join(root, 'b.js'), 'const b = 2;\n', 'utf8');
    git(root, ['add', 'b.js']);

    assert.equal(indexState(root, 'a.js', STAGED).state, FILE_STATE.VALID);
    assert.equal(indexState(root, 'b.js', 'const b = 1;\n').state, FILE_STATE.STALE, '必须逐文件比对，不能一荣俱荣');
  } finally {
    rmTmp(root);
  }
});

test('R30-I 越界路径不得被读成仓库内文件', { skip: SKIP }, () => {
  const root = mkRepo('i');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    git(root, ['add', 'a.js']);
    const state = indexState(root, path.join('..', 'outside.js'), STAGED);
    assert.equal(state.state, FILE_STATE.UNVERIFIABLE);
    assert.equal(state.reason, 'invalid_path');
  } finally {
    rmTmp(root);
  }
});

/* ------------------------------ 审查链路 ------------------------------ */

test('R30-J 索引模式审查：暂存后再改工作区，结论不得被判过期，且阻塞项真的进了门禁', { skip: SKIP }, async () => {
  const root = mkRepo('j');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    git(root, ['add', 'a.js']);
    // 暂存后又改工作区（提交内容仍是 STAGED）
    fs.writeFileSync(path.join(root, 'a.js'), REWORKED, 'utf8');

    const config = mkConfig(root);
    const store = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store, onEvent: () => {} });

    const summary = await reviewer.reviewChange({
      file: 'a.js',
      content: STAGED,
      diff: '',
      trigger: 'commit',
      agent: 'gate',
      reviewSource: REVIEW_SOURCE.INDEX,
    });

    assert.equal(summary.stale, false, '审查对象是暂存区，工作区后续修改不能让结论失效');
    assert.equal(summary.fileState, 'valid');
    assert.ok(summary.created >= 1, 'debugger 必须被判为 blocker 并写入，否则等于没审');
    assert.equal(reviewer.gate(null).pass, false, '写入了 blocker，门禁必须拦住');
  } finally {
    rmTmp(root);
  }
});

test('R30-K 审查期间暂存区被改写：本轮结论标 stale，不写 Finding，且门禁不因此放行', { skip: SKIP }, async () => {
  const root = mkRepo('k');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    git(root, ['add', 'a.js']);

    const config = mkConfig(root);
    const store = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store, onEvent: () => {} });

    // 模拟审查期间有人重新 add 了别的内容
    fs.writeFileSync(path.join(root, 'a.js'), REWRITTEN, 'utf8');
    git(root, ['add', 'a.js']);

    const summary = await reviewer.reviewChange({
      file: 'a.js',
      content: STAGED,
      diff: '',
      trigger: 'commit',
      agent: 'gate',
      reviewSource: REVIEW_SOURCE.INDEX,
    });

    assert.equal(summary.stale, true);
    assert.equal(summary.fileState, 'stale');
    assert.equal(summary.created, 0, '过期回合不得写入 Finding');
    // 结论被隔离不等于放行：stale 标记必须能被门禁侧识别为「本次提交没有有效审查」
    assert.equal(summary.fileStateReason, 'content_changed');
  } finally {
    rmTmp(root);
  }
});

test('R30-L 索引读不出来时不得当作「内容没变」', { skip: SKIP }, () => {
  const root = mkTmp('l');
  try {
    // 不是 git 仓库：读 index 必然失败，必须判 unverifiable 而不是 valid
    fs.writeFileSync(path.join(root, 'a.js'), STAGED, 'utf8');
    const state = indexState(root, 'a.js', STAGED);
    assert.equal(state.state, FILE_STATE.UNVERIFIABLE);
    assert.equal(state.reason, 'index_unreadable');
    assert.ok(state.error, '必须带上错误原文');
  } finally {
    rmTmp(root);
  }
});
