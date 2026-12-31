/**
 * R07 回归测试：Provider 执行上下文必须真正绑定任务 Worktree。
 *
 * 覆盖升级2.txt R07 要求的自动化部分：
 * - Worktree 存在 → 可以唤醒，子进程 cwd 等于任务 Worktree；
 * - Worktree 未绑定 / 目录不存在（路径错误）→ 拒绝唤醒（worktree_missing），不得回退主仓库；
 * - 两个任务各自 Worktree → 分别在自己的目录执行，互不污染；
 * - 两个任务共用同一 Worktree → 拒绝（worktree_conflict）；
 * - Provider 启动参数与完整任务内容（任务 ID、标题、正文、Worktree 路径、约束）正确传递；
 * - 受限 provider（Trae 以打开文件方式启动）如实标注无法强制 cwd，不宣称强隔离。
 *
 * 为了不真的拉起外部 Agent，测试用 PATH 前置一个假的 codex.cmd：
 * 它把自身 cwd 与 argv 写进文件，从而让「cwd 是否被强制」变成可断言事实。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dispatchTask, providerExecutionContext, wakeTask } from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r07-'));
  return { dataDir, dispatch: { leaseMs: 60_000 } };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function mkWorktreeDir(config, name) {
  const dir = path.join(config.dataDir, 'wt', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 直接向 dispatch 目录写 Worktree 侧车文件，等价于 bindWorktreeToTask 的落盘结果。 */
function bindWorktree(config, id, { dir, branch = `assistant/${id}`, baseCommit = 'deadbeef' }) {
  const dispatchDir = path.join(config.dataDir, 'dispatch');
  fs.mkdirSync(dispatchDir, { recursive: true });
  fs.writeFileSync(
    path.join(dispatchDir, `${id}.wt.json`),
    JSON.stringify({ id, dir, branch, baseCommit, repo: 'demo' }, null, 2),
    'utf8',
  );
}

/** 造一个假 codex 命令：把 cwd 与 argv 落在当前工作目录，用于验证 cwd 与提示词。 */
function installFakeCodex() {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r07-bin-'));
  const capture = path.join(binDir, 'capture.cjs');
  fs.writeFileSync(
    capture,
    [
      "const fs = require('node:fs');",
      "fs.writeFileSync('r07-cwd.txt', process.cwd(), 'utf8');",
      "fs.writeFileSync('r07-argv.txt', process.argv.slice(2).join('\\n'), 'utf8');",
    ].join('\n'),
    'utf8',
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(binDir, 'codex.cmd'),
      `@echo off\r\n"${process.execPath}" "${capture}" %*\r\n`,
      'utf8',
    );
  } else {
    const sh = path.join(binDir, 'codex');
    fs.writeFileSync(sh, `#!/bin/sh\n"${process.execPath}" "${capture}" "$@"\n`, 'utf8');
    fs.chmodSync(sh, 0o755);
  }
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
  return () => {
    process.env.PATH = prevPath;
    try {
      fs.rmSync(binDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* 忽略 */
    }
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('R07 Worktree 存在：唤醒成功，子进程 cwd 被强制为任务 Worktree', async () => {
  const config = mkConfig();
  const restore = installFakeCodex();
  try {
    const wtDir = mkWorktreeDir(config, 'wt-a');
    const task = dispatchTask(config, { title: '隔离任务 A', body: '只改 A 的文件', provider: 'codex' });
    bindWorktree(config, task.id, { dir: wtDir });

    const result = await wakeTask(config, task.id);
    assert.equal(result.ok, true, `唤醒应成功：${JSON.stringify(result)}`);
    assert.equal(result.cwdEnforced, true);
    assert.equal(path.resolve(result.cwd), path.resolve(wtDir));
    assert.equal(path.resolve(result.worktreeDir), path.resolve(wtDir));
    assert.equal(result.code, 'woken');

    await wait(2200);
    const cwdFile = path.join(wtDir, 'r07-cwd.txt');
    assert.equal(fs.existsSync(cwdFile), true, '子进程应在 Worktree 目录内留下 cwd 记录');
    assert.equal(path.resolve(fs.readFileSync(cwdFile, 'utf8').trim()), path.resolve(wtDir));
    // 主仓库 / daemon 数据目录不得被当成执行目录
    assert.equal(fs.existsSync(path.join(config.dataDir, 'r07-cwd.txt')), false);
  } finally {
    restore();
    cleanup(config);
  }
});

test('R07 未绑定 Worktree：拒绝唤醒，不默认回退主仓库', async () => {
  const config = mkConfig();
  const restore = installFakeCodex();
  try {
    const task = dispatchTask(config, { title: '无隔离任务', body: '不该被执行', provider: 'codex' });
    const result = await wakeTask(config, task.id);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'worktree_missing');
    assert.match(result.error, /未绑定 Worktree/);
    await wait(300);
    assert.equal(fs.existsSync(path.join(config.dataDir, 'r07-cwd.txt')), false, '拒绝启动时不得有任何子进程执行');
  } finally {
    restore();
    cleanup(config);
  }
});

test('R07 Worktree 路径错误（目录不存在）：拒绝唤醒并给出诊断', async () => {
  const config = mkConfig();
  const restore = installFakeCodex();
  try {
    const task = dispatchTask(config, { title: '路径错误任务', body: '不该被执行', provider: 'codex' });
    const missing = path.join(config.dataDir, 'wt', 'not-created');
    bindWorktree(config, task.id, { dir: missing });

    const result = await wakeTask(config, task.id);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'worktree_missing');
    assert.equal(path.resolve(result.worktreeDir), path.resolve(missing));
    assert.match(result.error, /目录不存在/);
  } finally {
    restore();
    cleanup(config);
  }
});

test('R07 两个任务使用不同 Worktree：各自在自己的目录执行，互不污染', async () => {
  const config = mkConfig();
  const restore = installFakeCodex();
  try {
    const wtA = mkWorktreeDir(config, 'wt-a');
    const wtB = mkWorktreeDir(config, 'wt-b');
    const taskA = dispatchTask(config, { title: '任务 A', body: '改 A', provider: 'codex' });
    const taskB = dispatchTask(config, { title: '任务 B', body: '改 B', provider: 'codex' });
    bindWorktree(config, taskA.id, { dir: wtA });
    bindWorktree(config, taskB.id, { dir: wtB });

    const resA = await wakeTask(config, taskA.id);
    const resB = await wakeTask(config, taskB.id);
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    assert.notEqual(path.resolve(resA.cwd), path.resolve(resB.cwd));

    await wait(2200);
    assert.equal(path.resolve(fs.readFileSync(path.join(wtA, 'r07-cwd.txt'), 'utf8').trim()), path.resolve(wtA));
    assert.equal(path.resolve(fs.readFileSync(path.join(wtB, 'r07-cwd.txt'), 'utf8').trim()), path.resolve(wtB));
  } finally {
    restore();
    cleanup(config);
  }
});

test('R07 两个任务共用同一 Worktree：后唤醒被拒绝（worktree_conflict）', async () => {
  const config = mkConfig();
  const restore = installFakeCodex();
  try {
    const shared = mkWorktreeDir(config, 'wt-shared');
    const taskA = dispatchTask(config, { title: '任务 A', body: '改 A', provider: 'codex' });
    const taskB = dispatchTask(config, { title: '任务 B', body: '改 B', provider: 'codex' });
    bindWorktree(config, taskA.id, { dir: shared });
    bindWorktree(config, taskB.id, { dir: shared });

    const resA = await wakeTask(config, taskA.id);
    assert.equal(resA.ok, true);
    const resB = await wakeTask(config, taskB.id);
    assert.equal(resB.ok, false);
    assert.equal(resB.code, 'worktree_conflict');
    assert.equal(resB.conflictWith, taskA.id);
  } finally {
    restore();
    cleanup(config);
  }
});

test('R07 完整任务内容传递：提示词含任务 ID / 标题 / 正文 / Worktree 路径与约束，不是只传标题', async () => {
  const config = mkConfig();
  const restore = installFakeCodex();
  try {
    const wtDir = mkWorktreeDir(config, 'wt-full');
    const body = '把 src/a.js 的空指针修掉，并补一条单测';
    const task = dispatchTask(config, { title: '完整内容任务', body, provider: 'codex' });
    bindWorktree(config, task.id, { dir: wtDir, branch: 'assistant/full', baseCommit: 'abc1234' });

    const result = await wakeTask(config, task.id);
    assert.equal(result.ok, true);
    const prompt = result.prompt;
    assert.equal(typeof prompt, 'string');
    assert.match(prompt, new RegExp(`任务 ID：${task.id}`));
    assert.match(prompt, /任务标题：完整内容任务/);
    assert.ok(prompt.includes(body), '任务正文必须完整进入提示词');
    assert.ok(prompt.includes(wtDir), 'Worktree 路径必须进入提示词');
    assert.match(prompt, /assistant\/full/);
    assert.match(prompt, /abc1234/);
    assert.match(prompt, /禁止切换回主工作区/);

    await wait(2200);
    const argv = fs.readFileSync(path.join(wtDir, 'r07-argv.txt'), 'utf8');
    assert.ok(argv.includes('完整内容任务'), '启动参数必须携带完整提示词');
    assert.ok(argv.includes(task.id));
    assert.ok(argv.includes(body));
  } finally {
    restore();
    cleanup(config);
  }
});

test('R07 受限 provider 如实标注：Trae 无法强制 cwd，不得宣称已强制隔离', () => {
  const trae = providerExecutionContext('trae');
  assert.equal(trae.cwdEnforced, false);
  assert.match(trae.note, /无法强制设置子进程 cwd/);

  for (const name of ['claude-code', 'codex']) {
    const ctx = providerExecutionContext(name);
    assert.equal(ctx.cwdEnforced, true);
    assert.match(ctx.note, /cwd 被强制设为任务 Worktree/);
  }
  assert.equal(providerExecutionContext('不存在的provider'), null);
  // 人工处理不启动子进程，也不得被说成强隔离
  assert.equal(providerExecutionContext('manual').cwdEnforced, false);
});
