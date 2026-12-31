/**
 * R32 回归测试：验证子进程必须区分「正常退出 0」「正常退出非 0」「信号终止」「超时」
 * 「spawn 失败」「状态无法确认」。
 *
 * 旧实现 `resolve({ code: code ?? 0 })`：被 SIGTERM / SIGKILL 杀掉时 close 事件的 code 为 null，
 * 归一成 0 之后 verifyIn 判 `ok = true`，verifications.statusOf 再判 PASSED，门禁据此解除阻塞
 * ——整条链路都在把「被杀掉的验证」当成「验证通过」。
 *
 * 现在统一返回 { exitCode, signal, timedOut, spawnError, stdout, stderr }，
 * code 仅作旧调用方兼容字段；只有 exitCode === 0 且无信号、无超时、无 spawn 错误才算通过。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_RULES_PATH } from '../../core/protocol.js';
import { verifyIn } from '../src/worktree.js';

const NODE = process.execPath;

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r32-${tag}-`));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function mkConfig(workspace) {
  const dataDir = path.join(workspace, '.zonghen');
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    workspace,
    dataDir,
    host: '127.0.0.1',
    port: 0,
    token: '',
    heuristics: { enabled: true },
    static: { enabled: false, commands: [], timeoutMs: 15000 },
    llm: { enabled: false, apiKey: '', model: '', baseUrl: 'http://127.0.0.1:1/v1', timeoutMs: 3000 },
    assistant: { enabled: true },
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker', 'major'] },
    budget: { maxLlmCallsPerHour: 60, maxLlmTokensPerHour: 200000, maxConcurrentTasks: 8 },
    loop: { autoResolve: true },
    context: { enabled: false, radius: 1, maxChars: 6000 },
    review: {},
    verify: { commands: [], timeoutMs: 15000 },
  };
}

async function run(commands, timeoutMs = 15000) {
  const ws = mkTmp('run');
  const config = mkConfig(ws);
  config.verify = { commands, timeoutMs };
  try {
    const result = await verifyIn(config, null, { repoRoot: ws });
    return { result, first: result.results[0] };
  } finally {
    rmTmp(ws);
  }
}

const nodeCmd = (args, extra = {}) => ({ name: 'node', command: NODE, args, ...extra });

test('R32-A exitCode 0 → 通过，且 signal / timedOut / spawnError 为空', async () => {
  const { result, first } = await run([nodeCmd(['-e', 'process.exit(0)'])]);
  assert.equal(first.exitCode, 0);
  assert.equal(first.code, 0);
  assert.equal(first.signal, null);
  assert.equal(first.timedOut, false);
  assert.equal(first.spawnError, null);
  assert.equal(first.ok, true);
  assert.equal(result.ok, true);
});

test('R32-B exitCode 非 0 → 失败，语义保持', async () => {
  const { result, first } = await run([nodeCmd(['-e', 'process.exit(3)'])]);
  assert.equal(first.exitCode, 3);
  assert.equal(first.code, 3, '正常退出码语义不变');
  assert.equal(first.ok, false);
  assert.equal(result.ok, false);
});

test('R32-C 被信号终止 → exitCode 不得被补成 0', async () => {
  const { result, first } = await run([nodeCmd(['-e', "process.kill(process.pid, 'SIGTERM')"])]);
  assert.equal(first.ok, false, '信号终止必须判为失败');
  assert.notEqual(first.exitCode, 0, '绝不允许把 null 归一成 0');
  assert.equal(first.timedOut, false);
  assert.equal(result.ok, false);
});

test('R32-D 超时 → timedOut 为真、exitCode 为 null，且不是通过', async () => {
  const { result, first } = await run([nodeCmd(['-e', 'setTimeout(() => {}, 5000)'])], 300);
  assert.equal(first.timedOut, true);
  assert.equal(first.exitCode, null);
  assert.equal(first.code, 124, 'code 124 保留给 statusOf 判 TIMEOUT');
  assert.equal(first.ok, false);
  assert.equal(result.ok, false);
});

test('R32-E spawn 失败 → spawnError 非空、exitCode 为 null，且不是通过', async () => {
  const { result, first } = await run([
    { name: 'missing', command: 'zonghen-r32-binary-that-does-not-exist', args: [] },
  ]);
  assert.equal(first.ok, false);
  assert.equal(first.exitCode, null);
  assert.ok(first.spawnError, '必须带上 spawn 失败原因');
  assert.ok(first.code === 126 || first.code === 127);
  assert.equal(result.ok, false);
});

test('R32-F blocking:false 时失败不中断后续命令，但整体仍判失败', async () => {
  const { result } = await run([
    nodeCmd(['-e', 'process.exit(2)'], { blocking: false }),
    nodeCmd(['-e', 'process.exit(0)']),
  ]);
  assert.equal(result.results.length, 2, '非阻塞命令失败后仍要跑完后续命令');
  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[1].ok, true);
  assert.equal(result.ok, false);
});

test('R32-G 阻塞命令失败后不再执行后续命令', async () => {
  const { result } = await run([
    nodeCmd(['-e', 'process.exit(1)']),
    nodeCmd(['-e', 'process.exit(0)']),
  ]);
  assert.equal(result.results.length, 1);
  assert.equal(result.ok, false);
});

test('R32-H 重复 close / error 事件只结算一次，结果不被后到的 0 覆盖', async () => {
  // 不存在的可执行会先触发 error 再触发 close；若结算不幂等，close 的 code 可能把失败改成成功
  const { first } = await run([
    { name: 'missing-dup', command: 'zonghen-r32-another-missing-binary', args: [] },
  ]);
  assert.equal(first.ok, false);
  assert.notEqual(first.exitCode, 0);
});
