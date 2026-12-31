/**
 * 升级5 R16 回归：跨进程守卫锁的存活判定、所有权与回收竞争。
 *
 * 原始缺陷：
 *  1. 守卫超过固定 10 秒阈值就被判为陈旧，持有者进程还活着也会被回收——
 *     进程被系统挂起 / 磁盘阻塞后恢复运行，两个进程会同时在临界区里改 claim；
 *  2. 释放是「读 token → unlinkSync」，不是原子 compare-and-delete，
 *     中途被替换时会删掉别人刚建的新守卫；
 *  3. 损坏 / 可解析但缺字段的守卫没有明确恢复策略，要么永久卡住，要么误删有效锁。
 *
 * 用例全部使用真实子进程或真实守卫文件（Skill 第三节 3.1-3.10）。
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r16-'));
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

function claimFile(config, id) {
  return path.join(dispatchDir(config), `${id}.claim.json`);
}

function setup() {
  const config = mkConfig();
  const task = dispatchTask(config, { title: 'R16 守卫', body: '临界区安全', provider: 'manual' });
  const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
  return { config, task, claim };
}

function providersUrl() {
  return pathToFileURL(path.join(process.cwd(), 'packages/daemon/src/providers.js')).href;
}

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

/** 心跳 worker：可选地在临界区内滞留并把探测标记写进文件 */
function heartbeatWorker({ probe = null, holdMs = 0, exitInGuard = false } = {}) {
  return [
    'import fs from "node:fs";',
    `import { __setOwnershipInterleaveHook, heartbeatDispatchTask } from ${JSON.stringify(providersUrl())};`,
    'const [dataDir, id, agent, token, probe, holdMs, exitInGuard] = process.argv.slice(1);',
    'const sleepSync = (ms) => { const arr = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(arr, 0, 0, ms); };',
    'const mark = (tag) => { if (probe) fs.appendFileSync(probe, `${tag} ${process.pid}\\n`, "utf8"); };',
    '__setOwnershipInterleaveHook(() => {',
    '  if (exitInGuard === "1") { process.exit(7); }',
    '  mark("E");',
    '  if (Number(holdMs) > 0) sleepSync(Number(holdMs));',
    '  mark("X");',
    '});',
    'try {',
    '  const beat = heartbeatDispatchTask({ dataDir }, { id, agent, claimToken: token });',
    '  process.stdout.write(JSON.stringify({ ok: true, token: beat.claimToken }));',
    '} catch (err) {',
    '  process.stdout.write(JSON.stringify({ ok: false, code: err.code, message: String(err.message) }));',
    '}',
  ].join('\n');
}

function probeMarks(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ')[0]);
}

function tombstones(config) {
  return fs.readdirSync(dispatchDir(config)).filter((name) => name.includes('.tomb'));
}

test('R16.1 活进程持有的守卫不因 mtime 超阈值被回收', async () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    // 持有者 pid 是当前测试进程（存活），mtime 故意设成 60 秒前：模拟「活进程持锁超过 10 秒阈值」
    fs.writeFileSync(
      guard,
      JSON.stringify({ pid: process.pid, token: 'live-holder', startedAt: Date.now(), at: new Date().toISOString() }),
      'utf8',
    );
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(guard, past, past);

    const res = await runWorker(heartbeatWorker(), [config.dataDir, task.id, 'trae', claim.claimToken, '', '0', '0']);
    assert.equal(res.ok, false, '活锁在位时不得进入临界区');
    assert.equal(res.code, 'claim_locked', `应明确返回 claim_locked，实际 ${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(guard), true, '活进程持有的守卫不得被清理');
    assert.equal(JSON.parse(fs.readFileSync(guard, 'utf8')).token, 'live-holder', '守卫归属不得被改写');
    assert.deepEqual(tombstones(config), [], '不得留下 tomb 残留');
  } finally {
    cleanup(config);
  }
});

test('R16.2 两个子进程同时回收同一把失效锁：只有一个胜出且不发生交叠', async () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  const probe = path.join(config.dataDir, 'guard-probe.log');
  try {
    fs.writeFileSync(
      guard,
      JSON.stringify({ pid: deadPid(), token: 'ghost-holder', at: new Date().toISOString() }),
      'utf8',
    );
    const results = await Promise.all(
      ['w1', 'w2'].map(() =>
        runWorker(heartbeatWorker({ holdMs: 120 }), [
          config.dataDir,
          task.id,
          'trae',
          claim.claimToken,
          probe,
          '120',
          '0',
        ]),
      ),
    );
    assert.deepEqual(
      results.map((r) => r.ok),
      [true, true],
      `并发回收应先回收再串行进入：${JSON.stringify(results)}`,
    );
    const marks = probeMarks(probe);
    const pairs = [];
    for (let i = 0; i < marks.length; i += 2) pairs.push(`${marks[i]}${marks[i + 1]}`);
    assert.deepEqual(pairs, ['EX', 'EX'], `临界区不得交叠，实际顺序：${marks.join(',')}`);
    assert.equal(fs.existsSync(guard), false, '正常释放后守卫必须消失');
    assert.deepEqual(tombstones(config), [], '不得留下 tomb 残留');
  } finally {
    cleanup(config);
  }
});

test('R16.3 旧持有者释放时新持有者已接管：不得删除他人守卫、不得留 tomb', async () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  const entry = path.join(config.dataDir, 'guard-entry.log');
  try {
    const pending = runWorker(heartbeatWorker({ probe: entry, holdMs: 400 }), [
      config.dataDir,
      task.id,
      'trae',
      claim.claimToken,
      entry,
      '400',
      '0',
    ]);
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(entry) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(fs.existsSync(entry), '子进程必须进入临界区，否则本用例不成立');

    const usurperToken = `usurper-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    fs.writeFileSync(
      guard,
      JSON.stringify({ pid: process.pid, token: usurperToken, startedAt: Date.now(), at: new Date().toISOString() }),
      'utf8',
    );

    const res = await pending;
    assert.equal(res.ok, true, `旧持有者业务应完成：${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(guard), true, '被接管后不得删除他人的新守卫');
    assert.equal(JSON.parse(fs.readFileSync(guard, 'utf8')).token, usurperToken, '他人守卫必须原样保留');
    assert.deepEqual(tombstones(config), [], '释放不得留下 tomb 残留');
  } finally {
    cleanup(config);
  }
});

test('R16.4 守卫 JSON 可解析但缺少 token：可确认损坏后被回收，不永久阻塞', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    fs.writeFileSync(guard, JSON.stringify({ pid: deadPid(), at: new Date().toISOString() }), 'utf8');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(guard, past, past);

    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken, '缺 token 的废弃守卫不得把任务永久卡死');
    assert.equal(fs.existsSync(guard), false, '废弃守卫应被清理');
  } finally {
    cleanup(config);
  }
});

test('R16.5 守卫 JSON 损坏：陈旧并二次确认后回收，新写入的有效守卫不被误删', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    fs.writeFileSync(guard, '{ this is not json', 'utf8');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(guard, past, past);
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken);
    assert.equal(fs.existsSync(guard), false);

    // 对照：损坏但「刚写入」（未超阈值）时不得回收，避免误删别人正在写的那一个
    fs.writeFileSync(guard, '{ half written', 'utf8');
    const startedAt = Date.now();
    assert.throws(
      () => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => err.code === 'claim_locked',
      '刚写入的损坏守卫不能立刻判死',
    );
    assert.ok(Date.now() - startedAt >= 1900, '应经过完整的等待上限才放弃');
    assert.equal(fs.existsSync(guard), true, '刚写入的守卫必须保留');
  } finally {
    cleanup(config);
  }
});

test('R16.6 持有者状态无法确认（pid 非法）：按无法验证处理，超阈值后才回收', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    fs.writeFileSync(guard, JSON.stringify({ pid: 'not-a-pid', token: 't' }), 'utf8');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(guard, past, past);
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken);
    assert.equal(fs.existsSync(guard), false);

    // 守卫位置被不可读的东西占住（目录）：无法确认内容，超过阈值后仍需能恢复
    fs.mkdirSync(guard);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(guard, old, old);
    const beat2 = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat2.claimToken, claim.claimToken, '无法确认的占位物不得永久阻塞');
    assert.equal(fs.existsSync(guard), false);
  } finally {
    cleanup(config);
  }
});

test('R16.7 获取守卫后进程异常退出：守卫成为崩溃残留，后续必须能立即回收', async () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    const res = await runWorker(heartbeatWorker({ exitInGuard: true }), [
      config.dataDir,
      task.id,
      'trae',
      claim.claimToken,
      '',
      '0',
      '1',
    ]);
    // 子进程在临界区内被 process.exit 杀掉：守卫残留，pid 已不存在
    assert.equal(res.code, 'worker_parse_error', `子进程应异常退出：${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(guard), true, '异常退出必须留下守卫（用于验证回收路径）');

    const startedAt = Date.now();
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    const cost = Date.now() - startedAt;
    assert.equal(beat.claimToken, claim.claimToken);
    assert.ok(cost < 1500, `崩溃残留应立即回收，不应干等阈值，实际 ${cost}ms`);
    assert.equal(fs.existsSync(guard), false);
  } finally {
    cleanup(config);
  }
});

test('R16.8 释放失败的同进程残留可自愈，不把任务卡在 claim_locked', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    // 模拟「上次释放失败留在原地」的守卫：pid 是本进程，但 token 不是本次临界区的令牌
    fs.writeFileSync(
      guard,
      JSON.stringify({ pid: process.pid, token: 'stale-self-residue', startedAt: Date.now(), at: new Date().toISOString() }),
      'utf8',
    );
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(guard, past, past);
    const startedAt = Date.now();
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    const cost = Date.now() - startedAt;
    assert.equal(beat.claimToken, claim.claimToken, '同进程残留必须能自愈');
    assert.ok(cost < 1500, `自愈不该走满等待上限，实际 ${cost}ms`);
    assert.equal(fs.existsSync(guard), false, '自愈后守卫应被清理');
  } finally {
    cleanup(config);
  }
});

test('R16.9 多进程高并发竞争：五个子进程在同一任务上串行进入，探测日志严格配对', async () => {
  const { config, task, claim } = setup();
  const probe = path.join(config.dataDir, 'guard-concurrent.log');
  try {
    const results = await Promise.all(
      ['w1', 'w2', 'w3', 'w4', 'w5'].map(() =>
        runWorker(heartbeatWorker({ holdMs: 60 }), [config.dataDir, task.id, 'trae', claim.claimToken, probe, '60', '0']),
      ),
    );
    assert.deepEqual(
      results.map((r) => r.ok),
      [true, true, true, true, true],
      `五个进程都应完成任务：${JSON.stringify(results)}`,
    );
    const marks = probeMarks(probe);
    assert.equal(marks.length, 10, `探测标记数量不符：${marks.join(',')}`);
    const pairs = [];
    for (let i = 0; i < marks.length; i += 2) pairs.push(`${marks[i]}${marks[i + 1]}`);
    assert.deepEqual(pairs, ['EX', 'EX', 'EX', 'EX', 'EX'], `临界区不得交叠，实际：${marks.join(',')}`);
    assert.equal(fs.existsSync(guardFile(config, task.id)), false, '全部完成后守卫必须消失');
  } finally {
    cleanup(config);
  }
});

test('R16.10 旧持有者失去所有权后，其写入不得覆盖新的领取记录', async () => {
  const { config, task, claim } = setup();
  const entry = path.join(config.dataDir, 'guard-lost.log');
  try {
    const pending = runWorker(heartbeatWorker({ probe: entry, holdMs: 500 }), [
      config.dataDir,
      task.id,
      'trae',
      claim.claimToken,
      entry,
      '500',
      '0',
    ]);
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(entry) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(fs.existsSync(entry), '子进程必须进入临界区');

    // 期间领取记录被回收重派（换新令牌）：旧持有者的写入必须被识别并作废
    const usurperToken = `reclaimed-${Date.now()}`;
    const current = JSON.parse(fs.readFileSync(claimFile(config, task.id), 'utf8'));
    fs.writeFileSync(
      claimFile(config, task.id),
      JSON.stringify({ ...current, claimToken: usurperToken, agent: 'codex', claimedBy: 'codex' }, null, 2),
      'utf8',
    );

    const res = await pending;
    assert.equal(res.ok, false, `失去所有权后不得写入成功：${JSON.stringify(res)}`);
    assert.equal(res.code, 'claim_mismatch', `应明确返回 claim_mismatch，实际 ${res.code}`);
    const after = JSON.parse(fs.readFileSync(claimFile(config, task.id), 'utf8'));
    assert.equal(after.claimToken, usurperToken, '新持有者的领取记录不得被旧持有者覆盖');
  } finally {
    cleanup(config);
  }
});
