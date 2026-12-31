// 审查队列防抖：同一文件的中间版本不重复烧预算，结论标明是否已被取代
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RULES_PATH } from '../../core/protocol.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkConfig() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-queue-'));
  return {
    workspace,
    dataDir: path.join(workspace, '.zonghen'),
    context: { enabled: false, radius: 40, maxChars: 2000 },
    heuristics: { enabled: false },
    static: { enabled: false },
    llm: { enabled: false },
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker'] },
    loop: { autoResolve: false },
    worktree: { enabled: false, dir: '.zonghen/wt' },
    verify: { commands: [], timeoutMs: 60000 },
    repos: { enabled: true, cacheTtlMs: 15000 },
    budget: { maxConcurrentLlm: 2, maxLlmRequestsPerHour: 120, maxLlmTokensPerHour: 200000 },
  };
}

const change = (over = {}) => ({
  file: 'src/app.js',
  language: 'javascript',
  diff: '+const a = 1;',
  content: 'const a = 1;',
  trigger: 'save',
  agent: 'trae',
  ...over,
});

test('高频保存：排队中的中间版本被最新版本取代，只留痕不审查', async () => {
  const config = mkConfig();
  const store = new Store(config.dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });

  const first = reviewer.enqueue(change({ id: 'c_first', content: 'const a = 1;' }));
  const middle = reviewer.enqueue(change({ id: 'c_middle', content: 'const a = 2;' }));
  const last = reviewer.enqueue(change({ id: 'c_last', content: 'const a = 3;' }));

  const [rFirst, rMiddle, rLast] = await Promise.all([first, middle, last]);

  // 中间版本：直接作废，不产生任何审查结论
  assert.equal(rMiddle.superseded, true);
  assert.equal(rMiddle.changeId, 'c_middle');
  assert.equal(rMiddle.supersededBy, 'c_last');
  assert.equal(rMiddle.skipped, 1);
  assert.equal(rMiddle.findings.length, 0);
  assert.match(rMiddle.notes.join(' '), /取代/);

  // 第一个版本已经开跑，不能打断，但结论必须标注已被取代
  assert.equal(rFirst.changeId, 'c_first');
  assert.equal(rFirst.supersededBy, 'c_last');
  assert.match(rFirst.notes.join(' '), /已被取代的版本/);

  // 最后一次保存才是有效结论
  assert.equal(rLast.changeId, 'c_last');
  assert.equal(rLast.superseded, undefined);
  assert.equal(rLast.supersededBy, undefined);
});

test('被取代的版本仍写入变更台账，可追溯', async () => {
  const config = mkConfig();
  const store = new Store(config.dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });

  const p1 = reviewer.enqueue(change({ id: 'c_a' }));
  const p2 = reviewer.enqueue(change({ id: 'c_b' }));
  const p3 = reviewer.enqueue(change({ id: 'c_c' }));
  await Promise.all([p1, p2, p3]);

  const dropped = store.getChange('c_b');
  assert.ok(dropped, '被取代的中间版本也要有变更记录');
  assert.equal(dropped.supersededBy, 'c_c');
  assert.ok(dropped.seq > 0, '被取代记录同样要占用单调序号，避免排序错乱');
});

test('不同文件的审查互不取代，各跑各的', async () => {
  const config = mkConfig();
  const store = new Store(config.dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });

  const a = reviewer.enqueue(change({ id: 'c_x', file: 'src/a.js' }));
  const b = reviewer.enqueue(change({ id: 'c_y', file: 'src/b.js' }));
  const [ra, rb] = await Promise.all([a, b]);

  assert.equal(ra.superseded, undefined);
  assert.equal(rb.superseded, undefined);
  assert.equal(ra.changeId, 'c_x');
  assert.equal(rb.changeId, 'c_y');
});

test('队列排空后快照归零，不会残留「一直在审」的假象', async () => {
  const config = mkConfig();
  const store = new Store(config.dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });

  await Promise.all([reviewer.enqueue(change({ id: 'c_1' })), reviewer.enqueue(change({ id: 'c_2' }))]);
  const snap = reviewer.queueSnapshot();
  assert.deepEqual(snap.keys, []);
  assert.equal(snap.running, 0);
  assert.equal(snap.pending, 0);
  // 任务级并发闸门同样要归零，否则「有没有槽位泄漏」无法从接口上看出来
  assert.equal(snap.tasks.active, 0);
  assert.equal(snap.tasks.queued, 0);
});

test('队列达到上限时显式降级：标注队列已满，不伪装成审查成功', async () => {
  const config = mkConfig();
  config.budget = { ...config.budget, maxQueueLength: 1 };
  const store = new Store(config.dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });

  // 第一个文件占住唯一槽位（正在跑），第二个文件到达时必须被拒
  const first = reviewer.enqueue(change({ id: 'c_busy', file: 'src/busy.js' }));
  const overflow = await reviewer.enqueue(change({ id: 'c_overflow', file: 'src/other.js' }));
  await first;

  assert.equal(overflow.queueFull, true);
  assert.equal(overflow.degraded, true);
  assert.equal(overflow.skipped, 1);
  assert.match(overflow.degradedReason, /队列已满/);
  assert.equal(store.getChange('c_overflow')?.id, 'c_overflow', '被降级的请求也要留痕');
});