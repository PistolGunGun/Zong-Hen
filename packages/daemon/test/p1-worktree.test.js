/**
 * P1 Worktree 隔离测试（对应升级清单阶段五「任务创建时创建 Worktree 并绑定」）。
 *
 * 关注四件事：
 * 1. 绑定后工作目录真的写进任务文档，执行方读 md 就能知道去哪干活；
 * 2. 绑定记录落盘，且能识别目录被删除（否则执行方会回主工作区改代码）；
 * 3. 目录缺失时领取被拒绝，且不会留下占着租约的僵尸领取；
 * 4. 删除任务只清绑定记录，不动物理目录（里面可能有未合并改动）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  bindWorktreeToTask,
  claimDispatchTask,
  deleteDispatchTask,
  dispatchTask,
  listDispatchTasks,
} from '../src/providers.js';

function mkConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-wt-'));
  const dataDir = path.join(root, '.zonghen');
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    workspace: root,
    dataDir,
    worktree: { enabled: true, dir: '.zonghen/wt' },
  };
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** 造一个真实 git 仓库：worktree 是 git 能力，用 mock 验证等于没验证 */
function seedRepo(root) {
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(root, 'README.md'), '# demo\n', 'utf8');
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'init']);
}

function cleanup(config) {
  try {
    fs.rmSync(path.dirname(config.dataDir), { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

test('绑定 Worktree 后任务文档写明工作目录、分支与基准 Commit', async () => {
  const config = mkConfig();
  try {
    seedRepo(config.workspace);
    const task = dispatchTask(config, { title: '隔离改造', body: '改点东西', provider: 'manual' });
    const wt = await bindWorktreeToTask(config, { id: task.id });
    assert.ok(fs.existsSync(wt.dir), 'worktree 目录应被创建');
    assert.match(wt.dir.replace(/\\/g, '/'), new RegExp(`/\\.zonghen/wt/${task.id}$`));
    assert.equal(wt.branch, `assistant/${task.id}`);
    assert.match(wt.baseCommit, /^[0-9a-f]{40}$/, '应记录真实基准 commit');

    const doc = fs.readFileSync(task.file, 'utf8');
    assert.match(doc, new RegExp(`工作目录（必须在此执行）：${wt.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(doc, new RegExp(`任务分支：assistant/${task.id}`));
    assert.match(doc, new RegExp(`基准 Commit：${wt.baseCommit}`));
    assert.match(doc, /禁止直接改主工作区或向主分支提交/);
  } finally {
    cleanup(config);
  }
});

test('重复绑定复用已有目录，不重复建 worktree', async () => {
  const config = mkConfig();
  try {
    seedRepo(config.workspace);
    const task = dispatchTask(config, { title: '重复绑定', body: 'x', provider: 'manual' });
    const first = await bindWorktreeToTask(config, { id: task.id });
    const second = await bindWorktreeToTask(config, { id: task.id });
    assert.equal(second.reused, true);
    assert.equal(second.dir, first.dir);
    // 文档里不应出现两个工作目录
    const doc = fs.readFileSync(task.file, 'utf8');
    assert.equal(doc.match(/工作目录（必须在此执行）/g).length, 1);
  } finally {
    cleanup(config);
  }
});

test('绑定的目录被删后领取被拒绝，且不留下占用租约的领取记录', async () => {
  const config = mkConfig();
  try {
    seedRepo(config.workspace);
    const task = dispatchTask(config, { title: '目录被删', body: 'x', provider: 'manual' });
    const wt = await bindWorktreeToTask(config, { id: task.id });
    fs.rmSync(wt.dir, { recursive: true, force: true });

    assert.throws(
      () => claimDispatchTask(config, { id: task.id, agent: 'trae' }),
      (err) => err.code === 'worktree_missing',
    );
    const claimFile = path.join(config.dataDir, 'dispatch', `${task.id}.claim.json`);
    assert.equal(fs.existsSync(claimFile), false, '校验先于领取，不应该留下 claim');
  } finally {
    cleanup(config);
  }
});

test('未绑定 Worktree 的任务照常领取，列表暴露 worktree 字段', async () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '无隔离', body: 'x', provider: 'manual' });
    const claimed = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    assert.equal(claimed.id, task.id);
    assert.equal(claimed.worktree, null);
    const listed = listDispatchTasks(config, {});
    const item = listed.tasks.find((t) => t.id === task.id);
    assert.equal(item.worktree, null);
  } finally {
    cleanup(config);
  }
});

test('删除任务清掉绑定记录但保留物理目录', async () => {
  const config = mkConfig();
  try {
    seedRepo(config.workspace);
    const task = dispatchTask(config, { title: '删除保留目录', body: 'x', provider: 'manual' });
    const wt = await bindWorktreeToTask(config, { id: task.id });
    const result = deleteDispatchTask(config, { id: task.id });
    assert.equal(fs.existsSync(path.join(config.dataDir, 'dispatch', `${task.id}.wt.json`)), false);
    assert.equal(result.worktreeDir, wt.dir);
    assert.ok(fs.existsSync(wt.dir), '物理目录可能含未合并改动，不能随任务删除');
  } finally {
    cleanup(config);
  }
});