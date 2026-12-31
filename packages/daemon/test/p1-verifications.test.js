import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  getVerification,
  listVerifications,
  recordVerification,
  statusOf,
  verifyAndRecord,
  VERIFY_STATUS,
} from '../src/verifications.js';

function tempConfig(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-verify-'));
  return {
    workspace: dir,
    dataDir: dir,
    verify: { timeoutMs: 10000, commands: [] },
    ...extra,
  };
}

test('statusOf 区分通过、失败、跳过与超时', () => {
  assert.equal(statusOf({ ok: true, results: [] }), VERIFY_STATUS.PASSED);
  assert.equal(statusOf({ ok: false, results: [{ code: 1 }] }), VERIFY_STATUS.FAILED);
  assert.equal(statusOf({ skipped: true, results: [] }), VERIFY_STATUS.SKIPPED);
  // 超时不能被算成普通失败，否则会被当成「测试不通过」误导修复方向
  assert.equal(statusOf({ ok: false, results: [{ code: 124 }] }), VERIFY_STATUS.TIMEOUT);
  assert.equal(statusOf(null), VERIFY_STATUS.FAILED);
});

test('记录写入台账后可按 taskId 与 commit 查回', () => {
  const config = tempConfig();
  const entry = recordVerification(config, {
    taskId: 't-001',
    commit: 'abc123',
    commands: [{ name: 'test', command: 'npm' }],
    exitCodes: [0],
    stdout: 'ok',
    durationMs: 12,
    status: VERIFY_STATUS.PASSED,
  });

  assert.ok(entry.verificationId);
  assert.equal(entry.status, VERIFY_STATUS.PASSED);
  assert.deepEqual(entry.commands, ['test']);

  const byTask = listVerifications(config, { taskId: 't-001' });
  assert.equal(byTask.length, 1);
  assert.equal(byTask[0].verificationId, entry.verificationId);

  assert.equal(listVerifications(config, { taskId: 't-999' }).length, 0);
  assert.equal(listVerifications(config, { commit: 'abc123' }).length, 1);
  assert.equal(getVerification(config, entry.verificationId).commit, 'abc123');
});

test('非法状态落库时归一到失败，不伪造通过', () => {
  const config = tempConfig();
  const entry = recordVerification(config, { taskId: 't-002', status: 'okay' });
  assert.equal(entry.status, VERIFY_STATUS.FAILED);
});

test('台账坏行被跳过且新记录倒序在前', () => {
  const config = tempConfig();
  fs.writeFileSync(path.join(config.dataDir, 'verifications.jsonl'), '{"broken":\n', 'utf8');
  recordVerification(config, { taskId: 't-003', status: VERIFY_STATUS.PASSED });
  recordVerification(config, { taskId: 't-003', status: VERIFY_STATUS.FAILED });

  const rows = listVerifications(config, { taskId: 't-003' });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, VERIFY_STATUS.FAILED);
});

test('verifyAndRecord 未配置命令时如实记为跳过并写 commit 字段', async () => {
  const config = tempConfig();
  const entry = await verifyAndRecord(config, {});
  assert.equal(entry.status, VERIFY_STATUS.SKIPPED);
  assert.equal(entry.commit, null);
  assert.ok(entry.note);
  assert.equal(listVerifications(config, { limit: 5 }).length, 1);
});