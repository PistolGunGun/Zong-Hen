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
  OUTPUT_CACHE_PAGE_BYTES,
  OUTPUT_LIMIT_CODE,
  OUTPUT_LIMIT_DEFAULTS,
  UTF8_MAX_PENDING,
  createOutputBudget,
  resolveOutputLimits,
  splitCompletePrefix,
  truncateAtCharBoundary,
  utf8CharLength,
  utf8SecondByteValid,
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

/* ------------------------------------------------------------------ */
/* F1：UTF-8 跨 Buffer 边界（T01 - T12）                                */
/* ------------------------------------------------------------------ */

test('T01 3 字节字符被拆成两个 Buffer：拼合后完整，不产生替换字符', () => {
  const b = createOutputBudget({ stdoutBytes: 64, stderrBytes: 64, totalBytes: 128 });
  const raw = Buffer.from('中AB', 'utf8'); // E4 B8 AD 41 42
  assert.equal(b.push('stdout', raw.subarray(0, 2)), true);
  // 不完整字符不得进入缓存，也不得计入已保存字节
  assert.equal(b.snapshot().bytes.stdout, 0);
  assert.equal(b.snapshot().pending.stdout, 2);
  assert.equal(b.push('stdout', raw.subarray(2)), true);
  assert.equal(b.snapshot().stdout, '中AB');
  assert.equal(b.snapshot().bytes.stdout, 5);
  assert.ok(!b.snapshot().stdout.includes('\uFFFD'));
});

test('T02 2 字节字符跨 Buffer：é 的 C3 / A9 分两次到达', () => {
  const b = createOutputBudget({ stdoutBytes: 32, stderrBytes: 32, totalBytes: 64 });
  b.push('stdout', Buffer.from([0xc3]));
  assert.equal(b.snapshot().pending.stdout, 1);
  b.push('stdout', Buffer.from([0xa9]));
  assert.equal(b.snapshot().stdout, 'é');
  assert.equal(b.snapshot().bytes.stdout, 2);
  assert.equal(b.snapshot().pending.stdout, 0);
});

test('T03 4 字节字符跨三个 Buffer：😀 分 1 + 2 + 1 字节到达', () => {
  const b = createOutputBudget({ stdoutBytes: 32, stderrBytes: 32, totalBytes: 64 });
  b.push('stdout', Buffer.from([0xf0]));
  b.push('stdout', Buffer.from([0x9f, 0x98]));
  assert.equal(b.snapshot().bytes.stdout, 0, '前半字符不得进缓存');
  b.push('stdout', Buffer.from([0x80]));
  assert.equal(b.snapshot().stdout, '😀');
  assert.equal(b.snapshot().bytes.stdout, 4);
});

test('T04 逐字节推送多字节文本：全部字符完整还原', () => {
  const text = '中文测试';
  const bytes = Buffer.from(text, 'utf8');
  const b = createOutputBudget({ stdoutBytes: 1024, stderrBytes: 1024, totalBytes: 2048 });
  for (let i = 0; i < bytes.length; i += 1) {
    b.push('stdout', bytes.subarray(i, i + 1));
  }
  assert.equal(b.snapshot().stdout, text);
  assert.equal(b.snapshot().bytes.stdout, bytes.length);
  assert.ok(!b.snapshot().stdout.includes('\uFFFD'));
});

test('T05 字符补齐后再接大量数据：内容与字节数都不丢不重', () => {
  const b = createOutputBudget({ stdoutBytes: 4096, stderrBytes: 1024, totalBytes: 8192 });
  b.push('stdout', Buffer.from([0xe4, 0xb8]));
  b.push('stdout', Buffer.from([0xad]));
  b.push('stdout', Buffer.from('x'.repeat(1000)));
  assert.equal(b.snapshot().stdout, `中${'x'.repeat(1000)}`);
  assert.equal(b.snapshot().bytes.stdout, 1003);
});

test('T06 预算恰好容纳一个 3 字节字符：不超限且完整保存', () => {
  const b = createOutputBudget({ stdoutBytes: 3, stderrBytes: 3, totalBytes: 6 });
  assert.equal(b.push('stdout', Buffer.from('中')), true);
  assert.equal(b.snapshot().limitExceeded, false);
  assert.equal(b.snapshot().stdout, '中');
  assert.equal(b.snapshot().bytes.stdout, 3);
});

test('T07 预算只有 2 字节而字符需 3 字节：整体拒绝并触发超限', () => {
  const b = createOutputBudget({ stdoutBytes: 2, stderrBytes: 2, totalBytes: 4 });
  assert.equal(b.push('stdout', Buffer.from('中')), false);
  const snap = b.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(snap.stdout, '', '不得保留半个字符');
  assert.equal(snap.bytes.stdout, 0);
});

test('T08 stdout / stderr 暂存互不干扰', () => {
  const b = createOutputBudget({ stdoutBytes: 64, stderrBytes: 64, totalBytes: 128 });
  b.push('stdout', Buffer.from([0xe4, 0xb8]));
  b.push('stderr', Buffer.from([0xe2, 0x82]));
  assert.equal(b.snapshot().pending.stdout, 2);
  assert.equal(b.snapshot().pending.stderr, 2);
  b.push('stdout', Buffer.from([0xad]));
  b.push('stderr', Buffer.from([0xac]));
  assert.equal(b.snapshot().stdout, '中');
  assert.equal(b.snapshot().stderr, '€');
  assert.equal(b.snapshot().bytes.total, 6);
});

test('T09 两流字符串拼合后仍受合计限额约束', () => {
  const b = createOutputBudget({ stdoutBytes: 1024, stderrBytes: 1024, totalBytes: 6 });
  b.push('stdout', Buffer.from('中'));
  assert.equal(b.exceeded, false);
  b.push('stderr', Buffer.from('中'));
  assert.equal(b.exceeded, false);
  b.push('stdout', Buffer.from('A'));
  assert.equal(b.exceeded, true);
  assert.ok(b.snapshot().bytes.total <= 6);
});

test('T10 超限后继续推送：缓存字节数不再增长，原始字节照常记账', () => {
  const b = createOutputBudget({ stdoutBytes: 1, stderrBytes: 1, totalBytes: 2 });
  b.push('stdout', Buffer.from('AB'));
  assert.equal(b.exceeded, true);
  const before = b.snapshot().bytes;
  b.push('stdout', Buffer.from('CDEFG'));
  b.push('stderr', Buffer.from('HIJK'));
  const after = b.snapshot().bytes;
  assert.deepEqual(after, before);
  assert.ok(b.snapshot().raw.total > 2, '原始流入量要继续反映真实到达的字节');
});

test('T11 stop 后推送不增长，残留暂存被清零', () => {
  const b = createOutputBudget({ stdoutBytes: 64, stderrBytes: 64, totalBytes: 128 });
  b.push('stdout', Buffer.from([0xe4, 0xb8]));
  assert.equal(b.snapshot().pending.stdout, 2);
  b.stop();
  assert.equal(b.snapshot().pending.stdout, 0, '结束后残留字节丢弃，不进缓存');
  b.push('stdout', Buffer.from('A'));
  assert.equal(b.snapshot().stdout, '');
  assert.equal(b.snapshot().bytes.stdout, 0);
});

test('T12 非法 UTF-8：不卡住、不无界暂存、不误计费', () => {
  const b = createOutputBudget({ stdoutBytes: 1024, stderrBytes: 1024, totalBytes: 2048 });
  // 孤立尾字节：整段按字节放行
  b.push('stdout', Buffer.from([0x80, 0x80, 0x80]));
  assert.equal(b.snapshot().pending.stdout, 0);
  assert.equal(b.snapshot().bytes.stdout, 3);
  // 非法首字节 0xC0 / 0xFF
  b.push('stdout', Buffer.from([0xc0, 0x41]));
  b.push('stdout', Buffer.from([0xff, 0x41]));
  assert.equal(b.snapshot().pending.stdout, 0);
  assert.equal(b.exceeded, false);
  // 混合推送过程中暂存长度始终不超上限
  let maxPending = 0;
  for (const byte of [0xf0, 0x9f, 0x98, 0x80, 0xff, 0x80, 0xe4, 0xb8, 0xad]) {
    b.push('stdout', Buffer.from([byte]));
    maxPending = Math.max(maxPending, b.snapshot().pending.stdout);
  }
  assert.ok(maxPending <= UTF8_MAX_PENDING, `暂存 ${maxPending} 超过上限`);
  assert.ok(b.snapshot().bytes.stdout <= 1024);
  // 4 字节 emoji 逐字节送达后仍要正确还原
  assert.ok(b.snapshot().stdout.includes('😀'));
});

/* ------------------------------------------------------------------ */
/* F2：限额归一化（T13 - T16）                                          */
/* ------------------------------------------------------------------ */

test('T13 0.5 字节限额回退默认值，不得取整成 0', () => {
  const r = resolveOutputLimits({ stdoutBytes: 0.5 });
  assert.equal(r.stdoutBytes, OUTPUT_LIMIT_DEFAULTS.stdoutBytes);
  assert.notEqual(r.stdoutBytes, 0);
  assert.ok(Number.isInteger(r.stdoutBytes) && r.stdoutBytes > 0);
});

test('T14 0.1 / 0.9 同样回退默认值', () => {
  for (const value of [0.1, 0.9]) {
    const r = resolveOutputLimits({ stdoutBytes: value, stderrBytes: value, totalBytes: value });
    assert.equal(r.stdoutBytes, OUTPUT_LIMIT_DEFAULTS.stdoutBytes);
    assert.equal(r.stderrBytes, OUTPUT_LIMIT_DEFAULTS.stderrBytes);
    assert.equal(r.totalBytes, OUTPUT_LIMIT_DEFAULTS.totalBytes);
  }
});

test('T15 合法正整数正常生效（含小数向下取整与数字字符串）', () => {
  assert.equal(resolveOutputLimits({ stdoutBytes: 1 }).stdoutBytes, 1);
  assert.equal(resolveOutputLimits({ stdoutBytes: 1.9 }).stdoutBytes, 1);
  assert.equal(resolveOutputLimits({ stdoutBytes: 2 }).stdoutBytes, 2);
  assert.equal(resolveOutputLimits({ stdoutBytes: '1024' }).stdoutBytes, 1024);
  const r = resolveOutputLimits({ stdoutBytes: 1, stderrBytes: 2, totalBytes: 3 });
  assert.deepEqual(r, { stdoutBytes: 1, stderrBytes: 2, totalBytes: 3 });
});

test('T16 非法限额一律回退默认值，绝不返回 NaN / Infinity / 负数 / 0 / 小数', () => {
  const bad = [undefined, null, 0, -1, Number.NaN, Infinity, -Infinity, 'abc', '', false, {}, []];
  for (const value of bad) {
    const r = resolveOutputLimits({ stdoutBytes: value, stderrBytes: value, totalBytes: value });
    for (const key of ['stdoutBytes', 'stderrBytes', 'totalBytes']) {
      assert.ok(Number.isInteger(r[key]), `${key} 必须是整数，实际 ${String(r[key])}`);
      assert.ok(r[key] > 0, `${key} 必须为正，实际 ${String(r[key])}`);
    }
    assert.equal(r.stdoutBytes, OUTPUT_LIMIT_DEFAULTS.stdoutBytes);
    assert.equal(r.stderrBytes, OUTPUT_LIMIT_DEFAULTS.stderrBytes);
    assert.equal(r.totalBytes, OUTPUT_LIMIT_DEFAULTS.totalBytes);
  }
});

test('T16b utf8CharLength / splitCompletePrefix 的边界判定', () => {
  assert.equal(utf8CharLength(0x41), 1);
  assert.equal(utf8CharLength(0xc3), 2);
  assert.equal(utf8CharLength(0xe4), 3);
  assert.equal(utf8CharLength(0xf0), 4);
  assert.equal(utf8CharLength(0xc0), 0);
  assert.equal(utf8CharLength(0xf5), 0);
  assert.equal(utf8CharLength(0x80), 0);
  assert.deepEqual(splitCompletePrefix(Buffer.from([0xe4, 0xb8, 0xad])), { cut: 3, pendingLen: 0 });
  assert.deepEqual(splitCompletePrefix(Buffer.from([0xe4, 0xb8])), { cut: 0, pendingLen: 2 });
  assert.deepEqual(splitCompletePrefix(Buffer.from([0x41, 0xf0, 0x9f])), { cut: 1, pendingLen: 2 });
});

/* ------------------------------------------------------------------ */
/* 集成：调用方处理（T17 - T19）                                        */
/* ------------------------------------------------------------------ */

test('T17 verifyIn：子进程把汉字拆两次写出，结果仍完整且无替换字符', async () => {
  const script =
    'const a=Buffer.from([0xe4,0xb8]);const b=Buffer.from([0xad,0x41]);' +
    'process.stdout.write(a);setTimeout(()=>{process.stdout.write(b);process.exit(0);},30);';
  const { first } = await runVerify({
    commands: [{ name: 'split', command: NODE, args: ['-e', script] }],
    timeoutMs: 20000,
  });
  assert.equal(first.limitExceeded, false);
  assert.equal(first.ok, true);
  assert.equal(first.outputBytes.stdout, 4);
  assert.equal(first.output, '中A');
  assert.ok(!first.output.includes('\uFFFD'));
});

test('T18 runStatic：跨 Buffer 的中文大输出超限，调用方明确失败', async () => {
  const dir = mkTmp('static-utf8');
  try {
    const script = writeScript(
      dir,
      'fake-eslint-cn.js',
      "process.stdout.write(Buffer.from('\\u4e2d'.repeat(2000)));",
    );
    const res = await runStaticWith(dir, {
      commands: [{ name: 'cn', command: NODE, args: [script], parser: 'eslint-json' }],
      outputLimits: { stdoutBytes: 1000, stderrBytes: 256, totalBytes: 1200 },
    });
    assert.equal(res.findings.length, 0);
    assert.equal(res.status, ENGINE_STATUS.FAILED);
    assert.equal(res.error.code, 'STATIC_OUTPUT_LIMIT_EXCEEDED');
    assert.match(String(res.error.message), new RegExp(OUTPUT_LIMIT_CODE));
  } finally {
    rmTmp(dir);
  }
});

test('T19 非零退出码叠加输出超限：既不通过也不被当成普通非零失败', async () => {
  const { result, first } = await runVerify({
    commands: [nodeCmd("process.stdout.write('x'.repeat(5000));process.exit(3);")],
    timeoutMs: 20000,
    outputLimits: { stdoutBytes: 256, stderrBytes: 256, totalBytes: 512 },
  });
  assert.equal(first.exitCode, 3);
  assert.equal(first.ok, false);
  assert.equal(first.limitExceeded, true);
  assert.equal(first.outputLimit, OUTPUT_LIMIT_CODE);
  assert.equal(statusOf(result), VERIFY_STATUS.FAILED);
});

/* ------------------------------------------------------------------ */
/* pending 预算占用（T20 - T28）                                        */
/* ------------------------------------------------------------------ */

test('T20 ASCII 恰好耗尽预算后再收到一个 UTF-8 首字节：立即超限且不缓存', () => {
  const b = createOutputBudget({ stdoutBytes: 4, stderrBytes: 16, totalBytes: 16 });
  assert.equal(b.push('stdout', Buffer.from('ABCD')), true);
  let snap = b.snapshot();
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.occupied.stdout, 4);
  assert.equal(snap.pending.stdout, 0);

  assert.equal(b.push('stdout', Buffer.from([0xe4])), false);
  snap = b.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(snap.stdout, 'ABCD');
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.occupied.stdout, 4);
  assert.equal(snap.pending.stdout, 0);
});

test('T21 pending 第一个字节使单流预算超限：stdout / stderr 各自立即置超限', () => {
  const b = createOutputBudget({ stdoutBytes: 2, stderrBytes: 16, totalBytes: 32 });
  assert.equal(b.push('stdout', Buffer.from('AB')), true);
  assert.equal(b.push('stdout', Buffer.from([0xc3])), false);
  let snap = b.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.stdout, 'AB');
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.occupied.total, 2, '合计预算远未用尽，超限来自 stdout 单流');

  const b2 = createOutputBudget({ stdoutBytes: 16, stderrBytes: 2, totalBytes: 32 });
  assert.equal(b2.push('stderr', Buffer.from('AB')), true);
  assert.equal(b2.push('stderr', Buffer.from([0xe4])), false);
  snap = b2.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stderr');
  assert.equal(snap.stderr, 'AB');
  assert.equal(snap.occupied.stderr, 2);
});

test('T22 pending 第一个字节使 total 预算超限：立即置超限并指向对应流', () => {
  const b = createOutputBudget({ stdoutBytes: 16, stderrBytes: 16, totalBytes: 2 });
  assert.equal(b.push('stdout', Buffer.from('AB')), true);
  assert.equal(b.push('stderr', Buffer.from([0xe4])), false);
  let snap = b.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stderr');
  assert.equal(snap.stderr, '');
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.pending.stderr, 0);

  const b2 = createOutputBudget({ stdoutBytes: 16, stderrBytes: 16, totalBytes: 2 });
  assert.equal(b2.push('stdout', Buffer.from('AB')), true);
  assert.equal(b2.push('stdout', Buffer.from([0xf0])), false);
  snap = b2.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.total, 2);
});

test('T23 pending 多次分片输入逐步达到限额：占用随分片递增，到顶后再来即超限', () => {
  const b = createOutputBudget({ stdoutBytes: 4, stderrBytes: 16, totalBytes: 16 });
  const bytes = [0xf0, 0x9f, 0x98, 0x80];
  for (let i = 0; i < 3; i += 1) {
    assert.equal(b.push('stdout', Buffer.from([bytes[i]])), true);
    const snap = b.snapshot();
    assert.equal(snap.occupied.stdout, i + 1, `第 ${i + 1} 个分片应立即占用预算`);
    assert.equal(snap.occupied.total, i + 1);
    assert.equal(snap.pending.stdout, i + 1);
    assert.equal(snap.bytes.stdout, 0, '未补齐前不得进缓存');
    assert.equal(snap.limitExceeded, false);
  }
  assert.equal(b.push('stdout', Buffer.from([bytes[3]])), true);
  let snap = b.snapshot();
  assert.equal(snap.stdout, '😀');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.occupied.stdout, 4);
  assert.equal(snap.limitExceeded, false);

  assert.equal(b.push('stdout', Buffer.from('A')), false);
  snap = b.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.occupied.stdout, 4);

  // 分片到顶但字符未补齐：不能借 pending 绕过单流限额
  const b2 = createOutputBudget({ stdoutBytes: 3, stderrBytes: 16, totalBytes: 16 });
  assert.equal(b2.push('stdout', Buffer.from([0xf0, 0x9f])), true);
  assert.equal(b2.push('stdout', Buffer.from([0x98])), true);
  snap = b2.snapshot();
  assert.equal(snap.occupied.stdout, 3);
  assert.equal(snap.pending.stdout, 3);
  assert.equal(snap.limitExceeded, false);
  assert.equal(b2.push('stdout', Buffer.from([0x80])), false);
  snap = b2.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.stdout, '', '4 字节字符放不进 3 字节预算，不得存半个字符');
  assert.equal(snap.bytes.stdout, 0);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.occupied.stdout, 3);
});

test('T24 pending 后续补齐时不能重复计费：占用只增加新到达字节', () => {
  const b = createOutputBudget({ stdoutBytes: 3, stderrBytes: 16, totalBytes: 16 });
  assert.equal(b.push('stdout', Buffer.from([0xe4, 0xb8])), true);
  let snap = b.snapshot();
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.pending.stdout, 2);
  assert.equal(snap.bytes.stdout, 0);

  assert.equal(b.push('stdout', Buffer.from([0xad])), true);
  snap = b.snapshot();
  assert.equal(snap.stdout, '中');
  assert.equal(snap.bytes.stdout, 3);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.occupied.stdout, 3, '补齐只搬迁不计费：占用应为 3 而不是 5');
  assert.equal(snap.occupied.total, 3);
  assert.equal(snap.limitExceeded, false);

  // 预算确实只剩 0：再来一个字节必须超限，证明没有隐藏余额
  assert.equal(b.push('stdout', Buffer.from('A')), false);
  assert.equal(b.snapshot().limitExceeded, true);

  // 4 字节字符分两批补齐同样只计费一次
  const b2 = createOutputBudget({ stdoutBytes: 4, stderrBytes: 16, totalBytes: 16 });
  assert.equal(b2.push('stdout', Buffer.from([0xf0, 0x9f])), true);
  assert.equal(b2.push('stdout', Buffer.from([0x98, 0x80])), true);
  snap = b2.snapshot();
  assert.equal(snap.stdout, '😀');
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.occupied.stdout, 4);
  assert.equal(snap.limitExceeded, false);
});

test('T25 stop() 丢弃 pending 后超限状态不能被撤销，已占用预算也不退还', () => {
  // 未超限时 stop：pending 清空但占用保留
  const b = createOutputBudget({ stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 });
  assert.equal(b.push('stdout', Buffer.from([0xe4, 0xb8])), true);
  assert.equal(b.snapshot().occupied.stdout, 2);
  b.stop();
  let snap = b.snapshot();
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.stdout, '');
  assert.equal(snap.bytes.stdout, 0);
  assert.equal(snap.occupied.stdout, 2, 'stop 丢弃 pending 不得退还已占用预算');
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.limitExceeded, false);

  // pending 首字节触发超限后 stop：超限状态与占用都不能被撤销
  const b2 = createOutputBudget({ stdoutBytes: 2, stderrBytes: 16, totalBytes: 32 });
  assert.equal(b2.push('stdout', Buffer.from('AB')), true);
  assert.equal(b2.push('stdout', Buffer.from([0xe4])), false);
  assert.equal(b2.exceeded, true);
  b2.stop();
  snap = b2.snapshot();
  assert.equal(snap.limitExceeded, true, 'stop 不得撤销超限状态');
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(b2.push('stdout', Buffer.from('C')), false);
  assert.equal(b2.snapshot().limitExceeded, true);
  assert.equal(b2.snapshot().bytes.stdout, 2);

  // 补齐阶段超限后 stop：同样不撤销
  const b3 = createOutputBudget({ stdoutBytes: 3, stderrBytes: 16, totalBytes: 32 });
  assert.equal(b3.push('stdout', Buffer.from([0xe4, 0xb8])), true);
  assert.equal(b3.push('stdout', Buffer.from([0xad, 0x41])), false);
  snap = b3.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.occupied.stdout, 3);
  assert.equal(snap.stdout, '中');
  b3.stop();
  snap = b3.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.occupied.stdout, 3);
  assert.equal(snap.bytes.stdout, 3);
});

test('T26 stdout 与 stderr 的 pending 预算独立：各自占用单流与合计额度', () => {
  const b = createOutputBudget({ stdoutBytes: 3, stderrBytes: 3, totalBytes: 6 });
  assert.equal(b.push('stdout', Buffer.from([0xe4, 0xb8])), true);
  assert.equal(b.push('stderr', Buffer.from([0xf0, 0x9f])), true);
  let snap = b.snapshot();
  assert.equal(snap.pending.stdout, 2);
  assert.equal(snap.pending.stderr, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.stderr, 2);
  assert.equal(snap.occupied.total, 4);
  assert.equal(snap.limitExceeded, false);

  // stdout 补齐后占用 3，stderr 的 pending 仍是 2 字节、互不串账
  assert.equal(b.push('stdout', Buffer.from([0xad])), true);
  snap = b.snapshot();
  assert.equal(snap.stdout, '中');
  assert.equal(snap.bytes.stdout, 3);
  assert.equal(snap.occupied.stdout, 3);
  assert.equal(snap.occupied.stderr, 2);
  assert.equal(snap.pending.stderr, 2);
  assert.equal(snap.occupied.total, 5);

  // stderr 再补一个分片占满自己的单流额度，仍未超限
  assert.equal(b.push('stderr', Buffer.from([0x98])), true);
  snap = b.snapshot();
  assert.equal(snap.occupied.stderr, 3);
  assert.equal(snap.pending.stderr, 3);
  assert.equal(snap.occupied.total, 6);
  assert.equal(snap.limitExceeded, false);

  // 合计已满：stdout 再来一个字节立即超限，暂存清空但占用保留
  assert.equal(b.push('stdout', Buffer.from('A')), false);
  snap = b.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.occupied.stdout, 3);
  assert.equal(snap.occupied.stderr, 3);
  assert.equal(snap.occupied.total, 6);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.pending.stderr, 0);
});

test('T27 超限后继续 push 不得增加缓存或占用，仅 raw 继续记账', () => {
  const b = createOutputBudget({ stdoutBytes: 4, stderrBytes: 4, totalBytes: 6 });
  assert.equal(b.push('stdout', Buffer.from('ABCD')), true);
  assert.equal(b.push('stdout', Buffer.from([0xe4])), false);
  const before = b.snapshot();
  assert.equal(before.limitExceeded, true);
  assert.equal(before.occupied.total, 4);

  assert.equal(b.push('stdout', Buffer.from('EFGH')), false);
  assert.equal(b.push('stderr', Buffer.from('IJKL')), false);
  assert.equal(b.push('stdout', Buffer.from([0xe4, 0xb8, 0xad])), false);
  const after = b.snapshot();
  assert.deepEqual(after.bytes, before.bytes);
  assert.deepEqual(after.occupied, before.occupied);
  assert.equal(after.stdout, 'ABCD');
  assert.equal(after.stderr, '');
  assert.equal(after.pending.stdout, 0);
  assert.equal(after.pending.stderr, 0);
  assert.ok(after.raw.total > before.raw.total);
  assert.equal(after.limitExceeded, true);
  assert.equal(after.limitExceededStream, 'stdout');
});

test('T28 非法 UTF-8 continuation bytes：按单字节放行并计费，不暂存、不卡住', () => {
  const b = createOutputBudget({ stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 });
  // 孤立尾字节（0x80-0xBF）：视为单字节非法序列，直接作为完整字节放行
  assert.equal(b.push('stdout', Buffer.from([0x80])), true);
  let snap = b.snapshot();
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 1);
  assert.equal(snap.occupied.stdout, 1);
  assert.equal(b.push('stdout', Buffer.from([0x80, 0xbf])), true);
  snap = b.snapshot();
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 3);
  assert.equal(snap.occupied.stdout, 3);

  // 首字节后跟非 continuation 字节：非法序列整体放行，不会卡在 pending
  assert.equal(b.push('stdout', Buffer.from([0xe4])), true);
  snap = b.snapshot();
  assert.equal(snap.pending.stdout, 1);
  assert.equal(snap.occupied.stdout, 4);
  assert.equal(b.push('stdout', Buffer.from([0x41])), true);
  snap = b.snapshot();
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 5);
  assert.equal(snap.occupied.stdout, 5);
  assert.equal(snap.stdout, '\uFFFD\uFFFD\uFFFD\uFFFDA');
  assert.equal(b.exceeded, false);

  // 非法字节同样受预算约束：两个 continuation 恰好占满 2 字节预算，再来一个即超限
  const b2 = createOutputBudget({ stdoutBytes: 2, stderrBytes: 16, totalBytes: 32 });
  assert.equal(b2.push('stdout', Buffer.from([0x80, 0x80])), true);
  assert.equal(b2.snapshot().bytes.stdout, 2);
  assert.equal(b2.push('stdout', Buffer.from([0xbf])), false);
  snap = b2.snapshot();
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.pending.stdout, 0);

  // 非法序列不会产生超长 pending，合法 4 字节字符仍能正确还原
  const b3 = createOutputBudget({ stdoutBytes: 64, stderrBytes: 64, totalBytes: 128 });
  for (const byte of [0x80, 0xbf, 0xe4, 0x41, 0xf0, 0x9f, 0x98, 0x80, 0xff, 0x80]) {
    assert.equal(b3.push('stdout', Buffer.from([byte])), true);
    assert.ok(b3.snapshot().pending.stdout <= UTF8_MAX_PENDING);
  }
  assert.equal(b3.snapshot().limitExceeded, false);
  assert.ok(b3.snapshot().stdout.includes('😀'));
});

/* ------------------------------------------------------------------ */
/* F3：UTF-8 非法序列判定（F3-01 - F3-19）                              */
/* ------------------------------------------------------------------ */

/** 统一校验预算不变量：占用/缓存/暂存均不得超过配置上限，超限状态与错误码一致 */
function assertBudgetInvariants(snap, limits, label = '') {
  assert.ok(snap.occupied.stdout <= limits.stdoutBytes, `${label} occupied.stdout 超限`);
  assert.ok(snap.occupied.stderr <= limits.stderrBytes, `${label} occupied.stderr 超限`);
  assert.ok(snap.occupied.total <= limits.totalBytes, `${label} occupied.total 超限`);
  assert.ok(snap.bytes.stdout <= snap.occupied.stdout, `${label} bytes.stdout 超过占用`);
  assert.ok(snap.bytes.stderr <= snap.occupied.stderr, `${label} bytes.stderr 超过占用`);
  assert.ok(snap.bytes.total <= snap.occupied.total, `${label} bytes.total 超过占用`);
  assert.equal(snap.occupied.total, snap.occupied.stdout + snap.occupied.stderr);
  assert.equal(snap.bytes.total, snap.bytes.stdout + snap.bytes.stderr);
  assert.ok(snap.pending.stdout <= UTF8_MAX_PENDING, `${label} pending.stdout 超上限`);
  assert.ok(snap.pending.stderr <= UTF8_MAX_PENDING, `${label} pending.stderr 超上限`);
  if (snap.limitExceeded) {
    assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);
    assert.ok(snap.limitExceededStream === 'stdout' || snap.limitExceededStream === 'stderr');
  } else {
    assert.equal(snap.limitCode, null);
    assert.equal(snap.limitExceededStream, null);
  }
  // F4：缓存结构不变量。每流长期持有的 Buffer 对象数恒为 0 或 1，容量封顶在预算内。
  assert.ok(snap.cache, `${label} 缺少 cache 统计`);
  assert.ok(snap.cache.objects.stdout <= 1, `${label} stdout 缓存对象数超过 1`);
  assert.ok(snap.cache.objects.stderr <= 1, `${label} stderr 缓存对象数超过 1`);
  assert.ok(snap.cache.capacity.stdout <= limits.stdoutBytes, `${label} stdout 缓存容量超限`);
  assert.ok(snap.cache.capacity.stderr <= limits.stderrBytes, `${label} stderr 缓存容量超限`);
  assert.equal(snap.cache.bytes.stdout, snap.bytes.stdout);
  assert.equal(snap.cache.bytes.stderr, snap.bytes.stderr);
  assert.equal(snap.cache.bytes.total, snap.bytes.total);
  return snap;
}

test('F3-01 E0 80：第二字节落入 overlong 区间（80-9F），立即判非法不暂存', () => {
  assert.equal(utf8SecondByteValid(0xe0, 0x80), false);
  assert.equal(utf8SecondByteValid(0xe0, 0x9f), false);
  assert.equal(utf8SecondByteValid(0xe0, 0xa0), true);
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xe0, 0x80])), true);
  const snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-01');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD');
  assert.equal(snap.stderr, '');
});

test('F3-02 ED A0：第二字节落入代理区（A0-BF），立即判非法不暂存', () => {
  assert.equal(utf8SecondByteValid(0xed, 0x9f), true);
  assert.equal(utf8SecondByteValid(0xed, 0xa0), false);
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xed, 0xa0])), true);
  const snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-02');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD');
});

test('F3-03 F0 80：第二字节落入 overlong 区间（80-8F），立即判非法不暂存', () => {
  assert.equal(utf8SecondByteValid(0xf0, 0x8f), false);
  assert.equal(utf8SecondByteValid(0xf0, 0x90), true);
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xf0, 0x80])), true);
  const snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-03');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD');
});

test('F3-04 F4 90：第二字节超出 U+10FFFF（90-BF），立即判非法不暂存', () => {
  assert.equal(utf8SecondByteValid(0xf4, 0x8f), true);
  assert.equal(utf8SecondByteValid(0xf4, 0x90), false);
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xf4, 0x90])), true);
  const snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-04');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD');
});

test('F3-05 C0 80：C0/C1 非法首字节按单字节放行', () => {
  assert.equal(utf8CharLength(0xc0), 0);
  assert.equal(utf8CharLength(0xc1), 0);
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xc0, 0x80])), true);
  assert.equal(b.push('stdout', Buffer.from([0xc1, 0xbf])), true);
  const snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-05');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 4);
  assert.equal(snap.occupied.stdout, 4);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 4);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD\uFFFD\uFFFD');
});

test('F3-06 F5 80：F5-FF 非法首字节按单字节放行', () => {
  assert.equal(utf8CharLength(0xf5), 0);
  assert.equal(utf8CharLength(0xff), 0);
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xf5, 0x80])), true);
  assert.equal(b.push('stdout', Buffer.from([0xff, 0x41])), true);
  const snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-06');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 4);
  assert.equal(snap.occupied.stdout, 4);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 4);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD\uFFFDA');
});

test('F3-07 孤立 continuation byte：不进入 pending，直接计费放行', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0x80])), true);
  let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-07-1');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 1);
  assert.equal(snap.occupied.stdout, 1);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD');

  assert.equal(b.push('stdout', Buffer.from([0xbf, 0x80])), true);
  snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-07-2');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 3);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 3);
  assert.equal(snap.occupied.stdout, 3);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 3);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD\uFFFD');
});

test('F3-08 合法首字节 / continuation 后跟 ASCII：不会无限等待，立即放行', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  // 单独一个合法首字节仍可能合法，允许暂存
  assert.equal(b.push('stdout', Buffer.from([0xe4])), true);
  let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-08-pending');
  assert.equal(snap.pending.stdout, 1);
  assert.equal(snap.bytes.stdout, 0);
  assert.equal(snap.occupied.stdout, 1);
  assert.equal(snap.limitExceeded, false);

  // 第二字节是 ASCII：序列确定非法，不得继续等待
  assert.equal(b.push('stdout', Buffer.from([0x41])), true);
  snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-08-ascii');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFDA');

  // 孤立 continuation 后跟 ASCII：前面的非法字节立即放行
  assert.equal(b.push('stdout', Buffer.from([0x80])), true);
  assert.equal(b.snapshot().pending.stdout, 0);
  assert.equal(b.push('stdout', Buffer.from([0x42])), true);
  snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-08-cont');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.occupied.stdout, 4);
  assert.equal(snap.occupied.total, 4);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFDA\uFFFDB');
});

test('F3-09 非法序列分多个 Buffer 到达：最终处理正确且不残留 pending', () => {
  // 合法首字节 + 非法第二字节：首字节先暂存，第二字节到达后立即判非法并整体放行
  const validLeadPairs = [
    [0xe0, 0x80],
    [0xed, 0xa0],
    [0xf0, 0x80],
    [0xf4, 0x90],
  ];
  for (const [lead, second] of validLeadPairs) {
    const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
    const b = createOutputBudget(limits);
    assert.equal(b.push('stdout', Buffer.from([lead])), true);
    let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-09-lead');
    assert.equal(snap.pending.stdout, 1, `${lead.toString(16)} 单独首字节应暂存`);
    assert.equal(snap.bytes.stdout, 0);
    assert.equal(snap.occupied.stdout, 1);
    assert.equal(snap.occupied.total, 1);
    assert.equal(snap.limitExceeded, false);
    assert.equal(snap.limitCode, null);

    assert.equal(b.push('stdout', Buffer.from([second])), true);
    snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-09-second');
    assert.equal(snap.pending.stdout, 0);
    assert.equal(snap.bytes.stdout, 2);
    assert.equal(snap.bytes.stderr, 0);
    assert.equal(snap.bytes.total, 2);
    assert.equal(snap.occupied.stdout, 2);
    assert.equal(snap.occupied.stderr, 0);
    assert.equal(snap.occupied.total, 2);
    assert.equal(snap.limitExceeded, false);
    assert.equal(snap.limitCode, null);
    assert.equal(snap.stdout, '\uFFFD\uFFFD');
  }

  // 非法首字节（C0/C1、F5-FF）：单独到达时就按单字节放行，不暂存
  const invalidLeadPairs = [
    [0xc0, 0x80],
    [0xc1, 0x80],
    [0xf5, 0x80],
    [0xff, 0x80],
  ];
  for (const [lead, second] of invalidLeadPairs) {
    const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
    const b = createOutputBudget(limits);
    assert.equal(b.push('stdout', Buffer.from([lead])), true);
    let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-09-invalid-lead');
    assert.equal(snap.pending.stdout, 0, `${lead.toString(16)} 非法首字节不得暂存`);
    assert.equal(snap.bytes.stdout, 1);
    assert.equal(snap.occupied.stdout, 1);
    assert.equal(snap.occupied.total, 1);
    assert.equal(snap.limitExceeded, false);
    assert.equal(snap.limitCode, null);

    assert.equal(b.push('stdout', Buffer.from([second])), true);
    snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-09-invalid-second');
    assert.equal(snap.pending.stdout, 0);
    assert.equal(snap.bytes.stdout, 2);
    assert.equal(snap.bytes.stderr, 0);
    assert.equal(snap.bytes.total, 2);
    assert.equal(snap.occupied.stdout, 2);
    assert.equal(snap.occupied.stderr, 0);
    assert.equal(snap.occupied.total, 2);
    assert.equal(snap.limitExceeded, false);
    assert.equal(snap.limitCode, null);
    assert.equal(snap.stdout, '\uFFFD\uFFFD');
  }

  // 合法前缀分片暂存，第三字节为非法续字节时整体放行，不再等待
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xf0, 0x90])), true);
  assert.equal(b.push('stdout', Buffer.from([0x80])), true);
  let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-09-valid-prefix');
  assert.equal(snap.pending.stdout, 3);
  assert.equal(snap.bytes.stdout, 0);
  assert.equal(snap.occupied.stdout, 3);
  assert.equal(snap.limitExceeded, false);
  assert.equal(b.push('stdout', Buffer.from([0x41])), true);
  snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-09-flush');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.occupied.stdout, 4);
  assert.equal(snap.occupied.total, 4);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFDA');
});

test('F3-10 非法序列后接合法中文：中文正确保存，字节计费准确', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xe0, 0x80])), true);
  assert.equal(b.push('stdout', Buffer.from('中', 'utf8')), true);
  let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-10-split');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 5);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 5);
  assert.equal(snap.occupied.stdout, 5);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 5);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD中');

  // 同一 Buffer 内非法序列紧邻中文
  const b2 = createOutputBudget(limits);
  assert.equal(b2.push('stdout', Buffer.from([0xed, 0xa0, 0xe4, 0xb8, 0xad])), true);
  snap = assertBudgetInvariants(b2.snapshot(), limits, 'F3-10-same');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 5);
  assert.equal(snap.occupied.stdout, 5);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD中');
});

test('F3-11 非法序列后接合法四字节字符：Emoji 正确保存', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xed, 0xa0])), true);
  assert.equal(b.push('stdout', Buffer.from([0xf0, 0x9f])), true);
  assert.equal(b.push('stdout', Buffer.from([0x98, 0x80])), true);
  let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-11-split');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 6);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 6);
  assert.equal(snap.occupied.stdout, 6);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 6);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD😀');

  // 同一 Buffer 内非法序列紧邻 Emoji
  const b2 = createOutputBudget(limits);
  const buf = Buffer.concat([Buffer.from([0xed, 0xa0]), Buffer.from('😀', 'utf8')]);
  assert.equal(b2.push('stdout', buf), true);
  snap = assertBudgetInvariants(b2.snapshot(), limits, 'F3-11-same');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 6);
  assert.equal(snap.occupied.stdout, 6);
  assert.equal(snap.occupied.total, 6);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD😀');
});

test('F3-12 非法序列占满单流预算：后续输入触发单流超限', () => {
  const limits = { stdoutBytes: 2, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xe0, 0x80])), true);
  let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-12-fill');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);

  assert.equal(b.push('stdout', Buffer.from('A')), false);
  snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-12-over');
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.stdout, '\uFFFD\uFFFD');
  assert.equal(snap.stderr, '');
});

test('F3-13 非法序列占满总预算：后续输入触发总预算超限', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 2 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stderr', Buffer.from([0xed, 0xa0])), true);
  let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-13-fill');
  assert.equal(snap.pending.stderr, 0);
  assert.equal(snap.bytes.stderr, 2);
  assert.equal(snap.bytes.stdout, 0);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stderr, 2);
  assert.equal(snap.occupied.stdout, 0);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);

  assert.equal(b.push('stdout', Buffer.from('A')), false);
  snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-13-over');
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.pending.stderr, 0);
  assert.equal(snap.bytes.stdout, 0);
  assert.equal(snap.bytes.stderr, 2);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stdout, 0);
  assert.equal(snap.occupied.stderr, 2);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.stdout, '');
  assert.equal(snap.stderr, '\uFFFD\uFFFD');
});

test('F3-14 非法序列后调用 stop：不得退还已占用预算，也不撤销超限状态', () => {
  const limits = { stdoutBytes: 8, stderrBytes: 8, totalBytes: 16 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xe0, 0x80])), true);
  assert.equal(b.push('stdout', Buffer.from([0xe4])), true);
  let snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-14-before-stop');
  assert.equal(snap.pending.stdout, 1);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.occupied.stdout, 3);
  assert.equal(snap.occupied.total, 3);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);

  b.stop();
  snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-14-after-stop');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stdout, 3, 'stop 丢弃 pending 不得退还已占用预算');
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 3);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD');
  assert.equal(b.push('stdout', Buffer.from('A')), false);
  assert.equal(b.snapshot().bytes.stdout, 2);
  assert.equal(b.snapshot().occupied.stdout, 3);

  // 非法序列已触发超限后再 stop：状态不可撤销
  const overLimits = { stdoutBytes: 2, stderrBytes: 16, totalBytes: 32 };
  const b2 = createOutputBudget(overLimits);
  assert.equal(b2.push('stdout', Buffer.from([0xe0, 0x80])), true);
  assert.equal(b2.push('stdout', Buffer.from('A')), false);
  b2.stop();
  snap = assertBudgetInvariants(b2.snapshot(), overLimits, 'F3-14-over-stop');
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.stdout, '\uFFFD\uFFFD');
});

test('F3-15 非法序列在预算不足时到达：不得突破单流或总预算', () => {
  // 预算只有 1 字节：2 字节非法序列放不下，立即超限且不保留完整缓存
  const limits1 = { stdoutBytes: 1, stderrBytes: 16, totalBytes: 32 };
  const b1 = createOutputBudget(limits1);
  assert.equal(b1.push('stdout', Buffer.from([0xe0, 0x80])), false);
  let snap = assertBudgetInvariants(b1.snapshot(), limits1, 'F3-15-budget1');
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 0);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 0);
  assert.equal(snap.occupied.stdout, 1);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 1);
  assert.equal(snap.stdout, '');

  // 预算 2 字节：非法序列恰好占满，多出的 ASCII 被丢弃并置超限
  const limits2 = { stdoutBytes: 2, stderrBytes: 16, totalBytes: 32 };
  const b2 = createOutputBudget(limits2);
  assert.equal(b2.push('stdout', Buffer.from([0xe0, 0x80, 0x41])), false);
  snap = assertBudgetInvariants(b2.snapshot(), limits2, 'F3-15-budget2');
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stdout');
  assert.equal(snap.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 2);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, 2);
  assert.equal(snap.occupied.stdout, 2);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, 2);
  assert.equal(snap.stdout, '\uFFFD\uFFFD');
});

test('F3-16 多种非法字节连续混合：pending 始终有界，占用与保留不越界', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 128 };
  const b = createOutputBudget(limits);
  const bytes = [
    0x80, 0xc0, 0xc1, 0xf5, 0xff, 0xe0, 0x80, 0xed, 0xa0, 0xf0, 0x80, 0xf4, 0x90, 0xf0, 0x90, 0x80,
    0x41,
  ];
  let maxPending = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    assert.equal(b.push('stdout', Buffer.from([bytes[i]])), true);
    const snap = assertBudgetInvariants(b.snapshot(), limits, `F3-16-${i}`);
    maxPending = Math.max(maxPending, snap.pending.stdout);
    assert.ok(snap.pending.stdout <= UTF8_MAX_PENDING);
    assert.equal(snap.occupied.stdout, i + 1, '每个到达字节都必须立即计入占用');
    assert.equal(snap.occupied.stderr, 0);
    assert.equal(snap.occupied.total, i + 1);
    assert.ok(snap.bytes.stdout <= snap.occupied.stdout);
    assert.equal(snap.bytes.stderr, 0);
    assert.ok(snap.bytes.total <= snap.occupied.total);
    assert.equal(snap.limitExceeded, false);
    assert.equal(snap.limitCode, null);
  }
  const snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-16-final');
  assert.equal(maxPending, UTF8_MAX_PENDING, '合法 4 字节前缀应能暂存到上限 3 且不超过');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, bytes.length);
  assert.equal(snap.bytes.total, bytes.length);
  assert.equal(snap.occupied.stdout, bytes.length);
  assert.equal(snap.occupied.total, bytes.length);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.ok(snap.stdout.endsWith('A'));
  assert.ok(snap.stdout.includes('\uFFFD'));
});

test('F3-17 合法 UTF-8 分片输入回归：不产生替换字符，计费准确', () => {
  const text = '中é😀A中';
  const raw = Buffer.from(text, 'utf8');
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 128 };
  const b = createOutputBudget(limits);
  const pattern = [1, 2, 3, 1, 2, 1];
  let offset = 0;
  let step = 0;
  while (offset < raw.length) {
    const size = pattern[step % pattern.length];
    const chunk = raw.subarray(offset, Math.min(offset + size, raw.length));
    assert.equal(b.push('stdout', chunk), true);
    const snap = assertBudgetInvariants(b.snapshot(), limits, `F3-17-${step}`);
    assert.ok(snap.pending.stdout <= UTF8_MAX_PENDING);
    assert.equal(snap.limitExceeded, false);
    assert.equal(snap.limitCode, null);
    offset += chunk.length;
    step += 1;
  }
  const snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-17-final');
  assert.equal(snap.stdout, text);
  assert.ok(!snap.stdout.includes('\uFFFD'));
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, raw.length);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, raw.length);
  assert.equal(snap.occupied.stdout, raw.length);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, raw.length);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
});

test('F3-18 非法序列与合法字符交替输入：字节计费准确，合法字符完整保存', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 128 };
  const b = createOutputBudget(limits);
  const chunks = [
    Buffer.from([0xe0, 0x80]),
    Buffer.from([0xe4]),
    Buffer.from([0xb8, 0xad]),
    Buffer.from([0xc0]),
    Buffer.from([0x41]),
    Buffer.from([0xf4, 0x90]),
    Buffer.from([0xf0, 0x9f]),
    Buffer.from([0x98, 0x80]),
    Buffer.from([0x80]),
  ];
  let total = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    assert.equal(b.push('stdout', chunks[i]), true);
    total += chunks[i].length;
    const snap = assertBudgetInvariants(b.snapshot(), limits, `F3-18-${i}`);
    assert.ok(snap.pending.stdout <= UTF8_MAX_PENDING);
    assert.equal(snap.occupied.stdout, total);
    assert.equal(snap.occupied.stderr, 0);
    assert.equal(snap.occupied.total, total);
    assert.equal(snap.bytes.stdout, snap.occupied.stdout - snap.pending.stdout);
    assert.equal(snap.bytes.stderr, 0);
    assert.equal(snap.bytes.total, snap.bytes.stdout);
    assert.equal(snap.limitExceeded, false);
    assert.equal(snap.limitCode, null);
  }
  const snap = assertBudgetInvariants(b.snapshot(), limits, 'F3-18-final');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, total);
  assert.equal(snap.bytes.stderr, 0);
  assert.equal(snap.bytes.total, total);
  assert.equal(snap.occupied.stdout, total);
  assert.equal(snap.occupied.stderr, 0);
  assert.equal(snap.occupied.total, total);
  assert.equal(snap.limitExceeded, false);
  assert.equal(snap.limitCode, null);
  assert.equal(snap.stdout, '\uFFFD\uFFFD中\uFFFDA\uFFFD\uFFFD😀\uFFFD');
  assert.equal(snap.stdout.replace(/\uFFFD/g, ''), '中A😀');
});

test('F3-19 positiveInt 对 Symbol 等不可转换值回退默认值，默认预算不变', () => {
  const sym = Symbol('limit');
  assert.deepEqual(resolveOutputLimits({ stdoutBytes: sym, stderrBytes: sym, totalBytes: sym }), OUTPUT_LIMIT_DEFAULTS);
  assert.deepEqual(resolveOutputLimits({ stdoutBytes: sym, stderrBytes: 8, totalBytes: 16 }), {
    stdoutBytes: OUTPUT_LIMIT_DEFAULTS.stdoutBytes,
    stderrBytes: 8,
    totalBytes: 16,
  });
  const throwing = {
    valueOf() {
      throw new Error('boom');
    },
  };
  assert.deepEqual(resolveOutputLimits({ stdoutBytes: throwing }), OUTPUT_LIMIT_DEFAULTS);
  const b = createOutputBudget({ stdoutBytes: sym });
  assert.deepEqual(b.limits, OUTPUT_LIMIT_DEFAULTS);
  assert.equal(OUTPUT_LIMIT_DEFAULTS.stdoutBytes, 4 * 1024 * 1024);
  assert.equal(OUTPUT_LIMIT_DEFAULTS.stderrBytes, 4 * 1024 * 1024);
  assert.equal(OUTPUT_LIMIT_DEFAULTS.totalBytes, 6 * 1024 * 1024);
});

// ---------------------------------------------------------------------------
// F4：缓存结构有界化。核心验收：即使子进程每次只输出 1 字节，缓存对象数量也
// 必须严格有界，且不突破既有 stdout/stderr/合计三重字节预算。
// ---------------------------------------------------------------------------

/** 单流长期持有的缓存 Buffer 对象数量上限（结构决定值，不是经验值） */
const F4_MAX_OBJECTS_PER_STREAM = 1;

/** 小预算场景：页大小远大于预算，便于用几百次 push 覆盖整条预算链路 */
const F4_SMALL_LIMITS = Object.freeze({ stdoutBytes: 128, stderrBytes: 128, totalBytes: 192 });

/** 反复 push 同一段字节，返回最后一次的返回值 */
function f4PushRepeated(budget, stream, bytes, times) {
  let last = true;
  for (let i = 0; i < times; i += 1) {
    last = budget.push(stream, bytes);
  }
  return last;
}

/** 断言缓存结构的硬不变量：对象数有界、容量不越预算、缓存字节与 kept 一致 */
function f4AssertCacheBounds(snap, limits, label) {
  const { cache } = snap;
  assert.ok(cache, `${label} 缺少 cache 统计`);
  assert.ok(cache.objects.stdout <= F4_MAX_OBJECTS_PER_STREAM, `${label} stdout 缓存对象数越界`);
  assert.ok(cache.objects.stderr <= F4_MAX_OBJECTS_PER_STREAM, `${label} stderr 缓存对象数越界`);
  assert.ok(cache.capacity.stdout <= limits.stdoutBytes, `${label} stdout 缓存容量超过单流预算`);
  assert.ok(cache.capacity.stderr <= limits.stderrBytes, `${label} stderr 缓存容量超过单流预算`);
  assert.ok(cache.capacity.total <= limits.totalBytes, `${label} 两条流缓存容量之和超过合计预算`);
  assert.ok(
    cache.objects.stdout + cache.objects.stderr <= F4_MAX_OBJECTS_PER_STREAM * 2,
    `${label} 长期缓存对象合计超过 2 个`,
  );
  assert.ok(cache.bytes.total <= limits.totalBytes, `${label} 缓存字节之和超过合计预算`);
  assert.equal(cache.bytes.stdout, snap.bytes.stdout, `${label} 缓存字节与 kept.stdout 不一致`);
  assert.equal(cache.bytes.stderr, snap.bytes.stderr, `${label} 缓存字节与 kept.stderr 不一致`);
  assert.equal(cache.bytes.total, snap.bytes.total, `${label} 缓存字节与 kept.total 不一致`);
  assert.ok(cache.allocations.stdout >= cache.objects.stdout, `${label} stdout 分配次数少于对象数`);
  assert.ok(cache.allocations.stderr >= cache.objects.stderr, `${label} stderr 分配次数少于对象数`);
}

test('F4-01 每次 1 字节写满 stdout 预算：缓存对象恒为 1 个，第 129 字节才超限', () => {
  const limits = F4_SMALL_LIMITS;
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x41]);
  for (let i = 0; i < limits.stdoutBytes; i += 1) {
    assert.equal(b.push('stdout', one), true, `第 ${i + 1} 次写入应成功`);
    const snap = b.snapshot();
    f4AssertCacheBounds(snap, limits, `F4-01-${i}`);
    assert.equal(snap.cache.objects.stdout, 1);
    assert.equal(snap.cache.objects.stderr, 0);
  }
  const full = b.snapshot();
  f4AssertCacheBounds(full, limits, 'F4-01-full');
  assert.equal(full.bytes.stdout, limits.stdoutBytes);
  assert.equal(full.limitExceeded, false);

  assert.equal(b.push('stdout', one), false);
  const over = b.snapshot();
  f4AssertCacheBounds(over, limits, 'F4-01-over');
  assert.equal(over.limitExceeded, true);
  assert.equal(over.limitExceededStream, 'stdout');
  assert.equal(over.cache.objects.stdout, 1);
  assert.equal(over.cache.capacity.stdout, full.cache.capacity.stdout);
  assert.equal(over.cache.bytes.stdout, limits.stdoutBytes);
  assert.equal(over.stdout, 'A'.repeat(limits.stdoutBytes));
});

test('F4-02 每次 1 字节写满 stderr 预算：合计预算同步耗尽且对象有界', () => {
  const limits = { stdoutBytes: 128, stderrBytes: 128, totalBytes: 128 };
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x42]);
  for (let i = 0; i < limits.stderrBytes; i += 1) {
    assert.equal(b.push('stderr', one), true, `第 ${i + 1} 次写入应成功`);
  }
  const full = b.snapshot();
  f4AssertCacheBounds(full, limits, 'F4-02-full');
  assert.equal(full.bytes.stderr, limits.stderrBytes);
  assert.equal(full.occupied.total, limits.totalBytes);
  assert.equal(full.limitExceeded, false);

  assert.equal(b.push('stderr', one), false);
  const over = b.snapshot();
  f4AssertCacheBounds(over, limits, 'F4-02-over');
  assert.equal(over.limitExceeded, true);
  assert.equal(over.limitExceededStream, 'stderr');
  assert.equal(over.cache.objects.stderr, 1);
  assert.equal(over.cache.objects.stdout, 0);
});

test('F4-03 每次 2 字节持续写入：对象数不变，边界精确', () => {
  const limits = { stdoutBytes: 128, stderrBytes: 128, totalBytes: 200 };
  const b = createOutputBudget(limits);
  const two = Buffer.from([0x41, 0x42]);
  assert.equal(f4PushRepeated(b, 'stdout', two, 64), true);
  const full = b.snapshot();
  f4AssertCacheBounds(full, limits, 'F4-03-full');
  assert.equal(full.bytes.stdout, 128);
  assert.equal(full.stdout, 'AB'.repeat(64));
  assert.equal(full.limitExceeded, false);
  assert.equal(b.push('stdout', two), false);
  const over = b.snapshot();
  f4AssertCacheBounds(over, limits, 'F4-03-over');
  assert.equal(over.limitExceeded, true);
  assert.equal(over.cache.objects.stdout, 1);
  assert.equal(over.bytes.stdout, 128);
});

test('F4-04 每次 3 字节持续写入：容量封顶在预算内', () => {
  const limits = { stdoutBytes: 126, stderrBytes: 126, totalBytes: 200 };
  const b = createOutputBudget(limits);
  const three = Buffer.from([0x41, 0x42, 0x43]);
  assert.equal(f4PushRepeated(b, 'stdout', three, 42), true);
  const full = b.snapshot();
  f4AssertCacheBounds(full, limits, 'F4-04-full');
  assert.equal(full.bytes.stdout, 126);
  assert.ok(full.cache.capacity.stdout <= 126);
  assert.equal(full.limitExceeded, false);
  assert.equal(b.push('stdout', three), false);
  const over = b.snapshot();
  f4AssertCacheBounds(over, limits, 'F4-04-over');
  assert.equal(over.cache.capacity.stdout, full.cache.capacity.stdout);
  assert.equal(over.limitExceeded, true);
});

test('F4-05 每次 4 字节持续写入：缓存结构不随片段数量增长', () => {
  const limits = { stdoutBytes: 128, stderrBytes: 128, totalBytes: 200 };
  const b = createOutputBudget(limits);
  const four = Buffer.from([0x41, 0x42, 0x43, 0x44]);
  assert.equal(f4PushRepeated(b, 'stdout', four, 32), true);
  const full = b.snapshot();
  f4AssertCacheBounds(full, limits, 'F4-05-full');
  assert.equal(full.bytes.stdout, 128);
  assert.equal(full.stdout, 'ABCD'.repeat(32));
  assert.equal(full.cache.allocations.stdout, 1);
  assert.equal(b.push('stdout', four), false);
  assert.equal(b.snapshot().cache.objects.stdout, 1);
});

test('F4-06 大量 1 字节片段（含超限后继续输入）后仍只有 1 个缓存对象', () => {
  const limits = { stdoutBytes: 512, stderrBytes: 512, totalBytes: 600 };
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x7a]);
  for (let i = 0; i < 2000; i += 1) {
    b.push('stdout', one);
  }
  const snap = b.snapshot();
  f4AssertCacheBounds(snap, limits, 'F4-06');
  assert.equal(snap.cache.objects.stdout, 1);
  assert.equal(snap.cache.allocations.stdout, 1);
  assert.equal(snap.bytes.stdout, 512);
  assert.equal(snap.raw.stdout, 2000);
  assert.equal(snap.limitExceeded, true);
});

test('F4-07 达到预算后继续 push：缓存对象与容量都不再增长', () => {
  const limits = F4_SMALL_LIMITS;
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x41]);
  for (let i = 0; i < limits.stdoutBytes; i += 1) {
    b.push('stdout', one);
  }
  const before = b.snapshot();
  f4PushRepeated(b, 'stdout', one, 100);
  const after = b.snapshot();
  assert.deepEqual(after.cache, before.cache);
  assert.deepEqual(after.bytes, before.bytes);
  assert.equal(after.raw.stdout, before.raw.stdout + 100);
});

test('F4-08 两条流交替写极小片段：各自只有 1 个缓存对象且合计不越界', () => {
  const limits = { stdoutBytes: 100, stderrBytes: 100, totalBytes: 150 };
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x41]);
  for (let i = 0; i < 60; i += 1) {
    b.push('stdout', one);
    b.push('stderr', one);
  }
  const half = b.snapshot();
  f4AssertCacheBounds(half, limits, 'F4-08-half');
  assert.equal(half.bytes.stdout, 60);
  assert.equal(half.bytes.stderr, 60);
  assert.equal(half.cache.objects.stdout, 1);
  assert.equal(half.cache.objects.stderr, 1);
  assert.equal(half.limitExceeded, false);

  for (let i = 0; i < 60; i += 1) {
    b.push('stdout', one);
    b.push('stderr', one);
  }
  const over = b.snapshot();
  f4AssertCacheBounds(over, limits, 'F4-08-over');
  assert.equal(over.limitExceeded, true);
  assert.ok(over.occupied.total <= limits.totalBytes);
  assert.equal(over.cache.objects.stdout, 1);
  assert.equal(over.cache.objects.stderr, 1);
});

test('F4-09 默认预算下 stdout 缓存容量按页分配且不超过单流预算', () => {
  const b = createOutputBudget();
  const snap0 = b.snapshot();
  assert.equal(snap0.cache.objects.stdout, 0);
  assert.equal(snap0.cache.capacity.stdout, 0);
  assert.equal(b.push('stdout', Buffer.alloc(100, 0x41)), true);
  const snap = b.snapshot();
  assert.equal(snap.cache.objects.stdout, 1);
  assert.equal(snap.cache.capacity.stdout, OUTPUT_CACHE_PAGE_BYTES);
  assert.ok(snap.cache.capacity.stdout <= OUTPUT_LIMIT_DEFAULTS.stdoutBytes);
  assert.equal(snap.cache.bytes.stdout, 100);
});

test('F4-10 默认预算下 stderr 缓存容量按页分配且不超过单流预算', () => {
  const b = createOutputBudget();
  assert.equal(b.push('stderr', Buffer.alloc(1, 0x42)), true);
  const snap = b.snapshot();
  assert.equal(snap.cache.objects.stderr, 1);
  assert.equal(snap.cache.capacity.stderr, OUTPUT_CACHE_PAGE_BYTES);
  assert.ok(snap.cache.capacity.stderr <= OUTPUT_LIMIT_DEFAULTS.stderrBytes);
  assert.equal(snap.cache.objects.stdout, 0);
  assert.equal(snap.cache.capacity.stdout, 0);
});

test('F4-11 两流缓存容量各有硬上限，缓存字节之和不超过合计预算', () => {
  const limits = { stdoutBytes: 256, stderrBytes: 256, totalBytes: 384 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(200, 0x41)), true);
  assert.equal(b.push('stderr', Buffer.alloc(150, 0x42)), true);
  const snap = b.snapshot();
  f4AssertCacheBounds(snap, limits, 'F4-11');
  assert.equal(snap.bytes.total, 350);
  assert.ok(snap.bytes.total <= limits.totalBytes);
  assert.ok(snap.cache.capacity.stdout <= 256);
  assert.ok(snap.cache.capacity.stderr <= 256);
});

test('F4-12 缓存对象数量存在明确最大值：每流 0 或 1 个', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 96 };
  const b = createOutputBudget(limits);
  const empty = b.snapshot();
  assert.equal(empty.cache.objects.stdout, 0);
  assert.equal(empty.cache.objects.stderr, 0);
  b.push('stdout', Buffer.from([0x41]));
  assert.equal(b.snapshot().cache.objects.stdout, 1);
  b.push('stderr', Buffer.from([0x42]));
  const both = b.snapshot();
  assert.equal(both.cache.objects.stdout, 1);
  assert.equal(both.cache.objects.stderr, 1);
  assert.equal(both.cache.objects.stdout + both.cache.objects.stderr, 2);
  assert.equal(F4_MAX_OBJECTS_PER_STREAM, 1);
});

test('F4-13 大量小 Buffer 不产生长期保留的独立 Buffer 对象', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 64 };
  const b = createOutputBudget(limits);
  for (let i = 0; i < 200; i += 1) {
    b.push('stdout', Buffer.from([0x41]));
  }
  const snap = b.snapshot();
  f4AssertCacheBounds(snap, limits, 'F4-13');
  assert.equal(snap.cache.allocations.stdout, 1);
  assert.equal(snap.cache.objects.stdout, 1);
  assert.equal(snap.cache.capacity.stdout, 64);
});

test('F4-14 snapshot 反复调用不产生额外缓存，也不改变结构统计', () => {
  const limits = F4_SMALL_LIMITS;
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from('hello', 'utf8')), true);
  const first = b.snapshot();
  const second = b.snapshot();
  assert.deepEqual(second.cache, first.cache);
  assert.deepEqual(second.bytes, first.bytes);
  assert.deepEqual(second.occupied, first.occupied);
  assert.equal(second.stdout, first.stdout);
  assert.equal(b.push('stdout', Buffer.from('!', 'utf8')), true);
  const third = b.snapshot();
  assert.equal(third.stdout, 'hello!');
  assert.equal(third.cache.objects.stdout, 1);
  assert.equal(third.cache.bytes.stdout, 6);
});

test('F4-15 snapshot 返回内容与输入字节完全一致', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 96 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from('abc', 'utf8')), true);
  assert.equal(b.push('stdout', Buffer.from('中文', 'utf8')), true);
  assert.equal(b.push('stderr', Buffer.from('err', 'utf8')), true);
  const snap = b.snapshot();
  assert.equal(snap.stdout, 'abc中文');
  assert.equal(snap.stderr, 'err');
  assert.equal(snap.bytes.stdout, Buffer.byteLength('abc中文', 'utf8'));
  assert.equal(snap.cache.bytes.stdout, snap.bytes.stdout);
});

test('F4-16 1 字节分片输入中文：不产生 U+FFFD，缓存只有 1 个对象', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 96 };
  const b = createOutputBudget(limits);
  const bytes = [...Buffer.from('中文', 'utf8')];
  for (let i = 0; i < bytes.length; i += 1) {
    assert.equal(b.push('stdout', Buffer.from([bytes[i]])), true);
    f4AssertCacheBounds(b.snapshot(), limits, `F4-16-${i}`);
  }
  const snap = b.snapshot();
  assert.equal(snap.stdout, '中文');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 6);
  assert.equal(snap.cache.objects.stdout, 1);
  assert.equal(snap.cache.bytes.stdout, 6);
});

test('F4-17 1 字节分片输入四字节 emoji：跨 Buffer 拼接正确', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 96 };
  const b = createOutputBudget(limits);
  const bytes = [...Buffer.from('😀', 'utf8')];
  assert.equal(bytes.length, 4);
  for (let i = 0; i < bytes.length; i += 1) {
    assert.equal(b.push('stdout', Buffer.from([bytes[i]])), true);
    const snap = b.snapshot();
    assert.ok(snap.pending.stdout <= UTF8_MAX_PENDING);
    assert.ok(snap.cache.objects.stdout <= F4_MAX_OBJECTS_PER_STREAM);
  }
  const snap = b.snapshot();
  assert.equal(snap.stdout, '😀');
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.limitExceeded, false);
});

test('F4-18 中文与 ASCII 混合分片：逐字节输入后内容一致', () => {
  const limits = { stdoutBytes: 128, stderrBytes: 64, totalBytes: 160 };
  const b = createOutputBudget(limits);
  const text = 'a中b😀c';
  const bytes = [...Buffer.from(text, 'utf8')];
  for (let i = 0; i < bytes.length; i += 1) {
    assert.equal(b.push('stdout', Buffer.from([bytes[i]])), true);
  }
  const snap = b.snapshot();
  assert.equal(snap.stdout, text);
  assert.equal(snap.bytes.stdout, Buffer.byteLength(text, 'utf8'));
  assert.equal(snap.cache.objects.stdout, 1);
});

test('F4-19 多个 UTF-8 字符连续分片：缓存块数不随分片数增长', () => {
  const limits = { stdoutBytes: 96, stderrBytes: 64, totalBytes: 128 };
  const b = createOutputBudget(limits);
  const text = '中文测试';
  const bytes = [...Buffer.from(text, 'utf8')];
  for (let i = 0; i < bytes.length; i += 1) {
    b.push('stdout', Buffer.from([bytes[i]]));
  }
  const snap = b.snapshot();
  assert.equal(snap.stdout, text);
  assert.equal(snap.cache.objects.stdout, 1);
  assert.equal(snap.cache.allocations.stdout, 1);
  assert.equal(snap.bytes.stdout, 12);
});

test('F4-20 恰好达到预算边界：不超限，再加 1 字节才超限', () => {
  const limits = { stdoutBytes: 12, stderrBytes: 12, totalBytes: 24 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(12, 0x41)), true);
  const exact = b.snapshot();
  f4AssertCacheBounds(exact, limits, 'F4-20-exact');
  assert.equal(exact.bytes.stdout, 12);
  assert.equal(exact.limitExceeded, false);
  assert.equal(b.push('stdout', Buffer.from([0x41])), false);
  const over = b.snapshot();
  f4AssertCacheBounds(over, limits, 'F4-20-over');
  assert.equal(over.bytes.stdout, 12);
  assert.equal(over.limitExceeded, true);
  assert.equal(over.cache.capacity.stdout, exact.cache.capacity.stdout);
});

test('F4-21 剩余预算放不下完整字符：整字符拒绝并立即超限', () => {
  const limits = { stdoutBytes: 10, stderrBytes: 10, totalBytes: 20 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from('abcdefgh', 'utf8')), true);
  assert.equal(b.push('stdout', Buffer.from('中', 'utf8')), false);
  const snap = b.snapshot();
  f4AssertCacheBounds(snap, limits, 'F4-21');
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.bytes.stdout, 8);
  assert.equal(snap.stdout, 'abcdefgh');
  assert.equal(snap.occupied.stdout, 10);
});

test('F4-22 pending 跨多个 Buffer 后补齐：缓存仍只有 1 个对象', () => {
  const limits = { stdoutBytes: 32, stderrBytes: 32, totalBytes: 48 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xe4, 0xb8])), true);
  let snap = b.snapshot();
  assert.equal(snap.pending.stdout, 2);
  assert.equal(snap.cache.bytes.stdout, 0);
  assert.equal(b.push('stdout', Buffer.from([0xad])), true);
  snap = b.snapshot();
  assert.equal(snap.stdout, '中');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.bytes.stdout, 3);
  assert.equal(snap.cache.objects.stdout, 1);
});

test('F4-23 stop 清理 pending 后不退还预算，缓存结构不变', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 24 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xe4, 0xb8])), true);
  const before = b.snapshot();
  assert.equal(before.pending.stdout, 2);
  assert.equal(before.occupied.stdout, 2);
  b.stop();
  const after = b.snapshot();
  assert.equal(after.pending.stdout, 0);
  assert.equal(after.occupied.stdout, 2);
  assert.deepEqual(after.cache, before.cache);
  assert.equal(b.push('stdout', Buffer.from([0x41])), false);
  assert.deepEqual(b.snapshot().cache, before.cache);
});

test('F4-24 超限后继续输入：缓存对象数量与容量都不再增长', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 24 };
  const b = createOutputBudget(limits);
  for (let i = 0; i < 16; i += 1) {
    b.push('stdout', Buffer.from([0x41]));
  }
  assert.equal(b.push('stdout', Buffer.from([0x41])), false);
  const over = b.snapshot();
  assert.equal(over.limitExceeded, true);
  for (let i = 0; i < 50; i += 1) {
    b.push('stdout', Buffer.alloc(1024, 0x41));
    b.push('stderr', Buffer.alloc(1024, 0x42));
  }
  const after = b.snapshot();
  assert.deepEqual(after.cache, over.cache);
  assert.equal(after.raw.stdout, 16 + 1 + 50 * 1024);
  assert.equal(after.raw.stderr, 50 * 1024);
});

test('F4-25 自定义小预算：结构按该预算封顶，快照回显配置', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 24 };
  const b = createOutputBudget(limits);
  assert.deepEqual(b.snapshot().limits, limits);
  assert.equal(b.push('stdout', Buffer.alloc(16, 0x41)), true);
  assert.equal(b.push('stderr', Buffer.alloc(8, 0x42)), true);
  const snap = b.snapshot();
  f4AssertCacheBounds(snap, limits, 'F4-25');
  assert.equal(snap.occupied.total, 24);
  assert.ok(snap.cache.capacity.stdout <= 16);
  assert.ok(snap.cache.capacity.stderr <= 16);
  assert.equal(b.push('stderr', Buffer.from([0x42])), false);
});

test('F4-26 stdout 与 stderr 预算互相独立：一条超限不影响另一条容量', () => {
  const limits = { stdoutBytes: 8, stderrBytes: 16, totalBytes: 32 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(8, 0x41)), true);
  assert.equal(b.push('stdout', Buffer.from([0x41])), false);
  const afterStdout = b.snapshot();
  assert.equal(afterStdout.limitExceeded, true);
  assert.equal(afterStdout.limitExceededStream, 'stdout');
  assert.equal(afterStdout.cache.objects.stdout, 1);
  assert.equal(afterStdout.cache.objects.stderr, 0);
  assert.equal(afterStdout.cache.capacity.stderr, 0);
});

test('F4-27 合计预算先耗尽：以合计额为准触发超限并保留完整字符边界', () => {
  const limits = { stdoutBytes: 100, stderrBytes: 100, totalBytes: 60 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(40, 0x41)), true);
  let snap = b.snapshot();
  assert.equal(snap.occupied.total, 40);
  assert.equal(b.push('stderr', Buffer.alloc(30, 0x42)), false);
  snap = b.snapshot();
  f4AssertCacheBounds(snap, limits, 'F4-27');
  assert.equal(snap.limitExceeded, true);
  assert.equal(snap.limitExceededStream, 'stderr');
  assert.equal(snap.occupied.total, 60);
  assert.equal(snap.bytes.stderr, 20);
  assert.equal(snap.cache.objects.stderr, 1);
});

test('F4-28 超限状态保持稳定：重复快照与 stop 都不撤销超限', () => {
  const limits = { stdoutBytes: 8, stderrBytes: 8, totalBytes: 8 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(8, 0x41)), true);
  assert.equal(b.push('stdout', Buffer.alloc(4, 0x41)), false);
  const first = b.snapshot();
  assert.equal(first.limitExceeded, true);
  assert.equal(first.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(b.exceeded, true);
  b.stop();
  const second = b.snapshot();
  assert.equal(second.limitExceeded, true);
  assert.equal(second.limitCode, OUTPUT_LIMIT_CODE);
  assert.equal(b.exceeded, true);
  assert.deepEqual(second.cache, first.cache);
  assert.deepEqual(second.bytes, first.bytes);
});

test('F4-29 stop 后继续 push：不缓存、不扩容、预算不退还', () => {
  const limits = { stdoutBytes: 32, stderrBytes: 32, totalBytes: 48 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(4, 0x41)), true);
  b.stop();
  const before = b.snapshot();
  assert.equal(b.stopped, true);
  for (let i = 0; i < 10; i += 1) {
    assert.equal(b.push('stdout', Buffer.alloc(8, 0x41)), false);
  }
  const after = b.snapshot();
  assert.deepEqual(after.cache, before.cache);
  assert.deepEqual(after.bytes, before.bytes);
  assert.deepEqual(after.occupied, before.occupied);
  assert.equal(after.raw.stdout, before.raw.stdout);
});

test('F4-30 非法 UTF-8 不绕过缓存容量限制：按单字节计费且对象有界', () => {
  const limits = { stdoutBytes: 8, stderrBytes: 8, totalBytes: 16 };
  const b = createOutputBudget(limits);
  const illegal = Buffer.from([0xc0]);
  for (let i = 0; i < 8; i += 1) {
    assert.equal(b.push('stdout', illegal), true, `第 ${i + 1} 个非法字节应可缓存`);
    const snap = b.snapshot();
    assert.equal(snap.cache.objects.stdout, 1);
    assert.equal(snap.pending.stdout, 0);
  }
  const full = b.snapshot();
  f4AssertCacheBounds(full, limits, 'F4-30-full');
  assert.equal(full.bytes.stdout, 8);
  assert.equal(full.occupied.stdout, 8);
  assert.equal(full.stdout, '\uFFFD'.repeat(8));
  assert.equal(b.push('stdout', illegal), false);
  const over = b.snapshot();
  f4AssertCacheBounds(over, limits, 'F4-30-over');
  assert.equal(over.limitExceeded, true);
  assert.equal(over.cache.objects.stdout, 1);
  assert.equal(over.cache.capacity.stdout, full.cache.capacity.stdout);
});

// ---------------------------------------------------------------------------
// F5：共享缓存容量约束。核心验收：任何时刻
//   capacity.stdout <= stdoutBytes
//   capacity.stderr <= stderrBytes
//   capacity.stdout + capacity.stderr <= totalBytes
// 且一条流提前分配的容量不得挤掉另一条流的真实预算。
// ---------------------------------------------------------------------------

/** 断言共享容量池三条硬不变量（含对象数量），全部通过真实 push/snapshot 流程验证 */
function f5AssertSharedCapacity(snap, limits, label) {
  const { cache } = snap;
  f4AssertCacheBounds(snap, limits, label);
  assert.ok(cache.capacity.stdout <= limits.stdoutBytes, `${label} stdout 容量超过单流预算`);
  assert.ok(cache.capacity.stderr <= limits.stderrBytes, `${label} stderr 容量超过单流预算`);
  assert.ok(cache.capacity.total <= limits.totalBytes, `${label} 两流容量之和超过合计预算`);
  assert.ok(cache.capacity.total <= cache.capacity.stdout + cache.capacity.stderr, `${label} 容量合计统计不一致`);
  assert.ok(cache.objects.stdout <= 1, `${label} stdout 长期缓存对象超过 1`);
  assert.ok(cache.objects.stderr <= 1, `${label} stderr 长期缓存对象超过 1`);
  assert.ok(cache.objects.stdout + cache.objects.stderr <= 2, `${label} 长期缓存对象合计超过 2`);
  assert.ok(cache.bytes.total <= cache.capacity.total, `${label} 缓存字节超过已分配容量`);
  return snap;
}

test('F5-01 仅 stdout 扩容时，容量不超过 totalBytes', () => {
  const limits = { stdoutBytes: 256, stderrBytes: 256, totalBytes: 384 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(200, 0x41)), true);
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-01');
  assert.equal(snap.cache.capacity.stdout, 256);
  assert.equal(snap.cache.capacity.stderr, 0);
  assert.ok(snap.cache.capacity.total <= limits.totalBytes);
});

test('F5-02 仅 stderr 扩容时，容量不超过 totalBytes', () => {
  const limits = { stdoutBytes: 256, stderrBytes: 256, totalBytes: 384 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stderr', Buffer.alloc(200, 0x42)), true);
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-02');
  assert.equal(snap.cache.capacity.stdout, 0);
  assert.equal(snap.cache.capacity.stderr, 256);
  assert.ok(snap.cache.capacity.total <= limits.totalBytes);
});

test('F5-03 两流交替扩容：每一步的容量总和都不超过 totalBytes', () => {
  const limits = { stdoutBytes: 200, stderrBytes: 200, totalBytes: 250 };
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x41]);
  for (let i = 0; i < 125; i += 1) {
    b.push('stdout', one);
    b.push('stderr', one);
    f5AssertSharedCapacity(b.snapshot(), limits, `F5-03-${i}`);
  }
  const snap = b.snapshot();
  assert.equal(snap.occupied.total, 250);
  assert.equal(snap.bytes.stdout, 125);
  assert.equal(snap.bytes.stderr, 125);
  assert.ok(snap.cache.capacity.total <= 250);
});

test('F5-04 两流都写满各自预算：容量合计不超过 totalBytes', () => {
  const limits = { stdoutBytes: 256, stderrBytes: 256, totalBytes: 384 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(256, 0x41)), true);
  assert.equal(b.push('stderr', Buffer.alloc(128, 0x42)), true);
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-04');
  assert.equal(snap.bytes.stdout, 256);
  assert.equal(snap.bytes.stderr, 128);
  assert.equal(snap.occupied.total, 384);
  assert.equal(snap.cache.capacity.total, 384);
  assert.equal(b.push('stderr', Buffer.from([0x42])), false);
  assert.equal(b.snapshot().cache.capacity.total, 384);
});

test('F5-05 256/256/384 场景：合计容量被压在 384 以内（第四次实现会到 512）', () => {
  const limits = { stdoutBytes: 256, stderrBytes: 256, totalBytes: 384 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(128, 0x41)), true);
  assert.equal(b.push('stderr', Buffer.alloc(128, 0x42)), true);
  let snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-05-a');
  assert.ok(snap.cache.capacity.total <= 384);
  assert.equal(b.push('stdout', Buffer.alloc(128, 0x41)), true);
  snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-05-b');
  assert.equal(snap.bytes.stdout, 256);
  assert.equal(snap.cache.capacity.total, 384);
  assert.equal(b.push('stderr', Buffer.alloc(128, 0x42)), false);
  snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-05-c');
  assert.equal(snap.bytes.total, 384);
  assert.equal(snap.occupied.total, 384);
  assert.equal(snap.bytes.stdout, 256);
  assert.equal(snap.bytes.stderr, 128);
  assert.equal(snap.cache.capacity.total, 384);
});

test('F5-06 stdout 先扩容、stderr 后扩容：不出现超分配，且回收对端余量', () => {
  const limits = { stdoutBytes: 128, stderrBytes: 128, totalBytes: 160 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(100, 0x41)), true);
  let snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-06-a');
  assert.equal(snap.cache.capacity.stdout, 128);
  assert.equal(b.push('stderr', Buffer.alloc(40, 0x42)), true);
  snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-06-b');
  assert.equal(snap.bytes.stderr, 40);
  assert.equal(snap.cache.capacity.stdout, 100);
  assert.equal(snap.cache.capacity.stderr, 60);
  assert.equal(snap.cache.capacity.total, 160);
  assert.ok(snap.cache.shrinks.stdout >= 1);
});

test('F5-07 stderr 先扩容、stdout 后扩容：不出现超分配', () => {
  const limits = { stdoutBytes: 128, stderrBytes: 128, totalBytes: 160 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stderr', Buffer.alloc(40, 0x42)), true);
  assert.equal(b.push('stdout', Buffer.alloc(100, 0x41)), true);
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-07');
  assert.equal(snap.bytes.stdout, 100);
  assert.equal(snap.bytes.stderr, 40);
  assert.equal(snap.cache.capacity.stderr, 40);
  assert.equal(snap.cache.capacity.stdout, 120);
  assert.equal(snap.cache.capacity.total, 160);
  assert.ok(snap.cache.shrinks.stderr >= 1);
});

test('F5-08 一条流只用少量预算，另一条流仍能用满剩余共享容量', () => {
  const limits = { stdoutBytes: 100, stderrBytes: 256, totalBytes: 300 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(10, 0x41)), true);
  const before = b.snapshot();
  assert.equal(before.cache.capacity.stdout, 100);
  assert.equal(b.push('stderr', Buffer.alloc(256, 0x42)), true);
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-08');
  assert.equal(snap.bytes.stderr, 256);
  assert.equal(snap.cache.capacity.stderr, 256);
  assert.equal(snap.cache.capacity.stdout, 10);
  assert.equal(snap.cache.capacity.total, 266);
  assert.ok(snap.cache.shrinks.stdout >= 1);
});

test('F5-09 一条流写满单流预算，另一条流不得突破 totalBytes', () => {
  const limits = { stdoutBytes: 128, stderrBytes: 128, totalBytes: 160 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(128, 0x41)), true);
  assert.equal(b.push('stderr', Buffer.alloc(32, 0x42)), true);
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-09');
  assert.equal(snap.bytes.stdout, 128);
  assert.equal(snap.bytes.stderr, 32);
  assert.equal(snap.occupied.total, 160);
  assert.equal(snap.cache.capacity.total, 160);
  assert.equal(b.push('stderr', Buffer.from([0x42])), false);
  assert.equal(b.snapshot().cache.capacity.total, 160);
});

test('F5-10 totalBytes 小于任意单流预算时，仍然满足共享容量上限', () => {
  const limits = { stdoutBytes: 256, stderrBytes: 256, totalBytes: 100 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(100, 0x41)), true);
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-10');
  assert.equal(snap.cache.capacity.stdout, 100);
  assert.equal(snap.cache.capacity.total, 100);
  assert.equal(b.push('stdout', Buffer.from([0x41])), false);
  assert.equal(b.snapshot().cache.capacity.total, 100);
});

test('F5-11 stdout 连续写入大量 1 字节 Buffer：容量合计不越界', () => {
  const limits = { stdoutBytes: 512, stderrBytes: 64, totalBytes: 300 };
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x41]);
  for (let i = 0; i < 300; i += 1) {
    assert.equal(b.push('stdout', one), true, `第 ${i + 1} 字节应可写入`);
    f5AssertSharedCapacity(b.snapshot(), limits, `F5-11-${i}`);
  }
  const snap = b.snapshot();
  assert.equal(snap.bytes.stdout, 300);
  assert.equal(snap.cache.capacity.total, 300);
  assert.equal(snap.cache.objects.stdout, 1);
  assert.equal(b.push('stdout', one), false);
});

test('F5-12 stderr 连续写入大量 1 字节 Buffer：容量合计不越界', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 512, totalBytes: 300 };
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x42]);
  for (let i = 0; i < 300; i += 1) {
    assert.equal(b.push('stderr', one), true, `第 ${i + 1} 字节应可写入`);
  }
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-12');
  assert.equal(snap.bytes.stderr, 300);
  assert.equal(snap.cache.capacity.total, 300);
  assert.equal(snap.cache.objects.stderr, 1);
});

test('F5-13 两流交替写入 1 字节：每步容量总和不越界', () => {
  const limits = { stdoutBytes: 200, stderrBytes: 200, totalBytes: 250 };
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x41]);
  for (let i = 0; i < 100; i += 1) {
    b.push('stdout', one);
    b.push('stderr', one);
    f5AssertSharedCapacity(b.snapshot(), limits, `F5-13-${i}`);
  }
  const snap = b.snapshot();
  assert.equal(snap.bytes.stdout, 100);
  assert.equal(snap.bytes.stderr, 100);
  assert.ok(snap.cache.capacity.total <= 250);
});

test('F5-14 大量小 Buffer 后长期缓存对象仍不超过两个', () => {
  const limits = { stdoutBytes: 256, stderrBytes: 256, totalBytes: 384 };
  const b = createOutputBudget(limits);
  const one = Buffer.from([0x41]);
  for (let i = 0; i < 192; i += 1) {
    b.push('stdout', one);
    b.push('stderr', one);
  }
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-14');
  assert.ok(snap.cache.objects.stdout <= 1);
  assert.ok(snap.cache.objects.stderr <= 1);
  assert.ok(snap.cache.objects.stdout + snap.cache.objects.stderr <= 2);
  assert.ok(snap.cache.capacity.total <= 384);
  // 每次 push 至多触发一次扩容分配，因此分配次数天然有界于 push 次数
  assert.ok(snap.cache.allocations.stdout + snap.cache.allocations.stderr <= 384);
});

test('F5-15 超限后继续推送大量 Buffer：容量与对象数量都不增长', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 96 };
  const b = createOutputBudget(limits);
  for (let i = 0; i < 64; i += 1) {
    b.push('stdout', Buffer.from([0x41]));
  }
  assert.equal(b.push('stdout', Buffer.from([0x41])), false);
  const over = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-15-over');
  for (let i = 0; i < 100; i += 1) {
    b.push('stdout', Buffer.alloc(512, 0x41));
    b.push('stderr', Buffer.alloc(512, 0x42));
  }
  const after = b.snapshot();
  assert.deepEqual(after.cache, over.cache);
  assert.equal(after.raw.stdout, 64 + 1 + 100 * 512);
  assert.equal(after.raw.stderr, 100 * 512);
});

test('F5-16 中文字符跨 Buffer 边界：容量分配不破坏字符', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 96 };
  const b = createOutputBudget(limits);
  const bytes = [...Buffer.from('中文', 'utf8')];
  for (let i = 0; i < bytes.length; i += 1) {
    assert.equal(b.push('stdout', Buffer.from([bytes[i]])), true);
    f5AssertSharedCapacity(b.snapshot(), limits, `F5-16-${i}`);
  }
  const snap = b.snapshot();
  assert.equal(snap.stdout, '中文');
  assert.equal(snap.bytes.stdout, 6);
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.cache.capacity.total, snap.cache.capacity.stdout);
});

test('F5-17 Emoji 跨 Buffer 边界：容量分配不破坏字符', () => {
  const limits = { stdoutBytes: 64, stderrBytes: 64, totalBytes: 96 };
  const b = createOutputBudget(limits);
  const bytes = [...Buffer.from('😀', 'utf8')];
  for (let i = 0; i < bytes.length; i += 1) {
    assert.equal(b.push('stdout', Buffer.from([bytes[i]])), true);
    f5AssertSharedCapacity(b.snapshot(), limits, `F5-17-${i}`);
  }
  const snap = b.snapshot();
  assert.equal(snap.stdout, '😀');
  assert.equal(snap.bytes.stdout, 4);
  assert.equal(snap.pending.stdout, 0);
});

test('F5-18 pending 在共享容量紧张时也不突破 totalBytes', () => {
  const limits = { stdoutBytes: 32, stderrBytes: 32, totalBytes: 40 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.alloc(20, 0x41)), true);
  assert.equal(b.push('stderr', Buffer.alloc(15, 0x42)), true);
  let snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-18-a');
  assert.equal(snap.occupied.total, 35);
  assert.equal(b.push('stdout', Buffer.from([0xe4, 0xb8])), true);
  snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-18-b');
  assert.equal(snap.pending.stdout, 2);
  assert.equal(snap.occupied.total, 37);
  assert.ok(snap.occupied.total <= limits.totalBytes);
  assert.ok(snap.cache.capacity.total <= limits.totalBytes);
  snap = b.snapshot();
  assert.equal(snap.cache.capacity.total, 40);
});

test('F5-19 stop 清理 pending 后不退还已占用预算，容量也不变', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 24 };
  const b = createOutputBudget(limits);
  assert.equal(b.push('stdout', Buffer.from([0xe4, 0xb8])), true);
  const before = b.snapshot();
  assert.equal(before.pending.stdout, 2);
  assert.equal(before.occupied.stdout, 2);
  b.stop();
  const after = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-19');
  assert.equal(after.pending.stdout, 0);
  assert.equal(after.occupied.stdout, 2);
  assert.deepEqual(after.cache, before.cache);
  assert.equal(b.push('stdout', Buffer.from([0x41])), false);
  assert.deepEqual(b.snapshot().cache, before.cache);
});

test('F5-20 非法 UTF-8 输入不导致共享容量或 pending 无界增长', () => {
  const limits = { stdoutBytes: 16, stderrBytes: 16, totalBytes: 24 };
  const b = createOutputBudget(limits);
  const illegal = Buffer.from([0xc0]);
  for (let i = 0; i < 16; i += 1) {
    b.push('stdout', illegal);
  }
  assert.equal(b.push('stdout', illegal), false);
  for (let i = 0; i < 100; i += 1) {
    b.push('stdout', illegal);
    b.push('stderr', illegal);
  }
  const snap = f5AssertSharedCapacity(b.snapshot(), limits, 'F5-20');
  assert.equal(snap.pending.stdout, 0);
  assert.equal(snap.pending.stderr, 0);
  assert.equal(snap.cache.capacity.total, 16);
  assert.equal(snap.bytes.stdout, 16);
  assert.equal(snap.stdout, '\uFFFD'.repeat(16));
  assert.ok(snap.cache.objects.stdout + snap.cache.objects.stderr <= 2);
});
