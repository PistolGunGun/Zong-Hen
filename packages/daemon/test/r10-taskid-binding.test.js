/**
 * R10 回归测试：验证记录必须严格绑定 taskId。
 *
 * 旧实现写的是 `if (record.taskId && record.taskId !== safeId)`：taskId 缺失时整条归属校验被跳过，
 * 于是一条不属于当前任务的验证记录（历史遗留、手工写入、或别的任务的 passed 记录）
 * 就能被拿来当完成凭据。
 *
 * 现在必须是严格相等：record.taskId === currentTask.id。
 * null / undefined / 空串 / 类型不符 / 其他任务 ID 一律拒绝；
 * 历史缺 taskId 的记录可以保留、可以展示，但绝不能作为强制验证任务的通过证据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claimDispatchTask, completeDispatchTask, dispatchTask } from '../src/providers.js';
import { VERIFY_STATUS, recordVerification } from '../src/verifications.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r10-'));
  return { dataDir, workspace: dataDir, verify: { commands: [], timeoutMs: 5000 } };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

/** 任务正文声明「必须验证」，因此完成时必须同时满足验证记录的所有条件 */
function setup() {
  const config = mkConfig();
  const task = dispatchTask(config, {
    title: 'R10 任务',
    body: '实现登录接口\n- 必须验证：是',
    provider: 'manual',
  });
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

function receipt(config, task, claim, verificationId, finalCommit) {
  return completeDispatchTask(config, {
    id: task.id,
    status: 'done',
    agent: 'trae',
    claimToken: claim.claimToken,
    verificationId,
    finalCommit,
  });
}

test('R10 通过：taskId 严格相等 + passed + Commit 一致才能完成', () => {
  const { config, task, claim } = setup();
  try {
    const entry = recordVerification(config, {
      taskId: task.id,
      commit: 'commit-ok',
      status: VERIFY_STATUS.PASSED,
    });
    assert.equal(entry.taskId, task.id);
    const done = receipt(config, task, claim, entry.verificationId, 'commit-ok');
    assert.equal(done.done, true);
    assert.equal(done.verification.verificationId, entry.verificationId);
  } finally {
    cleanup(config);
  }
});

test('R10 拒绝：taskId 为 null / undefined / 空串 / 类型不符，一律不得通过', () => {
  const cases = [
    { label: 'null', taskId: null },
    { label: 'undefined', taskId: undefined },
    { label: '空字符串', taskId: '' },
    { label: '数字类型', taskId: 12345 },
    { label: '对象类型', taskId: { id: 'x' } },
  ];
  for (const item of cases) {
    const { config, task, claim } = setup();
    try {
      const entry = recordVerification(config, {
        taskId: item.taskId,
        commit: 'commit-x',
        status: VERIFY_STATUS.PASSED,
      });
      // 记录本身允许写入（历史数据形态必须可保留、可展示）
      assert.ok(entry.verificationId, `${item.label}: 记录仍应被保存`);
      assert.equal(
        codeOf(() => receipt(config, task, claim, entry.verificationId, 'commit-x')),
        'verification_task_mismatch',
        `${item.label}: 缺 taskId 的验证记录不得作为通过证据`,
      );
      // 任务必须仍然是未完成状态，不能被半途写成 done
      const t = completeDispatchTask(config, { id: task.id, status: 'failed', agent: 'trae', claimToken: claim.claimToken, note: '清理' });
      assert.ok(t);
    } finally {
      cleanup(config);
    }
  }
});

test('R10 拒绝：验证记录属于其他任务（即使是 passed + Commit 一致）', () => {
  const { config, task, claim } = setup();
  try {
    const other = dispatchTask(config, { title: '另一个任务', body: '无关工作', provider: 'manual' });
    const entry = recordVerification(config, {
      taskId: other.id,
      commit: 'commit-shared',
      status: VERIFY_STATUS.PASSED,
    });
    assert.equal(
      codeOf(() => receipt(config, task, claim, entry.verificationId, 'commit-shared')),
      'verification_task_mismatch',
      '跨任务的验证记录不得复用',
    );
  } finally {
    cleanup(config);
  }
});

test('R10 拒绝：历史缺 taskId 的记录可以展示，但不得让强制验证任务通过', () => {
  const { config, task, claim } = setup();
  try {
    // 模拟历史记录：直接写台账，完全不带 taskId 字段（旧版本落盘形态）
    const file = path.join(config.dataDir, 'verifications.jsonl');
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        verificationId: 'legacy-no-taskid',
        status: VERIFY_STATUS.PASSED,
        commit: 'commit-legacy',
        completedAt: new Date().toISOString(),
      })}\n`,
      'utf8',
    );

    assert.equal(
      codeOf(() => receipt(config, task, claim, 'legacy-no-taskid', 'commit-legacy')),
      'verification_task_mismatch',
      '历史缺 taskId 的记录只能展示，不能当成通过证据',
    );
  } finally {
    cleanup(config);
  }
});

test('R10 拒绝：验证记录不存在 / status 非 passed / Commit 不一致', () => {
  const { config, task, claim } = setup();
  try {
    assert.equal(
      codeOf(() => receipt(config, task, claim, 'no-such-verification', 'commit-ok')),
      'verification_not_found',
    );

    const skipped = recordVerification(config, {
      taskId: task.id,
      commit: 'commit-skip',
      status: VERIFY_STATUS.SKIPPED,
    });
    assert.equal(
      codeOf(() => receipt(config, task, claim, skipped.verificationId, 'commit-skip')),
      'verification_failed',
      '非 passed 记录不得通过（且 taskId 正确时仍应先报「未通过」而不是「不匹配」）',
    );

    const passed = recordVerification(config, {
      taskId: task.id,
      commit: 'commit-a',
      status: VERIFY_STATUS.PASSED,
    });
    assert.equal(
      codeOf(() => receipt(config, task, claim, passed.verificationId, 'commit-b')),
      'verification_commit_mismatch',
      '最终提交必须与验证记录中的提交一致',
    );
  } finally {
    cleanup(config);
  }
});

test('R10 不变量：验证证据被拒时任务不得落成完成态', () => {
  const { config, task, claim } = setup();
  try {
    const nullTask = recordVerification(config, {
      taskId: null,
      commit: 'commit-z',
      status: VERIFY_STATUS.PASSED,
    });
    assert.equal(
      codeOf(() => receipt(config, task, claim, nullTask.verificationId, 'commit-z')),
      'verification_task_mismatch',
    );
    // 声明了「必须验证」的任务，在不提供验证记录的情况下回执必须被门禁拦住，
    // 不能因为「刚才那条记录被拒了」就退化成「无需验证」
    assert.equal(
      codeOf(() =>
        completeDispatchTask(config, {
          id: task.id,
          status: 'done',
          agent: 'trae',
          claimToken: claim.claimToken,
          finalCommit: 'commit-z',
        }),
      ),
      'verification_required',
      '缺验证证据时任务不得落成完成态',
    );
    const raw = JSON.parse(
      fs.readFileSync(path.join(config.dataDir, 'dispatch', `${task.id}.claim.json`), 'utf8'),
    );
    assert.equal(raw.done, false, '被拒的回执不得把任务写成已完成');
  } finally {
    cleanup(config);
  }
});
