/**
 * R29：测试执行器自身不能 fail-open。
 *
 * 历史判定只有一句 `const exitCode = failedFiles.length === 0 ? 0 : 1;`：
 * 测试目录空、一条用例都没跑、全部 SKIP/TODO、关键安全测试被平台跳过——这些场景
 * 失败文件数都是 0，于是全部被判成绿。本文件直接对纯函数 auditTestRun() 做全场景覆盖，
 * 不依赖真实 CI 环境，也不需要改 workflow。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CRITICAL_TEST_FILES,
  PLATFORM_SKIP_ALLOWLIST,
  auditTestRun,
  parseTapSkipDetails,
  parseTapTotals,
} from '../../../scripts/ci-run-tests.mjs';

const NORMAL_FILE = 'packages/daemon/test/r26-health-lease-identity.test.js';
const CRITICAL_FILE = 'packages/daemon/test/p1-recovery.test.js';
const CMD_SURFACE_FILE = 'packages/daemon/test/r09-command-surface-injection.test.js';

/** 造一条「解析成功、结果可控」的文件条目 */
function fileEntry(file, over = {}) {
  return {
    file,
    exitCode: 0,
    tests: 2,
    pass: 2,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
    parsed: true,
    ...over,
  };
}

function audit(over = {}) {
  return auditTestRun({
    platform: 'win32',
    discovered: [NORMAL_FILE],
    files: [fileEntry(NORMAL_FILE)],
    skippedTests: [],
    ...over,
  });
}

test('R29-A：正常全绿时判 pass，退出码 0', () => {
  const r = audit();
  assert.equal(r.result, 'pass');
  assert.equal(r.exitCode, 0);
  assert.equal(r.reportComplete, true);
  assert.deepEqual(r.problems, []);
  assert.equal(r.testFilesDiscovered, 1);
  assert.equal(r.testFilesExecuted, 1);
  assert.equal(r.testsTotal, 2);
  assert.equal(r.testsPassed, 2);
});

test('R29-B：一个 .test.js 都没发现时判 fail，不能空跑成绿', () => {
  const r = audit({ discovered: [], files: [] });
  assert.equal(r.result, 'fail');
  assert.equal(r.exitCode, 1);
  assert.equal(r.testFilesDiscovered, 0);
  assert.ok(r.problems.some((p) => p.includes('未发现任何')));
});

test('R29-C：测试总数为零时判 fail', () => {
  const r = audit({
    files: [fileEntry(NORMAL_FILE, { tests: 0, pass: 0 })],
  });
  assert.equal(r.result, 'fail');
  assert.equal(r.testsTotal, 0);
  assert.ok(r.problems.some((p) => p.includes('测试总数为 0')));
});

test('R29-D：全部用例 SKIP 时判 fail', () => {
  const r = audit({
    files: [fileEntry(NORMAL_FILE, { tests: 3, pass: 0, skipped: 3 })],
    skippedTests: [
      { file: NORMAL_FILE, name: '用例 1', directive: 'SKIP', reason: '' },
      { file: NORMAL_FILE, name: '用例 2', directive: 'SKIP', reason: '' },
      { file: NORMAL_FILE, name: '用例 3', directive: 'SKIP', reason: '' },
    ],
  });
  assert.equal(r.result, 'fail');
  assert.ok(r.problems.some((p) => p.includes('全部测试被 SKIP')));
  // 非白名单跳过同样要显式列出，不能只说「全跳过」
  assert.equal(r.unexpectedSkippedTests.length, 3);
});

test('R29-E：全部用例 TODO 时判 fail', () => {
  const r = audit({
    files: [fileEntry(NORMAL_FILE, { tests: 2, pass: 0, todo: 2 })],
    skippedTests: [
      { file: NORMAL_FILE, name: '未完成 1', directive: 'TODO', reason: '' },
      { file: NORMAL_FILE, name: '未完成 2', directive: 'TODO', reason: '' },
    ],
  });
  assert.equal(r.result, 'fail');
  assert.equal(r.testsTodo, 2);
  assert.ok(r.problems.some((p) => p.includes('全部测试被 SKIP 或 TODO')));
});

test('R29-F：普通测试文件失败时判 fail，并保留失败文件数', () => {
  const r = audit({
    files: [fileEntry(NORMAL_FILE, { exitCode: 1, tests: 2, pass: 1, fail: 1 })],
  });
  assert.equal(r.result, 'fail');
  assert.equal(r.testFilesFailed, 1);
  assert.equal(r.testsFailed, 1);
  assert.ok(r.problems.some((p) => p.includes('测试文件失败')));
});

test('R29-G：关键测试被 SKIP 时判 fail，并标记未验证', () => {
  const r = audit({
    files: [fileEntry(NORMAL_FILE), fileEntry(CRITICAL_FILE, { tests: 2, pass: 1, skipped: 1 })],
    discovered: [NORMAL_FILE, CRITICAL_FILE],
    skippedTests: [
      { file: CRITICAL_FILE, name: 'R20-J：健康接口分开报告过期租约与不可验证租约', directive: 'SKIP', reason: '本机跳过' },
    ],
  });
  assert.equal(r.result, 'fail');
  assert.equal(r.exitCode, 1);
  assert.equal(r.criticalTestsSkipped.length, 1);
  assert.equal(r.criticalTestsUnverified, true, '关键测试跳过必须标记为未验证');
  assert.ok(r.problems.some((p) => p.includes('关键测试被跳过')));
  assert.equal(r.unexpectedSkippedTests.length, 0, '关键测试不进「非白名单跳过」口径');
});

test('R29-H：Linux 下已登记的 .cmd 平台跳过仍然允许通过', () => {
  const r = audit({
    platform: 'linux',
    discovered: [NORMAL_FILE, CMD_SURFACE_FILE],
    // 关键测试所在文件全部执行过，只是 3 条平台相关用例跳过
    files: [
      fileEntry(NORMAL_FILE),
      fileEntry(CMD_SURFACE_FILE, { tests: 10, pass: 7, skipped: 3 }),
    ],
    skippedTests: [
      {
        file: CMD_SURFACE_FILE,
        name: 'runStatic：配置里写 npm 风格 .cmd 时走 node 参数桥接，危险参数仍然原样',
        directive: 'SKIP',
        reason: '仅 Windows 的 .cmd 需要桥接',
      },
      {
        file: CMD_SURFACE_FILE,
        name: 'runStatic：无法安全桥接的 .cmd 被明确拒绝，且不执行任何内容',
        directive: 'SKIP',
        reason: '仅 Windows 的 .cmd 需要桥接',
      },
      {
        file: CMD_SURFACE_FILE,
        name: 'checkLint：.bin 里的 eslint 启动器不经过 shell，危险文件名原样传入',
        directive: 'SKIP',
        reason: '仅 Windows 的 .bin/eslint.cmd 需要桥接',
      },
    ],
  });
  assert.equal(r.result, 'pass', '已登记的平台差异跳过不应让 Linux 验收失败');
  assert.equal(r.allowedPlatformSkips.length, 3);
  assert.equal(r.criticalTestsSkipped.length, 0);
  assert.equal(r.unexpectedSkippedTests.length, 0);
  assert.equal(r.testsSkipped, 3);
});

test('R29-I：Windows 下同样的 .cmd 用例被跳过必须判 fail', () => {
  const r = audit({
    platform: 'win32',
    discovered: [NORMAL_FILE, CMD_SURFACE_FILE],
    files: [fileEntry(NORMAL_FILE), fileEntry(CMD_SURFACE_FILE, { tests: 10, pass: 7, skipped: 3 })],
    skippedTests: [
      {
        file: CMD_SURFACE_FILE,
        name: 'runStatic：配置里写 npm 风格 .cmd 时走 node 参数桥接，危险参数仍然原样',
        directive: 'SKIP',
        reason: '不该跳过',
      },
    ],
  });
  assert.equal(r.result, 'fail', 'Windows 上平台相关用例必须真跑，跳过即失败');
  assert.equal(r.allowedPlatformSkips.length, 0);
  assert.equal(r.criticalTestsSkipped.length, 1);
});

test('R29-J：非关键文件出现未登记跳过也要判 fail', () => {
  const r = audit({
    files: [fileEntry(NORMAL_FILE, { tests: 2, pass: 1, skipped: 1 })],
    skippedTests: [{ file: NORMAL_FILE, name: '随便跳一个', directive: 'SKIP', reason: '' }],
  });
  assert.equal(r.result, 'fail');
  assert.equal(r.unexpectedSkippedTests.length, 1);
  assert.ok(r.problems.some((p) => p.includes('非白名单测试被跳过')));
});

test('R29-K：TAP 汇总缺失（输出异常）时判 fail 且报告不完整', () => {
  const r = audit({
    files: [fileEntry(NORMAL_FILE, { parsed: false, tests: 0, pass: 0 })],
  });
  assert.equal(r.reportComplete, false);
  assert.equal(r.result, 'fail');
  assert.equal(r.unparsedTests.length, 1);
  assert.ok(r.problems.some((p) => p.includes('没有 TAP 汇总')));
});

test('R29-L：测试文件发现失败时判 fail，不得当成空集通过', () => {
  const r = audit({
    discovered: [],
    files: [],
    discoveryError: 'EACCES: permission denied, scandir test',
  });
  assert.equal(r.result, 'fail');
  assert.equal(r.reportComplete, false);
  assert.ok(r.problems.some((p) => p.includes('测试文件发现失败')));
});

test('R29-M：报告没能写出时判 fail，不能靠「没证据」过关', () => {
  const r = audit({ reportWritten: false, reportError: 'EPERM: operation not permitted' });
  assert.equal(r.result, 'fail');
  assert.equal(r.reportComplete, false);
  assert.ok(r.problems.some((p) => p.includes('测试报告未能写出')));
});

test('R29-N：TAP 汇总解析只采信真实输出，不采信手填值', () => {
  const tap = [
    'TAP version 13',
    'ok 1 - 用例一',
    'ok 2 - 用例二 # SKIP 仅 Windows',
    'not ok 3 - 用例三 # TODO 待补',
    'not ok 4 - 用例四',
    '# tests 4',
    '# pass 1',
    '# fail 1',
    '# cancelled 0',
    '# skipped 1',
    '# todo 1',
  ].join('\n');

  assert.deepEqual(parseTapTotals(tap), {
    tests: 4,
    pass: 1,
    fail: 1,
    cancelled: 0,
    skipped: 1,
    todo: 1,
  });

  const skipped = parseTapSkipDetails(tap);
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0].directive, 'SKIP');
  assert.equal(skipped[0].name, '用例二');
  assert.equal(skipped[0].reason, '仅 Windows');
  assert.equal(skipped[1].directive, 'TODO');
  assert.equal(skipped[1].name, '用例三');
});

test('R29-O：空输出不会有任何汇总，直接判定报告不完整', () => {
  assert.deepEqual(parseTapTotals(''), {});
  assert.deepEqual(parseTapSkipDetails(''), []);
  assert.deepEqual(parseTapTotals('garbage output without tap summary'), {});
});

test('R29-P：关键测试清单与平台白名单本身的约束', () => {
  assert.equal(CRITICAL_TEST_FILES.includes(CRITICAL_FILE), true, 'R20–R24 回归文件必须在关键清单里');
  assert.equal(
    CRITICAL_TEST_FILES.includes('packages/daemon/test/r08-guard-residue.test.js'),
    true,
    'R08 守卫锁残留必须在关键清单里',
  );
  assert.equal(
    CRITICAL_TEST_FILES.includes('packages/daemon/test/r09-shell-injection.test.js'),
    true,
    'R09 Shell 注入必须在关键清单里',
  );
  for (const entry of PLATFORM_SKIP_ALLOWLIST) {
    assert.equal(entry.platforms.includes('win32'), false, '任何白名单都不允许豁免 Windows 侧执行');
    assert.ok(entry.reason && entry.reason.length > 0, '白名单必须写明理由');
    assert.ok(entry.namePrefix.length > 10, '白名单必须精确到用例名，不接受宽泛匹配');
    assert.equal(
      CRITICAL_TEST_FILES.includes(entry.file),
      true,
      '白名单只能挂在关键测试文件上，避免顺手豁免无关用例',
    );
  }
});
