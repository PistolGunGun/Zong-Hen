/**
 * R05 回归测试：验证状态必须严格限制任务完成。
 *
 * 核心约束：任务要求验证时，verification.status 必须严格为 passed，并满足
 * 「记录存在 + taskId 一致 + 有效最终 Commit + Commit 与验证记录一致」。
 * skipped / failed / timeout / cancelled / unknown 一律不得通过，
 * 且任务自身声明的强制验证不能被全局 requireVerification=false 覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claimDispatchTask, completeDispatchTask, dispatchTask } from '../src/providers.js';
import { VERIFY_STATUS, recordVerification, statusOf, verifyAndRecord } from '../src/verifications.js';

function mkConfig(extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r05-'));
  // verify.commands 为空代表「没有配置验证命令」，是 R05 必须覆盖的真实场景
  return { dataDir, workspace: dataDir, verify: { commands: [], timeoutMs: 5000 }, ...extra };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

/**
 * 建一个「任务正文声明必须验证」的已有任务，并完成领取。
 * requireVerification 保持默认 false，用来验证任务自身要求不能被全局宽松配置覆盖。
 */
function setupRequired(body = '实现登录接口') {
  const config = mkConfig();
  const task = dispatchTask(config, {
    title: 'R05 任务',
    body: `${body}\n- 必须验证：是`,
    provider: 'manual',
  });
  const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
  return { config, task, claim };
}

function setupPlain() {
  const config = mkConfig();
  const task = dispatchTask(config, { title: 'R05 普通任务', body: '只改文案', provider: 'manual' });
  const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
  return { config, task, claim };
}

function codeOf(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err.code;
  }
}

function receipt(config, task, claim, extra = {}) {
  return completeDispatchTask(config, {
    id: task.id,
    status: 'done',
    agent: 'trae',
    claimToken: claim.claimToken,
    ...extra,
  });
}

test('R05 通过：passed + 正确 taskId + 一致 Commit 才能收口并绑定验证证据', () => {
  const { config, task, claim } = setupRequired();
  try {
    const entry = recordVerification(config, {
      taskId: task.id,
      commit: 'commit-aaa',
      commands: [{ name: 'test', command: 'node --test' }],
      exitCodes: [0],
      status: VERIFY_STATUS.PASSED,
    });
    const done = receipt(config, task, claim, { verificationId: entry.verificationId, finalCommit: 'commit-aaa' });
    assert.equal(done.done, true);
    assert.equal(done.verification.verificationId, entry.verificationId);
    assert.equal(done.verification.status, VERIFY_STATUS.PASSED);
    assert.equal(done.verification.commit, 'commit-aaa');
    assert.equal(done.finalCommit, 'commit-aaa');
  } finally {
    cleanup(config);
  }
});

test('R05 拒绝：skipped 验证不得完成任务', () => {
  const { config, task, claim } = setupRequired();
  try {
    const entry = recordVerification(config, {
      taskId: task.id,
      commit: 'commit-skip',
      status: VERIFY_STATUS.SKIPPED,
    });
    assert.equal(
      codeOf(() => receipt(config, task, claim, { verificationId: entry.verificationId, finalCommit: 'commit-skip' })),
      'verification_failed',
      'skipped 只能如实报告「未执行」，不能当作通过证据',
    );
  } finally {
    cleanup(config);
  }
});

test('R05 拒绝：failed / timeout / cancelled / unknown 均不得完成任务', () => {
  const statuses = [
    VERIFY_STATUS.FAILED,
    VERIFY_STATUS.TIMEOUT,
    VERIFY_STATUS.CANCELLED,
    'unknown',
  ];
  for (const status of statuses) {
    const { config, task, claim } = setupRequired();
    try {
      const entry = recordVerification(config, { taskId: task.id, commit: 'commit-x', status });
      assert.equal(
        codeOf(() => receipt(config, task, claim, { verificationId: entry.verificationId, finalCommit: 'commit-x' })),
        'verification_failed',
        `${status} 状态不得被当成 passed`,
      );
    } finally {
      cleanup(config);
    }
  }
});

test('R05 拒绝：任务要求验证但缺少 verificationId', () => {
  const { config, task, claim } = setupRequired();
  try {
    assert.equal(
      codeOf(() => receipt(config, task, claim, { finalCommit: 'commit-a' })),
      'verification_required',
      '任务正文声明必须验证时，全局 requireVerification=false 不能放行',
    );
  } finally {
    cleanup(config);
  }
});

test('R05 拒绝：verificationId 指向不存在的记录', () => {
  const { config, task, claim } = setupRequired();
  try {
    assert.equal(
      codeOf(() => receipt(config, task, claim, { verificationId: 'v-does-not-exist', finalCommit: 'commit-a' })),
      'verification_not_found',
      '只检查 verificationId 是否存在是不够的，记录必须真实存在',
    );
  } finally {
    cleanup(config);
  }
});

test('R05 拒绝：验证记录属于其他任务（taskId 错配）', () => {
  const { config, task, claim } = setupRequired();
  try {
    const foreign = recordVerification(config, {
      taskId: 'task-other',
      commit: 'commit-a',
      status: VERIFY_STATUS.PASSED,
    });
    assert.equal(
      codeOf(() => receipt(config, task, claim, { verificationId: foreign.verificationId, finalCommit: 'commit-a' })),
      'verification_task_mismatch',
      '别的任务的通过结论不能当作本任务的完成证据',
    );
  } finally {
    cleanup(config);
  }
});

test('R05 拒绝：缺少最终 Commit / 验证记录缺少 Commit / Commit 不一致', () => {
  const first = setupRequired();
  try {
    const entry = recordVerification(first.config, {
      taskId: first.task.id,
      commit: 'commit-a',
      status: VERIFY_STATUS.PASSED,
    });
    assert.equal(
      codeOf(() => receipt(first.config, first.task, first.claim, { verificationId: entry.verificationId })),
      'final_commit_missing',
      '要求验证的任务必须给出有效的最终 Commit',
    );
    assert.equal(
      codeOf(() =>
        receipt(first.config, first.task, first.claim, { verificationId: entry.verificationId, finalCommit: 'commit-b' }),
      ),
      'verification_commit_mismatch',
      '验证记录对应的 Commit 必须与最终提交一致',
    );
  } finally {
    cleanup(first.config);
  }

  const second = setupRequired();
  try {
    const noCommit = recordVerification(second.config, {
      taskId: second.task.id,
      commit: null,
      status: VERIFY_STATUS.PASSED,
    });
    assert.equal(
      codeOf(() =>
        receipt(second.config, second.task, second.claim, { verificationId: noCommit.verificationId, finalCommit: 'commit-a' }),
      ),
      'verification_commit_missing',
      '验证记录本身没有 Commit 时无法证明验证对象是本次提交',
    );
  } finally {
    cleanup(second.config);
  }
});

test('R05 无验证命令：如实落成 skipped，且 skipped 不能作为完成证据', async () => {
  const { config, task, claim } = setupRequired();
  try {
    // statusOf 对「没跑任何命令」必须给出 skipped，而不是 ok=true 就被当成通过
    assert.equal(statusOf({ ok: true, skipped: true, results: [] }), VERIFY_STATUS.SKIPPED);

    const entry = await verifyAndRecord(config, { repoRoot: config.dataDir });
    assert.equal(entry.status, VERIFY_STATUS.SKIPPED, '没有验证命令时必须明确报告无法验证，而不是伪造通过');
    assert.notEqual(entry.status, VERIFY_STATUS.PASSED);

    assert.equal(
      codeOf(() => receipt(config, task, claim, { verificationId: entry.verificationId, finalCommit: 'commit-n' })),
      'verification_failed',
      '无验证命令产生的 skipped 记录同样不得放行任务完成',
    );
  } finally {
    cleanup(config);
  }
});

test('R05 兼容：普通任务在默认配置下不强制验证', () => {
  const { config, task, claim } = setupPlain();
  try {
    const done = receipt(config, task, claim, { finalCommit: 'commit-p' });
    assert.equal(done.done, true, '默认 requireVerification=false，普通任务不被强制');
    assert.equal(done.verification, null, '没有验证记录时留 null，不用空串冒充已验证');
  } finally {
    cleanup(config);
  }
});

test('R05 兼容：全局 requireVerification=true 时无验证记录必须拒绝', () => {
  const config = mkConfig({ dispatch: { requireVerification: true } });
  try {
    const task = dispatchTask(config, { title: 'R05 全局强制', body: '改配置', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    assert.equal(
      codeOf(() => receipt(config, task, claim, { finalCommit: 'commit-g' })),
      'verification_required',
    );
  } finally {
    cleanup(config);
  }
});
