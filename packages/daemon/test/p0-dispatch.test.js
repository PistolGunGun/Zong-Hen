/**
 * P0 派单链路一致性测试：原子领取、回执所有权、令牌防覆盖、并发抢占。
 *
 * 背景：升级要求「任务领取必须原子」「回执必须校验所有权」「过期结果不得覆盖新结果」。
 * 这里用文件系统排他创建（'wx'）与 claimToken 两条机制验证行为，全部在临时目录内造数据。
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
} from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-p0-dispatch-'));
  return { dataDir };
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

test('原子领取：claim 文件已存在时，别的 agent 领取被拒绝且不覆盖原记录', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '原子领取', body: '做点事', provider: 'manual' });
    const file = claimFile(config, task.id);
    // 模拟「另一个进程刚刚抢到了这条任务」
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          id: task.id,
          agent: 'other',
          claimedAt: '2026-01-01T00:00:00.000Z',
          done: false,
          claimToken: 'aaa',
          // R18 起租约时间缺失属于「无法验证」，会被回收重派；这里的用例要验证的是
          // 「已有一条有效领取记录时别人抢不走」，因此必须给出合法的租约时间
          leaseExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );

    assert.throws(
      () => claimDispatchTask(config, { id: task.id, agent: 'trae' }),
      (err) => err.code === 'already_claimed',
    );
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    // 原领取记录必须原封不动，否则会变成「谁最后领谁拥有」
    assert.equal(after.agent, 'other');
    assert.equal(after.claimToken, 'aaa');
  } finally {
    cleanup(config);
  }
});

test('原子领取：并发抢同一条任务只有一次成功，其余全部 already_claimed', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '并发抢单', body: '做点事', provider: 'manual' });
    const results = [];
    // 同步串行模拟竞争窗口：每次都用不同 agent 名抢同一条任务
    for (const agent of ['a1', 'a2', 'a3', 'a4']) {
      try {
        results.push({ agent, ok: true, claim: claimDispatchTask(config, { id: task.id, agent }) });
      } catch (err) {
        results.push({ agent, ok: false, code: err.code });
      }
    }
    const winners = results.filter((r) => r.ok);
    assert.equal(winners.length, 1);
    assert.equal(winners[0].agent, 'a1');
    assert.deepEqual(
      results.slice(1).map((r) => r.code),
      ['already_claimed', 'already_claimed', 'already_claimed'],
    );
    // 成功者拿到 claimToken，回执要靠它证明身份
    assert.ok(winners[0].claim.claimToken);
  } finally {
    cleanup(config);
  }
});

test('续领沿用原 claimToken，不会因为再领一次而换令牌', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '续领', body: '做点事', provider: 'manual' });
    const first = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    const again = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    assert.equal(again.resumed, true);
    assert.equal(again.claimToken, first.claimToken);
    assert.equal(again.attempt, 1);
  } finally {
    cleanup(config);
  }
});

test('回执所有权：非领取方提交回执被拒绝，领取记录不被改写', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '所有权', body: '做点事', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });

    assert.throws(
      () =>
        completeDispatchTask(config, {
          id: task.id,
          agent: 'someone-else',
          claimToken: claim.claimToken,
          status: 'done',
        }),
      (err) => err.code === 'not_owner',
    );
    const after = JSON.parse(fs.readFileSync(claimFile(config, task.id), 'utf8'));
    assert.equal(after.done, false);
    assert.equal(after.agent, 'trae');

    // 领取方本人可以正常收口
    const done = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae',
      claimToken: claim.claimToken,
      status: 'done',
      note: '已完成',
    });
    assert.equal(done.done, true);
    assert.equal(done.status, 'done');
  } finally {
    cleanup(config);
  }
});

test('回执令牌不匹配时拒绝收口，避免旧回执覆盖新一次领取', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '令牌', body: '做点事', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    assert.throws(
      () =>
        completeDispatchTask(config, {
          id: task.id,
          agent: 'trae',
          claimToken: 'stale-token',
          status: 'done',
        }),
      (err) => err.code === 'claim_mismatch',
    );
    const ok = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae',
      claimToken: claim.claimToken,
      status: 'failed',
      note: '执行失败',
    });
    assert.equal(ok.status, 'failed');
  } finally {
    cleanup(config);
  }
});