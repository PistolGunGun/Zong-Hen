import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createTask,
  ensureTaskStatus,
  getTask,
  listTasks,
  patchTask,
  replayTasks,
  TASK_STATUS,
  taskStats,
  transitionTask,
} from '../src/tasks.js';

function tmpConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-tasks-'));
  return { dataDir };
}

test('任务从 created 到 queued 合法，越级到 completed 被拒绝', () => {
  const config = tmpConfig();
  const task = createTask(config, { title: '实现登录页', taskType: 'dispatch', assignedAgent: 'trae' });
  assert.equal(task.status, TASK_STATUS.CREATED);

  const queued = transitionTask(config, task.taskId, TASK_STATUS.QUEUED, { reason: 'dispatch' });
  assert.equal(queued.status, TASK_STATUS.QUEUED);

  assert.throws(
    () => transitionTask(config, task.taskId, TASK_STATUS.COMPLETED, { reason: '偷跑' }),
    (err) => err.code === 'illegal_transition' && err.from === 'queued' && err.to === 'completed',
  );
});

test('每次状态转换都留下带原因的历史', () => {
  const config = tmpConfig();
  const task = createTask(config, { title: '修 ESLint', taskType: 'dispatch' });
  transitionTask(config, task.taskId, TASK_STATUS.QUEUED, { reason: 'dispatch' });
  transitionTask(config, task.taskId, TASK_STATUS.CLAIMED, { reason: 'claim:tok' });
  const done = transitionTask(config, task.taskId, TASK_STATUS.RUNNING, { reason: 'start' });

  assert.deepEqual(
    done.history.map((h) => h.status),
    ['created', 'queued', 'claimed', 'running'],
  );
  assert.equal(done.history[2].reason, 'claim:tok');
  assert.ok(done.startedAt, 'running 时补充 startedAt');
});

test('重复推进到已达状态不报错也不重复记历史', () => {
  const config = tmpConfig();
  const task = createTask(config, { title: '重复推进', taskType: 'dispatch' });
  ensureTaskStatus(config, task.taskId, TASK_STATUS.QUEUED, { reason: 'dispatch' });
  const again = ensureTaskStatus(config, task.taskId, TASK_STATUS.QUEUED, { reason: 'dispatch' });
  assert.equal(again.status, TASK_STATUS.QUEUED);
  assert.equal(again.history.filter((h) => h.status === TASK_STATUS.QUEUED).length, 1);
});

test('patchTask 只接受白名单字段，绕过状态机改 status 无效', () => {
  const config = tmpConfig();
  const task = createTask(config, { title: '补证据', taskType: 'dispatch' });
  const patched = patchTask(config, task.taskId, {
    headCommit: 'abc1234',
    leaseExpiresAt: '2026-12-30T12:00:00.000Z',
    status: 'completed', // 非白名单，必须被忽略
    taskId: 'hacked',
  });
  assert.equal(patched.headCommit, 'abc1234');
  assert.equal(patched.leaseExpiresAt, '2026-12-30T12:00:00.000Z');
  assert.equal(patched.status, TASK_STATUS.CREATED);
  assert.equal(patched.taskId, task.taskId);
});

test('未知状态与不存在的任务都显式报错，不静默成功', () => {
  const config = tmpConfig();
  const task = createTask(config, { title: '异常路径', taskType: 'dispatch' });
  assert.throws(
    () => transitionTask(config, task.taskId, 'done', {}),
    (err) => err.code === 'invalid_status',
  );
  assert.throws(
    () => transitionTask(config, 'task_not_exist', TASK_STATUS.QUEUED, {}),
    (err) => err.code === 'task_not_found',
  );
});

test('事件流重放后状态与统计保持，脏行被跳过', () => {
  const config = tmpConfig();
  const a = createTask(config, { title: 'A', taskType: 'dispatch' });
  const b = createTask(config, { title: 'B', taskType: 'dispatch' });
  transitionTask(config, a.taskId, TASK_STATUS.QUEUED, { reason: 'dispatch' });
  transitionTask(config, b.taskId, TASK_STATUS.QUEUED, { reason: 'dispatch' });
  transitionTask(config, b.taskId, TASK_STATUS.CANCELLED, { reason: '用户取消' });

  fs.appendFileSync(path.join(config.dataDir, 'task-events.jsonl'), '{"broken":\n', 'utf8');

  const replay = replayTasks(config);
  assert.equal(replay.get(a.taskId).status, TASK_STATUS.QUEUED);
  assert.equal(replay.get(b.taskId).status, TASK_STATUS.CANCELLED);

  const stats = taskStats(config);
  assert.equal(stats.queued, 1);
  assert.equal(stats.cancelled, 1);
  assert.equal(getTask(config, b.taskId).history.at(-1).reason, '用户取消');

  const cancelled = listTasks(config, { status: TASK_STATUS.CANCELLED });
  assert.deepEqual(cancelled.map((t) => t.title), ['B']);
});