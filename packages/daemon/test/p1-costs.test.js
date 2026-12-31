import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCostLedger } from '../src/cost.js';

function mkConfig(extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-cost-'));
  return {
    dataDir,
    llm: { provider: 'openai-compatible', model: 'test-model', enabled: false, apiKey: '' },
    cost: { pricePerInputToken: null, pricePerOutputToken: null, currency: 'USD' },
    ...extra,
  };
}

test('有 usage 的调用记入 measured，并保留任务/审查关联字段', () => {
  const config = mkConfig();
  const ledger = createCostLedger(config);
  ledger.record({
    agent: 'review-agent',
    provider: 'openai-compatible',
    model: 'gpt-x',
    inputTokens: 1000,
    outputTokens: 200,
    durationMs: 1500,
    taskId: 't_1',
    reviewId: 'c_1',
    file: 'src/a.js',
    repo: 'r1',
  });
  const entries = ledger.readEntries(10);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].taskId, 't_1');
  assert.equal(entries[0].reviewId, 'c_1');
  assert.equal(entries[0].estimated, false);
  assert.equal(entries[0].cost, null, '未配单价时不允许给出金额');

  const s = ledger.summary();
  assert.equal(s.buckets.measured.calls, 1);
  assert.equal(s.totals.inputTokens, 1000);
  assert.equal(s.totals.cost, null);
  assert.equal(s.totals.untrackedCalls, 0);
});

test('无 usage 的调用标记 estimated，与真实用量分开统计', () => {
  const config = mkConfig();
  const ledger = createCostLedger(config);
  ledger.record({ model: 'm', inputTokens: 100, outputTokens: 50, estimated: true });
  const s = ledger.summary();
  assert.equal(s.buckets.measured.calls, 0);
  assert.equal(s.buckets.estimated.calls, 1);
  assert.equal(s.totals.trackedCalls, 1);
});

test('系统外调用记入 untracked 且不污染 token 合计', () => {
  const config = mkConfig();
  const ledger = createCostLedger(config);
  ledger.record({ model: 'm', inputTokens: 100, outputTokens: 50 });
  ledger.recordUntracked({ agent: 'coding-agent', model: 'unknown', taskId: 't_2' });
  const s = ledger.summary();
  assert.equal(s.totals.untrackedCalls, 1);
  assert.equal(s.totals.inputTokens, 100, '未统计调用的 token 不得计入合计');
  assert.match(s.disclaimer, /untracked/);
});

test('配置单价后按 token 计算金额并保留小数', () => {
  const config = mkConfig({
    cost: { pricePerInputToken: 0.000001, pricePerOutputToken: 0.000002, currency: 'USD' },
  });
  const ledger = createCostLedger(config);
  ledger.record({ inputTokens: 1000, outputTokens: 500 });
  const s = ledger.summary();
  assert.equal(s.totals.cost, 0.002);
  assert.equal(s.totals.currency, 'USD');
  assert.equal(s.buckets.measured.priced, true);
});

test('账本脏行不影响后续读取', () => {
  const config = mkConfig();
  const ledger = createCostLedger(config);
  ledger.record({ inputTokens: 10, outputTokens: 10 });
  fs.appendFileSync(ledger.file, '{bad json\n', 'utf8');
  ledger.record({ inputTokens: 20, outputTokens: 20 });
  const entries = ledger.readEntries(10);
  assert.equal(entries.length, 2);
  assert.equal(ledger.summary().totals.inputTokens, 30);
});