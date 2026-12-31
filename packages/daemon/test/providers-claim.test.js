/**
 * providers.js 领取派单（claimDispatchTask）单元测试。
 *
 * 覆盖：无派单时报错、先派先做（FIFO）领取、领取记录落盘、重复领取拦截、
 * force 强制重领、provider 过滤、按 id 领取、listDispatchTasks 回显领取状态。
 *
 * 全部使用 node:test + node:assert，零第三方依赖，只在系统临时目录内造数据。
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
  listDispatchTasks,
} from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-claim-'));
  return { dataDir };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

test('未派发过任务时领取返回 no_task', () => {
  const config = mkConfig();
  try {
    assert.throws(
      () => claimDispatchTask(config),
      (err) => err.code === 'no_task',
    );
  } finally {
    cleanup(config);
  }
});

test('按最新优先领取，领取记录落盘，未回执时再领为续领，回执后返回 no_pending_task', async () => {
  const config = mkConfig();
  try {
    const first = dispatchTask(config, { title: '任务一', body: '新建空文件夹', provider: 'manual' });
    await new Promise((r) => setTimeout(r, 20));
    const second = dispatchTask(config, { title: '任务二', body: '写一个 README', provider: 'manual' });

    const a = claimDispatchTask(config, { agent: 'trae' });
    assert.equal(a.id, second.id);
    assert.equal(a.title, '任务二');
    assert.equal(a.body.trim(), '写一个 README');
    assert.equal(a.agent, 'trae');
    assert.equal(a.resumed, false);

    const claimFile = path.join(config.dataDir, 'dispatch', `${second.id}.claim.json`);
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
    assert.equal(claim.id, second.id);
    assert.equal(claim.agent, 'trae');
    assert.equal(claim.done, false);
    assert.ok(claim.claimedAt);

    const b = claimDispatchTask(config);
    assert.equal(b.id, first.id);

    // 两条都已领取但都没回执：不再报「没有待领取」，而是续领自己未完成的最新一条，避免任务卡死
    const resumed = claimDispatchTask(config, { agent: 'trae' });
    assert.equal(resumed.id, second.id);
    assert.equal(resumed.resumed, true);

    completeDispatchTask(config, { id: first.id, agent: 'trae', claimToken: b.claimToken, note: '已完成' });
    completeDispatchTask(config, { id: second.id, agent: 'trae', claimToken: a.claimToken, note: '已完成' });

    assert.throws(
      () => claimDispatchTask(config, { agent: 'trae' }),
      (err) => err.code === 'no_pending_task',
    );
  } finally {
    cleanup(config);
  }
});

test('已领取的任务被其他人按 id 领取返回 already_claimed，本人可续领，force 可重领', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '任务三', body: '跑测试', provider: 'manual' });
    const first = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    assert.equal(first.id, task.id);

    assert.throws(
      () => claimDispatchTask(config, { id: task.id, agent: 'codex' }),
      (err) => err.code === 'already_claimed' && err.claimState?.agent === 'trae',
    );

    const own = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    assert.equal(own.resumed, true);

    const again = claimDispatchTask(config, { id: task.id, agent: 'codex', force: true });
    assert.equal(again.agent, 'codex');
    const claim = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'dispatch', `${task.id}.claim.json`), 'utf8'));
    assert.equal(claim.agent, 'codex');
  } finally {
    cleanup(config);
  }
});

test('completeDispatchTask 落盘回执，已完成任务不再续领', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '任务七', body: 'x', provider: 'manual' });
    const claimed = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    const done = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae',
      claimToken: claimed.claimToken,
      note: '建好了',
    });
    assert.equal(done.done, true);
    assert.equal(done.status, 'done');
    assert.equal(done.note, '建好了');
    assert.throws(
      () => claimDispatchTask(config, { agent: 'trae' }),
      (err) => err.code === 'no_pending_task',
    );
    assert.throws(
      () => completeDispatchTask(config, { id: 't_nope' }),
      (err) => err.code === 'task_not_found',
    );
  } finally {
    cleanup(config);
  }
});

test('provider 过滤只在同类任务里领，其它 provider 视为无待领取', () => {
  const config = mkConfig();
  try {
    const t = dispatchTask(config, { title: '任务四', body: 'x', provider: 'manual' });
    assert.throws(
      () => claimDispatchTask(config, { provider: 'codex' }),
      (err) => err.code === 'no_pending_task',
    );
    const got = claimDispatchTask(config, { provider: 'manual' });
    assert.equal(got.id, t.id);
  } finally {
    cleanup(config);
  }
});

test('按不存在的 id 领取返回 task_not_found', () => {
  const config = mkConfig();
  try {
    dispatchTask(config, { title: '任务五', body: 'x', provider: 'manual' });
    assert.throws(
      () => claimDispatchTask(config, { id: 't_not_exist' }),
      (err) => err.code === 'task_not_found',
    );
  } finally {
    cleanup(config);
  }
});

test('listDispatchTasks 回显领取状态', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '任务六', body: 'x', provider: 'manual' });
    let list = listDispatchTasks(config);
    assert.equal(list.tasks[0].claimState, null);

    claimDispatchTask(config, { id: task.id });
    list = listDispatchTasks(config);
    assert.equal(list.tasks[0].claimState.id, task.id);
    assert.equal(list.tasks[0].claimState.agent, 'trae');
  } finally {
    cleanup(config);
  }
});

test('listDispatchTasks 回显完成状态：done/status/completedAt 齐全，界面才能区分「已完成」与「已领取」', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '任务八', body: 'x', provider: 'manual' });
    const claimed = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    let state = listDispatchTasks(config).tasks[0].claimState;
    assert.equal(state.done, false);
    assert.equal(state.completedAt, undefined);

    completeDispatchTask(config, {
      id: task.id,
      agent: 'trae',
      claimToken: claimed.claimToken,
      status: 'done',
    });
    state = listDispatchTasks(config).tasks[0].claimState;
    assert.equal(state.done, true);
    assert.equal(state.status, 'done');
    assert.ok(state.completedAt);
    const completedAt = state.completedAt;

    // 已回执的任务重复回执必须幂等：结论与完成时间都不变（升级要求 9.3 幂等性）
    const again = completeDispatchTask(config, {
      id: task.id,
      agent: 'trae',
      claimToken: claimed.claimToken,
      status: 'failed',
      note: '报错',
    });
    assert.equal(again.idempotent, true);
    state = listDispatchTasks(config).tasks[0].claimState;
    assert.equal(state.status, 'done');
    assert.equal(state.completedAt, completedAt);
  } finally {
    cleanup(config);
  }
});

test('deleteDispatchTask 连正文与领取记录一起删干净，重复删除返回 task_not_found', () => {
  const config = mkConfig();
  try {
    const keep = dispatchTask(config, { title: '保留', body: 'x', provider: 'manual' });
    const task = dispatchTask(config, { title: '待删', body: 'x', provider: 'manual' });
    claimDispatchTask(config, { id: task.id, agent: 'trae' });

    const dir = path.join(config.dataDir, 'dispatch');
    const md = path.join(dir, `${task.id}.md`);
    const claim = path.join(dir, `${task.id}.claim.json`);
    assert.ok(fs.existsSync(md));
    assert.ok(fs.existsSync(claim));

    const res = deleteDispatchTask(config, { id: task.id });
    assert.equal(res.id, task.id);
    assert.equal(res.count, 2);
    assert.equal(fs.existsSync(md), false);
    assert.equal(fs.existsSync(claim), false);

    const list = listDispatchTasks(config);
    assert.deepEqual(
      list.tasks.map((t) => t.id),
      [keep.id],
    );

    assert.throws(
      () => deleteDispatchTask(config, { id: task.id }),
      (err) => err.code === 'task_not_found',
    );
    assert.throws(
      () => deleteDispatchTask(config, { id: '' }),
      (err) => err.code === 'task_not_found',
    );
    // id 里的路径穿越字符被白名单过滤，不会越界删到 dispatch 目录之外
    assert.throws(
      () => deleteDispatchTask(config, { id: '../../secret' }),
      (err) => err.code === 'task_not_found',
    );
    assert.ok(fs.existsSync(path.join(dir, `${keep.id}.md`)));
  } finally {
    cleanup(config);
  }
});
