/**
 * R08 补充回归测试：管理面动作（删除派单）也不能绕过所有权，且必须留痕。
 *
 * 删除会连 claim 记录一起抹掉，等价于注销一次可能仍然有效的租约。
 * 因此：
 *  - 调用方带凭证时必须严格匹配持有者与令牌，错令牌 / 他人令牌一律拒绝；
 *  - 未带凭证时按管理操作处理（GUI 删除按钮的既有语义），但必须写入
 *    dispatch/admin-operations.jsonl 可追踪记录，并在返回值里标记 adminOperation；
 *  - 已结束的领取不受影响，不产生噪音审计；
 *  - 不存在的任务仍返回 task_not_found，不写审计。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claimDispatchTask, completeDispatchTask, deleteDispatchTask, dispatchTask } from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r08-admin-'));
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

function auditFile(config) {
  return path.join(config.dataDir, 'dispatch', 'admin-operations.jsonl');
}

function readAudit(config) {
  const file = auditFile(config);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

test('删除他人进行中的任务：凭证不匹配必须拒绝，状态与文件保持原样', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '删除竞争', body: 'x', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });

    // 别的 Agent 拿着自己的名字来删：不是持有者
    assert.throws(
      () => deleteDispatchTask(config, { id: task.id, agent: 'codex', claimToken: claim.claimToken }),
      (err) => err.code === 'not_owner',
    );
    // 冒充持有者但令牌是过期/伪造的：令牌不匹配
    assert.throws(
      () => deleteDispatchTask(config, { id: task.id, agent: 'trae', claimToken: 'forged-token' }),
      (err) => err.code === 'claim_mismatch',
    );
    assert.ok(fs.existsSync(path.join(config.dataDir, 'dispatch', `${task.id}.md`)), '被拒后正文必须还在');
    assert.ok(fs.existsSync(claimFile(config, task.id)), '被拒后领取记录必须还在');
    assert.equal(readAudit(config).length, 0, '被拒绝的删除不得写审计');
  } finally {
    cleanup(config);
  }
});

test('持有者带对凭证可以删自己的任务，并明确标记为管理操作', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '自查删除', body: 'x', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });

    const res = deleteDispatchTask(config, {
      id: task.id,
      agent: 'trae',
      claimToken: claim.claimToken,
    });
    assert.equal(res.count, 2);
    assert.equal(res.adminOperation, true);
    assert.deepEqual(res.revokedClaim, { agent: 'trae' });
    assert.equal(fs.existsSync(claimFile(config, task.id)), false);

    const audit = readAudit(config);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].operation, 'delete-task');
    assert.equal(audit[0].id, task.id);
    assert.equal(audit[0].agent, 'trae');
    assert.equal(audit[0].credentialVerified, true);
    assert.equal(audit[0].previous.agent, 'trae');
  } finally {
    cleanup(config);
  }
});

test('不带凭证的删除按管理操作放行，但必须留下可追踪记录', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '管理删除', body: 'x', provider: 'manual' });
    const claim = claimDispatchTask(config, { id: task.id, agent: 'claude-code' });

    const res = deleteDispatchTask(config, { id: task.id });
    assert.equal(res.count, 2);
    assert.equal(res.adminOperation, true);
    assert.deepEqual(res.revokedClaim, { agent: 'claude-code' });

    const audit = readAudit(config);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].credentialVerified, false);
    assert.equal(audit[0].previous.agent, 'claude-code');
    assert.equal(audit[0].previous.claimToken, claim.claimToken);
    assert.equal(typeof audit[0].at, 'string');
    assert.ok(audit[0].pid > 0);
  } finally {
    cleanup(config);
  }
});

test('已完成领取的删除不产生管理审计，force 显式管理也不校验凭证', () => {
  const config = mkConfig();
  try {
    const doneTask = dispatchTask(config, { title: '已完成', body: 'x', provider: 'manual' });
    const doneClaim = claimDispatchTask(config, { id: doneTask.id, agent: 'trae' });
    completeDispatchTask(config, {
      id: doneTask.id,
      agent: 'trae',
      claimToken: doneClaim.claimToken,
      status: 'done',
    });
    const doneRes = deleteDispatchTask(config, { id: doneTask.id });
    assert.equal(doneRes.adminOperation, false);
    assert.equal(doneRes.revokedClaim, null);
    assert.equal(readAudit(config).length, 0, '已结束的领取不写噪音审计');

    const forceTask = dispatchTask(config, { title: '强制', body: 'x', provider: 'manual' });
    claimDispatchTask(config, { id: forceTask.id, agent: 'trae' });
    // force 是人工兜底：即便带了错误令牌也不再校验，但同样留痕
    const forceRes = deleteDispatchTask(config, {
      id: forceTask.id,
      agent: 'codex',
      claimToken: 'whatever',
      force: true,
    });
    assert.equal(forceRes.count, 2);
    assert.equal(forceRes.adminOperation, false);
  } finally {
    cleanup(config);
  }
});

test('不存在的任务删除仍然 task_not_found，不写审计', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '存在', body: 'x', provider: 'manual' });
    deleteDispatchTask(config, { id: task.id });
    assert.throws(
      () => deleteDispatchTask(config, { id: task.id }),
      (err) => err.code === 'task_not_found',
    );
    assert.equal(readAudit(config).length, 0);
  } finally {
    cleanup(config);
  }
});
