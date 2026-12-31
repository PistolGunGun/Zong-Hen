#!/usr/bin/env node
/**
 * 跨平台全量测试执行 + 结构化报告（第十三轮 CI 质量闭环，第十四轮 R29 补齐 fail-open 缺口）
 *
 * 为什么不用 shell 循环：Windows runner 默认 pwsh 不认 `for f in ...`，两个平台若各写一套
 * 循环就无法保证「测试范围一致」。这里用 Node 统一遍历 packages/daemon/test/*.test.js，
 * 逐文件起独立进程跑 node --test，避免一个文件崩溃拖垮整批，也便于把失败定位到文件。
 *
 * 统计只从真实 TAP 输出里解析，不手工填写；解析不到汇总就标记 reportComplete=false，
 * 不做任何「看不见但绿」的处理。任一文件非零退出 → 本脚本退出码 1，CI 必须失败。
 *
 * R29：只数「失败文件数」并不足以证明测试真的跑过——空测试集、全 SKIP、关键测试被
 * 平台跳过都会得到 0 个失败文件，于是被误判成绿。下面把有效性校验集中到纯函数
 * auditTestRun()，让「通过」必须同时满足：确实发现文件、确实执行、确实有用例通过、
 * 关键测试没有被跳过、报告确实写出来了。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const TEST_DIR = path.join('packages', 'daemon', 'test');
const OUT_DIR = path.join(ROOT, 'ci-artifacts');
const LOG_DIR = path.join(OUT_DIR, 'logs');
const REPORT_FILE = path.join(OUT_DIR, 'ci-report.json');
const PER_FILE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 关键测试：这些文件承载 R20–R24 的租约 / claim / symlink 分类、R08 守卫锁残留、
 * R09 Shell 注入防线。它们被 SKIP 等于「这块压根没验证」，不能拿绿色。
 */
export const CRITICAL_TEST_FILES = [
  'packages/daemon/test/p1-recovery.test.js',
  'packages/daemon/test/r08-guard-residue.test.js',
  'packages/daemon/test/r09-shell-injection.test.js',
  'packages/daemon/test/r09-command-surface-injection.test.js',
];

/**
 * 允许的平台差异跳过：逐条登记，禁止按文件名整体豁免。
 *
 * 下面三条用例依赖 cmd.exe 的 .cmd 参数桥接，POSIX 平台确实没有这个功能；
 * Windows 上同样这三条必须真跑——所以 platforms 不包含 win32。
 * 新增平台差异跳过必须先登记到这里并写清理由，否则 auditTestRun 会判失败。
 */
export const PLATFORM_SKIP_ALLOWLIST = [
  {
    file: 'packages/daemon/test/r09-command-surface-injection.test.js',
    namePrefix: 'runStatic：配置里写 npm 风格 .cmd 时走 node 参数桥接',
    platforms: ['linux', 'darwin'],
    reason: 'cmd.exe 参数桥接路径只在 Windows 存在',
  },
  {
    file: 'packages/daemon/test/r09-command-surface-injection.test.js',
    namePrefix: 'runStatic：无法安全桥接的 .cmd 被明确拒绝',
    platforms: ['linux', 'darwin'],
    reason: 'cmd.exe 参数桥接路径只在 Windows 存在',
  },
  {
    file: 'packages/daemon/test/r09-command-surface-injection.test.js',
    namePrefix: 'checkLint：.bin 里的 eslint 启动器不经过 shell',
    platforms: ['linux', 'darwin'],
    reason: '.bin/eslint.cmd 只在 Windows 由 cmd 桥接',
  },
];

function firstLine(text, pattern) {
  const line = String(text || '')
    .split(/\r?\n/)
    .find((l) => pattern.test(l));
  return line ? line.trim().slice(0, 300) : '';
}

/** 从 TAP 末尾的汇总注释里取计数：node 会输出 "# tests 22" 这类行 */
export function parseTapTotals(text) {
  const totals = {};
  const re = /^#\s*(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/gm;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    totals[m[1]] = Number(m[2]);
  }
  return totals;
}

/**
 * 解析 TAP 里被跳过的用例明细（`ok 3 - 名称 # SKIP 原因` / `not ok 3 - 名称 # TODO 原因`）。
 * 只有拿到具体用例名，才能判断「关键测试被跳过」还是「已登记的平台差异」。
 */
export function parseTapSkipDetails(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^(?:not ok|ok)\s+\d+\s+-\s+(.*)$/.exec(line);
    if (!m) continue;
    const rest = m[1];
    const d = /#\s*(SKIP|TODO)\b\s*(.*)$/.exec(rest);
    if (!d) continue;
    const name = rest.slice(0, d.index).trim();
    if (!name) continue;
    out.push({ name, directive: d[1], reason: (d[2] || '').trim() });
  }
  return out;
}

function matchesAllowEntry(entry, file, name, platform) {
  if (entry.file !== file) return false;
  if (!entry.platforms.includes(platform)) return false;
  if (!name) return false;
  return name === entry.namePrefix || name.startsWith(entry.namePrefix);
}

/**
 * 测试执行有效性审计（纯函数，便于单测）。
 *
 * 输入全部来自真实 TAP 执行结果，不含任何手工填写的统计值。
 * 只要有一条有效性校验不过，result 就是 fail、exitCode 就是非零——
 * 「零个失败文件」不等于「测试通过」。
 */
export function auditTestRun(input = {}) {
  const {
    platform = process.platform,
    discovered = [],
    files = [],
    skippedTests = [],
    reportWritten = true,
    reportError = null,
    discoveryError = null,
  } = input;

  const num = (v) => (Number.isFinite(v) ? v : 0);
  const sum = (key) => files.reduce((acc, f) => acc + num(f[key]), 0);

  const testsTotal = sum('tests');
  const testsPassed = sum('pass');
  const testsFailed = sum('fail') + sum('cancelled');
  const testsSkipped = sum('skipped');
  const testsTodo = sum('todo');

  const testFilesDiscovered = discovered.length;
  const testFilesExecuted = files.length;
  const testFilesFailed = files.filter(
    (f) => num(f.exitCode) !== 0 || num(f.fail) > 0 || num(f.cancelled) > 0,
  ).length;
  const unparsedTests = files.filter((f) => !f.parsed).map((f) => f.file);

  const criticalTestsSkipped = [];
  const unexpectedSkippedTests = [];
  const allowedPlatformSkips = [];
  for (const item of skippedTests) {
    // 用例自带「待办」标记（未写完）的，单独用 testsTodo 统计，不混进「跳过」口径
    if (item.directive === 'TODO') continue;
    const allow = PLATFORM_SKIP_ALLOWLIST.find((entry) =>
      matchesAllowEntry(entry, item.file, item.name, platform),
    );
    if (allow) {
      allowedPlatformSkips.push({ file: item.file, name: item.name, reason: allow.reason });
      continue;
    }
    const record = { file: item.file, name: item.name, reason: item.reason || '' };
    if (CRITICAL_TEST_FILES.includes(item.file)) criticalTestsSkipped.push(record);
    else unexpectedSkippedTests.push(record);
  }

  const problems = [];
  if (discoveryError) problems.push(`测试文件发现失败：${discoveryError}`);
  if (testFilesDiscovered === 0) problems.push('未发现任何 .test.js 测试文件');
  if (testFilesDiscovered > 0 && testFilesExecuted === 0) problems.push('没有任何测试文件被执行');
  if (testsTotal === 0) problems.push('实际执行的测试总数为 0，不能判定通过');
  if (testsTotal > 0 && testsPassed === 0 && testsFailed === 0 && testsSkipped + testsTodo >= testsTotal) {
    problems.push('全部测试被 SKIP 或 TODO，不能判定通过');
  }
  if (testFilesFailed > 0) problems.push(`${testFilesFailed} 个测试文件失败`);
  if (criticalTestsSkipped.length > 0) {
    problems.push(`${criticalTestsSkipped.length} 条关键测试被跳过，视为未验证`);
  }
  if (unexpectedSkippedTests.length > 0) {
    problems.push(`${unexpectedSkippedTests.length} 条非白名单测试被跳过`);
  }
  if (unparsedTests.length > 0) problems.push(`${unparsedTests.length} 个测试文件没有 TAP 汇总`);
  if (!reportWritten) {
    problems.push(`测试报告未能写出${reportError ? `：${reportError}` : ''}`);
  }

  const reportComplete =
    !discoveryError && testFilesDiscovered > 0 && unparsedTests.length === 0 && reportWritten;
  const result = problems.length === 0 ? 'pass' : 'fail';

  return {
    platform,
    testFilesDiscovered,
    testFilesExecuted,
    testFilesFailed,
    testsTotal,
    testsPassed,
    testsFailed,
    testsSkipped,
    testsTodo,
    criticalTestsSkipped,
    unexpectedSkippedTests,
    allowedPlatformSkips,
    unparsedTests,
    // 关键测试被跳过时必须显式标记「未验证」，不能只体现在失败原因里
    criticalTestsUnverified: criticalTestsSkipped.length > 0,
    reportComplete,
    result,
    exitCode: result === 'pass' ? 0 : 1,
    problems,
  };
}

function readGitValue(args, fallback) {
  const res = spawnSync('git', args, { encoding: 'utf8' });
  const value = (res.stdout || '').trim();
  return res.status === 0 && value ? value : fallback;
}

function npmVersion() {
  const fromAgent = /npm\/([^\s]+)/.exec(process.env.npm_config_user_agent || '');
  if (fromAgent) return fromAgent[1];
  // Windows 上 npm 是 .cmd，直接 spawn 会 EINVAL；显式经 cmd.exe 调用（参数恒定，不经 shell 拼接）
  const res =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/c', 'npm', '-v'], { encoding: 'utf8' })
      : spawnSync('npm', ['-v'], { encoding: 'utf8' });
  return (res.stdout || '').trim() || 'unknown';
}

function osVersion() {
  try {
    return `${os.type()} ${os.version()} ${os.release()} (${process.arch})`;
  } catch {
    return `${process.platform} (${process.arch})`;
  }
}

function listTestFiles() {
  return fs
    .readdirSync(path.join(ROOT, TEST_DIR))
    .filter((name) => name.endsWith('.test.js'))
    .sort();
}

export function main() {
  let discoveryError = null;
  let files = [];
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    files = listTestFiles();
  } catch (err) {
    // 目录建不出来或列不出文件都属于「发现失败」，必须显式报告而不是空跑成绿
    discoveryError = String((err && err.message) || err);
  }
  const perFile = [];
  const failedFiles = [];
  const incomplete = [];
  const skippedTests = [];

  for (const name of files) {
    const rel = path.posix.join(TEST_DIR.split(path.sep).join('/'), name);
    const res = spawnSync(process.execPath, ['--test', '--test-reporter=tap', rel], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: PER_FILE_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CI: 'true' },
    });
    const output = `${res.stdout || ''}${res.stderr || ''}`;
    fs.writeFileSync(path.join(LOG_DIR, `${name}.tap`), output, 'utf8');

    const counts = parseTapTotals(output);
    const exitCode = typeof res.status === 'number' ? res.status : 1;
    const entry = {
      file: rel,
      exitCode,
      tests: counts.tests ?? 0,
      pass: counts.pass ?? 0,
      fail: counts.fail ?? 0,
      cancelled: counts.cancelled ?? 0,
      skipped: counts.skipped ?? 0,
      todo: counts.todo ?? 0,
      timedOut: res.error?.code === 'ETIMEDOUT',
      parsed: Object.keys(counts).length > 0,
    };

    if (!entry.parsed) incomplete.push(`${rel}（无 TAP 汇总）`);

    const bad = exitCode !== 0 || entry.fail > 0 || entry.cancelled > 0;
    if (bad) {
      const detail = firstLine(output, /^\s*not ok\s/) || firstLine(output, /Error/);
      entry.firstFailure = detail;
      failedFiles.push(entry);
      console.log(`FAIL ${rel} :: ${detail}`);
      if (process.env.GITHUB_ACTIONS === 'true') {
        console.log(`::error file=${rel},title=FAILED ${name}::${detail || `exit ${exitCode}`}`);
      }
    } else {
      console.log(`PASS ${rel} (tests=${entry.tests} pass=${entry.pass} skip=${entry.skipped})`);
    }

    for (const item of parseTapSkipDetails(output)) {
      skippedTests.push({ file: rel, ...item });
    }

    perFile.push(entry);
  }

  // R29：判定统一走 auditTestRun —— 「零个失败文件」不再等于「通过」
  const preliminary = auditTestRun({
    platform: process.platform,
    discovered: files,
    files: perFile,
    skippedTests,
    discoveryError,
  });

  const report = {
    project: 'ZongHen',
    branch: process.env.GITHUB_REF_NAME || readGitValue(['rev-parse', '--abbrev-ref', 'HEAD'], 'unknown'),
    commit: process.env.GITHUB_SHA || readGitValue(['rev-parse', 'HEAD'], 'unknown'),
    platform: `${process.platform}${process.env.RUNNER_OS ? ` (${process.env.RUNNER_OS} runner)` : ''}`,
    runnerOs: process.env.RUNNER_OS || '',
    osVersion: osVersion(),
    nodeVersion: process.version,
    npmVersion: npmVersion(),
    testCommand: 'node --test --test-reporter=tap <file>（逐文件等价全量：packages/daemon/test/*.test.js）',
    // 历史字段保留，含义不变
    total: preliminary.testsTotal,
    passed: preliminary.testsPassed,
    failed: preliminary.testsFailed,
    skipped: preliminary.testsSkipped,
    todo: preliminary.testsTodo,
    exitCode: preliminary.exitCode,
    result: preliminary.result,
    reportComplete: preliminary.reportComplete,
    incompleteFiles: incomplete,
    fileCount: files.length,
    failedFiles: failedFiles.map((f) => ({
      file: f.file,
      firstFailure: f.firstFailure || '',
      exitCode: f.exitCode,
    })),
    files: perFile,
    // R29 新增：执行有效性审计与跳过归属，全部来自真实 TAP 结果
    testFilesDiscovered: preliminary.testFilesDiscovered,
    testFilesExecuted: preliminary.testFilesExecuted,
    testFilesFailed: preliminary.testFilesFailed,
    testsTotal: preliminary.testsTotal,
    testsPassed: preliminary.testsPassed,
    testsFailed: preliminary.testsFailed,
    testsSkipped: preliminary.testsSkipped,
    testsTodo: preliminary.testsTodo,
    criticalTestsSkipped: preliminary.criticalTestsSkipped,
    criticalTestsUnverified: preliminary.criticalTestsUnverified,
    unexpectedSkippedTests: preliminary.unexpectedSkippedTests,
    allowedPlatformSkips: preliminary.allowedPlatformSkips,
    validityProblems: preliminary.problems,
    timestamp: new Date().toISOString(),
  };

  let reportWritten = true;
  let reportError = null;
  try {
    fs.writeFileSync(REPORT_FILE, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch (err) {
    // 报告写不出来本身就是问题：不能让「没有证据」变绿灯
    reportWritten = false;
    reportError = String((err && err.message) || err);
    console.log(`::error title=REPORT::${reportError}`);
  }

  const audit = reportWritten
    ? preliminary
    : auditTestRun({
        platform: process.platform,
        discovered: files,
        files: perFile,
        skippedTests,
        reportWritten: false,
        reportError,
        discoveryError,
      });

  console.log('');
  console.log(
    `SUMMARY files=${audit.testFilesDiscovered}/${audit.testFilesExecuted} tests=${audit.testsTotal} pass=${audit.testsPassed} fail=${audit.testsFailed} skip=${audit.testsSkipped} todo=${audit.testsTodo} criticalSkipped=${audit.criticalTestsSkipped.length} unexpectedSkip=${audit.unexpectedSkippedTests.length} exit=${audit.exitCode} result=${audit.result} reportComplete=${audit.reportComplete}`,
  );
  for (const problem of audit.problems) console.log(`INVALID ${problem}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `### ${process.env.RUNNER_OS || process.platform} 全量测试`,
      '',
      `| 项 | 值 |`,
      `| --- | --- |`,
      `| commit | \`${report.commit}\` |`,
      `| 平台 | ${report.platform} |`,
      `| Node / npm | ${report.nodeVersion} / ${report.npmVersion} |`,
      `| 测试文件 | ${audit.testFilesDiscovered} 发现 / ${audit.testFilesExecuted} 执行 |`,
      `| 用例总数 | ${audit.testsTotal} |`,
      `| PASS | ${audit.testsPassed} |`,
      `| FAIL | ${audit.testsFailed} |`,
      `| SKIP | ${audit.testsSkipped} |`,
      `| TODO | ${audit.testsTodo} |`,
      `| 关键测试跳过 | ${audit.criticalTestsSkipped.length} |`,
      `| 非白名单跳过 | ${audit.unexpectedSkippedTests.length} |`,
      `| 退出码 | ${audit.exitCode} |`,
      `| 判定 | ${audit.result} |`,
      `| 报告完整 | ${audit.reportComplete} |`,
      '',
    ];
    if (audit.problems.length) {
      lines.push('未通过的有效性校验：', '');
      for (const problem of audit.problems) lines.push(`- ${problem}`);
      lines.push('');
    }
    if (failedFiles.length) {
      lines.push('失败文件：', '');
      for (const f of failedFiles) {
        lines.push(`- \`${f.file}\` — ${f.firstFailure || `exit ${f.exitCode}`}`);
      }
      lines.push('');
    }
    if (audit.criticalTestsSkipped.length) {
      lines.push('关键测试未验证：', '');
      for (const s of audit.criticalTestsSkipped) lines.push(`- \`${s.file}\` — ${s.name}`);
      lines.push('');
    }
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`, 'utf8');
    } catch {
      /* Job Summary 写不进去不影响本地判定，判定已由 audit 给出 */
    }
  }

  // 空测试集、全跳过、关键测试未验证、报告写不出——一律红，不允许 fail-open
  process.exitCode = audit.exitCode;
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) main();
