/**
 * R26：健康视图里「任务身份可识别性」与「租约状态可验证性」必须相互独立统计。
 *
 * 历史实现把两个维度绑在一条 if 上：
 *
 *   if (!taskId) { unidentified += 1; continue; }
 *   if (state === EXPIRED) ...
 *
 * 后果是一条没有主键的活跃任务，即使租约已经过期或根本不可验证，异常也会被 continue
 * 吃掉——健康视图只剩「主键缺失」，租约风险彻底隐身。本文件锁定修复后的口径：
 * 身份维度与租约维度分开计数，同一条任务允许同时落入两个维度，ID 列表仍然只收主键。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTask, patchTask, transitionTask } from '../src/tasks.js';
import { createServer } from '../src/server.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

/** 已过期一小时 */
function pastLease() {
  return new Date(Date.now() - 60_000).toISOString();
}

/** 还有一小时到期 */
function futureLease() {
  return new Date(Date.now() + 3_600_000).toISOString();
}

/** 日历语义不成立（2 月没有 30 号），leaseStateOf 必须判为 unverifiable 而不是 expired */
const INVALID_CALENDAR_LEASE = '2027-02-30T00:00:00.000Z';

function mkHealthEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r26-health-'));
  const workspace = path.join(root, 'ws');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const config = {
    workspace,
    dataDir,
    token: 'test-token',
    llm: {
      enabled: false,
      apiKey: '',
      model: '',
      baseUrl: '',
      maxDiffChars: 40000,
      timeoutMs: 5000,
    },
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

function cleanup(env) {
  try {
    fs.rmSync(env.root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 清理失败不影响断言 */
  }
}

/** 造一条处于 claimed（active）状态、带指定租约的任务 */
function seedActiveTask(config, leaseExpiresAt) {
  const task = createTask(config, { title: 'R26 健康统计任务', taskType: 'manual' });
  const id = task.taskId || task.id;
  transitionTask(config, id, 'queued');
  transitionTask(config, id, 'claimed');
  patchTask(config, id, { leaseExpiresAt });
  return id;
}

/** 仿真历史台账脏行：patch 把 taskId 抹掉后，该行仍然 active，但没有任何可用主键 */
function dropTaskId(config, taskId) {
  fs.appendFileSync(
    path.join(config.dataDir, 'task-events.jsonl'),
    `${JSON.stringify({ type: 'patch', taskId, patch: { taskId: null }, at: new Date().toISOString() })}\n`,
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
    assert.equal(body.ok, true, '健康接口必须 ok=true');
    return await fn(body.review.tasks);
  } finally {
    await new Promise((resolve) => env.server.close(resolve));
  }
}

test('R26-A：六种身份/租约组合各自独立计入，无主键不吞掉租约异常', async () => {
  const env = mkHealthEnv();
  try {
    // 有主键：正常 / 过期 / 不可验证
    const healthyId = seedActiveTask(env.config, futureLease());
    const expiredId = seedActiveTask(env.config, pastLease());
    const invalidId = seedActiveTask(env.config, INVALID_CALENDAR_LEASE);
    // 无主键：正常 / 过期 / 不可验证
    const anonymousHealthy = seedActiveTask(env.config, futureLease());
    const anonymousExpired = seedActiveTask(env.config, pastLease());
    const anonymousInvalid = seedActiveTask(env.config, INVALID_CALENDAR_LEASE);
    dropTaskId(env.config, anonymousHealthy);
    dropTaskId(env.config, anonymousExpired);
    dropTaskId(env.config, anonymousInvalid);

    await withHealth(env, (tasks) => {
      assert.equal(tasks.active, 6, '六条任务都处于 active 状态');
      assert.equal(tasks.totalTasks, 6, '健康统计必须基于完整任务集合');

      // 身份维度：三条无主键任务
      assert.equal(tasks.unidentified, 3, '无主键任务必须逐条计数，不能只算一条');

      // 租约维度：过期 2 条（有主键 1 + 无主键 1），无主键那条不能被 continue 掉
      assert.equal(tasks.expired, 2, '无主键任务的过期租约必须计入');
      assert.deepEqual(tasks.expiredIds, [expiredId], 'ID 列表只收可识别主键');
      assert.ok(!tasks.expiredIds.includes(healthyId), '健康租约不得混进过期列表');

      // 租约维度：不可验证 2 条（有主键 1 + 无主键 1）
      assert.equal(tasks.unverifiable, 2, '无主键任务的不可验证租约必须计入');
      assert.deepEqual(tasks.unverifiableIds, [invalidId], 'ID 列表只收可识别主键');

      // 列表里不能出现 null，也不能因此把计数改小
      assert.ok(!JSON.stringify(tasks.expiredIds).includes('null'), 'ID 列表不得出现 null');
      assert.ok(!JSON.stringify(tasks.unverifiableIds).includes('null'), 'ID 列表不得出现 null');

      // 租约维度必须能把 active 解释完：6 = 过期 2 + 不可验证 2 + 健康租约 2
      assert.equal(
        tasks.active,
        tasks.expired + tasks.unverifiable + 2,
        'active 应等于 expired + unverifiable + 2 条健康租约',
      );
    });
  } finally {
    cleanup(env);
  }
});

test('R26-B：同一条无主键且过期的任务同时计入 unidentified 与 expired，不被去重', async () => {
  const env = mkHealthEnv();
  try {
    const id = seedActiveTask(env.config, pastLease());
    dropTaskId(env.config, id);

    await withHealth(env, (tasks) => {
      assert.equal(tasks.active, 1);
      assert.equal(tasks.unidentified, 1, '身份维度必须计入');
      assert.equal(tasks.expired, 1, '租约维度必须同样计入，不能因为主键缺失而跳过');
      assert.deepEqual(tasks.expiredIds, [], '没有主键就没有可列出的 ID');
      assert.equal(tasks.unverifiable, 0, '过期不得被算成不可验证');
    });
  } finally {
    cleanup(env);
  }
});

test('R26-C：租约健康且主键完整时不产生任何异常计数', async () => {
  const env = mkHealthEnv();
  try {
    const id = seedActiveTask(env.config, futureLease());

    await withHealth(env, (tasks) => {
      assert.equal(tasks.active, 1);
      assert.equal(tasks.unidentified, 0);
      assert.equal(tasks.expired, 0);
      assert.equal(tasks.unverifiable, 0);
      assert.deepEqual(tasks.expiredIds, []);
      assert.deepEqual(tasks.unverifiableIds, []);
      assert.equal(tasks.expiredIds.includes(id), false);
    });
  } finally {
    cleanup(env);
  }
});
