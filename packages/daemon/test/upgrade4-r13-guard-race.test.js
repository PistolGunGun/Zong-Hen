/**
 * 升级4 R13 回归：回收守卫（withReclaimGuard）的跨进程竞态。
 *
 * 升级4 指出的问题：
 *  - 守卫陈旧判定只看 mtime，持有者其实还活着也会被清掉重抢；
 *  - 清理是 `unlinkSync`，A 判定陈旧、B 先清理重建之后，A 的那一刀会落在 B 的守卫上，
 *    A 结束时 finally 又无条件删一次，B 的临界区被无声破坏，两个进程同时进入；
 *  - 旧测试钩子用「同进程 heldGuards.has(key)」证明互斥，会走重入分支，根本证明不了
 *    跨进程所有权，需要真实子进程。
 *
 * 这里的用例全部使用真实子进程或真实守卫文件，不依赖同进程重入的假象：
 *  1) 三个子进程在同一任务上各自进临界区滞留，探测日志出现交错即判定互斥失效；
 *  2) 持有者进程已退出（崩溃残留）：即使 mtime 很新也必须能回收，不能干等 10 秒；
 *  3) 守卫内容损坏且陈旧：清理后正常进入，不留死锁；
 *  4) 释放只删自己的守卫：本进程被他人接管后退出，不得删掉他人的新守卫。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { claimDispatchTask, dispatchTask, heartbeatDispatchTask } from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r13b-'));
  return { dataDir, workspace: dataDir };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function dispatchDir(config) {
  return path.join(config.dataDir, 'dispatch');
}

function guardFile(config, id) {
  return path.join(dispatchDir(config), `${id}.reclaim.guard`);
}

function setup() {
  const config = mkConfig();
  const task = dispatchTask(config, { title: 'R13 守卫', body: '并发临界区', provider: 'manual' });
  const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
  return { config, task, claim };
}

function providersUrl() {
  return pathToFileURL(path.join(process.cwd(), 'packages/daemon/src/providers.js')).href;
}

/** 起一个子进程执行给定模块代码，返回 stdout 解析结果 */
function runWorker(code, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.stderr.on('data', (c) => {
      err += c;
    });
    child.on('close', () => {
      try {
        resolve(JSON.parse(out.trim()));
      } catch {
        resolve({ ok: false, code: 'worker_parse_error', raw: out, stderr: err });
      }
    });
  });
}

/** 找一个当前肯定不存在的 pid，用于构造「持有者已崩溃」的守卫 */
function deadPid() {
  for (let pid = 990000; pid < 990200; pid += 1) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') return pid;
    }
  }
  throw new Error('找不到可用的死 pid');
}

test('R13 守卫：三个真实子进程不得同时进入同一任务的临界区', async () => {
  const { config, task, claim } = setup();
  const probe = path.join(config.dataDir, 'guard-probe.log');
  try {
    // 子进程在「所有权校验已通过、尚未写入」的瞬间把标记写进探测文件并滞留 120ms：
    // 只要互斥成立，日志必然是 E/X 严格配对；任何 E,E 相邻都说明两个进程同时在里面。
    const worker = [
      'import fs from "node:fs";',
      `import { __setOwnershipInterleaveHook, heartbeatDispatchTask } from ${JSON.stringify(providersUrl())};`,
      'const [dataDir, id, agent, token, probe, holdMs] = process.argv.slice(1);',
      'const sleepSync = (ms) => { const arr = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(arr, 0, 0, ms); };',
      'const mark = (tag) => fs.appendFileSync(probe, `${tag} ${process.pid}\\n`, "utf8");',
      '__setOwnershipInterleaveHook(() => { mark("E"); sleepSync(Number(holdMs)); mark("X"); });',
      'try {',
      '  const beat = heartbeatDispatchTask({ dataDir }, { id, agent, claimToken: token });',
      '  process.stdout.write(JSON.stringify({ ok: true, token: beat.claimToken }));',
      '} catch (err) {',
      '  process.stdout.write(JSON.stringify({ ok: false, code: err.code }));',
      '}',
    ].join('\n');

    const results = await Promise.all(
      ['w1', 'w2', 'w3'].map(() => runWorker(worker, [config.dataDir, task.id, 'trae', claim.claimToken, probe, '120'])),
    );
    // 三个进程都持合法令牌，排队时间远小于 2s 的守卫等待上限，理应全部成功
    assert.deepEqual(
      results.map((r) => r.ok),
      [true, true, true],
      `并发心跳应全部完成：${JSON.stringify(results)}`,
    );

    const marks = fs
      .readFileSync(probe, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ')[0]);
    assert.equal(marks.length, 6, `探测标记数量不符：${marks.join(',')}`);
    const pairs = [];
    for (let i = 0; i < marks.length; i += 2) pairs.push(`${marks[i]}${marks[i + 1]}`);
    assert.deepEqual(pairs, ['EX', 'EX', 'EX'], `临界区不得交叠，实际顺序：${marks.join(',')}`);
  } finally {
    cleanup(config);
  }
});

test('R13 守卫：持有者进程已退出时，即使 mtime 很新也必须能立即回收', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    fs.writeFileSync(
      guard,
      JSON.stringify({ pid: deadPid(), token: 'ghost-token', at: new Date().toISOString() }),
      'utf8',
    );
    const startedAt = Date.now();
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    const cost = Date.now() - startedAt;

    assert.equal(beat.claimToken, claim.claimToken, '合法持有者应能穿过崩溃残留的守卫');
    assert.ok(cost < 1500, `不应干等陈旧阈值，实际耗时 ${cost}ms`);
    assert.equal(fs.existsSync(guard), false, '崩溃残留的守卫必须被清理，不能长期占位');
  } finally {
    cleanup(config);
  }
});

test('R13 守卫：内容损坏的陈旧守卫可被清理，不制造死锁', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    fs.writeFileSync(guard, '{ this is not json', 'utf8');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(guard, past, past);

    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken, '损坏守卫不得把任务永久卡死');
    assert.equal(fs.existsSync(guard), false, '损坏守卫应被清理');
  } finally {
    cleanup(config);
  }
});

test('R13 守卫：释放只删自己的守卫，接管后的新守卫不得被旧持有者抹掉', async () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  const entry = path.join(config.dataDir, 'guard-entry.log');
  try {
    const worker = [
      'import fs from "node:fs";',
      `import { __setOwnershipInterleaveHook, heartbeatDispatchTask } from ${JSON.stringify(providersUrl())};`,
      'const [dataDir, id, agent, token, entry, holdMs] = process.argv.slice(1);',
      'const sleepSync = (ms) => { const arr = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(arr, 0, 0, ms); };',
      '__setOwnershipInterleaveHook(() => { fs.writeFileSync(entry, "in", "utf8"); sleepSync(Number(holdMs)); });',
      'try {',
      '  heartbeatDispatchTask({ dataDir }, { id, agent, claimToken: token });',
      '  process.stdout.write(JSON.stringify({ ok: true }));',
      '} catch (err) {',
      '  process.stdout.write(JSON.stringify({ ok: false, code: err.code }));',
      '}',
    ].join('\n');

    const pending = runWorker(worker, [config.dataDir, task.id, 'trae', claim.claimToken, entry, '400']);
    // 等子进程真正进临界区，再把守卫换成「别的进程重建的守卫」
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(entry) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(fs.existsSync(entry), '子进程必须进入临界区，否则本用例不成立');

    const usurperToken = `usurper-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const usurper = JSON.stringify({ pid: process.pid, token: usurperToken, at: new Date().toISOString() });
    fs.writeFileSync(guard, usurper, 'utf8');

    const result = await pending;
    assert.equal(result.ok, true, `子进程业务应成功：${JSON.stringify(result)}`);

    // 旧实现在 finally 里无条件 unlinkSync，这里会把 usurper 的守卫删掉
    assert.equal(fs.existsSync(guard), true, '被接管后不得删除他人的新守卫');
    assert.equal(JSON.parse(fs.readFileSync(guard, 'utf8')).token, usurperToken, '他人的守卫必须原样保留');
  } finally {
    cleanup(config);
  }
});
