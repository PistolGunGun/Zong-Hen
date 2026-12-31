/**
 * R08 补充回归测试：所有权临界区守卫（<id>.reclaim.guard）的残留自愈能力。
 *
 * 背景（本次全量回归实际暴露的缺陷）：守卫释放用 unlink，Windows 上被扫描/占用挡下是常态。
 * 旧实现只靠「10 秒 mtime 陈旧」兜底，而等待窗口只有 2 秒 —— 一次清理失败就让这条任务在
 * 接下来 10 秒内所有所有权操作全部 claim_locked，表现为间歇性失败（providers-claim 用例
 * 报 claim_locked，全量回归 315/316）。这里把三种残留逐一钉死：
 *  1. 同进程残留（本进程上次 unlink 失败）：必须立即自愈，不得 claim_locked；
 *  2. 死进程残留（持有者 pid 已不存在）：不得靠 mtime 干等 10 秒，应在等待窗口内接管；
 *  3. 活进程持有（真正的跨进程互斥）：必须仍然拒绝，不能因为自愈把互斥打开；
 *  4. 同进程嵌套重入：不得把自己挡在门外。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  __setOwnershipInterleaveHook,
  claimDispatchTask,
  completeDispatchTask,
  dispatchTask,
  heartbeatDispatchTask,
} from '../src/providers.js';
import { pidAlive } from '../src/daemon-lock.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r08-guard-'));
  return { dataDir, workspace: dataDir };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 清理失败不影响断言 */
  }
}

function guardFile(config, id) {
  return path.join(config.dataDir, 'dispatch', `${id}.reclaim.guard`);
}

function writeGuard(config, id, payload) {
  fs.writeFileSync(guardFile(config, id), JSON.stringify(payload), 'utf8');
}

function setup() {
  const config = mkConfig();
  const task = dispatchTask(config, { title: '守卫残留任务', body: '残留自愈', provider: 'manual' });
  const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
  return { config, task, claim };
}

function codeOf(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err.code;
  }
}

/**
 * 异步等待 pid 真正消失。
 *
 * 不能用同步 while 轮询：POSIX 下子进程退出后要先被父进程回收，同步循环会把事件循环
 * 卡住，SIGCHLD 无法处理，子进程就一直留在僵尸态、pid 始终被判存活，测试会假失败。
 * 这里让出事件循环，pid 不消失就继续等，超时即失败（等待窗口与原来一致）。
 */
async function waitPidGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  while (pidAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !pidAlive(pid);
}

test('R08 守卫残留：同进程 unlink 失败留下的守卫必须立即自愈，心跳照常成功', () => {
  const { config, task, claim } = setup();
  try {
    // 精确模拟「上次释放时 unlink 被挡下」：守卫仍在，持有者 pid 就是本进程
    writeGuard(config, task.id, { pid: process.pid, token: 'leftover-from-previous-call', at: new Date().toISOString() });
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken, '同进程残留守卫不得阻塞续租');
    assert.notEqual(codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken })), 'claim_locked');
    assert.equal(fs.existsSync(guardFile(config, task.id)), false, '正常释放后守卫必须消失');
  } finally {
    cleanup(config);
  }
});

test('R08 守卫残留：同进程残留下完成回执不得被 claim_locked 拦下', () => {
  const { config, task, claim } = setup();
  try {
    writeGuard(config, task.id, { pid: process.pid, token: 'leftover-complete', at: new Date().toISOString() });
    const done = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae',
      claimToken: claim.claimToken,
      status: 'done',
      completionSummary: '同进程残留自愈后正常回执',
    });
    assert.equal(done.done, true);
    assert.equal(done.claimToken, claim.claimToken);
  } finally {
    cleanup(config);
  }
});

test('R08 守卫残留：持有者进程已不存在时必须接管，而不是干等 mtime 过期', async () => {
  const { config, task, claim } = setup();
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    // 取一个「刚退出、pid 已不存在」的 pid，模拟崩溃残留
    const deadPid = child.pid;
    const started = Date.now();
    child.kill();
    // 先等 exit（父进程回收子进程），再异步等 pid 不可见，避免同步轮询把事件循环堵死
    await exited;
    const gone = await waitPidGone(deadPid, 3000 - (Date.now() - started));
    assert.equal(gone, true, `子进程应已退出（等待 ${Date.now() - started}ms）`);
    assert.equal(pidAlive(deadPid), false, '子进程应已退出');
    // mtime 是「刚刚」，若只按 10 秒陈旧判断就会被阻塞
    writeGuard(config, task.id, { pid: deadPid, token: 'dead-owner', at: new Date().toISOString() });
    const began = Date.now();
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    const cost = Date.now() - began;
    assert.equal(beat.claimToken, claim.claimToken);
    assert.ok(cost < 2000, `死进程残留应在等待窗口内接管，实际耗时 ${cost}ms`);
  } finally {
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
    cleanup(config);
  }
});

test('R08 守卫残留：活进程持有的守卫必须仍然拒绝（自愈不能打开互斥）', () => {
  const { config, task, claim } = setup();
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
  try {
    assert.equal(pidAlive(holder.pid), true, '持有者进程应存活');
    writeGuard(config, task.id, { pid: holder.pid, token: 'alive-owner', at: new Date().toISOString() });
    const code = codeOf(() =>
      heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
    );
    assert.equal(code, 'claim_locked', '另一个进程正持有临界区时不得放行');
    assert.equal(fs.existsSync(guardFile(config, task.id)), true, '别人持有的守卫不得被删掉');
  } finally {
    try {
      holder.kill();
    } catch {
      /* 已退出 */
    }
    cleanup(config);
  }
});

test('R08 守卫残留：同进程嵌套重入不得自己挡自己', () => {
  const { config, task, claim } = setup();
  try {
    // 嵌套的典型来源：回执在临界区内顺带写台账，台账侧再进一次同一任务的临界区。
    // 这里用「临界区内的钩子再发一次所有权操作」复现同一路径。
    let inner = null;
    __setOwnershipInterleaveHook(() => {
      if (inner) return;
      inner = codeOf(() =>
        heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      );
    });
    try {
      completeDispatchTask(config, {
        id: task.id,
        agent: 'trae',
        claimToken: claim.claimToken,
        status: 'done',
        completionSummary: '嵌套重入',
      });
    } finally {
      __setOwnershipInterleaveHook(null);
    }
    assert.equal(inner, null, '同进程嵌套调用必须直接放行（可重入），实际错误码：' + inner);
  } finally {
    cleanup(config);
  }
});
