/**
 * 升级5 R17 回归：首次领取与任务删除的并发竞态。
 *
 * 原始缺陷：首次领取走 fs.writeFileSync(flag:'wx') 直接创建 claim，没有进入任务级互斥区；
 * 删除任务却已经在互斥区里做。于是：
 *   A 读任务 → B 抢到删除守卫 → B 删掉正文与 claim → B 释放守卫 → A 用早先读到的任务对象创建 claim
 * 最终留下「正文已删、claim 还在」的孤立任务。
 *
 * 交错全部用真实子进程 + 阶段钩子（在指定阶段停住）构造，不用 Promise.all 假装并发
 * （Skill 第四节 3.1-3.10）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { claimDispatchTask, deleteDispatchTask, dispatchTask, heartbeatDispatchTask } from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r17-'));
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

function taskFile(config, id) {
  return path.join(dispatchDir(config), `${id}.md`);
}

function claimFile(config, id) {
  return path.join(dispatchDir(config), `${id}.claim.json`);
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

/** 领取 worker：可停在「已扫描未入区」或「已入区未创建 claim」两个阶段 */
function claimWorker() {
  return [
    'import fs from "node:fs";',
    `import { __setClaimAcquireHook, claimDispatchTask } from ${JSON.stringify(providersUrl())};`,
    'const [dataDir, id, agent, probe, phase, holdMs] = process.argv.slice(1);',
    'const sleepSync = (ms) => { const arr = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(arr, 0, 0, ms); };',
    '__setClaimAcquireHook(({ phase: current }) => {',
    '  if (!probe || current !== phase) return;',
    '  fs.appendFileSync(probe, `E ${process.pid}\\n`, "utf8");',
    '  if (Number(holdMs) > 0) sleepSync(Number(holdMs));',
    '  fs.appendFileSync(probe, `X ${process.pid}\\n`, "utf8");',
    '});',
    'try {',
    '  const claim = claimDispatchTask({ dataDir }, { id, agent });',
    '  process.stdout.write(JSON.stringify({ ok: true, token: claim.claimToken, agent: claim.agent }));',
    '} catch (err) {',
    '  process.stdout.write(JSON.stringify({ ok: false, code: err.code, message: String(err.message) }));',
    '}',
  ].join('\n');
}

/** 删除 worker：可停在「已进入互斥区、尚未删文件」的阶段 */
function deleteWorker() {
  return [
    'import fs from "node:fs";',
    `import { __setOwnershipInterleaveHook, deleteDispatchTask } from ${JSON.stringify(providersUrl())};`,
    'const [dataDir, id, probe, holdMs] = process.argv.slice(1);',
    'const sleepSync = (ms) => { const arr = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(arr, 0, 0, ms); };',
    '__setOwnershipInterleaveHook(() => {',
    '  if (probe) fs.appendFileSync(probe, `E ${process.pid}\\n`, "utf8");',
    '  if (Number(holdMs) > 0) sleepSync(Number(holdMs));',
    '  if (probe) fs.appendFileSync(probe, `X ${process.pid}\\n`, "utf8");',
    '});',
    'try {',
    '  const res = deleteDispatchTask({ dataDir }, { id });',
    '  process.stdout.write(JSON.stringify({ ok: true, count: res.count }));',
    '} catch (err) {',
    '  process.stdout.write(JSON.stringify({ ok: false, code: err.code, message: String(err.message) }));',
    '}',
  ].join('\n');
}

async function waitFor(file, deadlineMs = 5000) {
  const deadline = Date.now() + deadlineMs;
  while (!fs.existsSync(file) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return fs.existsSync(file);
}

function marks(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ')[0]);
}

const CONCURRENCY_CODES = ['task_not_found', 'claim_locked', 'already_claimed', 'claim_unverifiable', 'claim_expired'];

test('R17.1 已扫描但未建 claim 时被删除：领取必须失败，不得复活孤立 claim', async () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 竞态', body: '首次领取与删除', provider: 'manual' });
    const probe = path.join(config.dataDir, 'claim-phase.log');
    const pending = runWorker(claimWorker(), [config.dataDir, task.id, 'trae', probe, 'before_guard', '700']);
    assert.ok(await waitFor(probe), '子进程必须停在「已扫描、未入区」阶段');

    const removed = deleteDispatchTask(config, { id: task.id });
    assert.ok(removed.count >= 1, '删除应成功');
    assert.equal(fs.existsSync(taskFile(config, task.id)), false, '正文必须已删除');

    const res = await pending;
    assert.equal(res.ok, false, `正文已删后领取必须失败：${JSON.stringify(res)}`);
    assert.equal(res.code, 'task_not_found', `应为 task_not_found，实际 ${res.code}`);
    assert.equal(fs.existsSync(claimFile(config, task.id)), false, '不得重新生成孤立 claim');
  } finally {
    cleanup(config);
  }
});

test('R17.2 已进互斥区但未创建 claim：删除方必须排队，领取结果与文件状态自洽', async () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 互斥区', body: '互斥区内重新验证', provider: 'manual' });
    const probe = path.join(config.dataDir, 'claim-phase2.log');
    const pending = runWorker(claimWorker(), [config.dataDir, task.id, 'trae', probe, 'before_create', '600']);
    assert.ok(await waitFor(probe), '子进程必须进入任务级互斥区');

    // 领取方持锁期间，删除方拿不到互斥权：要么排队成功，要么明确 claim_locked，不得写出半状态
    let deleteError = null;
    try {
      deleteDispatchTask(config, { id: task.id });
    } catch (err) {
      deleteError = err;
    }
    if (deleteError) {
      assert.equal(deleteError.code, 'claim_locked', `删除失败应明确为 claim_locked，实际 ${deleteError.code}`);
    }

    const res = await pending;
    assert.equal(res.ok, true, `进入互斥区的领取方应成功：${JSON.stringify(res)}`);
    const marks0 = marks(probe);
    assert.deepEqual(marks0, ['E', 'X'], '阶段标记必须严格配对');

    // 最终状态自洽：正文在 → claim 必在且令牌一致；正文不在 → claim 必不在
    const bodyExists = fs.existsSync(taskFile(config, task.id));
    const claimExists = fs.existsSync(claimFile(config, task.id));
    assert.equal(claimExists, bodyExists, '正文与 claim 的存在性必须一致，不允许孤立 claim');
    if (claimExists) {
      assert.equal(JSON.parse(fs.readFileSync(claimFile(config, task.id), 'utf8')).claimToken, res.token);
    }
  } finally {
    cleanup(config);
  }
});

test('R17.3 删除先拿互斥权、领取后到：领取方必须明确失败，删除后不得留下 claim', async () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 删除先', body: '删除先获锁', provider: 'manual' });
    const probe = path.join(config.dataDir, 'delete-phase.log');
    const pending = runWorker(deleteWorker(), [config.dataDir, task.id, probe, '900']);
    assert.ok(await waitFor(probe), '删除方必须已进入互斥区');

    assert.throws(
      () => claimDispatchTask(config, { id: task.id, agent: 'trae' }),
      (err) => CONCURRENCY_CODES.includes(err.code),
      '删除进行中时领取必须给出明确错误',
    );

    const res = await pending;
    assert.equal(res.ok, true, `删除应完成：${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(taskFile(config, task.id)), false);
    assert.equal(fs.existsSync(claimFile(config, task.id)), false, '删除完成后不得残留 claim');
    assert.throws(
      () => claimDispatchTask(config, { id: task.id, agent: 'trae' }),
      (err) => err.code === 'task_not_found',
      '删除后再领取必须是 task_not_found',
    );
  } finally {
    cleanup(config);
  }
});

test('R17.4 领取先拿互斥权、删除后到：删除被明确拒绝，状态不被半边破坏', async () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 领取先', body: '领取先获锁', provider: 'manual' });
    const probe = path.join(config.dataDir, 'claim-phase3.log');
    // 持锁时间必须超过守卫等待上限（2s），才能验证「删除方拿不到互斥权时明确失败」而不是排队成功
    const pending = runWorker(claimWorker(), [config.dataDir, task.id, 'trae', probe, 'before_create', '3000']);
    assert.ok(await waitFor(probe), '领取方必须已进入互斥区');

    const startedAt = Date.now();
    assert.throws(
      () => deleteDispatchTask(config, { id: task.id }),
      (err) => err.code === 'claim_locked',
      '领取持锁期间删除必须明确拒绝',
    );
    assert.ok(Date.now() - startedAt >= 1500, '删除应等满守卫等待上限后才放弃');
    assert.equal(fs.existsSync(taskFile(config, task.id)), true, '被拒绝的删除不得删掉正文');

    const res = await pending;
    assert.equal(res.ok, true, `领取应成功：${JSON.stringify(res)}`);
    // 领取结束后再删：必须干净收口
    const removed = deleteDispatchTask(config, { id: task.id });
    assert.ok(removed.count >= 2, `应同时删掉正文与 claim，实际 ${removed.count}`);
    assert.equal(fs.existsSync(claimFile(config, task.id)), false);
  } finally {
    cleanup(config);
  }
});

test('R17.5 多进程同时首次领取同一任务：只有一个赢家，claim 只有一个', async () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 并发领取', body: '同时首次领取', provider: 'manual' });
    const agents = ['trae', 'codex', 'claude-code', 'manual-agent', 'other-agent'];
    const results = await Promise.all(
      agents.map((agent) => runWorker(claimWorker(), [config.dataDir, task.id, agent, '', 'none', '0'])),
    );
    const winners = results.filter((r) => r.ok);
    assert.equal(winners.length, 1, `必须恰好一个赢家：${JSON.stringify(results)}`);
    const losers = results.filter((r) => !r.ok);
    for (const loser of losers) {
      assert.ok(
        CONCURRENCY_CODES.includes(loser.code),
        `失败方必须返回明确错误，实际 ${loser.code}：${JSON.stringify(loser)}`,
      );
    }
    const stored = JSON.parse(fs.readFileSync(claimFile(config, task.id), 'utf8'));
    assert.equal(stored.claimToken, winners[0].token, '落盘令牌必须属于赢家');
    assert.equal(stored.attempt, 1, '首次领取不得被算成多次尝试');
  } finally {
    cleanup(config);
  }
});

test('R17.6 领取 / 续租 / 删除混合并发：最终状态必须可解释', async () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 混合', body: '混合并发', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    const heartbeatWorker = [
      'import fs from "node:fs";',
      `import { heartbeatDispatchTask } from ${JSON.stringify(providersUrl())};`,
      'const [dataDir, id, token] = process.argv.slice(1);',
      'try {',
      '  const beat = heartbeatDispatchTask({ dataDir }, { id, agent: "trae", claimToken: token });',
      '  process.stdout.write(JSON.stringify({ ok: true, token: beat.claimToken }));',
      '} catch (err) {',
      '  process.stdout.write(JSON.stringify({ ok: false, code: err.code }));',
      '}',
    ].join('\n');

    const [coder, beater, deleter] = await Promise.all([
      runWorker(claimWorker(), [config.dataDir, task.id, 'codex', '', 'none', '0']),
      runWorker(heartbeatWorker, [config.dataDir, task.id, claim.claimToken]),
      runWorker(deleteWorker(), [config.dataDir, task.id, '', '0']),
    ]);

    for (const res of [coder, beater, deleter]) {
      assert.equal(typeof res.ok, 'boolean', `每个参与者都必须给出确定结果：${JSON.stringify(res)}`);
      if (!res.ok) {
        assert.ok(CONCURRENCY_CODES.includes(res.code), `失败码必须明确，实际 ${res.code}`);
      }
    }

    const bodyExists = fs.existsSync(taskFile(config, task.id));
    const claimExists = fs.existsSync(claimFile(config, task.id));
    assert.equal(claimExists, bodyExists, '不允许出现「正文没了、claim 还在」的孤立任务');
    if (claimExists) {
      const stored = JSON.parse(fs.readFileSync(claimFile(config, task.id), 'utf8'));
      assert.equal(typeof stored.claimToken, 'string', 'claim 必须可解析');
      assert.equal(Boolean(stored.leaseExpiresAt), true, '存活 claim 必须带租约时间');
    }
  } finally {
    cleanup(config);
  }
});

test('R17.7 正文已不存在但仍有旧 claim：续租与领取都必须失败', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 孤立 claim', body: '正文缺失', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    fs.unlinkSync(taskFile(config, task.id));

    assert.throws(
      () => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => err.code === 'task_not_found',
      '正文不存在时续租必须失败',
    );
    assert.throws(
      () => claimDispatchTask(config, { id: task.id, agent: 'codex' }),
      (err) => err.code === 'task_not_found',
      '正文不存在时领取必须失败',
    );
    assert.equal(fs.existsSync(claimFile(config, task.id)), true, '失败的操作不得擅自改写既有 claim');
  } finally {
    cleanup(config);
  }
});

test('R17.8 删除过程中附属文件出错：正文与 claim 状态必须可解释、错误带证据', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 删除异常', body: '删除失败语义', provider: 'manual' });
    claimDispatchTask(config, { id: task.id, agent: 'trae' });
    // 把 claim 换成同名目录：unlink 必然失败，模拟「领取记录删不掉」
    const claimPath = claimFile(config, task.id);
    const stash = `${claimPath}.stash`;
    fs.renameSync(claimPath, stash);
    fs.mkdirSync(claimPath);

    let error = null;
    try {
      deleteDispatchTask(config, { id: task.id });
    } catch (err) {
      error = err;
    }
    assert.ok(error, '删除必须失败而不是静默放行');
    assert.equal(error.code, 'delete_failed');
    assert.equal(fs.existsSync(taskFile(config, task.id)), false, '正文已删除这一事实必须如实反映');
    assert.deepEqual(error.removedFiles.map((f) => path.basename(f)), [`${task.id}.md`], '必须报告真正删掉的文件');
    assert.match(String(error.message), /领取记录未能清除/, '错误信息必须说明未清干净的部分');
  } finally {
    cleanup(config);
  }
});

test('R17.9 并发失败返回可识别错误：不得用笼统异常糊过去', async () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 错误语义', body: '错误可识别', provider: 'manual' });
    claimDispatchTask(config, { id: task.id, agent: 'trae' });
    const res = await runWorker(claimWorker(), [config.dataDir, task.id, 'codex', '', 'none', '0']);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'already_claimed', `应返回 already_claimed，实际 ${res.code}`);
    assert.match(String(res.message || ''), new RegExp(task.id), '错误信息应指明是哪条任务');
  } finally {
    cleanup(config);
  }
});

test('R17.10 失败的领取不得污染任务状态', async () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'R17 状态污染', body: '失败不改状态', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    const before = fs.readFileSync(claimFile(config, task.id), 'utf8');
    const bodyBefore = fs.readFileSync(taskFile(config, task.id), 'utf8');

    await runWorker(claimWorker(), [config.dataDir, task.id, 'codex', '', 'none', '0']);
    await runWorker(claimWorker(), [config.dataDir, task.id, 'codex', '', 'none', '0']);

    assert.equal(fs.readFileSync(claimFile(config, task.id), 'utf8'), before, '失败的领取不得改动 claim');
    assert.equal(fs.readFileSync(taskFile(config, task.id), 'utf8'), bodyBefore, '失败的领取不得改动正文');
    const stored = JSON.parse(before);
    assert.equal(stored.claimToken, claim.claimToken);
    assert.equal(stored.attempt, 1, '失败方不得把尝试次数加上去');
  } finally {
    cleanup(config);
  }
});
