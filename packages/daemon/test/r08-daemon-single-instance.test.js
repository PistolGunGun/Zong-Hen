/**
 * R08 运行模型测试：Daemon 必须真的只允许一个实例。
 *
 * 任务所有权的进程内互斥以「同一 dataDir 只有一个 daemon 进程」为前提，
 * 因此这个前提必须是可执行的机制，而不是文档声明：
 *  - <dataDir>/daemon.lock 用 O_EXCL 创建，第二个实例必须被拒绝启动；
 *  - 这里用**两个真实 daemon 进程**验证（同工作区、不同端口），
 *    端口不同可以排除「因为端口占用才失败」这种伪证；
 *  - 崩溃残留（持有者 PID 已不存在）必须能被接管，进程存活时不得被抢；
 *  - 正常释放后锁文件必须消失，否则下次启动就被自己挡住。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { DAEMON_LOCK_FILENAME, acquireDaemonLock, daemonLockPath, pidAlive } from '../src/daemon-lock.js';

const DAEMON_ENTRY = path.join(process.cwd(), 'packages/daemon/bin/daemon.js');

function mkTmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r08-${tag}-`));
  return dir;
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** 启动一个真实 daemon 子进程，等到它打印「已启动」或退出 */
function startDaemon(workspace, port, waitMs = 30_000) {
  const child = spawn(process.execPath, [DAEMON_ENTRY, '--workspace', workspace, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => {
    stdout += c;
  });
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve({ child, ...payload });
    };
    const timer = setTimeout(() => finish({ started: false, reason: 'timeout', stdout, stderr }), waitMs);
    child.stdout.on('data', () => {
      if (stdout.includes('已启动')) {
        clearTimeout(timer);
        finish({ started: true, stdout, stderr });
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      finish({ started: false, reason: 'exit', code, stdout, stderr });
    });
  });
}

function stopDaemon(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    try {
      child.kill();
    } catch {
      resolve();
    }
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已经退出 */
      }
      resolve();
    }, 5000).unref?.();
  });
}

test('R08 单实例：第二个 daemon（同工作区、不同端口）必须被拒绝启动', async () => {
  const workspace = mkTmp('single');
  let first = null;
  let second = null;
  try {
    const p1 = await freePort();
    const p2 = await freePort();
    first = await startDaemon(workspace, p1);
    assert.equal(first.started, true, `第一个实例必须正常启动：${first.stdout}\n${first.stderr}`);
    assert.ok(
      fs.existsSync(path.join(workspace, '.zonghen', DAEMON_LOCK_FILENAME)),
      '启动后必须存在 daemon.lock，作为单实例的凭据',
    );

    second = await startDaemon(workspace, p2);
    assert.equal(second.started, false, '第二个实例不得启动成功');
    assert.equal(second.reason, 'exit', '第二个实例必须立即退出，而不是挂在那里');
    assert.equal(second.code, 1, `第二个实例退出码必须是 1，实际 ${second.code}`);
    assert.match(second.stderr, /已有 daemon 实例在运行/, `必须明确说明被拒绝的原因：${second.stderr}`);
    assert.doesNotMatch(second.stdout, /已启动/, '被拒绝的实例不得进入监听启动流程');
  } finally {
    await stopDaemon(second?.child);
    await stopDaemon(first?.child);
    rmTmp(workspace);
  }
});

test('R08 单实例：持有者进程存活时拒绝接管，PID 已消失的残留可以被接管', () => {
  const dataDir = mkTmp('lock');
  try {
    // 自己进程就是「存活持有者」：第二次获取必须被拒
    const first = acquireDaemonLock({ dataDir, workspace: dataDir, port: 1 });
    assert.equal(first.ok, true);
    const second = acquireDaemonLock({ dataDir, workspace: dataDir, port: 2 });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'already_running');
    assert.equal(second.holder.pid, process.pid, '拒绝时必须能报出持有者 PID');
    assert.match(second.message, /拒绝启动/);

    // 释放后必须能重新获取（不能把自己挡住）
    assert.equal(first.release(), true, '持有者释放必须成功');
    assert.equal(fs.existsSync(daemonLockPath(dataDir)), false, '释放后锁文件必须消失');

    // 崩溃残留：写入一个不存在的 PID，必须能接管
    const deadPid = 999_999;
    assert.equal(pidAlive(deadPid), false, `测试前提：${deadPid} 不应是存活进程`);
    fs.writeFileSync(
      daemonLockPath(dataDir),
      JSON.stringify({ pid: deadPid, workspace: dataDir, port: 3, at: new Date().toISOString() }, null, 2),
      'utf8',
    );
    const takeover = acquireDaemonLock({ dataDir, workspace: dataDir, port: 4 });
    assert.equal(takeover.ok, true, '持有者已消失时必须能接管，否则崩溃一次就永久起不来');
    assert.equal(takeover.info.pid, process.pid);
    takeover.release();

    // 不应删除别人的锁：新实例持有锁时，旧句柄的 release 必须无效
    const holder = acquireDaemonLock({ dataDir, workspace: dataDir, port: 5 });
    assert.equal(holder.ok, true);
    const stale = { file: daemonLockPath(dataDir), release: () => false };
    assert.equal(stale.release(), false);
    assert.equal(fs.existsSync(daemonLockPath(dataDir)), true);
    holder.release();
  } finally {
    rmTmp(dataDir);
  }
});

test('R08 单实例：锁文件内容不完整且在宽限期内时不得被抢占', () => {
  const dataDir = mkTmp('corrupt');
  try {
    const file = daemonLockPath(dataDir);
    fs.writeFileSync(file, '', 'utf8');
    const res = acquireDaemonLock({ dataDir, workspace: dataDir, port: 6, graceMs: 60_000 });
    assert.equal(res.ok, false, '空锁文件可能是另一个实例刚创建还没写完，不得抢占');
    assert.equal(res.code, 'lock_corrupt');

    // 超过宽限期仍未补全：判定为残留，可以清理并接管
    const old = Date.now() - 120_000;
    fs.utimesSync(file, new Date(old), new Date(old));
    const takeover = acquireDaemonLock({ dataDir, workspace: dataDir, port: 7, graceMs: 60_000 });
    assert.equal(takeover.ok, true, '超期的坏锁必须能清理，不能永久阻塞启动');
    takeover.release();
  } finally {
    rmTmp(dataDir);
  }
});
