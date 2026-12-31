/**
 * R12 回归测试：文件级锁 Map 必须能安全清理。
 *
 * 旧实现只做 `fileLocks.set(key, run.then(...))`，从不删除：
 * 长期运行时，每个被审查过的文件路径都会永久留在 Map 里（内存不回收）。
 *
 * 但清理不能破坏串行语义，所以这里逐条覆盖升级3 第七节的强制要求：
 *  - 同一文件仍然串行（100 次并发只能有一个在跑）；
 *  - 不同文件可以并行（100 个不同 key 必须真的并发起来，不是被一把大锁串起来）；
 *  - 前一个任务失败不阻塞后续任务；
 *  - 后续任务已排队时不得删锁（否则队列会被拆散）；
 *  - 不得删除新建立的锁记录；
 *  - 全部完成后 Map 必须为空。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_RULES_PATH } from '../../core/protocol.js';
import { createReviewer, fileLockStats, withFileLock } from '../src/reviewer.js';
import { Store } from '../src/store.js';

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function resetLocks() {
  // 每个用例开始前确认没有残留；残留说明上一个用例的清理本身有问题
  const stats = fileLockStats();
  assert.equal(stats.size, 0, `用例开始前锁表必须为空，实际残留：${stats.keys.join(', ')}`);
}

test('R12 同文件并发 100 次：严格串行，最大并发度为 1，结束后锁表清空', async () => {
  resetLocks();
  let active = 0;
  let maxActive = 0;
  const order = [];

  const tasks = [];
  for (let i = 0; i < 100; i += 1) {
    tasks.push(
      withFileLock('src/same.js', async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(i);
        await tick(1);
        active -= 1;
        return i;
      }),
    );
  }
  const results = await Promise.all(tasks);
  assert.equal(maxActive, 1, '同一文件的回合必须严格串行，不得出现并行执行');
  assert.equal(results.length, 100);
  assert.deepEqual([...order].sort((a, b) => a - b), results, '每个任务都必须恰好执行一次');
  const stats = fileLockStats();
  assert.equal(stats.size, 0, `全部完成后锁记录必须被清理，实际残留：${stats.keys.join(', ')}`);
});

test('R12 不同文件并发 100 次：必须真的并行，且结束后锁表清空', async () => {
  resetLocks();
  let active = 0;
  let maxActive = 0;

  const tasks = [];
  for (let i = 0; i < 100; i += 1) {
    tasks.push(
      withFileLock(`src/f-${i}.js`, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await tick(5);
        active -= 1;
        return i;
      }),
    );
  }
  await Promise.all(tasks);
  assert.ok(maxActive > 1, `不同文件必须可以并行，实测最大并发度 ${maxActive}`);
  const stats = fileLockStats();
  assert.equal(stats.size, 0, `不同文件的锁同样必须被清理，实际残留：${stats.keys.join(', ')}`);
});

test('R12 中间任务抛异常：异常只影响自己，后续任务照常执行，锁表清空', async () => {
  resetLocks();
  const executed = [];
  const first = withFileLock('src/boom.js', async () => {
    executed.push('first');
    return 'first';
  });
  const second = withFileLock('src/boom.js', async () => {
    executed.push('second');
    throw new Error('中间任务失败');
  });
  const third = withFileLock('src/boom.js', async () => {
    executed.push('third');
    return 'third';
  });

  assert.equal(await first, 'first');
  await assert.rejects(second, /中间任务失败/);
  assert.equal(await third, 'third', '前一个任务失败不得阻塞后续任务');
  assert.deepEqual(executed, ['first', 'second', 'third'], '串行顺序必须保持');
  assert.equal(fileLockStats().size, 0);
});

test('R12 后续任务已排队时不得删锁，清空只发生在最后一个任务之后', async () => {
  resetLocks();
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let releaseSecond;
  const secondGate = new Promise((resolve) => {
    releaseSecond = resolve;
  });

  const first = withFileLock('src/queue.js', async () => {
    await firstGate;
    return 'A';
  });
  const second = withFileLock('src/queue.js', async () => {
    await secondGate;
    return 'B';
  });

  // B 已经排在 A 后面：A 结束的瞬间不能把 B 的锁记录删掉
  await tick(2);
  assert.equal(fileLockStats().size, 1, '排队期间必须存在锁记录');
  releaseFirst();
  assert.equal(await first, 'A');
  assert.equal(fileLockStats().size, 1, '后续任务仍排队时不得删除锁记录，否则串行队列会被拆散');
  releaseSecond();
  assert.equal(await second, 'B');
  await tick(2);
  assert.equal(fileLockStats().size, 0, '最后一个任务结束后必须清理');
});

test('R12 多次快速排队：执行期间锁表不膨胀，全部结束后归零', async () => {
  resetLocks();
  let peak = 0;
  const tasks = [];
  for (let i = 0; i < 60; i += 1) {
    tasks.push(
      withFileLock('src/burst.js', async () => {
        peak = Math.max(peak, fileLockStats().size);
        await tick(0);
        return i;
      }),
    );
  }
  await Promise.all(tasks);
  assert.equal(peak, 1, '同一文件的排队只应占用一条锁记录，不得随次数增长');
  assert.equal(fileLockStats().size, 0);
});

test('R12 不删新建的锁记录：前一轮清理不得把后一轮刚建立的记录抹掉', async () => {
  resetLocks();
  const first = withFileLock('src/epoch.js', async () => 'first');
  assert.equal(await first, 'first');
  // 上一轮已清理 → 新建立的记录必须独立存在并被管理
  const second = withFileLock('src/epoch.js', async () => 'second');
  assert.equal(fileLockStats().size, 1, '新一轮执行期间必须看到它自己的锁记录');
  assert.equal(await second, 'second');
  assert.equal(fileLockStats().size, 0);
});

test('R12 锁清理不影响后续审查：同一文件连续两轮审查都正常完成', async () => {
  resetLocks();
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r12-review-'));
  const dataDir = path.join(ws, '.zonghen');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'const a = 1;\n', 'utf8');
  const config = {
    workspace: ws,
    dataDir,
    host: '127.0.0.1',
    port: 0,
    token: '',
    heuristics: { enabled: true },
    static: { enabled: false, commands: [], timeoutMs: 15000 },
    llm: { enabled: false, apiKey: '', model: '', baseUrl: 'http://127.0.0.1:1/v1', timeoutMs: 3000 },
    assistant: { enabled: true },
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker', 'major'] },
    budget: { maxLlmCallsPerHour: 60, maxLlmTokensPerHour: 200000, maxConcurrentTasks: 8 },
    loop: { autoResolve: true },
    context: { enabled: false, radius: 1, maxChars: 6000 },
    review: {},
  };
  const store = new Store(dataDir);
  try {
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    const first = await reviewer.reviewChange({ file: 'src/a.js', content: 'const a = 1;\n' });
    assert.ok(first.changeId);
    assert.equal(fileLockStats().size, 0, '一轮审查结束后文件锁必须被清理');

    // 同一文件立刻再来一轮：不得因为上一轮清了锁而丢串行语义或报错
    const second = await reviewer.reviewChange({ file: 'src/a.js', content: 'const a = 2;\n' });
    assert.ok(second.changeId);
    assert.notEqual(second.changeId, first.changeId, '两轮审查必须各自独立落盘');
    assert.equal(fileLockStats().size, 0);
  } finally {
    store.close?.();
    try {
      fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* 临时目录清理失败不影响断言 */
    }
  }
});
