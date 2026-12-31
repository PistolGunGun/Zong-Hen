// 任务级并发闸门（8.3）：最大并发任务数、排队上限、超时降级、槽位不泄漏
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RULES_PATH } from '../../core/protocol.js';
import { createConcurrencyGate } from '../src/concurrency.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkConfig(over = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-gate-'));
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
    ...over,
  };
}

const change = (over = {}) => ({
  file: 'tasks.js',
  language: 'javascript',
  diff: '+const submit = 1;',
  content: 'const submit = 1;',
  trigger: 'save',
  agent: 'trae',
  ...over,
});

test('闸门：未达上限立即拿到槽位，达到上限且不等待时显式拒绝', async () => {
  const gate = createConcurrencyGate({ limit: 2, maxQueue: 4, waitTimeoutMs: 0 });
  const a = await gate.acquire();
  const b = await gate.acquire();
  const c = await gate.acquire();

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(c.ok, false);
  // 拒绝必须带原因，不能只是 undefined，否则用户看不到「为什么没审」
  assert.match(c.reason, /并发任务已达上限/);
  assert.equal(gate.active, 2);
  a.release();
  b.release();
  assert.equal(gate.active, 0);
});

test('闸门：排队等待，释放后唤醒等待者而不是直接拒绝', async () => {
  const gate = createConcurrencyGate({ limit: 1, maxQueue: 2, waitTimeoutMs: 200 });
  const a = await gate.acquire();
  const pending = gate.acquire();
  assert.equal(gate.queued, 1);
  a.release();
  const b = await pending;
  assert.equal(b.ok, true);
  assert.equal(gate.active, 1);
  b.release();
  assert.equal(gate.active, 0);
});

test('闸门：等待超时后返回降级原因，且不占用槽位', async () => {
  const gate = createConcurrencyGate({ limit: 1, maxQueue: 2, waitTimeoutMs: 20 });
  const a = await gate.acquire();
  const timedOut = await gate.acquire();
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.reason, /仍未拿到槽位/);
  assert.equal(gate.queued, 0, '超时的等待者必须从队列里摘掉');
  a.release();
  assert.equal(gate.active, 0);
});

test('闸门：重复 release 不会把计数减成负数', async () => {
  const gate = createConcurrencyGate({ limit: 1, maxQueue: 0, waitTimeoutMs: 0 });
  const a = await gate.acquire();
  a.release();
  a.release();
  assert.equal(gate.active, 0);
  const b = await gate.acquire();
  assert.equal(b.ok, true);
  b.release();
});

test('审查任务并发已满时显式降级并留痕，不伪装成功', async () => {
  const config = mkConfig({ budget: { maxConcurrentLlm: 2, maxConcurrentTasks: 1, taskWaitTimeoutMs: 0 } });
  const store = new Store(config.dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });

  // 不 await 第一条：让它先占住唯一槽位，第二条必定被闸门挡住
  const first = reviewer.reviewChange(change({ id: 'c_gate_1', file: 'a.js' }));
  const blocked = await reviewer.reviewChange(change({ id: 'c_gate_2', file: 'b.js' }));
  await first;

  assert.equal(blocked.degraded, true);
  assert.equal(blocked.taskGateBusy, true);
  assert.equal(blocked.skipped, 1);
  assert.match(blocked.degradedReason, /并发/);
  assert.equal(store.getChange('c_gate_2')?.id, 'c_gate_2', '被闸门挡下的请求也要留痕，便于追溯');
});

test('任务结束后槽位归还，后续审查不被永久阻塞', async () => {
  const config = mkConfig({ budget: { maxConcurrentLlm: 2, maxConcurrentTasks: 1, taskWaitTimeoutMs: 0 } });
  const store = new Store(config.dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });

  await reviewer.reviewChange(change({ id: 'c_seq_1', file: 'a.js' }));
  const second = await reviewer.reviewChange(change({ id: 'c_seq_2', file: 'b.js' }));

  assert.notEqual(second.taskGateBusy, true);
  assert.equal(second.changeId, 'c_seq_2');
  assert.equal(reviewer.queueSnapshot().tasks.active, 0);
});

test('默认配置包含任务级并发上限与等待超时', async () => {
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig(fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-cfg-')));
  assert.equal(typeof config.budget.maxConcurrentTasks, 'number');
  assert.ok(config.budget.maxConcurrentTasks >= 1);
  assert.equal(typeof config.budget.taskWaitTimeoutMs, 'number');
  assert.ok(config.budget.taskWaitTimeoutMs >= 0);
});
