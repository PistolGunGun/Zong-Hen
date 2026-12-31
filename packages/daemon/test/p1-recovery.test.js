/**
 * P1 崩溃恢复测试（对应升级清单 9.4）。
 *
 * 只验证「诊断准确」这一件事：重启后能不能分清哪些跑完了、哪些还在跑、哪些租约失效、
 * 哪些隔离目录已经丢了。恢复动作本身刻意保守（不自动重派），所以这里也断言不改状态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CLAIM_PATH_STATE,
  claimPathState,
  readClaimFile,
  scanDispatchRecovery,
  summarizeRecovery,
} from '../src/recovery.js';
import { claimDispatchTask, dispatchTask } from '../src/providers.js';
import { createTask, patchTask, transitionTask } from '../src/tasks.js';
import { createServer } from '../src/server.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-recovery-'));
  const dataDir = path.join(root, '.zonghen');
  fs.mkdirSync(dataDir, { recursive: true });
  return { workspace: root, dataDir };
}

function cleanup(config) {
  try {
    fs.rmSync(path.dirname(config.dataDir), { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function expire(config, id) {
  const file = path.join(config.dataDir, 'dispatch', `${id}.claim.json`);
  const claim = JSON.parse(fs.readFileSync(file, 'utf8'));
  claim.leaseExpiresAt = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(claim, null, 2), 'utf8');
}

test('没有任何派单记录时返回空报告而不是报错', () => {
  const config = mkConfig();
  try {
    const report = scanDispatchRecovery(config);
    assert.equal(report.total, 0);
    assert.deepEqual(report.needsAttention, []);
    assert.equal(summarizeRecovery(report), '');
  } finally {
    cleanup(config);
  }
});

test('按完成 / 执行中 / 租约过期 / 待领取分类统计', () => {
  const config = mkConfig();
  try {
    const done = dispatchTask(config, { title: '跑完了', body: 'x', provider: 'manual' });
    const running = dispatchTask(config, { title: '还在跑', body: 'x', provider: 'manual' });
    const expired = dispatchTask(config, { title: '失联了', body: 'x', provider: 'manual' });
    dispatchTask(config, { title: '没人领', body: 'x', provider: 'manual' });

    claimDispatchTask(config, { id: done.id, agent: 'trae' });
    // 直接写完成态：这里只关心恢复扫描的分类，不重复验证回执链路
    const doneClaim = path.join(config.dataDir, 'dispatch', `${done.id}.claim.json`);
    const claim = JSON.parse(fs.readFileSync(doneClaim, 'utf8'));
    claim.done = true;
    claim.status = 'completed';
    claim.completedAt = new Date().toISOString();
    fs.writeFileSync(doneClaim, JSON.stringify(claim, null, 2), 'utf8');

    claimDispatchTask(config, { id: running.id, agent: 'trae' });
    claimDispatchTask(config, { id: expired.id, agent: 'trae' });
    expire(config, expired.id);

    const report = scanDispatchRecovery(config);
    assert.equal(report.total, 4);
    assert.equal(report.counts.completed, 1);
    assert.equal(report.counts.running, 1);
    assert.equal(report.counts.expired, 1);
    assert.equal(report.counts.unclaimed, 1);
    assert.deepEqual(
      report.needsAttention.map((t) => t.id),
      [expired.id],
    );
    assert.equal(report.needsAttention[0].claimedBy, 'trae');
  } finally {
    cleanup(config);
  }
});

test('隔离目录被删的任务会被标出来，避免执行方回主工作区改代码', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '目录丢了', body: 'x', provider: 'manual' });
    const dir = path.join(config.workspace, '.zonghen', 'wt', task.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(config.dataDir, 'dispatch', `${task.id}.wt.json`),
      JSON.stringify({ id: task.id, dir, branch: `assistant/${task.id}`, baseCommit: 'a'.repeat(40) }, null, 2),
      'utf8',
    );

    const before = scanDispatchRecovery(config);
    assert.equal(before.tasks[0].worktreeMissing, false);
    assert.deepEqual(before.needsAttention, []);

    fs.rmSync(dir, { recursive: true, force: true });
    const after = scanDispatchRecovery(config);
    assert.equal(after.tasks[0].worktreeMissing, true);
    assert.equal(after.needsAttention.length, 1);
    assert.match(summarizeRecovery(after), /工作目录丢失/);
  } finally {
    cleanup(config);
  }
});

test('摘要只报数字与待办，不虚构不存在的待处理项', () => {
  const config = mkConfig();
  try {
    dispatchTask(config, { title: '待领取', body: 'x', provider: 'manual' });
    const report = scanDispatchRecovery(config);
    const line = summarizeRecovery(report);
    assert.match(line, /共 1 条/);
    assert.match(line, /待领取 1/);
    assert.doesNotMatch(line, /需处理/);
  } finally {
    cleanup(config);
  }
});

/* ---------- R20：不可验证租约必须独立分类（升级7） ---------- */

function claimPath(config, id) {
  return path.join(config.dataDir, 'dispatch', `${id}.claim.json`);
}

function rewriteClaim(config, id, mutate) {
  const file = claimPath(config, id);
  const claim = JSON.parse(fs.readFileSync(file, 'utf8'));
  const next = mutate(claim) || claim;
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function claimedTask(config, title = '被领取的任务') {
  const task = dispatchTask(config, { title, body: 'x', provider: 'manual' });
  claimDispatchTask(config, { id: task.id, agent: 'trae' });
  return task;
}

function stateOf(report, id) {
  return report.tasks.find((t) => t.id === id);
}

test('R20-A：claim 缺少 leaseExpiresAt 归为 unverifiable，不计入执行中', () => {
  const config = mkConfig();
  try {
    const task = claimedTask(config);
    rewriteClaim(config, task.id, (claim) => {
      delete claim.leaseExpiresAt;
      return claim;
    });

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.state, 'unverifiable');
    assert.equal(item.leaseState, 'unverifiable');
    assert.equal(item.leaseReason, 'missing');
    assert.equal(report.counts.unverifiable, 1);
    assert.equal(report.counts.running, 0);
    assert.equal(report.counts.expired, 0);
    assert.deepEqual(
      report.needsAttention.map((t) => t.id),
      [task.id],
    );
  } finally {
    cleanup(config);
  }
});

test('R20-B：空租约时间归为 unverifiable，不进 running', () => {
  const config = mkConfig();
  try {
    const task = claimedTask(config);
    rewriteClaim(config, task.id, (claim) => {
      claim.leaseExpiresAt = '';
      return claim;
    });

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.state, 'unverifiable');
    assert.ok(['missing', 'format_or_timezone'].includes(item.leaseReason), `意外原因：${item.leaseReason}`);
    assert.equal(report.counts.unverifiable, 1);
    assert.equal(report.counts.running, 0);
    assert.ok(report.needsAttention.some((t) => t.id === task.id));
  } finally {
    cleanup(config);
  }
});

test('R20-C：非法时间格式归为 unverifiable，不冒充过期', () => {
  const config = mkConfig();
  try {
    const task = claimedTask(config);
    rewriteClaim(config, task.id, (claim) => {
      claim.leaseExpiresAt = 'not-a-date';
      return claim;
    });

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.state, 'unverifiable');
    assert.equal(item.leaseReason, 'format_or_timezone');
    assert.equal(report.counts.expired, 0);
    assert.equal(report.counts.unverifiable, 1);
    assert.deepEqual(
      report.needsAttention.map((t) => t.id),
      [task.id],
    );
  } finally {
    cleanup(config);
  }
});

test('R20-D：日历上不存在的日期归为 unverifiable（不被 Date.parse 归一化成未来）', () => {
  const config = mkConfig();
  try {
    const task = claimedTask(config);
    rewriteClaim(config, task.id, (claim) => {
      claim.leaseExpiresAt = '2027-02-30T00:00:00.000Z';
      return claim;
    });

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.state, 'unverifiable');
    assert.equal(item.leaseReason, 'invalid_calendar');
    assert.equal(report.counts.running, 0);
    assert.equal(report.counts.expired, 0);
    assert.equal(report.counts.unverifiable, 1);
  } finally {
    cleanup(config);
  }
});

test('R20-E：合法未过期租约才是 running，且不需要人工关注', () => {
  const config = mkConfig();
  try {
    const task = claimedTask(config);

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.state, 'running');
    assert.equal(item.leaseState, 'valid');
    assert.equal(item.leaseReason, null);
    assert.equal(report.counts.running, 1);
    assert.equal(report.counts.unverifiable, 0);
    assert.deepEqual(report.needsAttention, []);
  } finally {
    cleanup(config);
  }
});

test('R20-F：合法已过期租约才是 expired，并进入人工关注列表', () => {
  const config = mkConfig();
  try {
    const task = claimedTask(config);
    expire(config, task.id);

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.state, 'expired');
    assert.equal(item.leaseState, 'expired');
    assert.equal(report.counts.expired, 1);
    assert.equal(report.counts.unverifiable, 0);
    assert.deepEqual(
      report.needsAttention.map((t) => t.id),
      [task.id],
    );
  } finally {
    cleanup(config);
  }
});

test('R20-G：完成态优先于租约字段有效性，不因坏租约进人工关注列表', () => {
  const config = mkConfig();
  try {
    const task = claimedTask(config);
    rewriteClaim(config, task.id, (claim) => {
      claim.done = true;
      claim.status = 'completed';
      claim.completedAt = new Date().toISOString();
      claim.leaseExpiresAt = '2027-02-30T00:00:00.000Z';
      return claim;
    });

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.state, 'completed');
    assert.equal(report.counts.completed, 1);
    assert.equal(report.counts.unverifiable, 0);
    assert.equal(report.counts.running, 0);
    assert.deepEqual(report.needsAttention, []);
  } finally {
    cleanup(config);
  }
});

test('R20-H：恢复诊断只读，不改 claim 一个字节，也不增删文件', () => {
  const config = mkConfig();
  try {
    const task = claimedTask(config);
    rewriteClaim(config, task.id, (claim) => {
      claim.leaseExpiresAt = '2027-04-31T00:00:00.000Z';
      return claim;
    });

    const file = claimPath(config, task.id);
    const beforeBytes = fs.readFileSync(file);
    const beforeMtime = fs.statSync(file).mtimeMs;
    const dispatchDir = path.join(config.dataDir, 'dispatch');
    const beforeFiles = fs.readdirSync(dispatchDir).sort();

    const report = scanDispatchRecovery(config);
    assert.equal(stateOf(report, task.id).state, 'unverifiable');

    const afterBytes = fs.readFileSync(file);
    assert.equal(Buffer.compare(beforeBytes, afterBytes), 0, '诊断不得改写 claim 内容');
    assert.equal(fs.statSync(file).mtimeMs, beforeMtime, '诊断不得触碰 claim 修改时间');
    assert.deepEqual(fs.readdirSync(dispatchDir).sort(), beforeFiles, '诊断不得新增或删除任何派单文件');
  } finally {
    cleanup(config);
  }
});

test('R20-I：摘要把过期与不可验证分开写，并带上任务 ID', () => {
  const config = mkConfig();
  try {
    claimedTask(config, '正常执行');
    const expired = claimedTask(config, '真过期');
    expire(config, expired.id);
    const missing = claimedTask(config, '缺字段');
    rewriteClaim(config, missing.id, (claim) => {
      delete claim.leaseExpiresAt;
      return claim;
    });
    const badCalendar = claimedTask(config, '非法日历');
    rewriteClaim(config, badCalendar.id, (claim) => {
      claim.leaseExpiresAt = '2027-02-30T00:00:00.000Z';
      return claim;
    });

    const report = scanDispatchRecovery(config);
    assert.equal(report.counts.running, 1);
    assert.equal(report.counts.expired, 1);
    assert.equal(report.counts.unverifiable, 2);

    const line = summarizeRecovery(report);
    assert.match(line, /租约过期 1/);
    assert.match(line, /租约不可验证 2/);
    assert.ok(line.includes(missing.id), '摘要应给出不可验证任务 ID');
    assert.ok(line.includes(badCalendar.id), '摘要应给出不可验证任务 ID');

    const detail = line.split('需处理：')[1] || '';
    const segmentOf = (id) => detail.split('；').find((s) => s.includes(id)) || '';
    assert.match(segmentOf(missing.id), /租约不可验证/);
    assert.doesNotMatch(segmentOf(missing.id), /租约过期/, '不可验证不得被描述成已过期');
    assert.match(segmentOf(expired.id), /租约过期/);
  } finally {
    cleanup(config);
  }
});

/* ---------- R20-J：健康接口分别统计 expired 与 unverifiable ---------- */

function mkHttpEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r20-health-'));
  const workspace = path.join(root, 'ws');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const config = {
    workspace,
    dataDir,
    token: 'test-token',
    llm: { enabled: false, apiKey: '', model: '', baseUrl: '', maxDiffChars: 40000, timeoutMs: 5000 },
    budget: { maxConcurrentLlm: 2, maxLlmRequestsPerHour: 100, maxLlmTokensPerHour: 100000 },
    loop: { autoResolve: false },
    worktree: { enabled: false, dir: '.wt' },
    repos: { enabled: false, cacheTtlMs: 1000 },
    dispatch: { leaseMs: 60000 },
    gate: { blockOnSeverity: ['blocker', 'major'] },
    rules: {},
    cost: { pricePerInputToken: null, pricePerOutputToken: null, currency: 'USD' },
  };
  const store = new Store(dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const { server } = createServer({ config, store, reviewer, logger });
  return { config, server, root };
}

function seedLeasedTask(config, leaseExpiresAt) {
  const task = createTask(config, { title: '健康统计用任务', taskType: 'manual' });
  const id = task.taskId || task.id;
  transitionTask(config, id, 'queued');
  transitionTask(config, id, 'claimed');
  patchTask(config, id, { leaseExpiresAt });
  return id;
}

test('R20-J：健康接口分开报告过期租约与不可验证租约', async () => {
  const env = mkHttpEnv();
  try {
    const expiredId = seedLeasedTask(env.config, new Date(Date.now() - 60_000).toISOString());
    const invalidId = seedLeasedTask(env.config, '2027-02-30T00:00:00.000Z');
    const healthyId = seedLeasedTask(env.config, new Date(Date.now() + 3_600_000).toISOString());

    await new Promise((resolve) => env.server.listen(0, '127.0.0.1', resolve));
    const { port } = env.server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      const tasks = body.review.tasks;
      assert.equal(tasks.active, 3);
      assert.equal(tasks.expired, 1);
      assert.equal(tasks.unverifiable, 1);
      assert.deepEqual(tasks.expiredIds, [expiredId]);
      assert.deepEqual(tasks.unverifiableIds, [invalidId]);
      assert.ok(!tasks.expiredIds.includes(invalidId), '不可验证不得混进过期列表');
      assert.ok(!tasks.unverifiableIds.includes(healthyId), '有效租约不得混进不可验证列表');
      const text = JSON.stringify(body);
      assert.ok(!text.includes('test-token'), '健康接口不得回显鉴权令牌');
    } finally {
      await new Promise((resolve) => env.server.close(resolve));
    }
  } finally {
    try {
      fs.rmSync(env.root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

/* ---------- R25：无法识别 ID 的记录必须进入健康视图，不得静默丢弃 ---------- */

function appendRawEvent(config, event) {
  fs.appendFileSync(
    path.join(config.dataDir, 'task-events.jsonl'),
    `${JSON.stringify(event)}\n`,
    'utf8',
  );
}

async function withHealth(env, fn) {
  await new Promise((resolve) => env.server.listen(0, '127.0.0.1', resolve));
  const { port } = env.server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200, '健康接口必须返回 200');
    const body = await res.json();
    assert.equal(body.ok, true, '脏数据不得让健康接口降级为 ok=false');
    return await fn(body, res);
  } finally {
    await new Promise((resolve) => env.server.close(resolve));
  }
}

test('R25-A：活跃任务主键缺失时单独计入 unidentified，不塞 null 也不静默丢弃', async () => {
  const env = mkHttpEnv();
  try {
    const expiredId = seedLeasedTask(env.config, new Date(Date.now() - 60_000).toISOString());
    const brokenId = seedLeasedTask(env.config, '2027-02-30T00:00:00.000Z');
    const healthyId = seedLeasedTask(env.config, new Date(Date.now() + 3_600_000).toISOString());
    // 仿真历史台账脏行：patch 把 taskId 抹掉后，这一行仍然 active，但没有任何可用主键
    appendRawEvent(env.config, { type: 'patch', taskId: brokenId, patch: { taskId: null } });

    await withHealth(env, (body) => {
      const tasks = body.review.tasks;
      assert.equal(tasks.active, 3, '三条任务都应算作活跃');
      assert.equal(tasks.expired, 1);
      assert.equal(tasks.expiredIds.length, 1);
      assert.equal(tasks.expiredIds[0], expiredId);
      // R26 口径：身份维度（能不能认出这条任务）与租约维度（租约是否可验证）相互独立。
      // 本例 brokenId 既没有主键（unidentified），租约又是非法日期（unverifiable），
      // 两项都必须被算到；只是 ID 列表里不能写 null。互斥统计会把其中一半异常盖掉。
      assert.equal(tasks.unverifiable, 1, '无主键任务的不可验证租约仍须计入租约维度');
      assert.deepEqual(tasks.unverifiableIds, [], '无主键不得让 null 进入 ID 列表');
      assert.equal(tasks.unidentified, 1, '主键缺失必须单独计数');
      assert.ok(
        !JSON.stringify(tasks.expiredIds).includes('null'),
        'ID 列表里不得出现 null',
      );
      assert.ok(
        !JSON.stringify(tasks.unverifiableIds).includes('null'),
        'ID 列表里不得出现 null',
      );
      assert.ok(!tasks.expiredIds.includes(healthyId), '健康租约不得混进过期列表');
      // 等式自查：active 必须能被租约明细解释完，不允许有「对不上但没人知道」的余量。
      // 本例 active=3（过期 1 + 不可验证 1 + 健康租约 1）；unidentified 与租约维度重叠，不参与加法。
      assert.equal(
        tasks.active,
        tasks.expired + tasks.unverifiable + 1,
        'active 应等于 expired + unverifiable + 1 条健康租约',
      );
    });
  } finally {
    try {
      fs.rmSync(env.root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

test('R25-B：回放层忽略的无主键事件与坏行必须计数上报，且不影响接口可用性', async () => {
  const env = mkHttpEnv();
  try {
    seedLeasedTask(env.config, new Date(Date.now() + 3_600_000).toISOString());

    const baseline = await withHealth(env, (body) => body.review.tasks);

    // 一条没有主键的事件 + 一行解析不了的半行
    appendRawEvent(env.config, { type: 'status', status: 'claimed', at: new Date().toISOString() });
    fs.appendFileSync(
      path.join(env.config.dataDir, 'task-events.jsonl'),
      '{"type": "status", \n',
      'utf8',
    );

    await withHealth(env, (body) => {
      const tasks = body.review.tasks;
      assert.equal(tasks.orphanEvents, 1, '无主键事件必须计数');
      assert.equal(tasks.badEventLines, 1, '坏行必须计数');
      assert.equal(tasks.eventCount, baseline.eventCount + 2, '事件总数应包含被忽略的记录');
      assert.equal(tasks.active, baseline.active, '脏数据不得凭空生成任务');
    });
  } finally {
    try {
      fs.rmSync(env.root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

/* ---------- R21：区分 claim 缺失、JSON 损坏与读取失败（升级8） ---------- */

function writeBrokenClaim(config, id, raw = '{"id": "task_broken", ') {
  const file = claimPath(config, id);
  fs.writeFileSync(file, raw, 'utf8');
  return file;
}

test('R21-A：claim 文件不存在才算 unclaimed，不产生读取异常原因', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '没人领', body: 'x', provider: 'manual' });

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.claimStatus, 'missing');
    assert.equal(item.state, 'unclaimed');
    assert.equal(item.leaseReason, null);
    assert.equal(report.counts.unclaimed, 1);
    assert.equal(report.counts.unverifiable, 0);
    assert.deepEqual(report.needsAttention, []);
  } finally {
    cleanup(config);
  }
});

test('R21-B：claim 存在但 JSON 损坏归为 unverifiable(invalid_json)，不算未领取', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '记录坏了', body: 'x', provider: 'manual' });
    writeBrokenClaim(config, task.id);

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.claimStatus, 'invalid_json');
    assert.equal(item.state, 'unverifiable');
    assert.equal(item.leaseReason, 'invalid_json');
    assert.equal(report.counts.unverifiable, 1);
    assert.equal(report.counts.unclaimed, 0);
    assert.equal(report.counts.expired, 0);
    assert.deepEqual(
      report.needsAttention.map((t) => t.id),
      [task.id],
    );
  } finally {
    cleanup(config);
  }
});

test('R21-C：claim 存在但读取失败归为 unverifiable(read_failed)，不算未领取', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '读不出来', body: 'x', provider: 'manual' });
    // 用同名目录制造「文件在、但读不出来」：readFileSync 抛 EISDIR / EPERM，都不是 ENOENT
    fs.mkdirSync(claimPath(config, task.id));

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.claimStatus, 'read_failed');
    assert.equal(item.state, 'unverifiable');
    assert.equal(item.leaseReason, 'read_failed');
    assert.equal(report.counts.unverifiable, 1);
    assert.equal(report.counts.unclaimed, 0);
    assert.deepEqual(
      report.needsAttention.map((t) => t.id),
      [task.id],
    );
  } finally {
    cleanup(config);
  }
});

test('R21-D：合法 claim 的三态分类不受读取层改造影响', () => {
  const config = mkConfig();
  try {
    const running = claimedTask(config, '还在跑');
    const expired = claimedTask(config, '失联了');
    expire(config, expired.id);
    const done = claimedTask(config, '跑完了');
    rewriteClaim(config, done.id, (claim) => {
      claim.done = true;
      claim.status = 'completed';
      claim.completedAt = new Date().toISOString();
      return claim;
    });

    const report = scanDispatchRecovery(config);
    assert.equal(stateOf(report, running.id).state, 'running');
    assert.equal(stateOf(report, running.id).claimStatus, 'valid');
    assert.equal(stateOf(report, expired.id).state, 'expired');
    assert.equal(stateOf(report, done.id).state, 'completed');
    assert.equal(report.counts.running, 1);
    assert.equal(report.counts.expired, 1);
    assert.equal(report.counts.completed, 1);
    assert.equal(report.counts.unverifiable, 0);
    assert.equal(report.counts.unclaimed, 0);
    assert.deepEqual(
      report.needsAttention.map((t) => t.id),
      [expired.id],
    );
  } finally {
    cleanup(config);
  }
});

test('R21-E：摘要给出损坏/读取失败的任务 ID 与中文原因，不写成未领取或过期', () => {
  const config = mkConfig();
  try {
    const broken = dispatchTask(config, { title: 'JSON 坏了', body: 'x', provider: 'manual' });
    writeBrokenClaim(config, broken.id);
    const unreadable = dispatchTask(config, { title: '读不出来', body: 'x', provider: 'manual' });
    fs.mkdirSync(claimPath(config, unreadable.id));

    const report = scanDispatchRecovery(config);
    assert.equal(report.counts.unverifiable, 2);
    assert.equal(report.counts.unclaimed, 0);

    const line = summarizeRecovery(report);
    assert.match(line, /租约不可验证 2/);
    assert.match(line, /待领取 0/);

    const detail = line.split('需处理：')[1] || '';
    const segmentOf = (id) => detail.split('；').find((s) => s.includes(id)) || '';
    assert.match(segmentOf(broken.id), /claim 文件内容不是合法 JSON/);
    assert.match(segmentOf(unreadable.id), /claim 文件读取失败/);
    for (const id of [broken.id, unreadable.id]) {
      const seg = segmentOf(id);
      assert.doesNotMatch(seg, /租约过期/, '不可验证不得被描述成已过期');
      assert.doesNotMatch(seg, /待领取|未领取/, '不可验证不得被描述成未领取');
    }
  } finally {
    cleanup(config);
  }
});

test('R21-F：扫描损坏的 claim 只读，字节不变且不新建/删除文件', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'JSON 坏了', body: 'x', provider: 'manual' });
    const file = writeBrokenClaim(config, task.id);
    const beforeBytes = fs.readFileSync(file);
    const beforeMtime = fs.statSync(file).mtimeMs;
    const dispatchDir = path.join(config.dataDir, 'dispatch');
    const beforeFiles = fs.readdirSync(dispatchDir).sort();

    const report = scanDispatchRecovery(config);
    assert.equal(stateOf(report, task.id).state, 'unverifiable');

    assert.equal(Buffer.compare(fs.readFileSync(file), beforeBytes), 0, '诊断不得改写损坏的 claim');
    assert.equal(fs.statSync(file).mtimeMs, beforeMtime, '诊断不得触碰损坏 claim 的修改时间');
    assert.deepEqual(fs.readdirSync(dispatchDir).sort(), beforeFiles, '诊断不得新建或删除派单文件');
  } finally {
    cleanup(config);
  }
});

test('R21-G：ENOENT 与其他文件系统错误分类稳定，异常原因不被吞成 unclaimed', () => {
  const config = mkConfig();
  try {
    const missing = dispatchTask(config, { title: '真的没人领', body: 'x', provider: 'manual' });
    const broken = dispatchTask(config, { title: 'JSON 坏了', body: 'x', provider: 'manual' });
    writeBrokenClaim(config, broken.id);
    const unreadable = dispatchTask(config, { title: '读不出来', body: 'x', provider: 'manual' });
    fs.mkdirSync(claimPath(config, unreadable.id));
    const healthy = claimedTask(config, '正常');

    const first = scanDispatchRecovery(config);
    const second = scanDispatchRecovery(config);

    const pick = (report, id) => {
      const t = stateOf(report, id);
      return { state: t.state, claimStatus: t.claimStatus, leaseReason: t.leaseReason };
    };

    assert.deepEqual(pick(first, missing.id), { state: 'unclaimed', claimStatus: 'missing', leaseReason: null });
    assert.deepEqual(pick(first, broken.id), {
      state: 'unverifiable',
      claimStatus: 'invalid_json',
      leaseReason: 'invalid_json',
    });
    assert.deepEqual(pick(first, unreadable.id), {
      state: 'unverifiable',
      claimStatus: 'read_failed',
      leaseReason: 'read_failed',
    });
    assert.deepEqual(pick(first, healthy.id), { state: 'running', claimStatus: 'valid', leaseReason: null });

    // 连续两次扫描结论必须一致：分类不能依赖调用次数或时间抖动
    for (const id of [missing.id, broken.id, unreadable.id, healthy.id]) {
      assert.deepEqual(pick(second, id), pick(first, id), `任务 ${id} 两次扫描结论不一致`);
    }
    assert.equal(first.counts.unclaimed, 1, '只有真正缺失的那条才算未领取');
    assert.equal(first.counts.unverifiable, 2);
    assert.equal(first.counts.running, 1);
  } finally {
    cleanup(config);
  }
});

/* ---------- R22：ENOENT 必须回查路径，悬空链接/父目录缺失不算 missing（升级9） ---------- */

function makeDanglingLink(config, id, t) {
  const file = claimPath(config, id);
  try {
    fs.symlinkSync(path.join(config.dataDir, 'dispatch', 'no-such-target.json'), file, 'file');
    return file;
  } catch (err) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(err.code)) {
      t.skip(`当前环境无符号链接权限（${err.code}），R22-B 未验证`);
      return null;
    }
    throw err;
  }
}

test('R22-A：父目录正常且文件确实不存在才是 missing', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '真没人领', body: 'x', provider: 'manual' });

    // 直测读取层：父目录（dispatch）正常，文件不存在
    const direct = readClaimFile(claimPath(config, task.id));
    assert.equal(direct.status, 'missing');
    assert.equal(claimPathState(claimPath(config, task.id)), CLAIM_PATH_STATE.ABSENT);

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.claimStatus, 'missing');
    assert.equal(item.state, 'unclaimed');
    assert.equal(report.counts.unclaimed, 1);
    assert.equal(report.counts.unverifiable, 0);
    assert.deepEqual(report.needsAttention, []);
  } finally {
    cleanup(config);
  }
});

test('R22-B：悬空符号链接归为 read_failed，不得算未领取', (t) => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '链接断了', body: 'x', provider: 'manual' });
    if (!makeDanglingLink(config, task.id, t)) return;

    const file = claimPath(config, task.id);
    assert.equal(fs.lstatSync(file).isSymbolicLink(), true, '测试前提：claim 路径是符号链接');
    assert.equal(claimPathState(file), CLAIM_PATH_STATE.DANGLING_LINK);

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.claimStatus, 'read_failed');
    assert.equal(item.state, 'unverifiable');
    assert.equal(report.counts.unverifiable, 1);
    assert.equal(report.counts.unclaimed, 0);
    assert.deepEqual(
      report.needsAttention.map((x) => x.id),
      [task.id],
    );
  } finally {
    cleanup(config);
  }
});

test('R22-C：父目录不存在归为 read_failed，不得算未领取', () => {
  const config = mkConfig();
  try {
    const missingParent = path.join(config.dataDir, 'dispatch', 'no-such-subdir');
    const file = path.join(missingParent, 'task_x.claim.json');

    assert.equal(claimPathState(file), CLAIM_PATH_STATE.PARENT_MISSING);
    const direct = readClaimFile(file);
    assert.equal(direct.status, 'read_failed');
    assert.equal(direct.error, 'parent_missing');
    assert.notEqual(direct.status, 'missing');
  } finally {
    cleanup(config);
  }
});

test('R22-D：路径存在但读取失败（同名目录）归为 read_failed', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '读不出来', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);
    fs.mkdirSync(file);

    assert.equal(claimPathState(file), CLAIM_PATH_STATE.PRESENT);
    const direct = readClaimFile(file);
    assert.equal(direct.status, 'read_failed');

    const report = scanDispatchRecovery(config);
    assert.equal(stateOf(report, task.id).state, 'unverifiable');
    assert.equal(report.counts.unclaimed, 0);
  } finally {
    cleanup(config);
  }
});

test('R22-E：合法 claim 的三态分类仍然正确', () => {
  const config = mkConfig();
  try {
    const running = claimedTask(config, '还在跑');
    const expired = claimedTask(config, '失联了');
    expire(config, expired.id);
    const done = claimedTask(config, '跑完了');
    rewriteClaim(config, done.id, (claim) => {
      claim.done = true;
      claim.status = 'completed';
      claim.completedAt = new Date().toISOString();
      return claim;
    });

    const report = scanDispatchRecovery(config);
    assert.equal(stateOf(report, running.id).state, 'running');
    assert.equal(stateOf(report, expired.id).state, 'expired');
    assert.equal(stateOf(report, done.id).state, 'completed');
    assert.equal(report.counts.running, 1);
    assert.equal(report.counts.expired, 1);
    assert.equal(report.counts.completed, 1);
    assert.equal(report.counts.unverifiable, 0);
    assert.equal(report.counts.unclaimed, 0);
  } finally {
    cleanup(config);
  }
});

test('R22-F：R21 的三类分类继续成立（missing / invalid_json / read_failed）', () => {
  const config = mkConfig();
  try {
    const missing = dispatchTask(config, { title: '没人领', body: 'x', provider: 'manual' });
    const broken = dispatchTask(config, { title: '记录坏了', body: 'x', provider: 'manual' });
    writeBrokenClaim(config, broken.id);
    const unreadable = dispatchTask(config, { title: '读不出来', body: 'x', provider: 'manual' });
    fs.mkdirSync(claimPath(config, unreadable.id));

    const report = scanDispatchRecovery(config);
    assert.equal(stateOf(report, missing.id).claimStatus, 'missing');
    assert.equal(stateOf(report, missing.id).state, 'unclaimed');
    assert.equal(stateOf(report, broken.id).claimStatus, 'invalid_json');
    assert.equal(stateOf(report, broken.id).state, 'unverifiable');
    assert.equal(stateOf(report, unreadable.id).claimStatus, 'read_failed');
    assert.equal(stateOf(report, unreadable.id).state, 'unverifiable');
    assert.equal(report.counts.unclaimed, 1);
    assert.equal(report.counts.unverifiable, 2);
  } finally {
    cleanup(config);
  }
});

test('R22-G：扫描异常路径全程只读，链接与文件都没被动过', (t) => {
  const config = mkConfig();
  try {
    const dangling = dispatchTask(config, { title: '链接断了', body: 'x', provider: 'manual' });
    const linkFile = makeDanglingLink(config, dangling.id, t);
    if (!linkFile) return;

    const broken = dispatchTask(config, { title: 'JSON 坏了', body: 'x', provider: 'manual' });
    const brokenFile = writeBrokenClaim(config, broken.id);
    const unreadable = dispatchTask(config, { title: '读不出来', body: 'x', provider: 'manual' });
    const dirFile = claimPath(config, unreadable.id);
    fs.mkdirSync(dirFile);

    const dispatchDir = path.join(config.dataDir, 'dispatch');
    const linkTargetBefore = fs.readlinkSync(linkFile);
    const brokenBytesBefore = fs.readFileSync(brokenFile);
    const brokenMtimeBefore = fs.statSync(brokenFile).mtimeMs;
    const filesBefore = fs.readdirSync(dispatchDir).sort();

    const report = scanDispatchRecovery(config);
    assert.equal(report.counts.unverifiable, 3);

    // 悬空链接仍在，且指向同一个目标
    assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true, '诊断不得删除或替换符号链接');
    assert.equal(fs.readlinkSync(linkFile), linkTargetBefore);
    // 损坏 JSON 字节与 mtime 不变
    assert.equal(Buffer.compare(fs.readFileSync(brokenFile), brokenBytesBefore), 0, '诊断不得改写损坏 claim');
    assert.equal(fs.statSync(brokenFile).mtimeMs, brokenMtimeBefore);
    // 读取异常的目录仍在，未新增/删除任何文件
    assert.equal(fs.statSync(dirFile).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(dispatchDir).sort(), filesBefore, '诊断不得新建或删除派单文件');
  } finally {
    cleanup(config);
  }
});

test('R22-H：异常路径连续扫描结论一致', (t) => {
  const config = mkConfig();
  try {
    const dangling = dispatchTask(config, { title: '链接断了', body: 'x', provider: 'manual' });
    if (!makeDanglingLink(config, dangling.id, t)) return;
    const broken = dispatchTask(config, { title: 'JSON 坏了', body: 'x', provider: 'manual' });
    writeBrokenClaim(config, broken.id);
    const parentGone = path.join(config.dataDir, 'dispatch', 'gone', 'task_y.claim.json');

    const first = scanDispatchRecovery(config);
    const second = scanDispatchRecovery(config);
    const pick = (report, id) => {
      const item = stateOf(report, id);
      return { state: item.state, claimStatus: item.claimStatus };
    };

    for (const id of [dangling.id, broken.id]) {
      assert.deepEqual(pick(second, id), pick(first, id), `任务 ${id} 两次扫描结论不一致`);
    }
    assert.equal(pick(first, dangling.id).claimStatus, 'read_failed');
    assert.equal(pick(first, broken.id).claimStatus, 'invalid_json');
    assert.equal(readClaimFile(parentGone).status, 'read_failed');
    assert.equal(claimPathState(parentGone), CLAIM_PATH_STATE.PARENT_MISSING);
    assert.equal(first.counts.unclaimed, 0);
  } finally {
    cleanup(config);
  }
});

/* ---------- R23：statSync 异常必须按错误码分类，不能一律当悬空链接（升级10） ---------- */

/**
 * 只对目标路径替换 fs.statSync，其余路径继续走真实实现。
 * 返回的 calls 用于证明模拟确实作用到了 claimPathState() 里的那次调用，而不是被模块缓存绕过。
 */
function withStatError(file, error, fn) {
  const real = fs.statSync;
  const calls = [];
  const patched = function patchedStatSync(target, ...rest) {
    calls.push(String(target));
    if (path.resolve(String(target)) === path.resolve(file)) throw error;
    return real.call(fs, target, ...rest);
  };
  fs.statSync = patched;
  const mock = {
    calls,
    patched,
    restore() {
      fs.statSync = real;
    },
  };
  try {
    return fn(mock);
  } finally {
    mock.restore();
  }
}

function makeValidLink(config, id, t) {
  const file = claimPath(config, id);
  const target = path.join(config.dataDir, 'dispatch', `${id}.claim.target.json`);
  try {
    fs.renameSync(file, target);
    fs.symlinkSync(target, file, 'file');
    return { file, target };
  } catch (err) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(err.code)) {
      t.skip(`当前环境无符号链接权限（${err.code}），R23-A 未验证`);
      return null;
    }
    throw err;
  }
}

/* ---------- R24：异常分类测试不得依赖真实符号链接权限（升级11） ---------- */

// 真实实现基线：模拟结束后按它恢复，也是「是否恢复」的唯一比对标准
const REAL_LSTAT_SYNC = fs.lstatSync;
const REAL_STAT_SYNC = fs.statSync;
// claimPathState() 对 lstat 结果只调用 isSymbolicLink()，模拟对象不添无关属性
const MOCK_SYMLINK_STATS = Object.freeze({ isSymbolicLink: () => true });
// 是否有模拟正在生效，用于阻止嵌套覆盖
let activeSymlinkMock = null;

/**
 * 定向模拟「目标路径是符号链接」（R24）。
 *
 * 异常分类本身不需要真实符号链接：claimPathState() 只用 lstatSync(file) 判断是不是链接，
 * 再用 statSync(file) 顺着目标看一眼。这里只替换这两个方法、只对目标路径生效：
 * - lstatSync 返回符号链接特征；
 * - statSync 按 statError 抛指定异常，不传则走真实实现（目标真实存在时即成功）；
 * - 其他路径继续走真实实现；任何退出路径（含断言抛错）都恢复原函数。
 */
function withMockSymlinkPath(file, statError, fn) {
  if (activeSymlinkMock) throw new Error(`符号链接模拟不可嵌套：${activeSymlinkMock} 尚未恢复`);
  const target = path.resolve(file);
  const calls = { lstat: 0, stat: 0, statThrew: 0, others: 0 };
  const patchedLstat = function patchedLstatSync(p, ...rest) {
    if (path.resolve(String(p)) === target) {
      calls.lstat += 1;
      return MOCK_SYMLINK_STATS;
    }
    calls.others += 1;
    return REAL_LSTAT_SYNC.call(fs, p, ...rest);
  };
  const patchedStat = function patchedStatSync(p, ...rest) {
    if (path.resolve(String(p)) === target) {
      calls.stat += 1;
      if (statError) {
        calls.statThrew += 1;
        throw statError;
      }
      return REAL_STAT_SYNC.call(fs, p, ...rest);
    }
    calls.others += 1;
    return REAL_STAT_SYNC.call(fs, p, ...rest);
  };
  fs.lstatSync = patchedLstat;
  fs.statSync = patchedStat;
  activeSymlinkMock = target;
  try {
    return fn({ target, calls, statError, patchedLstat, patchedStat });
  } finally {
    fs.lstatSync = REAL_LSTAT_SYNC;
    fs.statSync = REAL_STAT_SYNC;
    activeSymlinkMock = null;
  }
}

/**
 * 断言结论沿真实业务链路落地，并核对模拟命中情况。
 *
 * 固定顺序：claimPathState() → readClaimFile() → scanDispatchRecovery()，
 * 所以目标路径上 lstatSync / statSync 的调用次数可预期（每次 claimPathState 各一次）。
 */
function assertMockedPathOutcome(config, task, file, ctx, label, expected) {
  const state = claimPathState(file);
  assert.equal(state, expected.pathState, `${label}：路径状态应为 ${expected.pathState}`);
  if (expected.pathState === CLAIM_PATH_STATE.UNKNOWN) {
    assert.notEqual(state, CLAIM_PATH_STATE.DANGLING_LINK, `${label}：不得冒充悬空链接`);
    assert.notEqual(state, CLAIM_PATH_STATE.ABSENT, `${label}：不得降级为文件不存在`);
  }

  const direct = readClaimFile(file);
  assert.equal(direct.status, expected.readStatus, `${label}：读取状态应为 ${expected.readStatus}`);
  assert.equal(direct.error, expected.readError, `${label}：错误原因应为 ${expected.readError}`);

  const report = scanDispatchRecovery(config);
  const item = stateOf(report, task.id);
  assert.equal(item.claimStatus, expected.readStatus, `${label}：扫描结论应与读取层一致`);
  assert.equal(item.state, expected.itemState, `${label}：恢复状态应为 ${expected.itemState}`);
  if (expected.itemState === 'unverifiable') {
    assert.equal(item.leaseReason, 'read_failed', `${label}：租约原因应为 read_failed`);
    assert.equal(report.counts.unclaimed, 0, `${label}：不得计入未领取`);
    assert.equal(report.counts.unverifiable, 1, `${label}：应计入不可验证`);
    assert.deepEqual(
      report.needsAttention.map((x) => x.id),
      [task.id],
      `${label}：应进入人工关注列表`,
    );
  } else {
    assert.equal(report.counts.unverifiable, 0, `${label}：不应计入不可验证`);
  }

  // 模拟命中证据：目标路径确实走了被替换的 lstatSync / statSync，异常来自被替换的 statSync
  assert.equal(ctx.calls.lstat, expected.lstat, `${label}：目标路径 lstatSync 调用次数不符`);
  assert.equal(ctx.calls.stat, expected.stat, `${label}：目标路径 statSync 调用次数不符`);
  assert.equal(ctx.calls.statThrew, expected.statThrew, `${label}：异常注入次数不符`);

  return { state, direct, report, item };
}

test('R23-A：有效符号链接目标存在，statSync 成功返回 PRESENT 且读取行为不变', (t) => {
  const config = mkConfig();
  try {
    const task = claimedTask(config, '链接正常');
    const link = makeValidLink(config, task.id, t);
    if (!link) return;

    assert.equal(fs.lstatSync(link.file).isSymbolicLink(), true, '测试前提：claim 路径是符号链接');
    assert.equal(fs.readlinkSync(link.file), link.target);

    assert.equal(claimPathState(link.file), CLAIM_PATH_STATE.PRESENT);
    const direct = readClaimFile(link.file);
    assert.equal(direct.status, 'valid', '经链接读到的是同一份合法 claim');
    assert.equal(direct.claim.claimedBy, 'trae');

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.claimStatus, 'valid');
    assert.equal(item.state, 'running');
    assert.equal(item.claimedBy, 'trae');
    assert.equal(report.counts.unverifiable, 0);
    assert.equal(report.counts.unclaimed, 0);
  } finally {
    cleanup(config);
  }
});

test('R23-B：悬空符号链接凭真实 ENOENT 判 DANGLING_LINK，最终 read_failed / unverifiable', (t) => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '链接断了', body: 'x', provider: 'manual' });
    const file = makeDanglingLink(config, task.id, t);
    if (!file) return;

    assert.equal(fs.lstatSync(file).isSymbolicLink(), true, '测试前提：claim 路径是符号链接');
    assert.equal(claimPathState(file), CLAIM_PATH_STATE.DANGLING_LINK);

    const direct = readClaimFile(file);
    assert.equal(direct.status, 'read_failed');
    assert.equal(direct.error, 'dangling_symlink');

    const report = scanDispatchRecovery(config);
    const item = stateOf(report, task.id);
    assert.equal(item.claimStatus, 'read_failed');
    assert.equal(item.state, 'unverifiable');
    assert.equal(report.counts.unclaimed, 0);
    assert.equal(report.counts.unverifiable, 1);
  } finally {
    cleanup(config);
  }
});

test('R23-C：statSync 抛 EACCES 归 UNKNOWN，走 read_failed 进 unverifiable', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '权限不足', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);
    // R24：不再创建真实符号链接，改为定向模拟「路径是链接 + 目标 stat 抛 EACCES」
    withMockSymlinkPath(file, Object.assign(new Error('Permission denied'), { code: 'EACCES' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R23-C/EACCES', {
        pathState: CLAIM_PATH_STATE.UNKNOWN,
        readStatus: 'read_failed',
        readError: 'unknown',
        itemState: 'unverifiable',
        lstat: 3,
        stat: 3,
        statThrew: 3,
      });
    });
  } finally {
    cleanup(config);
  }
});

test('R23-D：statSync 抛 EPERM 归 UNKNOWN，走 read_failed 进 unverifiable', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '操作不允许', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, Object.assign(new Error('Operation not permitted'), { code: 'EPERM' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R23-D/EPERM', {
        pathState: CLAIM_PATH_STATE.UNKNOWN,
        readStatus: 'read_failed',
        readError: 'unknown',
        itemState: 'unverifiable',
        lstat: 3,
        stat: 3,
        statThrew: 3,
      });
    });
  } finally {
    cleanup(config);
  }
});

test('R23-E：statSync 抛 EIO 归 UNKNOWN，不得误判为悬空链接', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: 'I/O 异常', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, Object.assign(new Error('I/O error'), { code: 'EIO' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R23-E/EIO', {
        pathState: CLAIM_PATH_STATE.UNKNOWN,
        readStatus: 'read_failed',
        readError: 'unknown',
        itemState: 'unverifiable',
        lstat: 3,
        stat: 3,
        statThrew: 3,
      });
    });
  } finally {
    cleanup(config);
  }
});

test('R23-F：statSync 抛 ELOOP 归 UNKNOWN，走 read_failed 进 unverifiable', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '链接循环', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, Object.assign(new Error('Too many symbolic links'), { code: 'ELOOP' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R23-F/ELOOP', {
        pathState: CLAIM_PATH_STATE.UNKNOWN,
        readStatus: 'read_failed',
        readError: 'unknown',
        itemState: 'unverifiable',
        lstat: 3,
        stat: 3,
        statThrew: 3,
      });
    });
  } finally {
    cleanup(config);
  }
});

test('R23-G：ENOTDIR / 无 code 异常 / 未知异常码一律归 UNKNOWN', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '路径结构异常', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    const cases = [
      ['ENOTDIR', Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' })],
      ['无 code', new Error('stat failed without code')],
      ['未知码', Object.assign(new Error('Some unexpected failure'), { code: 'EWHATEVER' })],
    ];

    for (const [label, error] of cases) {
      withMockSymlinkPath(file, error, (ctx) => {
        assertMockedPathOutcome(config, task, file, ctx, `R23-G/${label}`, {
          pathState: CLAIM_PATH_STATE.UNKNOWN,
          readStatus: 'read_failed',
          readError: 'unknown',
          itemState: 'unverifiable',
          lstat: 3,
          stat: 3,
          statThrew: 3,
        });
      });
    }
  } finally {
    cleanup(config);
  }
});

test('R23-H：R22 的五种路径状态判断未被破坏', (t) => {
  const config = mkConfig();
  try {
    // 1 路径存在（正常领取）
    const healthy = claimedTask(config, '正常领取');
    assert.equal(claimPathState(claimPath(config, healthy.id)), CLAIM_PATH_STATE.PRESENT);
    assert.equal(readClaimFile(claimPath(config, healthy.id)).status, 'valid');

    // 2 父目录正常但文件确实不存在
    const absent = dispatchTask(config, { title: '真没人领', body: 'x', provider: 'manual' });
    assert.equal(claimPathState(claimPath(config, absent.id)), CLAIM_PATH_STATE.ABSENT);
    assert.equal(readClaimFile(claimPath(config, absent.id)).status, 'missing');

    // 3 悬空符号链接
    const dangling = dispatchTask(config, { title: '链接断了', body: 'x', provider: 'manual' });
    const linkFile = makeDanglingLink(config, dangling.id, t);
    if (!linkFile) return;
    assert.equal(claimPathState(linkFile), CLAIM_PATH_STATE.DANGLING_LINK);

    // 4 父目录不存在
    const goneFile = path.join(config.dataDir, 'dispatch', 'gone', 'task_z.claim.json');
    assert.equal(claimPathState(goneFile), CLAIM_PATH_STATE.PARENT_MISSING);
    const goneRead = readClaimFile(goneFile);
    assert.equal(goneRead.status, 'read_failed');
    assert.equal(goneRead.error, 'parent_missing');

    // 5 同名目录导致读取失败
    const weird = dispatchTask(config, { title: '同名目录', body: 'x', provider: 'manual' });
    fs.mkdirSync(claimPath(config, weird.id));
    assert.equal(claimPathState(claimPath(config, weird.id)), CLAIM_PATH_STATE.PRESENT);
    assert.equal(readClaimFile(claimPath(config, weird.id)).status, 'read_failed');

    // 6 无法确认路径状态：UNKNOWN 不得降级为 ABSENT
    withStatError(linkFile, Object.assign(new Error('Too many symbolic links'), { code: 'ELOOP' }), (mock) => {
      assert.equal(claimPathState(linkFile), CLAIM_PATH_STATE.UNKNOWN);
      assert.notEqual(claimPathState(linkFile), CLAIM_PATH_STATE.ABSENT);
      assert.equal(readClaimFile(linkFile).status, 'read_failed');
      assert.ok(mock.calls.some((c) => path.resolve(c) === path.resolve(linkFile)));
    });

    const report = scanDispatchRecovery(config);
    assert.equal(stateOf(report, healthy.id).state, 'running');
    assert.equal(stateOf(report, absent.id).state, 'unclaimed');
    assert.equal(stateOf(report, dangling.id).state, 'unverifiable');
    assert.equal(stateOf(report, weird.id).state, 'unverifiable');
    assert.equal(report.counts.running, 1);
    assert.equal(report.counts.unclaimed, 1);
    assert.equal(report.counts.unverifiable, 2);
  } finally {
    cleanup(config);
  }
});

test('R23-I：诊断全程只读，链接/文件/任务状态都没被改动或修复', (t) => {
  const config = mkConfig();
  try {
    const dangling = dispatchTask(config, { title: '链接断了', body: 'x', provider: 'manual' });
    const linkFile = makeDanglingLink(config, dangling.id, t);
    if (!linkFile) return;

    const broken = dispatchTask(config, { title: 'JSON 坏了', body: 'x', provider: 'manual' });
    const brokenFile = writeBrokenClaim(config, broken.id);
    const weird = dispatchTask(config, { title: '读不出来', body: 'x', provider: 'manual' });
    const dirFile = claimPath(config, weird.id);
    fs.mkdirSync(dirFile);

    const dispatchDir = path.join(config.dataDir, 'dispatch');
    const snapshot = () => ({
      // 任务清单与每个任务文件的字节数 + 修改时间：状态没被改动的直接证据
      taskFiles: fs
        .readdirSync(dispatchDir)
        .filter((n) => n.endsWith('.md'))
        .sort()
        .map((n) => {
          const st = fs.statSync(path.join(dispatchDir, n));
          return `${n}|${st.size}|${st.mtimeMs}`;
        }),
      allFiles: fs.readdirSync(dispatchDir).sort(),
      linkIsSymbolicLink: fs.lstatSync(linkFile).isSymbolicLink(),
      linkTarget: fs.readlinkSync(linkFile),
      linkExists: fs.existsSync(linkFile),
      brokenBytes: fs.readFileSync(brokenFile).toString('base64'),
      brokenMtime: fs.statSync(brokenFile).mtimeMs,
      dirIsDirectory: fs.statSync(dirFile).isDirectory(),
    });

    const before = snapshot();
    const first = scanDispatchRecovery(config);
    const second = scanDispatchRecovery(config);
    const after = snapshot();

    assert.equal(first.counts.unverifiable, 3);
    assert.equal(second.counts.unverifiable, 3);
    assert.deepEqual(after, before, '诊断不得修改、创建、删除或修复任何路径');
    assert.equal(after.linkIsSymbolicLink, true, '诊断不得把符号链接替换成普通文件');
    assert.equal(after.linkExists, false, '诊断不得把悬空链接修成可读文件');
    assert.equal(after.dirIsDirectory, true, '诊断不得删除同名目录');
  } finally {
    cleanup(config);
  }
});

test('R23-J：连续扫描结论一致，UNKNOWN 不会退化成 ABSENT', (t) => {
  const config = mkConfig();
  try {
    const unknownTask = dispatchTask(config, { title: '看不了', body: 'x', provider: 'manual' });
    const unknownFile = makeDanglingLink(config, unknownTask.id, t);
    if (!unknownFile) return;
    const dangling = dispatchTask(config, { title: '链接断了', body: 'x', provider: 'manual' });
    if (!makeDanglingLink(config, dangling.id, t)) return;
    const broken = dispatchTask(config, { title: 'JSON 坏了', body: 'x', provider: 'manual' });
    writeBrokenClaim(config, broken.id);

    const dispatchDir = path.join(config.dataDir, 'dispatch');
    const filesBefore = fs.readdirSync(dispatchDir).sort();

    withStatError(unknownFile, Object.assign(new Error('I/O error'), { code: 'EIO' }), (mock) => {
      const reports = [scanDispatchRecovery(config), scanDispatchRecovery(config), scanDispatchRecovery(config)];
      const pick = (report, id) => {
        const item = stateOf(report, id);
        return { state: item.state, claimStatus: item.claimStatus, leaseReason: item.leaseReason };
      };

      const expectedUnknown = { state: 'unverifiable', claimStatus: 'read_failed', leaseReason: 'read_failed' };
      for (const report of reports) {
        assert.deepEqual(pick(report, unknownTask.id), expectedUnknown, 'UNKNOWN 连续扫描必须保持不可验证');
        assert.deepEqual(pick(report, dangling.id), expectedUnknown);
        assert.equal(pick(report, broken.id).claimStatus, 'invalid_json');
        assert.equal(report.counts.unclaimed, 0, 'UNKNOWN 不得因为重复扫描变成未领取');
        assert.equal(report.counts.unverifiable, 3);
      }
      assert.ok(mock.calls.length >= 3, '每次扫描都应走到被替换的 fs.statSync');
    });

    assert.deepEqual(fs.readdirSync(dispatchDir).sort(), filesBefore, '重复扫描不得产生额外文件');
  } finally {
    cleanup(config);
  }
});
/* ---------- R24 专项：不依赖真实符号链接权限的异常分类覆盖（升级11） ---------- */

/** 真实悬空链接，创建不了时只记录诊断，不整体跳过（用于回归用例里「真实链接」子项） */
function tryMakeDanglingLink(config, id, t) {
  const file = claimPath(config, id);
  try {
    fs.symlinkSync(path.join(config.dataDir, 'dispatch', 'no-such-target.json'), file, 'file');
    return file;
  } catch (err) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(err.code)) {
      t.diagnostic(`真实符号链接不可用（${err.code}），该子项仅由模拟覆盖，不计为 PASS`);
      return null;
    }
    throw err;
  }
}

test('R24-A：模拟符号链接且 statSync 成功 → PRESENT，读取路径行为不变', () => {
  const config = mkConfig();
  try {
    const task = claimedTask(config, '模拟链接正常');
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, null, (ctx) => {
      const { direct, item, report } = assertMockedPathOutcome(config, task, file, ctx, 'R24-A', {
        pathState: CLAIM_PATH_STATE.PRESENT,
        readStatus: 'valid',
        readError: null,
        itemState: 'running',
        lstat: 1,
        stat: 1,
        statThrew: 0,
      });
      assert.equal(direct.claim.claimedBy, 'trae', 'R24-A：经模拟链接读到的仍是同一份合法 claim');
      assert.equal(item.claimedBy, 'trae');
      assert.equal(report.counts.running, 1);
    });
  } finally {
    cleanup(config);
  }
});

test('R24-B：模拟 ENOENT → DANGLING_LINK → read_failed → unverifiable', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '模拟悬空', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, Object.assign(new Error('no such file or directory'), { code: 'ENOENT' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R24-B', {
        pathState: CLAIM_PATH_STATE.DANGLING_LINK,
        readStatus: 'read_failed',
        readError: 'dangling_symlink',
        itemState: 'unverifiable',
        lstat: 3,
        stat: 3,
        statThrew: 3,
      });
    });
  } finally {
    cleanup(config);
  }
});

const UNKNOWN_EXPECTED = Object.freeze({
  pathState: CLAIM_PATH_STATE.UNKNOWN,
  readStatus: 'read_failed',
  readError: 'unknown',
  itemState: 'unverifiable',
  lstat: 3,
  stat: 3,
  statThrew: 3,
});

test('R24-C：模拟 EACCES → UNKNOWN → read_failed → unverifiable', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '模拟权限不足', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, Object.assign(new Error('Permission denied'), { code: 'EACCES' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R24-C/EACCES', UNKNOWN_EXPECTED);
    });
  } finally {
    cleanup(config);
  }
});

test('R24-D：模拟 EPERM → UNKNOWN → read_failed → unverifiable', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '模拟操作不允许', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, Object.assign(new Error('Operation not permitted'), { code: 'EPERM' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R24-D/EPERM', UNKNOWN_EXPECTED);
    });
  } finally {
    cleanup(config);
  }
});

test('R24-E：模拟 EIO → UNKNOWN → read_failed → unverifiable', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '模拟 I/O 异常', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, Object.assign(new Error('I/O error'), { code: 'EIO' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R24-E/EIO', UNKNOWN_EXPECTED);
    });
  } finally {
    cleanup(config);
  }
});

test('R24-F：模拟 ELOOP → UNKNOWN → read_failed → unverifiable', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '模拟链接循环', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, Object.assign(new Error('Too many symbolic links'), { code: 'ELOOP' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R24-F/ELOOP', UNKNOWN_EXPECTED);
    });
  } finally {
    cleanup(config);
  }
});

test('R24-G：模拟 ENOTDIR → UNKNOWN → read_failed → unverifiable', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '模拟路径结构异常', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    withMockSymlinkPath(file, Object.assign(new Error('Not a directory'), { code: 'ENOTDIR' }), (ctx) => {
      assertMockedPathOutcome(config, task, file, ctx, 'R24-G/ENOTDIR', UNKNOWN_EXPECTED);
    });
  } finally {
    cleanup(config);
  }
});

test('R24-H：无 code / 未知错误码 / 非标准异常对象一律 UNKNOWN', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '模拟未知异常', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);

    const cases = [
      ['无 code 的 Error', new Error('stat failed without code')],
      ['未知错误码', Object.assign(new Error('Some unexpected failure'), { code: 'EWHATEVER' })],
      ['非标准异常对象', { name: 'WeirdThrow', message: '不是 Error 实例，也没有 code' }],
    ];

    for (const [label, error] of cases) {
      withMockSymlinkPath(file, error, (ctx) => {
        assertMockedPathOutcome(config, task, file, ctx, `R24-H/${label}`, UNKNOWN_EXPECTED);
      });
    }
  } finally {
    cleanup(config);
  }
});

test('R24-I：异常模拟沿 scanDispatchRecovery → readClaimFile → claimPathState 真实链路生效', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '链路验证', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);
    const error = Object.assign(new Error('Permission denied'), { code: 'EACCES' });

    withMockSymlinkPath(file, error, (ctx) => {
      // 生产代码用的是同一个 fs 对象：被替换的正是 claimPathState 内调用的那两个方法
      assert.equal(fs.lstatSync, ctx.patchedLstat, 'R24-I：lstatSync 未被替换，模拟无效');
      assert.equal(fs.statSync, ctx.patchedStat, 'R24-I：statSync 未被替换，模拟无效');
      assert.deepEqual([ctx.calls.lstat, ctx.calls.stat], [0, 0], 'R24-I：模拟开始前不应有调用');

      // 第一层：只调用诊断函数
      assert.equal(claimPathState(file), CLAIM_PATH_STATE.UNKNOWN);
      assert.deepEqual([ctx.calls.lstat, ctx.calls.stat, ctx.calls.statThrew], [1, 1, 1], 'R24-I：claimPathState 应各调用一次');

      // 第二层：readClaimFile 的 ENOENT 二次路径验证
      const direct = readClaimFile(file);
      assert.equal(direct.status, 'read_failed');
      assert.equal(direct.error, 'unknown');
      assert.deepEqual([ctx.calls.lstat, ctx.calls.stat, ctx.calls.statThrew], [2, 2, 2], 'R24-I：readClaimFile 应再各调用一次');

      // 第三层：恢复扫描
      const report = scanDispatchRecovery(config);
      const item = stateOf(report, task.id);
      assert.equal(item.state, 'unverifiable');
      assert.equal(item.claimStatus, 'read_failed');
      assert.deepEqual([ctx.calls.lstat, ctx.calls.stat, ctx.calls.statThrew], [3, 3, 3], 'R24-I：扫描应再各调用一次');

      // 其他路径不受影响：真实目录照样 stat 成功，目标路径仍走模拟
      assert.equal(fs.statSync(config.dataDir).isDirectory(), true, 'R24-I：非目标路径必须继续走真实实现');
      assert.equal(fs.lstatSync(file).isSymbolicLink(), true, 'R24-I：目标路径必须走模拟实现');
      assert.ok(ctx.calls.others >= 1, 'R24-I：应记录到走真实实现的非目标路径调用');
    });
  } finally {
    cleanup(config);
  }
});

test('R24-J：模拟结束完全恢复，不污染后续用例', () => {
  const config = mkConfig();
  try {
    assert.equal(fs.lstatSync, REAL_LSTAT_SYNC, 'R24-J：初始 lstatSync 应为真实实现');
    assert.equal(fs.statSync, REAL_STAT_SYNC, 'R24-J：初始 statSync 应为真实实现');

    const task = dispatchTask(config, { title: '恢复检查', body: 'x', provider: 'manual' });
    const file = claimPath(config, task.id);
    const error = Object.assign(new Error('I/O error'), { code: 'EIO' });

    for (let round = 1; round <= 2; round += 1) {
      withMockSymlinkPath(file, error, (ctx) => {
        assert.notEqual(fs.lstatSync, REAL_LSTAT_SYNC, `R24-J 第 ${round} 轮：lstatSync 应已被替换`);
        assert.notEqual(fs.statSync, REAL_STAT_SYNC, `R24-J 第 ${round} 轮：statSync 应已被替换`);
        assert.equal(claimPathState(file), CLAIM_PATH_STATE.UNKNOWN);
        assert.equal(ctx.calls.statThrew, 1);
      });
      // 每轮结束必须恢复，且判断回到真实文件系统语义
      assert.equal(fs.lstatSync, REAL_LSTAT_SYNC, `R24-J 第 ${round} 轮结束：lstatSync 未恢复`);
      assert.equal(fs.statSync, REAL_STAT_SYNC, `R24-J 第 ${round} 轮结束：statSync 未恢复`);
      assert.equal(claimPathState(file), CLAIM_PATH_STATE.ABSENT, `R24-J 第 ${round} 轮结束：真实判断应回到 ABSENT`);
      assert.equal(readClaimFile(file).status, 'missing');
    }

    // 断言抛错时也必须恢复
    assert.throws(
      () =>
        withMockSymlinkPath(file, error, () => {
          throw new Error('boom');
        }),
      /boom/,
    );
    assert.equal(fs.lstatSync, REAL_LSTAT_SYNC, 'R24-J 异常退出：lstatSync 未恢复');
    assert.equal(fs.statSync, REAL_STAT_SYNC, 'R24-J 异常退出：statSync 未恢复');

    // 后续普通文件读取与目录判断正常
    const healthy = claimedTask(config, '模拟后正常读取');
    assert.equal(readClaimFile(claimPath(config, healthy.id)).status, 'valid');
    assert.equal(fs.statSync(path.join(config.dataDir, 'dispatch')).isDirectory(), true);
  } finally {
    cleanup(config);
  }
});

test('R24-K：真实符号链接集成测试保留（正常链接 + 悬空链接）', (t) => {
  const config = mkConfig();
  try {
    const okTask = claimedTask(config, '真实正常链接');
    const good = makeValidLink(config, okTask.id, t);
    if (!good) return;
    assert.equal(fs.lstatSync(good.file).isSymbolicLink(), true, 'R24-K：测试前提，确实创建了符号链接');
    assert.equal(claimPathState(good.file), CLAIM_PATH_STATE.PRESENT);
    assert.equal(readClaimFile(good.file).status, 'valid');

    const badTask = dispatchTask(config, { title: '真实悬空链接', body: 'x', provider: 'manual' });
    const danglingFile = makeDanglingLink(config, badTask.id, t);
    if (!danglingFile) return;
    assert.equal(fs.lstatSync(danglingFile).isSymbolicLink(), true, 'R24-K：测试前提，确实创建了符号链接');
    assert.equal(claimPathState(danglingFile), CLAIM_PATH_STATE.DANGLING_LINK);
    assert.equal(readClaimFile(danglingFile).error, 'dangling_symlink');

    const report = scanDispatchRecovery(config);
    assert.equal(stateOf(report, okTask.id).state, 'running');
    assert.equal(stateOf(report, badTask.id).state, 'unverifiable');
  } finally {
    cleanup(config);
  }
});

test('R24-L：R22 六种路径判断语义未变（真实路径 + 模拟异常混合）', (t) => {
  const config = mkConfig();
  try {
    // 1 普通 claim 文件存在
    const healthy = claimedTask(config, '普通存在');
    assert.equal(claimPathState(claimPath(config, healthy.id)), CLAIM_PATH_STATE.PRESENT);

    // 2 文件不存在且父目录正常
    const absent = dispatchTask(config, { title: '不存在', body: 'x', provider: 'manual' });
    assert.equal(claimPathState(claimPath(config, absent.id)), CLAIM_PATH_STATE.ABSENT);
    assert.equal(readClaimFile(claimPath(config, absent.id)).status, 'missing');

    // 3 悬空链接：先用模拟 ENOENT 覆盖（不依赖权限），真实链接可用时再补一次
    const dangling = dispatchTask(config, { title: '悬空', body: 'x', provider: 'manual' });
    const danglingFile = claimPath(config, dangling.id);
    withMockSymlinkPath(danglingFile, Object.assign(new Error('no such file'), { code: 'ENOENT' }), () => {
      assert.equal(claimPathState(danglingFile), CLAIM_PATH_STATE.DANGLING_LINK);
      assert.equal(readClaimFile(danglingFile).error, 'dangling_symlink');
    });
    const realDangling = tryMakeDanglingLink(config, dangling.id, t);
    if (realDangling) {
      assert.equal(claimPathState(realDangling), CLAIM_PATH_STATE.DANGLING_LINK, 'R24-L：真实悬空链接仍判 DANGLING_LINK');
    }

    // 4 父目录不存在
    const goneFile = path.join(config.dataDir, 'dispatch', 'gone', 'task_l.claim.json');
    assert.equal(claimPathState(goneFile), CLAIM_PATH_STATE.PARENT_MISSING);
    assert.equal(readClaimFile(goneFile).error, 'parent_missing');

    // 5 同名目录读取失败
    const weird = dispatchTask(config, { title: '同名目录', body: 'x', provider: 'manual' });
    fs.mkdirSync(claimPath(config, weird.id));
    assert.equal(claimPathState(claimPath(config, weird.id)), CLAIM_PATH_STATE.PRESENT);
    assert.equal(readClaimFile(claimPath(config, weird.id)).status, 'read_failed');

    // 6 非 ENOENT 的 statSync 异常
    const unknownTask = dispatchTask(config, { title: '未知异常', body: 'x', provider: 'manual' });
    const unknownFile = claimPath(config, unknownTask.id);
    withMockSymlinkPath(unknownFile, Object.assign(new Error('io error'), { code: 'EIO' }), () => {
      const state = claimPathState(unknownFile);
      assert.equal(state, CLAIM_PATH_STATE.UNKNOWN);
      assert.notEqual(state, CLAIM_PATH_STATE.ABSENT, 'R24-L：UNKNOWN 不得降级为 ABSENT');
      assert.notEqual(state, CLAIM_PATH_STATE.DANGLING_LINK, 'R24-L：EIO 不得冒充悬空链接');
    });
  } finally {
    cleanup(config);
  }
});
