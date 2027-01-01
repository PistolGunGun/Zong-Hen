/**
 * R43-A 回归测试：验证命令输出必须受硬上限约束。
 *
 * 旧实现里 worktree.js.runSpawn() 与 checkers.js.runCommand() 都是
 * `stdout += d.toString()` 无界累加，既没有单流上限也没有合计上限，超限后也不停止缓存。
 * 验证命令一旦持续输出，缓存会一路涨到 V8 字符串上限抛 RangeError；
 * 该异常不在 Promise 链上，最终由 daemon 的 uncaughtException 兜住并致命退出，
 * 台账来不及落盘，任务卡在 verifying。
 *
 * 现在的约束：
 *  - 按字节计费（不是字符串 length）；
 *  - 三个限额：stdout、stderr、stdout+stderr 合计；
 *  - 超限即停写，状态在 data 回调内同步置位，不依赖 close/error/timeout 顺序；
 *  - 超限结果既不是 ok:true，也不允许被解析成「零问题」；
 *  - 截断落在完整 UTF-8 字符边界上。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_RULES_PATH, ENGINE_STATUS } from '../../core/protocol.js';
import { verifyIn } from '../src/worktree.js';
import { runStatic } from '../src/checkers.js';
import { VERIFY_STATUS, statusOf } from '../src/verifications.js';
import {
  OUTPUT_LIMIT_CODE,
  OUTPUT_LIMIT_DEFAULTS,
  createOutputBudget,
  resolveOutputLimits,
  truncateAtCharBoundary,
} from '../src/output-limit.js';

const NODE = process.execPath;
const KiB = 1024;

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r43-${tag}-`));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function mkConfig(workspace, over = {}) {
  const dataDir = path.join(workspace, '.zonghen');
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    workspace,
    dataDir,
    host: '127.0.0.1',
    port: 0,
    token: '',
    heuristics: { enabled: true },
    static: { enabled: true, autoDetect: false, commands: [], timeoutMs: 20000, ...(over.static || {}) },
    llm: { enabled: false, apiKey: '', model: '', baseUrl: 'http://127.0.0.1:1/v1', timeoutMs: 3000 },
    assistant: { enabled: true },
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker', 'major'] },
    budget: { maxLlmCallsPerHour: 60, maxLlmTokensPerHour: 200000, maxConcurrentTasks: 8 },
    loop: { autoResolve: true },
    context: { enabled: false, radius: 1, maxChars: 6000 },
    review: {},
    verify: { commands: [], timeoutMs: 20000, ...(over.verify || {}) },
  };
}

function writeScript(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

/** 跑一次 verifyIn，返回 result 与第一条命令结果 */
async function runVerify(verify) {
  const ws = mkTmp('verify');
  const config = mkConfig(ws, { verify });
  try {
    const result = await verifyIn(config, null, { repoRoot: ws });
    return { result, first: result.results[0] };
  } finally {
    rmTmp(ws);
  }
}

/** 跑一次 runStatic（显式 commands，不走自动探测） */
async function runStaticWith(dir, staticCfg, change = {}) {
  const config = mkConfig(dir, { static: { autoDetect: false, ...staticCfg } });
  return runStatic(config, { file: 'src/bad.js', rootPath: dir, ...change });
}

const nodeCmd = (script, extra = {}) => ({ name: 'node', command: NODE, args: ['-e', script], ...extra });

/* ------------------------------------------------------------------ */
/* runSpawn（worktree.verifyIn）：A01 - A12                            */
/* ------------------------------------------------------------------ */

test('R43-A-01 正常小输出不受限额影响，仍判通过', async () => {
  const { result, first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('ok');process.exit(0)")],
    timeoutMs: 20000,
  });
  assert.equal(first.limitExceeded, false);
  assert.equal(first.outputLimit, null);
  assert.equal(first.ok, true);
  assert.equal(result.ok, true);
  assert.deepEqual(first.outputBytes, { stdout: 2, stderr: 0, total: 2 });
});

test('R43-A-02 stdout 超过单流上限：识别为超限并停止缓存', async () => {
  const limits = { stdoutBytes: KiB, stderrBytes: KiB, totalBytes: 4 * KiB };
  const { result, first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('x'.repeat(4096));")],
    timeoutMs: 20000,
    outputLimits: limits,
  });
  assert.equal(first.limitExceeded, true);
  assert.equal(first.outputLimit, OUTPUT_LIMIT_CODE);
  assert.ok(first.outputBytes.stdout <= limits.stdoutBytes, 'stdout 缓存不得超过单流上限');
  assert.ok(first.outputBytes.total <= limits.totalBytes, '合计缓存不得超过合计上限');
  assert.equal(first.ok, false);
  assert.equal(result.ok, false);
});

test('R43-A-03 stderr 超过单流上限：同样识别为超限', async () => {
  const limits = { stdoutBytes: 2 * KiB, stderrBytes: 512, totalBytes: 8 * KiB };
  const { first } = await runVerify({
    commands: [nodeCmd("process.stderr.write('e'.repeat(4096));")],
    timeoutMs: 20000,
    outputLimits: limits,
  });
  assert.equal(first.limitExceeded, true);
  assert.ok(first.outputBytes.stderr <= limits.stderrBytes);
  assert.equal(first.outputBytes.stdout, 0);
});

test('R43-A-04 stdout 与 stderr 各自未超限，合计超限也要拦住', async () => {
  const limits = { stdoutBytes: 4 * KiB, stderrBytes: 4 * KiB, totalBytes: 3 * KiB };
  const { first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('a'.repeat(2048));process.stderr.write('b'.repeat(2048));")],
    timeoutMs: 20000,
    outputLimits: limits,
  });
  assert.equal(first.limitExceeded, true);
  assert.ok(first.outputBytes.stdout < 2048 || first.outputBytes.stderr < 2048, '合计额度应当先被用尽');
  assert.ok(first.outputBytes.total <= limits.totalBytes);
});

test('R43-A-05 退出码 0 但输出超限：不得判成验证通过', async () => {
  const limits = { stdoutBytes: 256, stderrBytes: 256, totalBytes: KiB };
  const { result, first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('x'.repeat(65536));process.exit(0)")],
    timeoutMs: 20000,
    outputLimits: limits,
  });
  assert.equal(first.exitCode, 0, '进程本身是正常退出');
  assert.equal(first.timedOut, false);
  assert.equal(first.spawnError, null);
  assert.equal(first.ok, false, '输出证据不完整，不能算通过');
  assert.equal(result.ok, false);
  assert.equal(statusOf(result), VERIFY_STATUS.FAILED);
});

test('R43-A-06 超限后缓存不再增长：输出远大于上限时缓存贴住上限', async () => {
  const limits = { stdoutBytes: 8 * KiB, stderrBytes: 8 * KiB, totalBytes: 12 * KiB };
  const { first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('x'.repeat(4 * 1024 * 1024));")],
    timeoutMs: 30000,
    outputLimits: limits,
  });
  assert.equal(first.limitExceeded, true);
  assert.ok(first.outputBytes.stdout <= 8 * KiB, `实际缓存 ${first.outputBytes.stdout} 超过上限`);
  assert.ok(first.outputBytes.total <= 12 * KiB);
});

test('R43-A-07 截断落在完整 UTF-8 字符边界，不留替换字符碎片', async () => {
  // 每个汉字 3 字节；1022 字节切不出整数个汉字，必须回退到 1020
  const limits = { stdoutBytes: 1022, stderrBytes: KiB, totalBytes: 8 * KiB };
  const { first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('\\u4e2d'.repeat(500));")],
    timeoutMs: 20000,
    outputLimits: limits,
  });
  assert.equal(first.limitExceeded, true);
  assert.equal(first.outputBytes.stdout % 3, 0, '缓存字节数应是完整汉字的整数倍');
  assert.ok(!first.output.includes('\uFFFD'), '截断后不应出现 U+FFFD');
  assert.match(first.output, /^\u4e2d+$/);
});

test('R43-A-08 限额按字节统计，不按字符串长度统计', async () => {
  // 2000 个汉字 = 6000 字节；按 length 统计只有 2000，「不会超限」，按字节必须超限
  const limits = { stdoutBytes: 2048, stderrBytes: 2048, totalBytes: 16 * KiB };
  const { first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('\\u4e2d'.repeat(2000));")],
    timeoutMs: 20000,
    outputLimits: limits,
  });
  assert.equal(first.limitExceeded, true);
  assert.ok(first.outputBytes.stdout <= 2048);
});

test('R43-A-09 超时场景下缓存同样受硬上限约束', async () => {
  const limits = { stdoutBytes: 128 * KiB, stderrBytes: 8 * KiB, totalBytes: 192 * KiB };
  const { first } = await runVerify({
    commands: [nodeCmd("setInterval(() => process.stdout.write('y'.repeat(50000)), 5);")],
    timeoutMs: 400,
    outputLimits: limits,
  });
  assert.equal(first.timedOut, true);
  assert.equal(first.code, 124);
  assert.equal(first.limitExceeded, true, '持续输出在超时前就该撞上硬上限');
  assert.ok(first.outputBytes.total <= 192 * KiB);
});

test('R43-A-10 超时优先于超限：状态仍是 TIMEOUT，且 stderr 标注超时', async () => {
  // 限额刻意设得很小：缓存总量只有几百字节，展示串不会被 slice(0,4000) 截掉尾巴
  const limits = { stdoutBytes: 512, stderrBytes: 512, totalBytes: KiB };
  const { result, first } = await runVerify({
    commands: [nodeCmd("setInterval(() => process.stdout.write('z'.repeat(20000)), 5);")],
    timeoutMs: 300,
    outputLimits: limits,
  });
  assert.equal(first.timedOut, true);
  assert.equal(first.exitCode, null);
  assert.equal(first.code, 124);
  assert.equal(first.ok, false);
  assert.equal(first.limitExceeded, true);
  assert.match(first.output, /\[超时 300ms\]/);
  assert.equal(statusOf(result), VERIFY_STATUS.TIMEOUT);
});

test('R43-A-11 verifyIn 结果携带超限字段，便于上层追溯', async () => {
  const limits = { stdoutBytes: 128, stderrBytes: 128, totalBytes: 512 };
  const { first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('q'.repeat(5000));")],
    timeoutMs: 20000,
    outputLimits: limits,
  });
  assert.equal(typeof first.limitExceeded, 'boolean');
  assert.equal(first.outputLimit, OUTPUT_LIMIT_CODE);
  assert.equal(typeof first.outputBytes.stdout, 'number');
  assert.equal(typeof first.outputBytes.stderr, 'number');
  assert.equal(typeof first.outputBytes.total, 'number');
});

test('R43-A-12 未配置限额时使用默认值（4MiB / 4MiB / 6MiB）', async () => {
  const { first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('ok');process.exit(0)")],
    timeoutMs: 20000,
  });
  assert.deepEqual(resolveOutputLimits(undefined), OUTPUT_LIMIT_DEFAULTS);
  assert.equal(OUTPUT_LIMIT_DEFAULTS.stdoutBytes, 4 * 1024 * 1024);
  assert.equal(OUTPUT_LIMIT_DEFAULTS.stderrBytes, 4 * 1024 * 1024);
  assert.equal(OUTPUT_LIMIT_DEFAULTS.totalBytes, 6 * 1024 * 1024);
  assert.equal(first.limitExceeded, false);
});

/* ------------------------------------------------------------------ */
/* runCommand（checkers.runStatic）：A13 - A16                         */
/* ------------------------------------------------------------------ */

test('R43-A-13 静态检查命令正常输出：照常解析，状态 COMPLETE', async () => {
  const dir = mkTmp('static-ok');
  try {
    const filePath = path.join(dir, 'src', 'bad.js');
    const script = writeScript(
      dir,
      'fake-eslint-ok.js',
      `process.stdout.write(JSON.stringify([{ filePath: ${JSON.stringify(filePath)}, messages: [{ line: 9, column: 1, ruleId: 'r43-sample', severity: 1, message: 'sample' }] }]));`,
    );
    const res = await runStaticWith(dir, {
      commands: [{ name: 'fake', command: NODE, args: [script], parser: 'eslint-json' }],
    });
    assert.equal(res.status, ENGINE_STATUS.COMPLETE);
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].rule, 'r43-sample');
  } finally {
    rmTmp(dir);
  }
});

test('R43-A-14 静态检查命令输出超限：判失败而非「零问题」', async () => {
  const dir = mkTmp('static-over');
  try {
    const script = writeScript(dir, 'fake-eslint-big.js', "process.stdout.write('[' + 'x'.repeat(200000) + ']');");
    const res = await runStaticWith(dir, {
      commands: [{ name: 'big', command: NODE, args: [script], parser: 'eslint-json' }],
      outputLimits: { stdoutBytes: 2 * KiB, stderrBytes: 2 * KiB, totalBytes: 4 * KiB },
    });
    assert.equal(res.findings.length, 0);
    assert.notEqual(res.status, ENGINE_STATUS.COMPLETE, '超限不能被当成检查通过');
    assert.equal(res.status, ENGINE_STATUS.FAILED);
    assert.ok(res.error, '必须带失败原因');
    assert.equal(res.error.code, 'STATIC_OUTPUT_LIMIT_EXCEEDED');
    assert.match(String(res.error.message), new RegExp(OUTPUT_LIMIT_CODE));
    assert.ok(res.notes.some((n) => n.includes(OUTPUT_LIMIT_CODE)));
  } finally {
    rmTmp(dir);
  }
});

test('R43-A-15 输出超限与「没有发现问题」必须可区分', async () => {
  const dir = mkTmp('static-distinct');
  try {
    const okScript = writeScript(dir, 'fake-eslint-empty.js', 'process.stdout.write("[]");');
    const bigScript = writeScript(dir, 'fake-eslint-flood.js', "process.stdout.write('[' + ' '.repeat(100000) + ']');");
    const limits = { stdoutBytes: KiB, stderrBytes: KiB, totalBytes: 2 * KiB };
    const clean = await runStaticWith(dir, {
      commands: [{ name: 'empty', command: NODE, args: [okScript], parser: 'eslint-json' }],
      outputLimits: limits,
    });
    const flood = await runStaticWith(dir, {
      commands: [{ name: 'flood', command: NODE, args: [bigScript], parser: 'eslint-json' }],
      outputLimits: limits,
    });
    // 两者 findings 都为空，但状态必须不同：前者真的没问题，后者根本没跑完
    assert.equal(clean.findings.length, 0);
    assert.equal(flood.findings.length, 0);
    assert.equal(clean.status, ENGINE_STATUS.COMPLETE);
    assert.equal(flood.status, ENGINE_STATUS.FAILED);
    assert.equal(clean.error, null);
    assert.notEqual(flood.error, null);
  } finally {
    rmTmp(dir);
  }
});

test('R43-A-16 静态检查命令超时仍判 TIMEOUT（不被超限逻辑改写）', async () => {
  const dir = mkTmp('static-timeout');
  try {
    const script = writeScript(dir, 'fake-eslint-hang.js', 'setInterval(() => {}, 1000);');
    const res = await runStaticWith(dir, {
      commands: [{ name: 'hang', command: NODE, args: [script], parser: 'eslint-json' }],
      timeoutMs: 400,
    });
    assert.equal(res.status, ENGINE_STATUS.TIMEOUT);
    assert.equal(res.error.code, 'STATIC_TIMEOUT');
    assert.equal(res.findings.length, 0);
  } finally {
    rmTmp(dir);
  }
});

/* ------------------------------------------------------------------ */
/* 预算单元：A17 - A18                                                 */
/* ------------------------------------------------------------------ */

test('R43-A-17 限额可被配置覆盖，非法值回落到默认值', () => {
  assert.deepEqual(resolveOutputLimits({ stdoutBytes: 10, stderrBytes: 20, totalBytes: 30 }), {
    stdoutBytes: 10,
    stderrBytes: 20,
    totalBytes: 30,
  });
  assert.deepEqual(resolveOutputLimits({ stdoutBytes: 0, stderrBytes: -1, totalBytes: 'x' }), OUTPUT_LIMIT_DEFAULTS);
  assert.deepEqual(resolveOutputLimits(null), OUTPUT_LIMIT_DEFAULTS);
  assert.deepEqual(resolveOutputLimits({ stdoutBytes: 1.9 }), {
    stdoutBytes: 1,
    stderrBytes: OUTPUT_LIMIT_DEFAULTS.stderrBytes,
    totalBytes: OUTPUT_LIMIT_DEFAULTS.totalBytes,
  });
});

test('R43-A-18 createOutputBudget：超限即停写，stop 后不再接收，截断不切字符', () => {
  const budget = createOutputBudget({ stdoutBytes: 6, stderrBytes: 4, totalBytes: 8 });
  assert.equal(budget.push('stdout', Buffer.from('abc')), true);
  assert.equal(budget.exceeded, false);
  // 4 字节放进剩余 3 字节：截断后立即置超限
  assert.equal(budget.push('stdout', Buffer.from('defg')), false);
  assert.equal(budget.exceeded, true);
  // 超限之后再来什么都丢掉
  assert.equal(budget.push('stderr', Buffer.from('zzz')), false);
  const snap = budget.snapshot();
  assert.equal(snap.stdout, 'abcdef');
  assert.equal(snap.stderr, '');
  assert.equal(snap.bytes.total, 6);
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);

  // stop 之后一律不再写入
  const budget2 = createOutputBudget({ stdoutBytes: 64, stderrBytes: 64, totalBytes: 128 });
  budget2.push('stdout', Buffer.from('keep'));
  budget2.stop();
  budget2.push('stdout', Buffer.from('drop'));
  assert.equal(budget2.snapshot().stdout, 'keep');
  assert.equal(budget2.snapshot().bytes.total, 4);

  // 字符边界截断
  const buf = Buffer.from('中'.repeat(3), 'utf8'); // 9 字节
  assert.equal(truncateAtCharBoundary(buf, 9).length, 9);
  assert.equal(truncateAtCharBoundary(buf, 8).length, 6, '8 字节切不出整字，回退到 6');
  assert.equal(truncateAtCharBoundary(buf, 7).length, 6);
  assert.equal(truncateAtCharBoundary(buf, 3).length, 3);
  assert.equal(truncateAtCharBoundary(buf, 2).length, 0, '连一个完整字符都放不下就返回空');
  assert.equal(truncateAtCharBoundary(buf, 0).length, 0);
});