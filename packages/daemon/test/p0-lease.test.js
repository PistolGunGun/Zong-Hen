/**
 * P0/P1 派单租约与过期结果隔离测试（对应升级清单 9.2 租约、9.3 回执验证、9.4 崩溃恢复）。
 *
 * 关注四件事：
 * 1. 租约过期后任务能被回收重派，且旧执行方的结果无法再收口（过期结果隔离）；
 * 2. 心跳续租期间，别人抢不走这条任务；
 * 3. 回执幂等，重复回执不翻转结论、不改完成时间；
 * 4. 回执证据（commit / 改动文件 / 测试结论）真的落盘。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  claimDispatchTask,
  completeDispatchTask,
  dispatchTask,
  heartbeatDispatchTask,
  listDispatchTasks,
} from '../src/providers.js';

function mkConfig(extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-p0-lease-'));
  return { dataDir, ...extra };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function claimFile(config, id) {
  return path.join(config.dataDir, 'dispatch', `${id}.claim.json`);
}

/** 把现有 claim 的租约改成已过期，模拟「执行方失联」 */
function expireLease(config, id) {
  const file = claimFile(config, id);
  const claim = JSON.parse(fs.readFileSync(file, 'utf8'));
  claim.leaseExpiresAt = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(claim, null, 2), 'utf8');
  return claim;
}

test('租约过期后他人可回收重派，旧执行方回执被拒（过期结果隔离）', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '租约回收', body: '干活', provider: 'manual' });
    const first = claimDispatchTask(config, { id: task.id, agent: 'trae-a' });
    assert.equal(first.reclaimed, false);
    assert.ok(first.claimToken);

    expireLease(config, task.id);

    const second = claimDispatchTask(config, { id: task.id, agent: 'trae-b' });
    assert.equal(second.reclaimed, true, '过期租约应被识别为可回收');
    assert.equal(second.claimedBy, 'trae-b');
    assert.notEqual(second.claimToken, first.claimToken, '回收后必须换新令牌');
    assert.equal(second.reclaimedFrom.agent, 'trae-a');

    // 旧执行方拿着旧令牌回执：属于过期结果，必须被拒
    assert.throws(
      () =>
        completeDispatchTask(config, {
          id: task.id,
          agent: 'trae-a',
          claimToken: first.claimToken,
          note: '我做完啦',
        }),
      (err) => err.code === 'not_owner' || err.code === 'claim_mismatch',
    );

    // 新执行方用新令牌回执成功
    const done = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae-b',
      claimToken: second.claimToken,
      note: '回收后完成',
    });
    assert.equal(done.done, true);
    assert.equal(done.agent, 'trae-b');
  } finally {
    cleanup(config);
  }
});

test('租约有效期内心跳顺延、他人抢不走；过期后心跳与回执都被拒，必须重新领取', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '续租', body: '长任务', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae-a' });

    // 1) 租约仍有效：续租顺延，沿用原令牌，别人抢不走
    const beat = heartbeatDispatchTask(config, {
      id: task.id,
      agent: 'trae-a',
      claimToken: claim.claimToken,
      extendMs: 60_000,
    });
    assert.equal(beat.claimToken, claim.claimToken, '续租不得借机换令牌');
    assert.ok(Date.parse(beat.leaseExpiresAt) > Date.now(), '续租后租约必须在未来');

    assert.throws(
      () => claimDispatchTask(config, { id: task.id, agent: 'trae-b' }),
      (err) => err.code === 'already_claimed',
      '续租有效的任务不能被别的 agent 抢走',
    );

    // 2) 令牌不对的续租同样被拒
    assert.throws(
      () => heartbeatDispatchTask(config, { id: task.id, agent: 'trae-b', claimToken: 'bogus' }),
      (err) => err.code === 'not_owner' || err.code === 'claim_mismatch',
    );

    // 3) 租约过期即失去所有权（R13）：续租与回执都被拒，必须重新 claim
    expireLease(config, task.id);
    assert.throws(
      () => heartbeatDispatchTask(config, { id: task.id, agent: 'trae-a', claimToken: claim.claimToken }),
      (err) => err.code === 'claim_expired',
      '过期后旧令牌不得续租',
    );
    assert.throws(
      () =>
        completeDispatchTask(config, {
          id: task.id,
          agent: 'trae-a',
          claimToken: claim.claimToken,
          note: '迟到的回执',
        }),
      (err) => err.code === 'claim_expired',
      '过期后旧令牌不得收口',
    );

    const again = claimDispatchTask(config, { id: task.id, agent: 'trae-a' });
    assert.equal(again.reclaimed, true, '过期后重新领取应识别为回收');
    assert.notEqual(again.claimToken, claim.claimToken, '重新领取必须换新令牌');
  } finally {
    cleanup(config);
  }
});

test('重复回执幂等：结论与完成时间都不被覆盖', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '幂等', body: '干活', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae-a' });
    const first = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae-a',
      claimToken: claim.claimToken,
      status: 'failed',
      note: '测试挂了',
    });
    assert.equal(first.status, 'failed');

    const second = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae-a',
      claimToken: claim.claimToken,
      status: 'done',
      note: '其实成功了',
    });
    assert.equal(second.idempotent, true, '重复回执应走幂等分支');
    assert.equal(second.status, 'failed', '不允许把已回执的失败翻成成功');
    assert.equal(second.completedAt, first.completedAt, '完成时间不应被重写');
    assert.equal(second.note, '测试挂了');
  } finally {
    cleanup(config);
  }
});

test('未领取的任务不能直接回执', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '未领取', body: '干活', provider: 'manual' });
    assert.throws(
      () => completeDispatchTask(config, { id: task.id, agent: 'trae-a' }),
      (err) => err.code === 'not_claimed',
    );
  } finally {
    cleanup(config);
  }
});

test('回执证据字段落盘：commit、改动文件、测试与审查结论', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '证据', body: '干活', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae-a' });
    completeDispatchTask(config, {
      id: task.id,
      agent: 'trae-a',
      claimToken: claim.claimToken,
      finalCommit: 'abc1234',
      changedFiles: ['packages/daemon/src/providers.js'],
      testResult: '143/143 通过',
      reviewResult: '门禁通过',
      completionSummary: '加了租约',
    });
    const saved = JSON.parse(fs.readFileSync(claimFile(config, task.id), 'utf8'));
    assert.equal(saved.finalCommit, 'abc1234');
    assert.deepEqual(saved.changedFiles, ['packages/daemon/src/providers.js']);
    assert.equal(saved.testResult, '143/143 通过');
    assert.equal(saved.reviewResult, '门禁通过');
    assert.equal(saved.completionSummary, '加了租约');
    assert.equal(saved.leaseExpiresAt, null, '已回执的任务不再持有租约');
  } finally {
    cleanup(config);
  }
});

test('列表暴露租约健康度，崩溃恢复能一眼看出过期未完成任务', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '恢复', body: '干活', provider: 'manual' });
    claimDispatchTask(config, { id: task.id, agent: 'trae-a' });
    let listed = listDispatchTasks(config, {}).tasks.find((t) => t.id === task.id);
    assert.equal(listed.leaseExpired, false);

    expireLease(config, task.id);
    listed = listDispatchTasks(config, {}).tasks.find((t) => t.id === task.id);
    assert.equal(listed.leaseExpired, true);
    assert.equal(listed.claimState.done, false, '过期不等于完成，任务仍算未完成');
  } finally {
    cleanup(config);
  }
});