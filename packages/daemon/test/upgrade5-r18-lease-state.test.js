/**
 * 升级5 R18 回归：租约时间异常处理（三态租约）。
 *
 * 原始缺陷：isLeaseExpired() 在 leaseExpiresAt 缺失、为空、非法时返回 false，
 * 等于把「无法确认有效性的租约」当成「有效租约」放行——可以继续续租、可以提交回执。
 *
 * 本文件覆盖 Skill 第五节要求的 12 项：
 *  1-4  leaseExpiresAt 缺失 / 空 / 非法日期 / 类型错误；
 *  5-7  租约正常有效 / 已过期 / 恰好到期；
 *  8-10 无效租约尝试续租、成功回执、失败回执；
 *  11   历史格式 claim 的兼容处理（可回收重派，但不给旧持有者任何权限）；
 *  12   两个 Agent 分别用有效与异常租约竞争同一任务。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  LEASE_STATE,
  claimDispatchTask,
  completeDispatchTask,
  deleteDispatchTask,
  dispatchTask,
  heartbeatDispatchTask,
  leaseStateOf,
} from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r18-'));
  return { dataDir, workspace: dataDir };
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

function readClaim(config, id) {
  return JSON.parse(fs.readFileSync(claimFile(config, id), 'utf8'));
}

function patchClaim(config, id, patch) {
  const current = readClaim(config, id);
  fs.writeFileSync(claimFile(config, id), JSON.stringify({ ...current, ...patch }, null, 2), 'utf8');
}

function setup(agent = 'trae') {
  const config = mkConfig();
  const task = dispatchTask(config, { title: 'R18 租约', body: '租约三态', provider: 'manual' });
  const claim = claimDispatchTask(config, { id: task.id, agent });
  return { config, task, claim };
}

const ISO = (ms) => new Date(ms).toISOString();

test('R18-三态：缺失 / 空 / 非法 / 类型错误 / 无时区一律 unverifiable，不再当成未过期', () => {
  const now = Date.now();
  const cases = [
    undefined,
    null,
    '',
    '   ',
    'not-a-date',
    '2026-13-45T99:99:99.000Z',
    12345,
    {},
    // 没有时区：不同进程可能按本地时间解析，必须判成不可验证
    '2026-12-30T10:00:00',
  ];
  for (const bad of cases) {
    const state = leaseStateOf({ leaseExpiresAt: bad }, now);
    assert.equal(
      state.state,
      LEASE_STATE.UNVERIFIABLE,
      `leaseExpiresAt=${JSON.stringify(bad)} 必须判为 unverifiable，实际 ${state.state}`,
    );
  }
  assert.equal(leaseStateOf({ done: true }, now).state, LEASE_STATE.DONE, '已完成任务不再判租约');
});

test('R18-三态：正常有效 / 已过期 / 恰好到期 / 超出合理范围', () => {
  const now = Date.now();
  assert.equal(leaseStateOf({ leaseExpiresAt: ISO(now + 60_000) }, now).state, LEASE_STATE.VALID);
  assert.equal(leaseStateOf({ leaseExpiresAt: ISO(now - 1) }, now).state, LEASE_STATE.EXPIRED);
  // 边界：到期时刻等于当前时刻即视为到期（到期即失效，避免两端各判一次）
  assert.equal(leaseStateOf({ leaseExpiresAt: ISO(now) }, now).state, LEASE_STATE.EXPIRED);
  assert.equal(leaseStateOf({ leaseExpiresAt: '2999-01-01T00:00:00.000Z' }, now).state, LEASE_STATE.UNVERIFIABLE);
  assert.equal(leaseStateOf({ leaseExpiresAt: '1999-12-31T23:59:59.000Z' }, now).state, LEASE_STATE.UNVERIFIABLE);
  // 明确的时区偏移同样合法
  assert.equal(
    leaseStateOf({ leaseExpiresAt: ISO(now + 60_000).replace('Z', '+00:00') }, now).state,
    LEASE_STATE.VALID,
  );
});

test('R18-权限：租约时间异常时续租一律被拒（missing / empty / invalid / wrong type）', () => {
  const patches = [
    { leaseExpiresAt: undefined },
    { leaseExpiresAt: '' },
    { leaseExpiresAt: 'not-a-date' },
    { leaseExpiresAt: 12345 },
  ];
  for (const patch of patches) {
    const { config, task, claim } = setup();
    try {
      patchClaim(config, task.id, patch);
      assert.throws(
        () => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
        (err) => {
          assert.equal(err.code, 'claim_unverifiable', `续租必须以 claim_unverifiable 拒绝，实际 ${err.code}`);
          return true;
        },
        `patch=${JSON.stringify(patch)} 时无效租约不得续租`,
      );
    } finally {
      cleanup(config);
    }
  }
});

test('R18-权限：租约时间异常时成功回执与失败回执都被拒', () => {
  const { config, task, claim } = setup();
  try {
    patchClaim(config, task.id, { leaseExpiresAt: 'not-a-date' });
    assert.throws(
      () => completeDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => err.code === 'claim_unverifiable',
      '无效租约不得提交成功回执',
    );
    assert.throws(
      () =>
        completeDispatchTask(config, {
          id: task.id,
          agent: 'trae',
          claimToken: claim.claimToken,
          status: 'failed',
        }),
      (err) => err.code === 'claim_unverifiable',
      '无效租约不得提交失败回执',
    );
    assert.equal(readClaim(config, task.id).done, false, '被拒绝的回执不得改写领取记录');
  } finally {
    cleanup(config);
  }
});

test('R18-权限：租约恰好到期时续租被拒（claim_expired 而非放行）', () => {
  const { config, task, claim } = setup();
  try {
    patchClaim(config, task.id, { leaseExpiresAt: ISO(Date.now()) });
    assert.throws(
      () => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => err.code === 'claim_expired',
    );
  } finally {
    cleanup(config);
  }
});

test('R18-对照：租约正常有效时续租与回执仍然可用', () => {
  const { config, task, claim } = setup();
  try {
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken, '有效租约续租应保留原令牌');
    const done = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae',
      claimToken: claim.claimToken,
      status: 'failed',
      completionSummary: '对照用例',
    });
    assert.equal(Boolean(done.claimToken), true);
  } finally {
    cleanup(config);
  }
});

test('R18-历史数据：缺 leaseExpiresAt 的旧 claim 不给旧持有者任何权限，但可被回收重派', () => {
  const { config, task, claim } = setup('trae');
  try {
    // 模拟历史格式：没有 leaseExpiresAt，只有 claimedAt / heartbeatAt
    const legacy = readClaim(config, task.id);
    delete legacy.leaseExpiresAt;
    fs.writeFileSync(claimFile(config, task.id), JSON.stringify(legacy, null, 2), 'utf8');

    assert.throws(
      () => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => err.code === 'claim_unverifiable',
      '历史格式不得续租',
    );
    assert.throws(
      () => completeDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => err.code === 'claim_unverifiable',
      '历史格式不得收口',
    );

    // 不阻塞：另一个 Agent 按「不可验证」回收重派，换新令牌并留痕
    const reclaimed = claimDispatchTask(config, { id: task.id, agent: 'codex' });
    assert.notEqual(reclaimed.claimToken, claim.claimToken, '回收必须换新令牌');
    assert.equal(reclaimed.agent, 'codex');
    assert.equal(reclaimed.attempt, 2, '回收应记录第二次尝试');
    assert.equal(reclaimed.reclaimedFrom?.agent, 'trae', '必须记录从谁手里回收');

    // 旧持有者用旧令牌回执必须被拒
    assert.throws(
      () => completeDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => ['claim_mismatch', 'not_owner'].includes(err.code),
      '旧持有者不得用历史令牌收口',
    );
  } finally {
    cleanup(config);
  }
});

test('R18-竞争：两个 Agent 分别持有效与异常租约竞争同一任务，异常方不得胜出', () => {
  const { config, task, claim } = setup('trae');
  try {
    // trae 的租约被改成不可验证
    patchClaim(config, task.id, { leaseExpiresAt: '' });

    // codex 用正常路径领取：不可验证的租约不构成「有效持有」，允许回收
    const codexClaim = claimDispatchTask(config, { id: task.id, agent: 'codex' });
    assert.equal(codexClaim.agent, 'codex');
    assert.notEqual(codexClaim.claimToken, claim.claimToken);

    // 此时 codex 持有效租约：trae 任何操作都不得穿透
    assert.throws(
      () => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => ['not_owner', 'claim_mismatch'].includes(err.code),
    );
    // 有效租约方继续可用
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'codex', claimToken: codexClaim.claimToken });
    assert.equal(beat.claimToken, codexClaim.claimToken);
    // 第三个 Agent 想抢：被有效租约挡住
    assert.throws(
      () => claimDispatchTask(config, { id: task.id, agent: 'claude-code' }),
      (err) => err.code === 'already_claimed',
    );
    // 删除任务这类管理动作不被租约卡住
    const removed = deleteDispatchTask(config, { id: task.id });
    assert.ok(removed.count >= 1, '管理删除应完成');
  } finally {
    cleanup(config);
  }
});
