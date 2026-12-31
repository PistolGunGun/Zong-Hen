// 修复轮次上限（阶段六 6.4）：同一条意见反复自动修不动就停手转人工，
// 避免「改了又改」把代码越修越乱；计数只累加，不允许顺带把意见推进成已修复。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RULES_PATH, FINDING_STATUS } from '../../core/protocol.js';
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

function mkEnv(overrides = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-rounds-'));
  const config = mkConfig(workspace, overrides);
  const store = new Store(config.dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });
  const seed = () => {
    const res = store.upsertFindings(
      [
        {
          id: 'f_rounds',
          file: 'src/app.js',
          line: 3,
          severity: 'major',
          message: '异步分支缺少错误处理',
          source: 'heuristic',
          suggestion: '补上 catch 并记录日志',
        },
      ],
      { changeId: 'c_seed', rootPath: workspace },
    );
    return res.created[0];
  };
  return { workspace, config, store, reviewer, seed };
}

test('修复轮次只累加计数，不改变意见状态', () => {
  const { store, seed } = mkEnv();
  const finding = seed();
  assert.equal(Number(finding.repairAttempts || 0), 0);

  const first = store.bumpRepairAttempt('f_rounds', { by: 'auto-fix', reason: '应用补丁' });
  assert.equal(first.repairAttempts, 1);
  assert.equal(first.status, FINDING_STATUS.OPEN, '计数不能把意见推进成已修复');
  assert.equal(first.repairHistory.length, 1);

  const second = store.bumpRepairAttempt('f_rounds');
  assert.equal(second.repairAttempts, 2);
  assert.equal(second.repairHistory.length, 2);

  // 未命中时返回 null，不抛错
  assert.equal(store.bumpRepairAttempt('not-exist'), null);
});

test('超过最大自动修复轮次后拒绝自动修，提示转人工', async () => {
  const { store, reviewer, seed } = mkEnv({ review: { debounceMs: 0, maxRepairRounds: 2 } });
  seed();
  store.bumpRepairAttempt('f_rounds', { by: 'auto-fix' });
  store.bumpRepairAttempt('f_rounds', { by: 'auto-fix' });

  const err = await reviewer.fixFinding({ id: 'f_rounds', apply: true }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err, '达到上限后必须拒绝继续自动修');
  assert.equal(err.code, 'repair_rounds_exceeded');
  assert.equal(err.status, 409);
  assert.match(err.message, /人工/);
  assert.ok(err.finding, '错误里要带上当时的意见快照');

  // 拒绝路径不能悄悄改状态或再累加轮次
  const after = store.listFindings().find((f) => f.id === 'f_rounds');
  assert.equal(after.status, FINDING_STATUS.OPEN);
  assert.equal(after.repairAttempts, 2);
});

test('未达上限时不会被轮次限制拦住', async () => {
  const { reviewer, seed } = mkEnv({ review: { debounceMs: 0, maxRepairRounds: 3 } });
  seed();

  // 该意见只有 0 轮记录：应当继续走到文件检查这步（文件不存在 → file_not_found），
  // 而不是被 repair_rounds_exceeded 提前拦下
  const err = await reviewer.fixFinding({ id: 'f_rounds', apply: true }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err);
  assert.notEqual(err.code, 'repair_rounds_exceeded');
  assert.equal(err.code, 'file_not_found');
});
