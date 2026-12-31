/**
 * R28：健康统计必须基于完整任务集合，不能受通用列表分页上限影响。
 *
 * 历史实现 `listTasks(config, { limit: 5000 })` 看起来要了 5000 条，但 `listTasks()`
 * 内部是 `Math.min(Number(options.limit) || 100, 500)`，真实上限 500。任务超过 500 条后，
 * 健康视图的 active / expired / unverifiable 会静默少报，而且外部完全看不出来。
 *
 * 修复方式是让健康视图直接遍历回放出的完整任务表，同时保留 listTasks 的分页上限不动。
 * 本文件用 100 / 500 / 501 / 1000 / 5000 / 10000 个任务逐级验证：第 501 条与最后一条
 * 都必须参与统计，而普通列表接口仍然只返回 500 条。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listTasks } from '../src/tasks.js';
import { createServer } from '../src/server.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function pastLease() {
  return new Date(Date.now() - 60_000).toISOString();
}

function futureLease() {
  return new Date(Date.now() + 3_600_000).toISOString();
}

const INVALID_CALENDAR_LEASE = '2027-02-30T00:00:00.000Z';

/** 无主键任务：抹掉 taskId 后仍处于 active，用于验证 unidentified 也走完整集合 */
const ANONYMOUS_INDEX = 25;
/** 不可验证租约：验证 unverifiable 也走完整集合 */
const UNVERIFIABLE_INDEX = 50;

function mkHealthEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r28-health-'));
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

function cleanup(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 清理失败不影响断言 */
  }
}

function taskIdOf(index) {
  return `task-r28-${String(index).padStart(5, '0')}`;
}

/**
 * 直接批量写事件而不是逐个调用 createTask：后者每建一条都会整份回放，建一万条会是 O(n²)。
 * 事件内容与 createTask/transitionTask/patchTask 产生的完全同构（created → queued → claimed → patch 租约）。
 * 另外按 index 埋两个特殊任务：无主键 与 非法日历租约。
 */
function appendTaskBatch(config, fromIndex, toIndex) {
  const file = path.join(config.dataDir, 'task-events.jsonl');
  const now = Date.now();
  const lines = [];
  for (let i = fromIndex; i <= toIndex; i += 1) {
    const taskId = taskIdOf(i);
    // 时间戳单调递增，保证 updatedAt 排序稳定可预期
    const at = new Date(now + i).toISOString();
    let lease = futureLease();
    if (i === toIndex) lease = pastLease(); // 本阶段最后一条：过期，必须被统计到
    if (i === 501) lease = pastLease(); // 分页边界右侧第一条：过期，必须被统计到
    if (i === UNVERIFIABLE_INDEX) lease = INVALID_CALENDAR_LEASE;
    lines.push(JSON.stringify({ type: 'created', taskId, title: `R28 任务 ${i}`, at }));
    lines.push(JSON.stringify({ type: 'status', taskId, status: 'queued', at }));
    lines.push(JSON.stringify({ type: 'status', taskId, status: 'claimed', at }));
    lines.push(JSON.stringify({ type: 'patch', taskId, patch: { leaseExpiresAt: lease }, at }));
    if (i === ANONYMOUS_INDEX) {
      // 仿真历史脏行：主键被抹掉，但任务仍然是 active
      lines.push(JSON.stringify({ type: 'patch', taskId, patch: { taskId: null }, at }));
    }
  }
  fs.appendFileSync(file, `${lines.join('\n')}\n`, 'utf8');
}

test('R28-A：健康统计覆盖完整任务集合，第 501 条与最后一条都不丢', async () => {
  const env = mkHealthEnv();
  const timings = [];
  try {
    await new Promise((resolve) => env.server.listen(0, '127.0.0.1', resolve));
    const { port } = env.server.address();
    const healthTasks = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      return body.review.tasks;
    };

    const stages = [100, 500, 501, 1000, 5000, 10000];
    let seeded = 0;
    let expectedExpired = 0;
    for (const total of stages) {
      appendTaskBatch(env.config, seeded + 1, total);
      seeded = total;
      // 每个阶段新增的最后一条都是过期任务；total=501 时它正好就是「第 501 条」，
      // 所以这里每阶段只加一，不能重复加。
      expectedExpired += 1;

      const startedAt = Date.now();
      const tasks = await healthTasks();
      timings.push({ total, ms: Date.now() - startedAt });

      assert.equal(tasks.totalTasks, total, `任务总数 ${total} 时健康统计必须看到全部任务`);
      assert.equal(tasks.active, total, `任务总数 ${total} 时所有任务都应算作 active`);
      assert.equal(
        tasks.expired,
        expectedExpired,
        `任务总数 ${total} 时过期数必须完整（旧实现被 500 条上限截断）`,
      );
      assert.equal(tasks.unverifiable, 1, '不可验证租约必须始终被统计到');
      assert.equal(tasks.unidentified, 1, '无主键任务必须始终被统计到');
      assert.equal(
        tasks.active,
        tasks.expired + tasks.unverifiable + (total - expectedExpired - 1),
        'active 必须能被租约维度解释完',
      );

      // 通用列表接口仍然是分页的：健康统计不得靠改大它的上限来达标
      const listed = listTasks(env.config, { limit: 10000 });
      assert.equal(
        listed.length,
        Math.min(total, 500),
        'listTasks 的分页上限必须保持 500（请求 10000 条也只能拿到 500）',
      );
      assert.equal(tasks.totalTasks > listed.length, total > 500, '健康统计不受列表分页限制');
    }

    // 第 501 条与最后一条都要能在 ID 列表里被认出来（此时过期条目少于 20 条，不会被截断）
    const finalTasks = await healthTasks();
    assert.equal(finalTasks.expiredIds.includes(taskIdOf(501)), true, '第 501 条必须参与统计');
    assert.equal(finalTasks.expiredIds.includes(taskIdOf(10000)), true, '最后一条必须参与统计');

    // 性能护栏：一万条任务的健康视图仍在同一量级内，不允许因为全量遍历退化成分钟级
    const slowest = timings.reduce((max, t) => (t.ms > max.ms ? t : max), timings[0]);
    assert.equal(slowest.ms < 30000, true, `一万条任务健康视图耗时 ${slowest.ms}ms，超出可接受范围`);

    await new Promise((resolve) => env.server.close(resolve));
  } finally {
    cleanup(env.root);
  }
});
