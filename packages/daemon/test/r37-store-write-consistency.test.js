/**
 * R37 回归测试：Store 写入失败时内存与磁盘状态必须一致，绝不允许「内存里有、磁盘上没有」。
 *
 * 修复前的写入顺序是「先 Map.set，再 _append」：
 *   recordChange          : changes.set(id, record)   → _append(changes.jsonl)
 *   updateChange          : changes.set(id, next)     → _append(changes.jsonl)
 *   upsertFindings(新建/更新/重新打开)                : byFingerprint.set(fp, x) → _append(findings.jsonl)
 *   setStatus             : byFingerprint.set(fp, next) → _append(findings.jsonl)
 *   bumpRepairAttempt     : byFingerprint.set(fp, next) → _append(findings.jsonl)
 * 磁盘一失败，内存里就留下了一条磁盘没有的「幽灵记录」：调用方看到 problem 已入库、
 * 状态已改成 FIXED、修复次数已累计，重启后却全部消失，门禁据此判定 pass。
 * 所以本文件不只验证「Map.set 挪到了 _append 之后」，还要验证：
 * - 任何写入失败或写入结果不确定时，Store 立刻锁定，不允许继续用可能失真的内存索引作答；
 * - 失败明细可从 readDiagnostics() 取到（文件名 basename、错误码、脱敏摘要、失败环节）；
 * - 唯一恢复路径是重新构造 Store，由 _replay() 以磁盘为准重建索引。
 *
 * 全部用例都使用真实 Store 实例 + 真实 JSONL 文件（临时目录），不做纯内存模拟：
 * - 写入前失败：用「同名目录占住数据文件」制造真实 EISDIR，另配一段 errno 注入做对照；
 * - 写入后抛错：真实执行一次 appendFileSync，再抛错，模拟「写进去了才报错」的不确定态；
 * - 序列化失败：真实循环引用对象，验证只让本次调用失败、不锁定 Store（第二十五轮补充 R37-25-S01）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FINDING_STATUS } from '../../core/protocol.js';
import { STORE_READ_STATE, STORE_STATE, Store, StoreUnavailableError } from '../src/store.js';

const WRITE_FAILED = STORE_STATE.DEGRADED_WRITE_FAILED;

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r37-${tag}-`));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

/** 真实文件里的记录行数（文件不存在按 0 计） */
function countRecords(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '').length;
  } catch {
    return 0;
  }
}

/** 逐行解析真实 JSONL，任何一行不合法都直接让用例失败 */
function readRecords(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function finding(over = {}) {
  return {
    file: 'src/r37.js',
    line: 1,
    severity: 'blocker',
    category: 'logic',
    rule: 'r37',
    message: 'R37 默认问题',
    source: 'heuristic',
    ...over,
  };
}

function seedChange(store, over = {}) {
  return store.recordChange({ file: 'src/r37.js', repo: null, rootPath: store.dataDir, seq: 1, ...over });
}

function seedFinding(store, over = {}, meta = {}) {
  const result = store.upsertFindings([finding(over)], {
    repo: null,
    rootPath: store.dataDir,
    seq: 1,
    ...meta,
  });
  return result.created[0] || result.updated[0] || null;
}

/** 捕获同步异常，返回它；没有异常返回 null */
function capture(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
}

/** 让 appendFileSync 立即抛错：模拟「一个字节都没写」的写入前失败 */
function failAppend(code, fn) {
  const original = fs.appendFileSync;
  fs.appendFileSync = () => {
    const err = new Error(`mock append failure ${code}`);
    err.code = code;
    throw err;
  };
  try {
    return fn();
  } finally {
    fs.appendFileSync = original;
  }
}

/** 真实写入成功后再抛错：模拟「已经写进去了才报错」的结果不确定态 */
function appendThenThrow(code, fn) {
  const original = fs.appendFileSync;
  fs.appendFileSync = (...args) => {
    original.apply(fs, args);
    const err = new Error(`mock append-after-write failure ${code}`);
    err.code = code;
    throw err;
  };
  try {
    return fn();
  } finally {
    fs.appendFileSync = original;
  }
}

/** 第 nth 次追加才失败：用于批量写入的部分失败 */
function failAppendFrom(nth, code, fn) {
  const original = fs.appendFileSync;
  let calls = 0;
  fs.appendFileSync = (...args) => {
    calls += 1;
    if (calls === nth) {
      const err = new Error(`mock append failure at call ${nth} ${code}`);
      err.code = code;
      throw err;
    }
    return original.apply(fs, args);
  };
  try {
    return fn();
  } finally {
    fs.appendFileSync = original;
  }
}

/** 统计 appendFileSync 是否被调用（序列化失败时不该碰磁盘） */
function spyAppend(fn) {
  const original = fs.appendFileSync;
  const calls = [];
  fs.appendFileSync = (...args) => {
    calls.push(args);
    return original.apply(fs, args);
  };
  try {
    return { calls, error: capture(fn) };
  } finally {
    fs.appendFileSync = original;
  }
}

/**
 * 写入失败后 Store 必须整体失败关闭：
 * 只留 readDiagnostics()，其余读与写一律抛 StoreUnavailableError 且状态为写入降级。
 */
function assertWriteLocked(store, label) {
  const diag = store.readDiagnostics();
  assert.equal(diag.degraded, true, `${label}：degraded 必须为 true`);
  assert.equal(diag.writable, false, `${label}：writable 必须为 false`);
  assert.equal(diag.storeState, WRITE_FAILED, `${label}：storeState 必须是 ${WRITE_FAILED}`);
  assert.ok(diag.writeFailure, `${label}：诊断必须带 writeFailure`);

  const probes = [
    ['listFindings', () => store.listFindings()],
    ['getChange', () => store.getChange('c-none')],
    ['listChanges', () => store.listChanges()],
    ['latestSeqForFile', () => store.latestSeqForFile('src/r37.js')],
    ['stats', () => store.stats()],
    ['nextSeq', () => store.nextSeq()],
    ['recordChange', () => store.recordChange({ file: 'src/r37.js', seq: 9 })],
    ['updateChange', () => store.updateChange('c-none', { note: 'after-fail' })],
    ['upsertFindings', () => store.upsertFindings([finding({ message: 'R37 失败后写入' })], { seq: 9 })],
    ['setStatus', () => store.setStatus('f-none', FINDING_STATUS.OPEN)],
    ['bumpRepairAttempt', () => store.bumpRepairAttempt('f-none')],
  ];

  for (const [name, call] of probes) {
    assert.throws(
      call,
      (err) =>
        err instanceof StoreUnavailableError &&
        err.storeState === WRITE_FAILED &&
        err.message.includes('拒绝执行'),
      `${label}：${name} 必须失败关闭`,
    );
  }
}

/* ================= A. 磁盘写入失败时内存不变（逐个写入入口） ================= */

test('R37-25-01-A-01 recordChange 写盘失败 → 内存不新增 change', () => {
  const dir = mkTmp('a01');
  try {
    const store = new Store(dir);
    assert.equal(store.listChanges().length, 0);

    const err = capture(() => failAppend('EACCES', () => seedChange(store)));
    assert.ok(err instanceof StoreUnavailableError, '必须抛出 StoreUnavailableError');
    assert.equal(err.storeState, WRITE_FAILED);
    assert.equal(store.readDiagnostics().indexed.changes, 0, '内存里不能留下磁盘没有的 change');
    assert.equal(countRecords(store.changesFile), 0, '磁盘同样不应有记录');
    assertWriteLocked(store, 'recordChange');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-01-A-02 updateChange 写盘失败 → 内存里的 change 保持原样', () => {
  const dir = mkTmp('a02');
  try {
    const store = new Store(dir);
    const change = seedChange(store, { seq: 3 });
    const before = JSON.stringify(store.getChange(change.id));
    const beforeLines = countRecords(store.changesFile);

    const err = capture(() => failAppend('EPERM', () => store.updateChange(change.id, { note: '不应该生效', status: 'done' })));
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(countRecords(store.changesFile), beforeLines, '磁盘行数不能变');
    assert.equal(store.readDiagnostics().writeFailure.errorCode, 'EPERM');
    // 锁定之后内存不可查，所以用降级前的快照 + 回放核对：重启后的状态必须等于改动前
    const reopened = new Store(dir);
    assert.equal(JSON.stringify(reopened.getChange(change.id)), before, '回放后仍是改动前的记录');
    assertWriteLocked(store, 'updateChange');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-01-A-03 upsertFindings 新建分支写盘失败 → 不新增 finding', () => {
  const dir = mkTmp('a03');
  try {
    const store = new Store(dir);
    const err = capture(() => failAppend('ENOSPC', () => seedFinding(store, { message: 'R37-A-03 新建' })));
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(store.readDiagnostics().indexed.findings, 0);
    assert.equal(countRecords(store.findingsFile), 0);
    assertWriteLocked(store, 'upsertFindings-created');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-01-A-04 upsertFindings 更新分支写盘失败 → 内存中的 finding 不变', () => {
  const dir = mkTmp('a04');
  try {
    const store = new Store(dir);
    const created = seedFinding(store, { message: 'R37-A-04 更新前', severity: 'blocker' });
    const before = JSON.stringify(store.listFindings());
    const beforeLines = countRecords(store.findingsFile);

    // 指纹由 file|rule|message|lineBucket 组成：只改 severity，命中「就地更新」分支
    const err = capture(() =>
      failAppend(
        'EIO',
        () => store.upsertFindings([finding({ message: 'R37-A-04 更新前', severity: 'major' })], { seq: 1 }),
      ),
    );
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(countRecords(store.findingsFile), beforeLines, '磁盘行数不能变');

    const reopened = new Store(dir);
    assert.equal(JSON.stringify(reopened.listFindings()), before, '回放后仍是更新前的记录');
    assert.equal(reopened.listFindings()[0].severity, 'blocker');
    assert.ok(created);
    assertWriteLocked(store, 'upsertFindings-updated');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-01-A-05 upsertFindings 重新打开分支写盘失败 → FIXED 不回退成 OPEN', () => {
  const dir = mkTmp('a05');
  try {
    const store = new Store(dir);
    const created = seedFinding(store, { message: 'R37-A-05 回归' });
    const fixed = store.setStatus(created.id, FINDING_STATUS.FIXED, { by: 'manual', reason: '已修好' });
    assert.equal(fixed.status, FINDING_STATUS.FIXED);
    const beforeLines = countRecords(store.findingsFile);

    const err = capture(() => failAppend('EACCES', () => store.upsertFindings([finding({ message: 'R37-A-05 回归' })], { seq: 1 })));
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(countRecords(store.findingsFile), beforeLines);

    const reopened = new Store(dir);
    const after = reopened.listFindings();
    assert.equal(after.length, 1);
    assert.equal(after[0].status, FINDING_STATUS.FIXED, '磁盘上仍是 FIXED，回放后不得被改成 OPEN');
    assertWriteLocked(store, 'upsertFindings-reopened');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-01-A-06 setStatus 写盘失败 → 状态不变、状态历史不增', () => {
  const dir = mkTmp('a06');
  try {
    const store = new Store(dir);
    const created = seedFinding(store, { message: 'R37-A-06 状态' });
    const historyLen = (created.statusHistory || []).length;
    const beforeLines = countRecords(store.findingsFile);

    const err = capture(() =>
      failAppend('EACCES', () => store.setStatus(created.id, FINDING_STATUS.DISMISSED, { by: 'manual', reason: '误报' })),
    );
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(countRecords(store.findingsFile), beforeLines, '状态变更不能落盘半条');

    const reopened = new Store(dir);
    const after = reopened.listFindings()[0];
    assert.equal(after.status, created.status, '回放后状态必须是写入前的值');
    assert.equal((after.statusHistory || []).length, historyLen, '状态历史不能多出一条没落盘的记录');
    assertWriteLocked(store, 'setStatus');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-01-A-07 bumpRepairAttempt 写盘失败 → 修复次数不增加', () => {
  const dir = mkTmp('a07');
  try {
    const store = new Store(dir);
    const created = seedFinding(store, { message: 'R37-A-07 次数' });
    const beforeLines = countRecords(store.findingsFile);

    const err = capture(() => failAppend('EACCES', () => store.bumpRepairAttempt(created.id, { by: 'auto' })));
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(countRecords(store.findingsFile), beforeLines);

    const reopened = new Store(dir);
    assert.equal(reopened.listFindings()[0].repairAttempts, undefined, '内存里加过 1 次的计数不能留在磁盘上');
    assertWriteLocked(store, 'bumpRepairAttempt');
  } finally {
    rmTmp(dir);
  }
});

/* ================= B. 模拟写入前失败（真实文件系统故障） ================= */

test('R37-25-01-B-01 用同名目录占住数据文件制造真实 EISDIR → 失败关闭且不写半条', () => {
  const dir = mkTmp('b01');
  try {
    const store = new Store(dir);
    // 先建立一条正常记录，确认后续失败不会污染已有数据
    const kept = seedFinding(store, { message: 'R37-B-01 已存在' });
    assert.ok(kept);
    const beforeLines = countRecords(store.findingsFile);
    assert.equal(beforeLines, 1);

    // 真实故障注入：把数据文件换成目录，appendFileSync 必然失败（不依赖任何打桩）。
    // 用 rename 腾出路径而不是先删再建：避免并发环境下「删除未生效 → mkdir 撞 EEXIST」的假失败，
    // 原文件也没有被销毁，仍然是真实文件系统上的真实故障。
    const parked = `${store.findingsFile}.parked`;
    fs.renameSync(store.findingsFile, parked);
    fs.mkdirSync(store.findingsFile);

    const err = capture(() => store.upsertFindings([finding({ message: 'R37-B-01 新写入' })], { seq: 1 }));
    assert.ok(err instanceof StoreUnavailableError, '真实文件系统故障也必须收敛成 StoreUnavailableError');
    assert.equal(err.storeState, WRITE_FAILED);

    const diag = store.readDiagnostics();
    assert.equal(diag.storeState, WRITE_FAILED);
    assert.equal(diag.writable, false);
    assert.equal(diag.writeFailure.file, 'findings.jsonl', '必须记录失败的数据文件名');
    assert.equal(diag.writeFailure.operation, 'append', '必须区分是磁盘追加失败');
    assert.equal(typeof diag.writeFailure.errorCode, 'string');
    assert.notEqual(diag.writeFailure.errorCode, 'SERIALIZE_FAILED');
    assert.equal(diag.indexed.findings, 1, '失败的记录不能进入内存索引');

    assertWriteLocked(store, '真实 EISDIR');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-01-B-02 注入 EACCES：写入前失败时磁盘与内存同时保持原状', () => {
  const dir = mkTmp('b02');
  try {
    const store = new Store(dir);
    seedChange(store, { seq: 1 });
    const beforeChanges = countRecords(store.changesFile);
    const beforeFindings = countRecords(store.findingsFile);
    assert.equal(beforeChanges, 1);

    const err = capture(() =>
      failAppend('EACCES', () => {
        store.recordChange({ file: 'src/r37.js', seq: 2 });
      }),
    );
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(err.code, 'store_unavailable');
    assert.equal(err.writeFailure.operation, 'append');
    assert.equal(err.writeFailure.errorCode, 'EACCES');
    assert.equal(countRecords(store.changesFile), beforeChanges, '写入前失败不能改变磁盘');
    assert.equal(countRecords(store.findingsFile), beforeFindings);
    assert.equal(store.readDiagnostics().indexed.changes, 1, '内存也不能新增');
    assertWriteLocked(store, 'EACCES');
  } finally {
    rmTmp(dir);
  }
});

/* ================= C. 模拟写入后抛出异常（结果不确定） ================= */

test('R37-25-01-C-01 change 写入后才报错 → 内存不提交、Store 锁定、回放以磁盘为准', () => {
  const dir = mkTmp('c01');
  try {
    const store = new Store(dir);
    const err = capture(() => appendThenThrow('EIO', () => seedChange(store, { seq: 5, file: 'src/c01.js' })));
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(err.storeState, WRITE_FAILED);

    // 关键：磁盘上确实多了一条（写入发生在报错之前），内存里却没有 —— 这正是必须锁定的原因
    const onDisk = readRecords(store.changesFile);
    assert.equal(onDisk.length, 1, '真实 append 已执行，磁盘上应有一条记录');
    assert.equal(store.readDiagnostics().indexed.changes, 0, '内存不得提交');
    assert.equal(store.readDiagnostics().writeFailure.errorCode, 'EIO');
    assertWriteLocked(store, 'append-then-throw');

    // 唯一恢复路径：重新初始化，以磁盘为准
    const reopened = new Store(dir);
    assert.equal(reopened.readDiagnostics().degraded, false, '重建后不得带写入降级状态');
    assert.equal(reopened.readDiagnostics().writable, true);
    assert.equal(reopened.listChanges().length, 1);
    assert.equal(reopened.getChange(onDisk[0].id).file, 'src/c01.js');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-01-C-02 finding 写入后才报错 → 内存不提交、回放后与磁盘一致', () => {
  const dir = mkTmp('c02');
  try {
    const store = new Store(dir);
    const err = capture(() =>
      appendThenThrow('EIO', () => store.upsertFindings([finding({ message: 'R37-C-02 写完才报错' })], { seq: 1 })),
    );
    assert.ok(err instanceof StoreUnavailableError);
    const onDisk = readRecords(store.findingsFile);
    assert.equal(onDisk.length, 1);
    assert.equal(store.readDiagnostics().indexed.findings, 0);
    assertWriteLocked(store, 'finding-append-then-throw');

    const reopened = new Store(dir);
    const items = reopened.listFindings();
    assert.equal(items.length, 1);
    assert.equal(items[0].message, 'R37-C-02 写完才报错');
    assert.equal(reopened.readDiagnostics().degraded, false);
  } finally {
    rmTmp(dir);
  }
});

/* ================= D. 故障诊断 ================= */

test('R37-25-02-D-01 写入失败后 readDiagnostics 仍可用，且字段完整、无绝对路径', () => {
  const dir = mkTmp('d01');
  try {
    const store = new Store(dir);
    seedChange(store, { seq: 1 });
    const err = capture(() => failAppend('EACCES', () => store.recordChange({ file: 'src/r37.js', seq: 2 })));
    assert.ok(err instanceof StoreUnavailableError);

    const diag = store.readDiagnostics();
    assert.equal(diag.degraded, true);
    assert.equal(diag.writable, false);
    assert.equal(diag.storeState, WRITE_FAILED);
    assert.deepEqual(Object.keys(diag.writeFailure).sort(), ['errorCode', 'errorSummary', 'file', 'operation']);
    assert.equal(diag.writeFailure.file, path.basename(store.changesFile), '只给 basename');
    assert.ok(!diag.writeFailure.file.includes(path.sep), '不得含路径分隔符');
    assert.ok(!diag.writeFailure.file.includes(dir), '不得含数据目录');
    assert.equal(diag.writeFailure.errorCode, 'EACCES');
    assert.equal(typeof diag.writeFailure.errorSummary, 'string');
    assert.ok(diag.writeFailure.errorSummary.length > 0);
    assert.ok(!diag.writeFailure.errorSummary.includes(dir), '错误摘要必须脱敏，不得带绝对路径');

    // R33 诊断字段必须保持兼容，不能因为新增 writeFailure 而丢掉
    assert.equal(diag.dataDir, '<path>');
    assert.equal(typeof diag.findings, 'string');
    assert.equal(typeof diag.changes, 'string');
    assert.ok(diag.files && diag.files.findings && diag.files.changes);
    assert.equal(diag.files.changes.file, path.basename(store.changesFile));
    assert.ok(Array.isArray(diag.errors));
    assert.equal(typeof diag.indexed.findings, 'number');
    assert.equal(typeof diag.indexed.changes, 'number');
    assert.equal(diag.indexed.changes, 1, '失败前的正常写入仍然在索引里');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-02-D-02 序列化失败只让本次调用失败，Store 不降级（第二十五轮补充修正）', () => {
  const dir = mkTmp('d02');
  try {
    const store = new Store(dir);
    const baseline = store.readDiagnostics();
    const circular = { file: 'src/r37.js', seq: 1 };
    circular.self = circular;

    const err = capture(() => store.recordChange(circular));
    // 调用方必须知道这次写入没完成，但序列化失败不是「Store 不可用」
    assert.ok(err instanceof TypeError, '必须抛出 JSON.stringify 的原始 TypeError');
    assert.ok(!(err instanceof StoreUnavailableError), '序列化失败不应报成 StoreUnavailableError');

    assert.equal(countRecords(store.changesFile), 0, '序列化失败时一个字节都不该落盘');
    const diag = store.readDiagnostics();
    assert.equal(diag.degraded, false, '序列化失败不得把 readState 标记为降级');
    assert.equal(diag.writable, true, '序列化失败后 Store 必须仍然可写');
    assert.equal(diag.storeState, baseline.storeState, 'storeState 必须保持原值');
    assert.equal(diag.writeFailure, null, '序列化失败不得写入 writeFailure');
    assert.equal(diag.indexed.changes, 0, '内存 Map 不得变化');
    assert.equal(store.writeFailure, null, 'writeFailure 必须保持 null');
  } finally {
    rmTmp(dir);
  }
});

/* ========== S. 序列化失败隔离（第二十五轮补充修复 R37-25-S01） ========== */

test('R37-25-S-A 循环引用序列化失败 → 不碰磁盘、不动内存、不降级', () => {
  const dir = mkTmp('sa');
  try {
    const store = new Store(dir);
    const baseline = store.readDiagnostics();

    const circular = {};
    circular.self = circular;

    const { calls, error } = spyAppend(() => store.recordChange(circular));
    assert.ok(error instanceof TypeError, '必须抛出原始 TypeError');
    assert.equal(calls.length, 0, '序列化失败时不得调用 appendFileSync');

    assert.equal(countRecords(store.changesFile), 0, '磁盘不得新增记录');
    const diag = store.readDiagnostics();
    assert.equal(diag.indexed.changes, 0, '内存 Map 不得变化');
    assert.equal(diag.degraded, false, 'readState.degraded 必须仍为 false');
    assert.equal(diag.writable, true, '必须仍然可写');
    assert.equal(diag.storeState, baseline.storeState, 'storeState 必须保持原状态');
    assert.equal(diag.writeFailure, null, 'writeFailure 不存在或保持 null');
    assert.equal(store.writeFailure, null);
    assert.deepEqual(diag.files, baseline.files, '逐文件读取状态不得被序列化失败改动');
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-S-B 序列化失败后不重建 Store，合法写入仍成功且磁盘内存一致', () => {
  const dir = mkTmp('sb');
  try {
    const store = new Store(dir);

    const circular = {};
    circular.self = circular;
    assert.throws(() => store.recordChange(circular), TypeError);

    // 不重新初始化，直接走正常写入
    const change = store.recordChange({ file: 'src/after.js', rootPath: dir, seq: 2, note: 'after-serialize-fail' });
    assert.ok(change.id, '合法写入必须成功');

    assert.equal(countRecords(store.changesFile), 1, '磁盘必须恰好落 1 条');
    const onDisk = readRecords(store.changesFile);
    assert.equal(onDisk.length, 1);
    assert.equal(onDisk[0].id, change.id, '磁盘记录必须是这次合法写入');

    const diag = store.readDiagnostics();
    assert.equal(diag.indexed.changes, 1, '内存 Map 必须与磁盘一致');
    assert.equal(diag.degraded, false);
    assert.equal(diag.writable, true);
    assert.equal(diag.writeFailure, null);

    assert.equal(store.listChanges().length, 1);
    assert.equal(store.getChange(change.id).id, change.id);

    // 重启后（由 _replay 以磁盘为准）也必须一致
    const reopened = new Store(dir);
    assert.equal(reopened.listChanges().length, 1);
    assert.equal(reopened.getChange(change.id).id, change.id);
    assert.equal(reopened.readDiagnostics().degraded, false);
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-S-C 序列化失败不能污染 stats / listFindings / listChanges / getChange / readDiagnostics', () => {
  const dir = mkTmp('sc');
  try {
    const store = new Store(dir);
    const change = seedChange(store, { seq: 4 });
    seedFinding(store, { message: '序列化失败之前的问题' });

    const statsBefore = store.stats();
    const findingsBefore = store.listFindings().map((item) => item.id);
    const changesBefore = store.listChanges().map((item) => item.id);
    const changeBefore = JSON.stringify(store.getChange(change.id));
    const diagBefore = store.readDiagnostics();

    const circular = {};
    circular.self = circular;
    assert.throws(() => store.recordChange(circular), TypeError);

    assert.deepEqual(store.stats(), statsBefore, 'stats() 必须与失败前一致');
    assert.deepEqual(store.listFindings().map((item) => item.id), findingsBefore, 'listFindings() 必须正常');
    assert.deepEqual(store.listChanges().map((item) => item.id), changesBefore, 'listChanges() 必须正常');
    assert.equal(JSON.stringify(store.getChange(change.id)), changeBefore, 'getChange() 必须正常');

    const diagAfter = store.readDiagnostics();
    assert.equal(diagAfter.degraded, diagBefore.degraded);
    assert.equal(diagAfter.storeState, diagBefore.storeState);
    assert.equal(diagAfter.writable, diagBefore.writable);
    assert.deepEqual(diagAfter.files, diagBefore.files);

    // 读路径正常还不够：写路径也必须还能用
    const after = store.upsertFindings([finding({ message: '序列化失败之后的写入' })], { seq: 5 });
    assert.equal(after.created.length, 1, '序列化失败后仍应能正常写入 finding');
    assert.equal(store.readDiagnostics().degraded, false);
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-S-D 磁盘追加失败仍然锁定整个 Store（写入前失败与写入后抛错都不回退）', () => {
  const dir1 = mkTmp('sd1');
  const dir2 = mkTmp('sd2');
  try {
    // D1：写入前失败（一个字节都没写）依然必须锁定
    const store1 = new Store(dir1);
    const err1 = capture(() => failAppend('EACCES', () => seedChange(store1)));
    assert.ok(err1 instanceof StoreUnavailableError, '磁盘写失败必须抛 StoreUnavailableError');
    assert.equal(err1.storeState, WRITE_FAILED);
    const diag1 = store1.readDiagnostics();
    assert.equal(diag1.writeFailure.operation, 'append', '失败环节必须是 append');
    assert.equal(diag1.writeFailure.errorCode, 'EACCES');
    assert.equal(diag1.writeFailure.file, 'changes.jsonl');
    assertWriteLocked(store1, 'S-D 写入前失败');

    // D2：写入后才抛错（结果不确定）依然必须锁定，且内存不提交
    const store2 = new Store(dir2);
    const err2 = capture(() => appendThenThrow('EIO', () => seedChange(store2)));
    assert.ok(err2 instanceof StoreUnavailableError);
    assert.equal(err2.storeState, WRITE_FAILED);
    assert.equal(countRecords(store2.changesFile), 1, '磁盘确实写进去了');
    assert.equal(store2.readDiagnostics().indexed.changes, 0, '内存不得提交');
    assertWriteLocked(store2, 'S-D 写入后抛错');
  } finally {
    rmTmp(dir1);
    rmTmp(dir2);
  }
});

/* ================= E. 正常写入回归（无故障注入） ================= */

test('R37-25-03-E-01 七类写入正常路径全部保持原行为，重启后与 JSONL 回放一致', () => {
  const dir = mkTmp('e01');
  try {
    const store = new Store(dir);

    // 1) 新增 change
    const change = seedChange(store, { file: 'src/e01.js', seq: 1 });
    assert.ok(change.id);
    // 2) 更新 change
    const updatedChange = store.updateChange(change.id, { note: 'R37-E-01', status: 'done' });
    assert.equal(updatedChange.note, 'R37-E-01');
    assert.equal(updatedChange.id, change.id);

    // 3) 新增 finding
    const created = seedFinding(store, { file: 'src/e01.js', message: 'R37-E-01 问题', severity: 'blocker' });
    assert.ok(created.id);
    assert.equal(created.status, FINDING_STATUS.OPEN);

    // 4) 更新 finding（同指纹，改 severity）
    const updated = store.upsertFindings([finding({ file: 'src/e01.js', message: 'R37-E-01 问题', severity: 'major' })], {
      seq: 1,
    });
    assert.equal(updated.updated.length, 1);
    assert.equal(updated.created.length, 0);
    assert.equal(updated.updated[0].severity, 'major');
    assert.equal(updated.updated[0].id, created.id, '更新不得换 id');

    // 5) 修改状态
    const fixed = store.setStatus(created.id, FINDING_STATUS.FIXED, { by: 'manual', reason: 'R37-E-01 修好' });
    assert.equal(fixed.status, FINDING_STATUS.FIXED);

    // 6) 重新打开 FIXED（回归）
    const reopen = store.upsertFindings([finding({ file: 'src/e01.js', message: 'R37-E-01 问题', severity: 'major' })], {
      seq: 1,
    });
    assert.equal(reopen.reopened.length, 1);
    assert.equal(reopen.reopened[0].status, FINDING_STATUS.OPEN);
    assert.equal(reopen.reopened[0].reopenedFrom, FINDING_STATUS.FIXED);

    // 7) 累计修复次数
    const bumped = store.bumpRepairAttempt(created.id, { by: 'auto', reason: '第一轮' });
    assert.equal(bumped.repairAttempts, 1);
    const bumpedAgain = store.bumpRepairAttempt(created.id, { by: 'auto', reason: '第二轮' });
    assert.equal(bumpedAgain.repairAttempts, 2);

    const diag = store.readDiagnostics();
    assert.equal(diag.degraded, false, '正常写入不得把 Store 带进降级');
    assert.equal(diag.writable, true);
    assert.equal(diag.writeFailure, null);
    assert.equal(diag.indexed.changes, 1, '同 id 覆盖：内存只有一条 change');
    assert.equal(diag.indexed.findings, 1);

    // Map 与 JSONL 必须一致：append-only 允许同 id 多行，回放取最后一条
    // findings 落盘次数：新增 1 + 更新 1 + 改状态 1 + 重新打开 1 + 修复计数 2 = 6
    const findingsLines = readRecords(store.findingsFile);
    const changesLines = readRecords(store.changesFile);
    assert.equal(findingsLines.length, 6, '新增/更新/改状态/重开/两次计数 各落一行');
    assert.equal(changesLines.length, 2, '新增 + 更新 各落一行');

    // 重启后数据正确
    const reopened = new Store(dir);
    assert.equal(reopened.readDiagnostics().degraded, false);
    assert.equal(JSON.stringify(reopened.listFindings()), JSON.stringify(store.listFindings()));
    assert.equal(JSON.stringify(reopened.listChanges()), JSON.stringify(store.listChanges()));
    assert.equal(JSON.stringify(reopened.stats()), JSON.stringify(store.stats()));
    const after = reopened.listFindings()[0];
    assert.equal(after.severity, 'major');
    assert.equal(after.repairAttempts, 2);
    assert.equal(after.status, FINDING_STATUS.OPEN);
    assert.equal(after.reopenedFrom, FINDING_STATUS.FIXED);
  } finally {
    rmTmp(dir);
  }
});

/* ================= F. 批量写入部分失败 ================= */

test('R37-25-04-F-01 upsertFindings 批量部分失败 → 成功提交、失败不提交、Store 锁定、回放恢复真实状态', () => {
  const dir = mkTmp('f01');
  try {
    const store = new Store(dir);
    const batch = [
      finding({ file: 'src/f01.js', line: 1, message: 'R37-F-01 第一条' }),
      finding({ file: 'src/f01.js', line: 6, message: 'R37-F-01 第二条' }),
      finding({ file: 'src/f01.js', line: 11, message: 'R37-F-01 第三条' }),
    ];

    const err = capture(() => failAppendFrom(2, 'ENOSPC', () => store.upsertFindings(batch, { seq: 1 })));
    assert.ok(err instanceof StoreUnavailableError);
    assert.equal(err.storeState, WRITE_FAILED);

    const diag = store.readDiagnostics();
    assert.equal(diag.writeFailure.errorCode, 'ENOSPC');
    assert.equal(diag.indexed.findings, 1, '第一条已成功落盘并提交内存');

    const onDisk = readRecords(store.findingsFile);
    assert.equal(onDisk.length, 1, '磁盘上只有成功的那一条');
    assert.equal(onDisk[0].message, 'R37-F-01 第一条');

    // 锁定后不得再向调用方提供第 2/3 条的数据
    assertWriteLocked(store, 'batch-partial');

    // 重启回放：以磁盘为准，第 2/3 条不存在
    const reopened = new Store(dir);
    const items = reopened.listFindings();
    assert.equal(items.length, 1);
    assert.equal(items[0].message, 'R37-F-01 第一条');
    assert.equal(reopened.readDiagnostics().degraded, false);
  } finally {
    rmTmp(dir);
  }
});

test('R37-25-04-F-02 失败后重建 Store 若磁盘不完整 → 按 INVALID_DATA 处理，不装成正常', () => {
  const dir = mkTmp('f02');
  try {
    const store = new Store(dir);
    seedFinding(store, { file: 'src/f02.js', message: 'R37-F-02 基线' });

    // 制造「写入失败 + 磁盘被写坏」的组合：先追加一段非法行，再让下一次写入失败
    fs.appendFileSync(store.findingsFile, '{"broken": \n', 'utf8');
    const err = capture(() =>
      failAppend('EIO', () => store.upsertFindings([finding({ file: 'src/f02.js', message: 'R37-F-02 后续' })], { seq: 1 })),
    );
    assert.ok(err instanceof StoreUnavailableError);

    const reopened = new Store(dir);
    const diag = reopened.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.INVALID_DATA, '不完整的磁盘必须识别为 INVALID_DATA');
    assert.equal(diag.degraded, true, '不得假定数据已恢复');
    assert.equal(diag.writable, false);
    assert.ok(['degraded_invalid_data', 'degraded_read_failed'].includes(diag.storeState));
    assert.throws(() => reopened.listFindings(), (e) => e instanceof StoreUnavailableError);
  } finally {
    rmTmp(dir);
  }
});
