// 审查防抖时间窗（阶段六 8.1）：同文件连续保存时只有安静下来才真正开审，
// 窗口内的中间版本一律作废留痕，不各跑一遍审查、也不让中间结论盖住最终结论。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RULES_PATH } from '../../core/protocol.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkConfig(workspace, overrides = {}) {
  return {
    workspace,
    dataDir: path.join(workspace, '.zonghen'),
    context: { enabled: false, radius: 0, maxChars: 2000 },
    heuristics: { enabled: false },
    static: { enabled: false },
    llm: { enabled: false },
    assistant: { enabled: true },
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker'] },
    loop: { autoResolve: false },
    worktree: { enabled: false, dir: '.zonghen/wt' },
    verify: { commands: [], timeoutMs: 60000 },
    repos: { enabled: false, cacheTtlMs: 15000 },
    budget: {
      maxConcurrentLlm: 2,
      maxLlmRequestsPerHour: 120,
      maxLlmTokensPerHour: 200000,
      maxQueueLength: 50,
    },
    ...overrides,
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

function mkReviewer(overrides = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-debounce-'));
  const config = mkConfig(workspace, overrides);
  const store = new Store(config.dataDir);
  const events = [];
  const reviewer = createReviewer({ config, store, onEvent: (e) => events.push(e) });
  return { config, store, reviewer, events };
}

test('防抖窗口内的高频保存：中间版本全部作废，只审最后一次', async () => {
  const { reviewer } = mkReviewer({ review: { debounceMs: 120, maxRepairRounds: 3 } });

  const startedAt = Date.now();
  const p1 = reviewer.enqueue(change({ id: 'c_d1', content: 'const a = 1;' }));
  const p2 = reviewer.enqueue(change({ id: 'c_d2', content: 'const a = 2;' }));
  const p3 = reviewer.enqueue(change({ id: 'c_d3', content: 'const a = 3;' }));

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  const elapsed = Date.now() - startedAt;

  // 计时窗口没走完，前两个版本一律作废且留痕（作废时如实记下是哪一个版本取代了它）
  assert.equal(r1.superseded, true, '第一个版本应被最新版本取代');
  assert.equal(r1.supersededBy, 'c_d2');
  assert.equal(r2.superseded, true, '第二个版本应被最新版本取代');
  assert.equal(r2.supersededBy, 'c_d3');
  assert.equal(r2.skipped, 1);

  // 最后一版拿到的是真实审查结论，不是降级跳过
  assert.equal(r3.changeId, 'c_d3');
  assert.equal(r3.superseded, undefined);
  assert.ok(Array.isArray(r3.findings));

  // 真的等过防抖窗口才开审
  assert.ok(elapsed >= 100, `应至少等待防抖窗口再开审，实际 ${elapsed}ms`);
});

test('debounceMs=0：退化为立即执行，只保留中间版本合并逻辑', async () => {
  const { reviewer } = mkReviewer({ review: { debounceMs: 0, maxRepairRounds: 3 } });

  const startedAt = Date.now();
  const result = await reviewer.enqueue(change({ id: 'c_now' }));
  const elapsed = Date.now() - startedAt;

  assert.equal(result.changeId, 'c_now');
  assert.notEqual(result.superseded, true, '配置为 0 时不应因时间窗被作废');
  assert.ok(elapsed < 5000, `不应等待防抖窗口，实际 ${elapsed}ms`);
});

test('等待防抖窗口的版本计入排队，收口后队列清空', async () => {
  const { reviewer } = mkReviewer({ review: { debounceMs: 200, maxRepairRounds: 3 } });

  const pending = reviewer.enqueue(change({ id: 'c_wait' }));
  const during = reviewer.queueSnapshot();
  assert.equal(during.pending, 1, '窗口等待中的版本应计入排队数');

  await pending;
  const after = reviewer.queueSnapshot();
  assert.equal(after.pending, 0);
  assert.equal(after.running, 0);
  assert.deepEqual(after.keys, []);
});
