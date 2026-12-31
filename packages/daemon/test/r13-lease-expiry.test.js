/**
 * R13 回归测试：租约过期后，原持有者不得续租、不得收口。
 *
 * 第四层真实联调实证的缺陷：所有权校验只查「是谁」（agent + claimToken），
 * 不查「租约此刻还作不作数」，于是出现两条绕过路径——
 *   1. 执行方掉线后只要还能发请求，就能把已过期租约续上，回收机制形同虚设；
 *   2. 租约过期、别人已回收重派，原持有者仍能用旧令牌回执收口，过期结果覆盖新一次领取。
 *
 * 这里用真实极短租约（80ms）等待自然过期，不手改文件伪造过期时间。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  claimDispatchTask,
  completeDispatchTask,
  deleteDispatchTask,
  dispatchTask,
  heartbeatDispatchTask,
} from '../src/providers.js';

const LEASE_MS = 80;

function mkConfig(leaseMs = LEASE_MS) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r13-'));
  return { dataDir, workspace: dataDir, dispatch: { leaseMs }, verify: { commands: [], timeoutMs: 5000 } };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(leaseMs = LEASE_MS) {
  const config = mkConfig(leaseMs);
  const task = dispatchTask(config, { title: 'R13 任务', body: '改一处实现', provider: 'manual' });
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

test('R13 租约内续租成功（对照：证明拒绝来自过期，不是路径本身不通）', () => {
  // 对照用例必须用足够长的租约：80ms 租约下连一次续租都来不及跑完，测不出「租约内可以续」
  const { config, task, claim } = setup(5000);
  try {
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.agent, 'trae');
    const again = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(again.agent, 'trae');
  } finally {
    cleanup(config);
  }
});

test('R13 租约自然过期后续租被拒（失联方不能自我续命）', async () => {
  const { config, task, claim } = setup();
  try {
    await sleep(LEASE_MS * 3);
    const code = codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }));
    assert.equal(code, 'claim_expired');
    // 过期记录不能被续租改回有效：租约时间应仍是过去
    const state = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'dispatch', `${task.id}.claim.json`), 'utf8'));
    assert.equal(state.claimToken, claim.claimToken);
    assert.ok(Date.parse(state.leaseExpiresAt) <= Date.now());
  } finally {
    cleanup(config);
  }
});

test('R13 租约自然过期后回执被拒（过期结果不能收口）', async () => {
  const { config, task, claim } = setup();
  try {
    await sleep(LEASE_MS * 3);
    const code = codeOf(() =>
      completeDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken, finalCommit: 'abc123' }),
    );
    assert.equal(code, 'claim_expired');
    const state = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'dispatch', `${task.id}.claim.json`), 'utf8'));
    assert.notEqual(state.done, true);
  } finally {
    cleanup(config);
  }
});

test('R13 过期任务可被他人接管，接管后原持有者两条路径都被拒', async () => {
  const { config, task, claim } = setup();
  try {
    await sleep(LEASE_MS * 3);
    const taken = claimDispatchTask(config, { id: task.id, agent: 'other-agent' });
    assert.equal(taken.agent, 'other-agent');
    assert.notEqual(taken.claimToken, claim.claimToken);

    const beatCode = codeOf(() =>
      heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
    );
    // 接管之后旧持有者已不是 owner：not_owner 比 claim_expired 更贴切，两者都属拒绝
    assert.ok(['not_owner', 'claim_mismatch', 'claim_expired'].includes(beatCode), `实际错误码：${beatCode}`);

    const doneCode = codeOf(() =>
      completeDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken, finalCommit: 'abc123' }),
    );
    assert.ok(['not_owner', 'claim_mismatch', 'claim_expired'].includes(doneCode), `实际错误码：${doneCode}`);

    // 新持有者的续租有效性由上面的长租约对照用例覆盖：本用例租约只有 80ms，
    // 接管完成时新租约同样已过期，在这里再断言「新持有者能续租」只会测到租约长度而不是租约归属。
    assert.equal(taken.reclaimedFrom.agent || taken.reclaimedFrom?.claimedBy, 'trae');
  } finally {
    cleanup(config);
  }
});

test('R13 force 仍可强制收口（管理兜底路径不被租约卡死）', async () => {
  const { config, task, claim } = setup();
  try {
    await sleep(LEASE_MS * 3);
    const result = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae',
      claimToken: claim.claimToken,
      finalCommit: 'abc123',
      force: true,
    });
    assert.ok(result && result.id === task.id);
  } finally {
    cleanup(config);
  }
});

test('R13 删除任务不因租约过期被拒（管理动作不依赖持有权有效）', async () => {
  const { config, task, claim } = setup();
  try {
    await sleep(LEASE_MS * 3);
    const removed = deleteDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.ok(removed && removed.id === task.id);
  } finally {
    cleanup(config);
  }
});
