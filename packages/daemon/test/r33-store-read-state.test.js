/**
 * R33 回归测试：Store 读取失败不能被当成空数据库。
 *
 * 旧实现 _readLines() 是 `try { ... } catch { return [] }`：任何读取异常都被压成空数组，
 * 「文件读不到」「权限不足」「磁盘 I/O 失败」和「文件里确实没有数据」在调用方看来完全一致。
 * Finding 索引静默变空 → 门禁查不到阻塞项 → 判定 pass：把读失败伪装成没有问题。
 *
 * 这里覆盖 R33-A 至 R33-P：状态分类、损坏行不被静默吞掉、读取失败后查询与门禁都不许装正常。
 * 优先用临时目录 + 真实文件系统；权限类异常（EACCES/EPERM/EIO/EMFILE/ENFILE）在真实环境里
 * 无法稳定复现，用短区间替换 fs 方法模拟，靠 try/finally 恢复，不长期改写全局 fs。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_RULES_PATH, FINDING_STATUS } from '../../core/protocol.js';
import { createReviewer } from '../src/reviewer.js';
import { STORE_READ_STATE, STORE_RECORD_ERROR, STORE_STATE, Store, StoreUnavailableError } from '../src/store.js';

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r33-${tag}-`));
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
  };
}

/**
 * 在受控区间内让 fs.readFileSync 抛出指定错误码。
 * 只覆盖进入该区间的调用，退出立即恢复；不长期改写全局 fs。
 */
function withReadError(code, fn) {
  const original = fs.readFileSync;
  fs.readFileSync = () => {
    const err = new Error(`mock read error ${code}`);
    err.code = code;
    throw err;
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = original;
  }
}

/** 模拟悬空符号链接：读取报 ENOENT，但目录条目本身存在（lstat 成功） */
function withDanglingSymlink(fn) {
  const originalRead = fs.readFileSync;
  const originalLstat = fs.lstatSync;
  fs.readFileSync = () => {
    const err = new Error('mock dangling link');
    err.code = 'ENOENT';
    throw err;
  };
  fs.lstatSync = () => ({ isFile: () => false, isSymbolicLink: () => true, isDirectory: () => false });
  try {
    return fn();
  } finally {
    fs.readFileSync = originalRead;
    fs.lstatSync = originalLstat;
  }
}

/** 造一条 finding（含对应 change），供重启恢复、门禁等用例使用 */
function seedFinding(store, { file = 'src/r33.js', seq = 1, severity = 'blocker', message = 'R33 用例', rule = 'r33' } = {}) {
  const change = store.recordChange({
    id: `c-${seq}-${rule}`,
    file,
    repo: null,
    rootPath: store.dataDir,
    seq,
    ts: Date.now(),
  });
  store.upsertFindings([{ file, line: 1, severity, category: 'logic', rule, message, source: 'heuristic' }], {
    changeId: change.id,
    repo: null,
    rootPath: store.dataDir,
    seq,
  });
  return change;
}

/* ------------------------------ 读取状态分类 ------------------------------ */

test('R33-A Finding 文件不存在但父目录正常 → MISSING', () => {
  const dir = mkTmp('a');
  try {
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.MISSING);
    assert.equal(diag.degraded, false, '未初始化的空 Store 不是不可信状态');
  } finally {
    rmTmp(dir);
  }
});

test('R33-B Finding 文件正常空文件 → READABLE（不是读取失败）', () => {
  const dir = mkTmp('b');
  try {
    fs.writeFileSync(path.join(dir, 'findings.jsonl'), '', 'utf8');
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(fs.existsSync(path.join(dir, 'findings.jsonl')), true, '空文件存在时不得被当成缺失');
    assert.equal(diag.findings, STORE_READ_STATE.READABLE);
    assert.equal(diag.degraded, false);
    assert.deepEqual(store.listFindings(), []);
  } finally {
    rmTmp(dir);
  }
});

test('R33-C Finding 文件正常 JSONL → READABLE 且可查询', () => {
  const dir = mkTmp('c');
  try {
    const line = JSON.stringify({ id: 'f_ok', fingerprint: 'fp-ok', file: 'src/c.js', line: 1, severity: 'incident', status: FINDING_STATUS.OPEN, message: '正常行' });
    fs.writeFileSync(path.join(dir, 'findings.jsonl'), `${line}\n`, 'utf8');
    const store = new Store(dir);
    assert.equal(store.readDiagnostics().findings, STORE_READ_STATE.READABLE);
    assert.equal(store.listFindings().length, 1);
    assert.equal(store.listFindings()[0].id, 'f_ok');
  } finally {
    rmTmp(dir);
  }
});

/* ------------------------------ 损坏数据 ------------------------------ */

test('R33-D JSONL 单行损坏 → INVALID_DATA，记录行号且不修改原始数据', () => {
  const dir = mkTmp('d');
  try {
    const file = path.join(dir, 'findings.jsonl');
    const good = JSON.stringify({ id: 'f_1', fingerprint: 'fp-1', file: 'src/d.js', line: 1, message: '好行' });
    fs.writeFileSync(file, `${good}\n{ 坏行不是 JSON\n`, 'utf8');
    const before = fs.readFileSync(file);

    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.INVALID_DATA);
    assert.equal(diag.degraded, true);
    assert.equal(diag.errors.length, 1, '损坏行必须被计数，不能静默吞掉');
    assert.equal(diag.errors[0].line, 2, '必须记录损坏行位置');
    assert.equal(diag.errors[0].file, path.basename(file), '诊断只暴露文件名，不暴露绝对路径');
    assert.equal(diag.errors[0].errorCode, STORE_RECORD_ERROR.INVALID_JSON, '必须保留异常类型，不能压成一句说明');
    assert.ok(diag.errors[0].byteOffset > 0, '必须记录损坏行字节偏移');
    assert.equal(diag.indexed.findings, 1, '合法记录仍保留在内存索引中供诊断');

    assert.equal(Buffer.compare(fs.readFileSync(file), before), 0, '不得重建、覆盖或删除损坏行');
  } finally {
    rmTmp(dir);
  }
});

test('R33-E 多行中部分损坏 → INVALID_DATA 并保留其余合法记录与诊断信息', () => {
  const dir = mkTmp('e');
  try {
    const file = path.join(dir, 'findings.jsonl');
    const mk = (id, line, rule) =>
      JSON.stringify({ id, fingerprint: `fp-${id}`, file: 'src/e.js', line, severity: 'major', message: `行 ${line}`, rule });
    const body = [mk('f_1', 1, 'r33-e-1'), '{bad-1', mk('f_2', 2, 'r33-e-2'), '{bad-2', mk('f_3', 3, 'r33-e-3')].join('\n');
    fs.writeFileSync(file, `${body}\n`, 'utf8');

    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.INVALID_DATA);
    assert.equal(diag.errors.length, 2);
    assert.deepEqual(
      diag.errors.map((item) => item.line),
      [2, 4],
      '两条损坏行都要给出准确行号',
    );
    assert.equal(diag.indexed.findings, 3, '三行合法记录必须保留，供诊断而不是直接丢弃整个文件');
  } finally {
    rmTmp(dir);
  }
});

/* ------------------------------ 读取失败（mock 权限/IO） ------------------------------ */

for (const code of ['EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE']) {
  test(`R33-F/G/H/I ${code} → READ_FAILED（不得当成文件不存在）`, () => {
    const dir = mkTmp(`err-${code.toLowerCase()}`);
    try {
      const store = withReadError(code, () => new Store(dir));
      const diag = store.readDiagnostics();
      assert.equal(diag.findings, STORE_READ_STATE.READ_FAILED);
      assert.notEqual(diag.findings, STORE_READ_STATE.MISSING, '读不到不等于文件不存在');
      assert.equal(diag.degraded, true);
      assert.throws(() => store.listFindings({}), StoreUnavailableError);
    } finally {
      rmTmp(dir);
    }
  });
}

test('R33-J 父目录不存在 → 不得直接当成正常文件缺失', () => {
  const dir = mkTmp('j');
  try {
    const store = new Store(dir);
    const result = store._readLines(path.join(dir, 'no-such-parent', 'findings.jsonl'));
    assert.equal(result.state, STORE_READ_STATE.READ_FAILED);
    assert.notEqual(result.state, STORE_READ_STATE.MISSING, '异常路径结构不能算作正常初始化');
  } finally {
    rmTmp(dir);
  }
});

test('R33-K 父路径组件是普通文件 → READ_FAILED', () => {
  const dir = mkTmp('k');
  try {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'not a directory', 'utf8');
    const store = new Store(dir);
    const result = store._readLines(path.join(blocker, 'findings.jsonl'));
    assert.equal(result.state, STORE_READ_STATE.READ_FAILED);
  } finally {
    rmTmp(dir);
  }
});

test('R33-L 目标文件为悬空符号链接 → 不得当成 MISSING', () => {
  const dir = mkTmp('l');
  try {
    const store = new Store(dir);
    const target = path.join(dir, 'findings.jsonl');
    const result = withDanglingSymlink(() => store._readLines(target));
    assert.equal(result.state, STORE_READ_STATE.READ_FAILED);
    assert.notEqual(result.state, STORE_READ_STATE.MISSING, '条目在却读不到内容，不是「尚未初始化」');
  } finally {
    rmTmp(dir);
  }
});

/* ------------------------------ 调用链：查询与门禁 ------------------------------ */

test('R33-M Store 读取失败后查询 Finding → 不得返回伪造的正常空结果', () => {
  const dir = mkTmp('m');
  try {
    // 先放一条阻塞级 Finding 进真实文件，再让读取失败：
    // 若实现退化成空索引，调用方会拿到「0 条问题」这种伪造的正常结果。
    const seeded = new Store(dir);
    const change = seedFinding(seeded, { seq: 1, severity: 'blocker' });
    assert.equal(seeded.listFindings({ file: 'src/r33.js' }).length, 1);

    const broken = withReadError('EIO', () => new Store(dir));
    assert.equal(broken.readDiagnostics().degraded, true);
    assert.throws(() => broken.listFindings({}), StoreUnavailableError, '查询必须失败关闭，不能返回 []');
    assert.throws(() => broken.listFindings({ file: 'src/r33.js' }), StoreUnavailableError);
    assert.throws(() => broken.listChanges({}), StoreUnavailableError);
    assert.throws(() => broken.getChange(change.id), StoreUnavailableError);
  } finally {
    rmTmp(dir);
  }
});

test('R33-N Store 读取失败后执行 gate → 不得因为读取失败而放行', () => {
  const ws = mkTmp('n');
  try {
    const config = mkConfig(ws);
    const seeded = new Store(config.dataDir);
    seedFinding(seeded, { seq: 1, severity: 'blocker' });

    // 换成一个「读不出来」的 Store 交给 reviewer：门禁拿不到阻塞项时唯一安全的结论是失败
    const broken = withReadError('EACCES', () => new Store(config.dataDir));
    const reviewer = createReviewer({ config, store: broken, onEvent: () => {} });

    let outcome = null;
    assert.throws(
      () => {
        outcome = reviewer.gate(null);
      },
      (err) => err instanceof StoreUnavailableError,
      'Store 不可用时门禁必须抛错，不能返回判定结果',
    );
    assert.equal(outcome, null, '不得返回 pass:true 把「没审成」当成「审过了」');
  } finally {
    rmTmp(ws);
  }
});

test('R33-N2 损坏行导致的数据不完整同样不得让门禁放行', () => {
  const ws = mkTmp('n2');
  try {
    const config = mkConfig(ws);
    const seeded = new Store(config.dataDir);
    seedFinding(seeded, { seq: 1, severity: 'blocker' });
    // 追加一条损坏行：数据不完整，可能藏着唯一一条阻塞项，门禁不能当它不存在
    fs.appendFileSync(path.join(config.dataDir, 'findings.jsonl'), '{broken line\n', 'utf8');

    const reopened = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store: reopened, onEvent: () => {} });
    let outcome = null;
    assert.throws(
      () => {
        outcome = reviewer.gate(null);
      },
      (err) => err instanceof StoreUnavailableError,
    );
    assert.equal(outcome, null);
  } finally {
    rmTmp(ws);
  }
});

/* ------------------------------ 原有行为不退化 ------------------------------ */

test('R33-O 正常 Store 重启恢复 → 原有 Finding 状态保持一致', () => {
  const dir = mkTmp('o');
  try {
    const first = new Store(dir);
    seedFinding(first, { seq: 1, severity: 'blocker', rule: 'r33-o' });
    const before = first.listFindings({ file: 'src/r33.js' });
    assert.equal(before.length, 1);

    const second = new Store(dir);
    assert.equal(second.readDiagnostics().findings, STORE_READ_STATE.READABLE);
    const after = second.listFindings({ file: 'src/r33.js' });
    assert.equal(after.length, 1, '正常重启必须恢复原有 Finding');
    assert.equal(after[0].id, before[0].id);
    assert.equal(after[0].status, before[0].status);
    assert.equal(after[0].lastSeenSeq, before[0].lastSeenSeq, '序号续接不得回退');
  } finally {
    rmTmp(dir);
  }
});

test('R33-P 正常空 Store 初始化 → 保持原有正常行为', () => {
  const ws = mkTmp('p');
  try {
    const config = mkConfig(ws);
    const store = new Store(config.dataDir);
    const diag = store.readDiagnostics();
    assert.equal(diag.degraded, false);
    assert.deepEqual(store.listFindings({}), [], '空库查询正常返回空数组，不抛错');
    assert.deepEqual(store.listChanges({}), []);

    // 空库没有阻塞项，门禁正常放行——这是原有行为，不能被 R33 改坏
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    const result = reviewer.gate(null);
    assert.equal(result.pass, true);
    assert.equal(result.blocking.length, 0);
  } finally {
    rmTmp(ws);
  }
});

/* ============ R33-NEW-2：JSON 合法但记录结构非法必须留痕，不得静默跳过 ============ */

/** 只写一个 JSONL 文件，行内容由调用方给（用于构造各类异常记录） */
function writeJsonl(dir, name, lines) {
  fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`, 'utf8');
}

/** 断言 findings.jsonl 的单条记录被判为结构非法，且该记录不进索引 */
function assertInvalidFindingRecord(dir, raw, expectedLine, extraCheck) {
  const store = new Store(dir);
  const diag = store.readDiagnostics();
  assert.equal(diag.findings, STORE_READ_STATE.INVALID_DATA, `记录 ${raw} 必须让数据判定为不可信`);
  assert.equal(diag.degraded, true);
  assert.equal(diag.storeState, STORE_STATE.DEGRADED_INVALID_DATA);
  assert.equal(diag.indexed.findings, 0, `非法记录 ${raw} 不得被当成有效 Finding 进索引`);
  const hit = diag.errors.find((item) => item.line === expectedLine);
  assert.ok(hit, `异常记录必须被诊断记录（期望第 ${expectedLine} 行）`);
  assert.equal(hit.errorCode, STORE_RECORD_ERROR.INVALID_RECORD);
  assert.ok(hit.errorMessage && hit.errorMessage.length > 0, '异常记录必须给出可读原因');
  assert.equal(hit.file, 'findings.jsonl', '诊断只暴露文件名');
  if (extraCheck) extraCheck(diag, store);
}

test('R33-Q Finding 记录为 JSON null → 结构非法，不得当成有效记录', () => {
  const dir = mkTmp('q');
  try {
    writeJsonl(dir, 'findings.jsonl', ['null']);
    assertInvalidFindingRecord(dir, 'null', 1);
  } finally {
    rmTmp(dir);
  }
});

test('R33-R Finding 记录为数组 → 结构非法', () => {
  const dir = mkTmp('r');
  try {
    writeJsonl(dir, 'findings.jsonl', ['[{"id":"f_1"}]']);
    assertInvalidFindingRecord(dir, '数组', 1);
  } finally {
    rmTmp(dir);
  }
});

test('R33-S Finding 缺必要 ID → 不得跳过当没事发生', () => {
  const dir = mkTmp('s');
  try {
    writeJsonl(dir, 'findings.jsonl', [JSON.stringify({ message: 'missing id', file: 'src/s.js', line: 1 })]);
    assertInvalidFindingRecord(dir, '{message:"missing id"}', 1);
  } finally {
    rmTmp(dir);
  }
});

test('R33-T Finding ID 类型错误 → 结构非法', () => {
  const dir = mkTmp('t');
  try {
    writeJsonl(dir, 'findings.jsonl', [JSON.stringify({ id: 123, message: 'id 是数字', file: 'src/t.js', line: 1 })]);
    assertInvalidFindingRecord(dir, '{id:123}', 1);
  } finally {
    rmTmp(dir);
  }
});

test('R33-U Change 缺必要 ID → 结构非法', () => {
  const dir = mkTmp('u');
  try {
    writeJsonl(dir, 'changes.jsonl', [JSON.stringify({ file: 'src/u.js', seq: 1 })]);
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.changes, STORE_READ_STATE.INVALID_DATA);
    assert.equal(diag.indexed.changes, 0, '缺 id 的 change 不得进索引');
    assert.equal(diag.errors[0].line, 1);
    assert.equal(diag.errors[0].file, 'changes.jsonl');
    assert.equal(diag.errors[0].errorCode, STORE_RECORD_ERROR.INVALID_RECORD);
  } finally {
    rmTmp(dir);
  }
});

test('R33-V Change ID 类型错误 → 结构非法', () => {
  const dir = mkTmp('v');
  try {
    writeJsonl(dir, 'changes.jsonl', [JSON.stringify({ id: 42, file: 'src/v.js', seq: 3 })]);
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.changes, STORE_READ_STATE.INVALID_DATA);
    assert.equal(diag.indexed.changes, 0);
    assert.equal(diag.errors[0].errorCode, STORE_RECORD_ERROR.INVALID_RECORD);
    assert.equal(diag.storeState, STORE_STATE.DEGRADED_INVALID_DATA);
  } finally {
    rmTmp(dir);
  }
});

test('R33-W 合法旧版 Finding（只有 message/suggestion/ts）仍按原样载入', () => {
  const dir = mkTmp('w');
  try {
    writeJsonl(dir, 'findings.jsonl', [
      JSON.stringify({
        id: 'legacy-1',
        file: 'src/legacy.js',
        line: 2,
        message: '旧版问题',
        suggestion: '旧版建议',
        ts: 1700000000000,
      }),
    ]);
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.READABLE, '旧版合法记录不得被判为非法');
    assert.equal(diag.storeState, STORE_STATE.READY);
    assert.equal(diag.indexed.findings, 1);
    const items = store.listFindings({});
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'legacy-1');
    assert.equal(items[0].findingId, 'legacy-1');
    assert.equal(items[0].title, '旧版问题', '旧记录缺 title 时按 message 派生，不编造语义');
    assert.equal(items[0].recommendation, '旧版建议');
  } finally {
    rmTmp(dir);
  }
});

test('R33-X 合法旧版 Change（id/file/seq/ts）仍按原样载入并参与序号恢复', () => {
  const dir = mkTmp('x');
  try {
    writeJsonl(dir, 'changes.jsonl', [JSON.stringify({ id: 'c-legacy', file: 'src/legacy.js', seq: 12, ts: 1700000000000 })]);
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.changes, STORE_READ_STATE.READABLE);
    assert.equal(diag.indexed.changes, 1);
    assert.equal(store.getChange('c-legacy').seq, 12);
    assert.equal(store.nextSeq(), 13, '旧版 change 的序号必须参与恢复');
  } finally {
    rmTmp(dir);
  }
});

test('R33-Y 合法当前记录 → READABLE 且结构标准化后字段完整', () => {
  const dir = mkTmp('y');
  try {
    writeJsonl(dir, 'findings.jsonl', [
      JSON.stringify({
        id: 'f_cur',
        fingerprint: 'fp-cur',
        findingId: 'f_cur',
        title: '当前结构问题',
        description: '描述',
        severity: 'major',
        category: 'logic',
        file: 'src/cur.js',
        line: 7,
        lineStart: 7,
        lineEnd: 9,
        evidence: '证据',
        reproduction: '复现',
        impact: '影响',
        recommendation: '建议',
        sourceEngine: 'heuristic',
        source: 'heuristic',
        status: 'open',
        firstSeenAt: 1700000000000,
        lastSeenAt: 1700000000000,
        ts: 1700000000000,
        lastSeenSeq: 33,
      }),
    ]);
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.READABLE);
    assert.equal(diag.storeState, STORE_STATE.READY);
    const [item] = store.listFindings({});
    assert.equal(item.severity, 'major');
    assert.equal(item.lineEnd, 9);
    assert.equal(item.evidence, '证据');
    assert.equal(store.nextSeq(), 34);
  } finally {
    rmTmp(dir);
  }
});

test('R33-Z 合法与非法记录混合 → 数据判为不完整，合法记录保留且行号准确', () => {
  const dir = mkTmp('z');
  try {
    writeJsonl(dir, 'findings.jsonl', [
      JSON.stringify({ id: 'f_ok_1', file: 'src/z.js', line: 1, message: '合法一' }),
      JSON.stringify({ message: '缺 id' }),
      JSON.stringify({ id: 'f_ok_2', file: 'src/z.js', line: 3, message: '合法二' }),
    ]);
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.INVALID_DATA);
    assert.equal(diag.indexed.findings, 2, '合法记录必须保留，不能因为同文件有坏行就全丢');
    assert.equal(diag.errors.length, 1);
    assert.equal(diag.errors[0].line, 2, '异常行号必须精确');
    assert.throws(() => store.listFindings({}), StoreUnavailableError, '索引不完整时查询必须失败关闭');
  } finally {
    rmTmp(dir);
  }
});

test('R33-AA 异常诊断字段齐全：file/state/errorCode/errorMessage/line', () => {
  const dir = mkTmp('aa');
  try {
    writeJsonl(dir, 'findings.jsonl', [JSON.stringify({ id: 'f_ok', file: 'src/aa.js', line: 1, message: '合法' }), 'null']);
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    const item = diag.errors[0];
    for (const key of ['file', 'state', 'errorCode', 'errorMessage', 'line']) {
      assert.ok(Object.prototype.hasOwnProperty.call(item, key), `诊断必须包含 ${key}`);
    }
    assert.equal(item.state, STORE_READ_STATE.INVALID_DATA);
    assert.equal(item.line, 2);
    assert.ok(item.byteOffset > 0);
    assert.ok(!String(item.errorMessage).includes(dir), '诊断不得暴露绝对路径');
    // 文件级诊断同样必须给出可定位信息
    assert.equal(diag.files.findings.state, STORE_READ_STATE.INVALID_DATA);
    assert.equal(diag.files.findings.line, 2);
    assert.equal(diag.files.findings.errorCode, STORE_RECORD_ERROR.INVALID_RECORD);
    assert.equal(diag.files.findings.errorCount, 1);
  } finally {
    rmTmp(dir);
  }
});

test('R33-AB 回放异常记录不得修改原始文件', () => {
  const dir = mkTmp('ab');
  try {
    const file = path.join(dir, 'findings.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ id: 'f_ok', file: 'src/ab.js', line: 1, message: '合法' })}\nnull\n{"message":"缺 id"}\n`, 'utf8');
    const before = fs.readFileSync(file);
    const store = new Store(dir);
    assert.equal(store.readDiagnostics().findings, STORE_READ_STATE.INVALID_DATA);
    assert.equal(Buffer.compare(fs.readFileSync(file), before), 0, '不得自动删除或重写异常记录');
  } finally {
    rmTmp(dir);
  }
});

/* ============ R33-NEW-1：Store 不可用时写入与序号必须失败关闭 ============ */

/** 只让指定文件名读取失败：用于分别验证 Findings 与 Changes 各自的失败关闭 */
function withReadErrorFor(fileName, code, fn) {
  const original = fs.readFileSync;
  fs.readFileSync = (target, ...rest) => {
    if (path.basename(String(target)) === fileName) {
      const err = new Error(`mock read error ${code}`);
      err.code = code;
      throw err;
    }
    return original.call(fs, target, ...rest);
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = original;
  }
}

/** 读取异常里带真实绝对路径：用于验证诊断脱敏 */
function withReadErrorWithPath(code, fn) {
  const original = fs.readFileSync;
  fs.readFileSync = (target, ...rest) => {
    const err = new Error(`${code}: permission denied, open '${target}'`);
    err.code = code;
    throw err;
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = original;
  }
}

test('R33-AC Findings 读取失败 → nextSeq 必须拒绝且不得推进内存序号', () => {
  const dir = mkTmp('ac');
  try {
    const seeded = new Store(dir);
    seeded.recordChange({ id: 'c-ac', file: 'src/ac.js', seq: 120 });
    const broken = withReadErrorFor('findings.jsonl', 'EACCES', () => new Store(dir));
    assert.equal(broken.readDiagnostics().storeState, STORE_STATE.DEGRADED_READ_FAILED);
    assert.equal(broken._seq, 120, '历史最大序号仍应从可读的 changes.jsonl 恢复');
    assert.throws(() => broken.nextSeq(), StoreUnavailableError, 'Findings 读失败时不得分配序号');
    assert.equal(broken._seq, 120, '被拒绝的 nextSeq 不得推进内存序号');
  } finally {
    rmTmp(dir);
  }
});

test('R33-AD Changes 读取失败 → nextSeq 同样必须拒绝（两个文件都要检查）', () => {
  const dir = mkTmp('ad');
  try {
    const seeded = new Store(dir);
    seeded.upsertFindings([{ file: 'src/ad.js', line: 1, severity: 'minor', category: 'logic', rule: 'r33-ad', message: '历史问题', source: 'heuristic' }], { seq: 88 });
    const broken = withReadErrorFor('changes.jsonl', 'EPERM', () => new Store(dir));
    const diag = broken.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.READABLE, 'Findings 本身可读，状态要如实反映');
    assert.equal(diag.changes, STORE_READ_STATE.READ_FAILED);
    assert.equal(diag.storeState, STORE_STATE.DEGRADED_READ_FAILED);
    assert.throws(() => broken.nextSeq(), StoreUnavailableError, 'Changes 读失败时同样不得分配序号');
  } finally {
    rmTmp(dir);
  }
});

test('R33-AE 读取失败后所有写入方法与统计必须失败关闭，且不落盘', () => {
  const dir = mkTmp('ae');
  try {
    const seeded = new Store(dir);
    const change = seeded.recordChange({ id: 'c-ae', file: 'src/ae.js', seq: 5 });
    seeded.upsertFindings([{ file: 'src/ae.js', line: 1, severity: 'blocker', category: 'logic', rule: 'r33-ae', message: '既有问题', source: 'heuristic' }], { changeId: change.id, seq: 5 });
    const findingId = seeded.listFindings({})[0].id;
    const findingsPath = path.join(dir, 'findings.jsonl');
    const changesPath = path.join(dir, 'changes.jsonl');
    const findingsBytes = fs.readFileSync(findingsPath);
    const changesBytes = fs.readFileSync(changesPath);

    const broken = withReadErrorFor('findings.jsonl', 'EACCES', () => new Store(dir));
    assert.throws(() => broken.upsertFindings([{ file: 'src/ae.js', line: 2, message: '新问题' }]), StoreUnavailableError);
    assert.throws(() => broken.recordChange({ file: 'src/ae.js', seq: 6 }), StoreUnavailableError);
    assert.throws(() => broken.updateChange(change.id, { status: 'done' }), StoreUnavailableError);
    assert.throws(() => broken.setStatus(findingId, FINDING_STATUS.FIXED), StoreUnavailableError);
    assert.throws(() => broken.bumpRepairAttempt(findingId), StoreUnavailableError);
    assert.throws(() => broken.stats(), StoreUnavailableError, 'stats 不得返回 total:0 伪装成没有问题');

    assert.equal(Buffer.compare(fs.readFileSync(findingsPath), findingsBytes), 0, '拒绝写入后 findings.jsonl 不得被追加');
    assert.equal(Buffer.compare(fs.readFileSync(changesPath), changesBytes), 0, '拒绝写入后 changes.jsonl 不得被追加');
  } finally {
    rmTmp(dir);
  }
});

test('R33-AF 读取失败后 readDiagnostics 仍必须可用并给出原始错误码', () => {
  const dir = mkTmp('af');
  try {
    const broken = withReadErrorFor('findings.jsonl', 'EIO', () => new Store(dir));
    const diag = broken.readDiagnostics();
    assert.equal(diag.storeState, STORE_STATE.DEGRADED_READ_FAILED);
    assert.equal(diag.writable, false);
    assert.equal(diag.files.findings.state, STORE_READ_STATE.READ_FAILED);
    assert.equal(diag.files.findings.errorCode, 'EIO', '必须保留原始系统错误码');
    assert.equal(diag.files.findings.file, 'findings.jsonl');
    assert.equal(diag.files.changes.state, STORE_READ_STATE.MISSING, '正常缺失的文件照实报 MISSING');
  } finally {
    rmTmp(dir);
  }
});

test('R33-AG READY 状态下写入、序号与统计行为保持不变', () => {
  const dir = mkTmp('ag');
  try {
    const store = new Store(dir);
    assert.equal(store.readDiagnostics().storeState, STORE_STATE.READY);
    assert.equal(store.readDiagnostics().writable, true);
    const seq = store.nextSeq();
    assert.equal(seq, 1);
    const change = store.recordChange({ file: 'src/ag.js', seq, status: 'running' });
    const result = store.upsertFindings(
      [{ file: 'src/ag.js', line: 1, severity: 'major', category: 'logic', rule: 'r33-ag', message: 'READY 正常写入', source: 'heuristic' }],
      { changeId: change.id, seq },
    );
    assert.equal(result.created.length, 1);
    assert.equal(store.updateChange(change.id, { status: 'done' }).status, 'done');
    assert.equal(store.setStatus(result.created[0].id, FINDING_STATUS.ACKED).status, FINDING_STATUS.ACKED);
    assert.equal(store.bumpRepairAttempt(result.created[0].id).repairAttempts, 1);
    const stats = store.stats();
    assert.equal(stats.total, 1);
    assert.equal(stats.changes, 1);
    assert.equal(store.nextSeq(), 2, 'READY 下序号照常单调递增');
  } finally {
    rmTmp(dir);
  }
});

test('R33-AH 读取失败的原始错误码逐项保留：EACCES/EPERM/EIO/EMFILE/ENFILE/ENOTDIR', () => {
  const dir = mkTmp('ah');
  try {
    for (const code of ['EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE', 'ENOTDIR']) {
      const broken = withReadErrorFor('findings.jsonl', code, () => new Store(dir));
      const diag = broken.readDiagnostics();
      assert.equal(diag.files.findings.state, STORE_READ_STATE.READ_FAILED, `${code} 必须判为读取失败`);
      assert.equal(diag.files.findings.errorCode, code, `${code} 不得被统一转成无法区分的字符串`);
    }
  } finally {
    rmTmp(dir);
  }
});

test('R33-AI Findings 与 Changes 同时读取失败 → 两条故障信息都要保留', () => {
  const dir = mkTmp('ai');
  try {
    const broken = withReadError('EACCES', () => new Store(dir));
    const diag = broken.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.READ_FAILED);
    assert.equal(diag.changes, STORE_READ_STATE.READ_FAILED);
    assert.equal(diag.storeState, STORE_STATE.DEGRADED_READ_FAILED);
    assert.equal(diag.files.findings.errorCode, 'EACCES');
    assert.equal(diag.files.changes.errorCode, 'EACCES');
    assert.equal(diag.files.findings.file, 'findings.jsonl');
    assert.equal(diag.files.changes.file, 'changes.jsonl');
  } finally {
    rmTmp(dir);
  }
});

test('R33-AJ 诊断与拒绝信息不得暴露绝对路径', () => {
  const dir = mkTmp('aj');
  try {
    const broken = withReadErrorWithPath('EACCES', () => new Store(dir));
    const diag = broken.readDiagnostics();
    const message = String(diag.files.findings.errorMessage || '');
    assert.ok(message.length > 0, '必须给出可读原因');
    assert.ok(!message.includes(dir), `诊断不得带出用户绝对路径：${message}`);
    assert.ok(message.includes('<path>'), '绝对路径应被替换为占位符');
    let thrown = null;
    try {
      broken.nextSeq();
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof StoreUnavailableError);
    assert.ok(!String(thrown.message).includes(dir), '拒绝信息同样不得暴露绝对路径');
    assert.equal(thrown.storeState, STORE_STATE.DEGRADED_READ_FAILED, '错误对象必须带可用性状态');
  } finally {
    rmTmp(dir);
  }
});


/* ===================== R33-NEW-1：诊断信息不得泄露本机绝对路径 =====================
 * 上一轮只对 errorMessage 做了脱敏，但 readDiagnostics() 里还有 dataDir 这类直出字段。
 * 诊断会经 API / 日志 / 界面流转，绝对路径（用户目录、项目目录、盘符）不该跟着走。
 * 判定统一落在「序列化后的整份对象」上，而不是逐字段挑着看 —— 避免漏字段。
 */

/** 让读取抛出携带指定消息的错误，用于构造含盘符 / POSIX 绝对路径的原始系统错误 */
function withReadErrorContaining(message, fn) {
  const original = fs.readFileSync;
  fs.readFileSync = () => {
    const err = new Error(message);
    err.code = 'EACCES';
    throw err;
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = original;
  }
}

function assertNoAbsolutePath(diag, dir, label) {
  const text = JSON.stringify(diag);
  assert.ok(!text.includes(dir), `${label}：诊断不得包含真实数据目录 ${dir}`);
  if (process.platform === 'win32') {
    // 盘符路径：C:\ 或 C:/
    assert.ok(!/[A-Za-z]:[\\/]/.test(text), `${label}：诊断不得包含盘符绝对路径`);
  }
  // UNC 路径
  assert.ok(!/\\\\[^\s"]/.test(text), `${label}：诊断不得包含 UNC 路径`);
  // POSIX 多级绝对路径（排除 JSON 转义与正则里的普通斜杠）
  assert.ok(!/(?<![\w.:])\/(?:[^\s"/]+\/)+[^\s"]*\.jsonl/.test(text), `${label}：诊断不得包含 POSIX 绝对路径`);
}

test('R33-NEW-1-A 正常诊断信息：不包含本机绝对路径', () => {
  const dir = mkTmp('n1a');
  try {
    fs.writeFileSync(path.join(dir, 'findings.jsonl'), '', 'utf8');
    fs.writeFileSync(path.join(dir, 'changes.jsonl'), '', 'utf8');
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.degraded, false);
    assertNoAbsolutePath(diag, dir, '正常诊断');
    assert.equal(diag.dataDir, '<path>', 'dataDir 必须换成稳定占位符');
    // 第十八轮收紧：不再输出最后一级目录名（可能等于项目名/用户自定义目录名）
    assert.equal('dataDirName' in diag, false, '不得再输出 dataDirName');
    assert.equal(path.isAbsolute(String(diag.dataDir)), false);
  } finally {
    rmTmp(dir);
  }
});

test('R33-NEW-1-B Windows 盘符路径：不泄露盘符与用户目录', () => {
  const dir = mkTmp('n1b');
  try {
    const raw = "EACCES: permission denied, open 'C:\\Users\\alice\\proj\\.zonghen\\findings.jsonl'";
    const broken = withReadErrorContaining(raw, () => new Store(dir));
    const diag = broken.readDiagnostics();
    const message = String(diag.files.findings.errorMessage || '');
    assert.ok(message.includes('<path>'), `盘符路径应被替换为占位符：${message}`);
    assert.ok(!message.includes('C:\\Users'), `不得泄露盘符与用户目录：${message}`);
    assert.ok(!message.includes('alice'), `不得泄露用户名：${message}`);
    assert.equal(diag.files.findings.errorCode, 'EACCES', '错误码必须保留');
  } finally {
    rmTmp(dir);
  }
});

test('R33-NEW-1-C POSIX /home 路径：不泄露真实目录', () => {
  const dir = mkTmp('n1c');
  try {
    const raw = "EACCES: permission denied, open '/home/alice/proj/.zonghen/findings.jsonl'";
    const broken = withReadErrorContaining(raw, () => new Store(dir));
    const diag = broken.readDiagnostics();
    const message = String(diag.files.findings.errorMessage || '');
    assert.ok(message.includes('<path>'), `POSIX 绝对路径应被替换为占位符：${message}`);
    assert.ok(!message.includes('/home/alice'), `不得泄露真实目录：${message}`);
    assert.ok(!message.includes('alice'), `不得泄露用户名：${message}`);
  } finally {
    rmTmp(dir);
  }
});

test('R33-NEW-1-D 坏数据文件：保留定位信息并脱敏', () => {
  const dir = mkTmp('n1d');
  try {
    fs.writeFileSync(path.join(dir, 'findings.jsonl'), '{"id":"f1"}\n{broken\n', 'utf8');
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assertNoAbsolutePath(diag, dir, '坏数据诊断');
    const file = diag.files.findings;
    // 定位信息不能被脱敏删掉：文件名、行号、字节偏移、错误码、错误类型都要在
    assert.equal(file.file, 'findings.jsonl', '文件名（不含目录）必须保留');
    assert.equal(file.errorCode, STORE_RECORD_ERROR.INVALID_JSON);
    assert.equal(typeof file.line, 'number');
    assert.equal(typeof file.byteOffset, 'number');
    assert.ok(file.line >= 2, '损坏行号必须指出真实位置');
    assert.equal(diag.errors.length, file.errorCount);
    for (const item of diag.errors) {
      assert.ok(!path.isAbsolute(String(item.file)), '逐条错误同样只给文件名');
    }
  } finally {
    rmTmp(dir);
  }
});

test('R33-NEW-1-E 原有诊断能力不回归：字段与状态语义保持', () => {
  const dir = mkTmp('n1e');
  try {
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    for (const key of ['dataDir', 'findings', 'changes', 'degraded', 'storeState', 'writable', 'files', 'errors', 'indexed']) {
      assert.ok(key in diag, `诊断字段缺失：${key}`);
    }
    assert.equal(diag.findings, STORE_READ_STATE.MISSING);
    assert.equal(diag.changes, STORE_READ_STATE.MISSING);
    assert.equal(diag.storeState, STORE_STATE.READY);
    assert.equal(diag.writable, true);
    assert.equal(diag.degraded, false);
    assert.equal(diag.indexed.findings, 0);
    assert.equal(diag.indexed.changes, 0);
    // 降级时 readable 语义不变：诊断仍可读，但 writable 必须为 false
    const broken = withReadErrorWithPath('EACCES', () => new Store(dir));
    const degraded = broken.readDiagnostics();
    assert.equal(degraded.degraded, true);
    assert.equal(degraded.writable, false);
    assert.equal(degraded.storeState, STORE_STATE.DEGRADED_READ_FAILED);
    assertNoAbsolutePath(degraded, dir, '降级诊断');
  } finally {
    rmTmp(dir);
  }
});

/* ===================== 第十八轮：R33-NEW-1 诊断路径脱敏验收（R33-18-A ~ R33-18-J） =====================
 * 编号与《第十八轮》4.4 表一致：
 *   A Windows 盘符绝对路径 / B Windows 用户目录 / C POSIX /home / D macOS /Users /
 *   E 外部工作区路径 / F 嵌套诊断字段 / G 错误消息带绝对路径 /
 *   H 正常诊断信息（保留有效状态）/ I Store degraded 状态 / J 原有 R33 不回归
 * 判定统一对「readDiagnostics() 完整返回对象」递归扫描，不逐字段挑着看。
 * 上一轮新增的 dataDirName（最后一级目录名）已按 4.3「默认优先固定占位符」移除。
 */

/** 递归收集对象内所有字符串值，用于「整份对象」级别的泄露扫描 */
function collectStrings(input, acc = []) {
  if (typeof input === 'string') {
    acc.push(input);
    return acc;
  }
  if (Array.isArray(input)) {
    for (const item of input) collectStrings(item, acc);
    return acc;
  }
  if (input && typeof input === 'object') {
    for (const value of Object.values(input)) collectStrings(value, acc);
  }
  return acc;
}

/** 递归断言：任何字符串都不得出现盘符路径、UNC 路径、/home、/Users、真实数据目录或不必要标识 */
function assertDiagnosticsRedacted(diag, dir, label, extraForbidden = []) {
  for (const text of collectStrings(diag)) {
    assert.ok(!/[A-Za-z]:[\\/]/.test(text), `${label}：出现盘符绝对路径 -> ${text}`);
    assert.ok(!/\\\\[^\s"]/.test(text), `${label}：出现 UNC 路径 -> ${text}`);
    assert.ok(
      !/(^|[^\w])\/(home|Users|root)\//.test(text),
      `${label}：出现 POSIX 用户目录 -> ${text}`,
    );
    assert.ok(!text.includes(dir), `${label}：出现真实数据目录 -> ${text}`);
    for (const word of extraForbidden) {
      assert.ok(!text.includes(word), `${label}：出现不该暴露的标识 ${word} -> ${text}`);
    }
  }
  assert.equal(path.isAbsolute(String(diag.dataDir)), false, `${label}：dataDir 不得是绝对路径`);
}

test('R33-18-A Windows 盘符绝对路径：整份诊断对象脱敏', () => {
  const dir = mkTmp('r18a');
  try {
    const raw = "EACCES: permission denied, open 'C:\\Users\\alice\\proj\\.zonghen\\findings.jsonl'";
    const broken = withReadErrorContaining(raw, () => new Store(dir));
    const diag = broken.readDiagnostics();
    assertDiagnosticsRedacted(diag, dir, 'R33-18-A', ['alice']);
    assert.equal(diag.files.findings.errorCode, 'EACCES', '错误码必须保留');
  } finally {
    rmTmp(dir);
  }
});

test('R33-18-B Windows 用户目录（正斜杠形式）：同样不得泄露', () => {
  const dir = mkTmp('r18b');
  try {
    const raw = "EPERM: operation not permitted, open 'C:/Users/alice/proj/.zonghen/findings.jsonl'";
    const broken = withReadErrorContaining(raw, () => new Store(dir));
    const diag = broken.readDiagnostics();
    assertDiagnosticsRedacted(diag, dir, 'R33-18-B', ['alice']);
    assert.ok(!String(diag.files.findings.errorMessage || '').includes('C:/Users'));
  } finally {
    rmTmp(dir);
  }
});

test('R33-18-C POSIX /home 路径：不得泄露', () => {
  const dir = mkTmp('r18c');
  try {
    const raw = "EACCES: permission denied, open '/home/alice/proj/.zonghen/findings.jsonl'";
    const broken = withReadErrorContaining(raw, () => new Store(dir));
    assertDiagnosticsRedacted(broken.readDiagnostics(), dir, 'R33-18-C', ['alice']);
  } finally {
    rmTmp(dir);
  }
});

test('R33-18-D macOS /Users 路径：不得泄露', () => {
  const dir = mkTmp('r18d');
  try {
    const raw = "EACCES: permission denied, open '/Users/bob/proj/.zonghen/changes.jsonl'";
    const broken = withReadErrorContaining(raw, () => new Store(dir));
    assertDiagnosticsRedacted(broken.readDiagnostics(), dir, 'R33-18-D', ['bob']);
  } finally {
    rmTmp(dir);
  }
});

test('R33-18-E 外部工作区路径：不得泄露盘符与项目目录名', () => {
  const dir = mkTmp('r18e');
  try {
    const raw =
      "EACCES: permission denied, open 'D:\\App\\OtherProject\\ZongHen\\.zonghen\\findings.jsonl'";
    const broken = withReadErrorContaining(raw, () => new Store(dir));
    const diag = broken.readDiagnostics();
    assertDiagnosticsRedacted(diag, dir, 'R33-18-E', ['OtherProject', 'D:\\App']);
    assert.ok(!JSON.stringify(diag).includes('OtherProject'), '项目目录名必须被脱敏');
  } finally {
    rmTmp(dir);
  }
});

test('R33-18-F 嵌套诊断字段：files / errors 逐层扫描均不泄露', () => {
  const dir = mkTmp('r18f');
  try {
    fs.writeFileSync(
      path.join(dir, 'findings.jsonl'),
      '{"id":"f1"}\n{broken\n{"id":"f2"}\n[1,2\n',
      'utf8',
    );
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assertDiagnosticsRedacted(diag, dir, 'R33-18-F');
    for (const text of collectStrings({ files: diag.files, errors: diag.errors })) {
      assert.equal(path.isAbsolute(text), false, `嵌套字符串不得是绝对路径：${text}`);
      assert.ok(!text.includes(path.sep + 'findings.jsonl'), '只允许文件名，不允许拼目录');
    }
  } finally {
    rmTmp(dir);
  }
});

test('R33-18-G 错误消息带绝对路径：脱敏同时保留错误码与占位符', () => {
  const dir = mkTmp('r18g');
  try {
    const raw =
      "EBUSY: resource busy or locked, open 'C:\\Users\\alice\\AppData\\Roaming\\ZongHen\\.zonghen\\findings.jsonl'";
    const broken = withReadErrorContaining(raw, () => new Store(dir));
    const diag = broken.readDiagnostics();
    const message = String(diag.files.findings.errorMessage || '');
    assert.ok(message.includes('<path>'), `错误消息必须留占位符：${message}`);
    assert.equal(diag.files.findings.errorCode, 'EACCES', '错误码必须保留');
    assertDiagnosticsRedacted(diag, dir, 'R33-18-G', ['alice', 'AppData']);
  } finally {
    rmTmp(dir);
  }
});

test('R33-18-H 正常诊断信息：保留有效状态且不再输出 dataDirName', () => {
  const dir = mkTmp('r18h');
  try {
    fs.writeFileSync(path.join(dir, 'findings.jsonl'), '', 'utf8');
    fs.writeFileSync(path.join(dir, 'changes.jsonl'), '', 'utf8');
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assertDiagnosticsRedacted(diag, dir, 'R33-18-H');
    assert.equal(diag.dataDir, '<path>', 'dataDir 必须是固定占位符');
    assert.equal('dataDirName' in diag, false, 'dataDirName 属于不必要的信息暴露，必须移除');
    assert.equal(diag.degraded, false);
    assert.equal(diag.writable, true);
    assert.equal(diag.storeState, STORE_STATE.READY);
    assert.equal(diag.findings, STORE_READ_STATE.READABLE);
    assert.equal(diag.changes, STORE_READ_STATE.READABLE);
  } finally {
    rmTmp(dir);
  }
});

test('R33-18-I Store degraded 状态：诊断仍可用且不泄露路径', () => {
  const dir = mkTmp('r18i');
  try {
    const broken = withReadErrorWithPath('EACCES', () => new Store(dir));
    const diag = broken.readDiagnostics();
    assert.equal(diag.degraded, true);
    assert.equal(diag.writable, false);
    assert.equal(diag.storeState, STORE_STATE.DEGRADED_READ_FAILED);
    assertDiagnosticsRedacted(diag, dir, 'R33-18-I');
    assert.equal(diag.dataDir, '<path>');
  } finally {
    rmTmp(dir);
  }
});

test('R33-18-J 原有 R33 诊断能力不回归：字段语义与定位能力保持', () => {
  const dir = mkTmp('r18j');
  try {
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    for (const key of [
      'dataDir',
      'findings',
      'changes',
      'degraded',
      'storeState',
      'writable',
      'files',
      'errors',
      'indexed',
    ]) {
      assert.ok(key in diag, `诊断字段缺失：${key}`);
    }
    assert.equal(diag.findings, STORE_READ_STATE.MISSING);
    assert.equal(diag.changes, STORE_READ_STATE.MISSING);
    assert.equal(diag.indexed.findings, 0);
    assert.equal(diag.indexed.changes, 0);
    assertDiagnosticsRedacted(diag, dir, 'R33-18-J');

    // 坏数据仍能定位：basename + 行号 + 字节偏移 + 错误码都在
    fs.writeFileSync(path.join(dir, 'findings.jsonl'), '{"id":"f1"}\n{broken\n', 'utf8');
    const bad = new Store(dir).readDiagnostics();
    assert.equal(bad.files.findings.file, 'findings.jsonl', 'basename 必须保留');
    assert.equal(bad.files.findings.errorCode, STORE_RECORD_ERROR.INVALID_JSON);
    assert.equal(typeof bad.files.findings.line, 'number');
    assert.equal(typeof bad.files.findings.byteOffset, 'number');
    assertDiagnosticsRedacted(bad, dir, 'R33-18-J 坏数据');
  } finally {
    rmTmp(dir);
  }
});

/* ===================== R33-19：含空格路径的完整脱敏 =====================
 * R33-18 的用例只用了不带空格的固定路径。旧实现用 `[^\s'"]` 取路径主体，
 * 一遇空格就停：`D:\My Projects\ZongHen\data.jsonl` 只脱敏到 `D:\My`，
 * 后半段（项目名、用户名尾段、共享名）照样进了诊断响应。
 *
 * 以下用例锁定修复后的行为，全部经真实 Store.readDiagnostics() 调用链：
 * 路径整段换成 <path>；路径之后的普通错误描述原样保留；不含路径的普通文本不被误伤。
 */

/** 让 Store 读取失败并在诊断里留下指定原始消息，返回脱敏后的 errorMessage */
function probeReadErrorMessage(rawMessage, tag) {
  const dir = mkTmp(tag);
  try {
    const broken = withReadErrorContaining(rawMessage, () => new Store(dir));
    const diag = broken.readDiagnostics();
    const message = String(diag.files.findings.errorMessage || '');
    assertNoAbsolutePath(diag, dir, `R33-19 ${tag}`);
    assert.equal(diag.dataDir, '<path>', 'dataDir 必须保持占位符');
    assert.equal(diag.files.findings.errorCode, 'EACCES', '错误码必须保留');
    return message;
  } finally {
    rmTmp(dir);
  }
}

test('R33-19-A Windows 盘符 + 含空格用户目录：整段脱敏', () => {
  const raw = "EACCES: permission denied, open 'C:\\Users\\John Doe\\AppData\\Roaming\\ZongHen\\data.jsonl'";
  const message = probeReadErrorMessage(raw, 'r19a');
  assert.ok(message.includes('<path>'), `应保留占位符：${message}`);
  assert.ok(!message.includes('John Doe'), `不得泄露含空格用户名：${message}`);
  assert.ok(!message.includes('John'), `不得泄露用户名首段：${message}`);
  assert.ok(!message.includes('AppData'), `不得泄露路径后半段：${message}`);
  assert.ok(!message.includes('ZongHen'), `不得泄露项目目录名：${message}`);
  assert.ok(!message.includes('data.jsonl'), `不得泄露文件名：${message}`);
  assert.ok(message.includes('permission denied'), `普通错误描述必须保留：${message}`);
});

test('R33-19-B Windows 项目目录含空格：不得只脱敏到空格前', () => {
  const raw = "EACCES: permission denied, open 'D:\\My Projects\\ZongHen\\findings.jsonl'";
  const message = probeReadErrorMessage(raw, 'r19b');
  assert.ok(!message.includes('My Projects'), `不得泄露含空格目录：${message}`);
  assert.ok(!message.includes('Projects'), `不得泄露空格后的目录段：${message}`);
  assert.ok(!message.includes('ZongHen'), `不得泄露项目目录名：${message}`);
  assert.ok(message.includes('<path>'), `应保留占位符：${message}`);
  assert.ok(message.includes('EACCES'), `错误码语义必须保留：${message}`);
});

test('R33-19-C Windows 正斜杠盘符 + 含空格：同样整段脱敏', () => {
  const raw = "EACCES: permission denied, open 'C:/Users/John Doe/ZongHen/changes.jsonl'";
  const message = probeReadErrorMessage(raw, 'r19c');
  assert.ok(!message.includes('John Doe'), `不得泄露含空格用户名：${message}`);
  assert.ok(!message.includes('ZongHen'), `不得泄露项目目录名：${message}`);
  assert.ok(!message.includes('changes.jsonl'), `不得泄露文件名：${message}`);
  assert.ok(message.includes('<path>'), `应保留占位符：${message}`);
});

test('R33-19-D UNC 共享名含空格：主机与共享名都不得外泄', () => {
  const raw = "EACCES: permission denied, open '\\\\fileserver\\team share\\ZongHen\\data.jsonl'";
  const message = probeReadErrorMessage(raw, 'r19d');
  assert.ok(!message.includes('fileserver'), `不得泄露主机名：${message}`);
  assert.ok(!message.includes('team share'), `不得泄露含空格共享名：${message}`);
  assert.ok(!message.includes('share'), `不得泄露共享名尾段：${message}`);
  assert.ok(!message.includes('\\\\'), `不得残留 UNC 前缀：${message}`);
  assert.ok(message.includes('<path>'), `应保留占位符：${message}`);
});

test('R33-19-E UNC IP 共享 + 含空格目录：整段脱敏', () => {
  const raw = "EACCES: permission denied, open '\\\\192.168.1.10\\shared folder\\findings.jsonl'";
  const message = probeReadErrorMessage(raw, 'r19e');
  assert.ok(!message.includes('192.168.1.10'), `不得泄露主机 IP：${message}`);
  assert.ok(!message.includes('shared folder'), `不得泄露含空格共享名：${message}`);
  assert.ok(!message.includes('192.168'), `不得残留 IP 片段：${message}`);
  assert.ok(message.includes('<path>'), `应保留占位符：${message}`);
});

test('R33-19-F POSIX /home + 含空格用户名：整段脱敏', () => {
  const raw = "EACCES: permission denied, open '/home/user name/.zonghen/findings.jsonl'";
  const message = probeReadErrorMessage(raw, 'r19f');
  assert.ok(!message.includes('user name'), `不得泄露含空格用户名：${message}`);
  assert.ok(!message.includes('/home'), `不得泄露 POSIX 根段：${message}`);
  assert.ok(!message.includes('.zonghen'), `不得泄露数据目录名：${message}`);
  assert.ok(message.includes('permission denied'), `普通错误描述必须保留：${message}`);
});

test('R33-19-G POSIX /root 与 /tmp 含空格目录：分别脱敏', () => {
  const rootMsg = probeReadErrorMessage("EACCES: permission denied, open '/root/private data/store.jsonl'", 'r19g1');
  assert.ok(!rootMsg.includes('private data'), `/root 路径不得泄露目录：${rootMsg}`);
  assert.ok(!rootMsg.includes('/root'), `/root 路径不得泄露根段：${rootMsg}`);

  const tmpMsg = probeReadErrorMessage("EACCES: permission denied, open '/tmp/zonghen test/findings.jsonl'", 'r19g2');
  assert.ok(!tmpMsg.includes('zonghen test'), `/tmp 路径不得泄露目录：${tmpMsg}`);
  assert.ok(!tmpMsg.includes('/tmp'), `/tmp 路径不得泄露根段：${tmpMsg}`);
});

test('R33-19-H macOS /private/var 含空格：整段脱敏', () => {
  const raw = "EACCES: permission denied, open '/private/var/folders/user name/data.jsonl'";
  const message = probeReadErrorMessage(raw, 'r19h');
  assert.ok(!message.includes('user name'), `不得泄露含空格目录：${message}`);
  assert.ok(!message.includes('/private'), `不得泄露 macOS 根段：${message}`);
  assert.ok(message.includes('<path>'), `应保留占位符：${message}`);
});

test('R33-19-I 反斜杠与斜杠混用：不得残留后半段', () => {
  const first = probeReadErrorMessage("EACCES: permission denied, open 'D:\\Projects/My Project\\ZongHen/data.jsonl'", 'r19i1');
  assert.ok(!first.includes('My Project'), `混合斜杠 1 不得泄露目录：${first}`);
  assert.ok(!first.includes('ZongHen'), `混合斜杠 1 不得泄露项目名：${first}`);

  const second = probeReadErrorMessage("EACCES: permission denied, open 'C:/Users/John Doe\\Desktop/project/data.jsonl'", 'r19i2');
  assert.ok(!second.includes('John Doe'), `混合斜杠 2 不得泄露用户名：${second}`);
  assert.ok(!second.includes('Desktop'), `混合斜杠 2 不得泄露目录：${second}`);
});

test('R33-19-J 未加引号且路径后紧跟描述：描述必须保留', () => {
  const raw = 'Failed to open D:\\My Projects\\ZongHen\\data.jsonl because access was denied';
  const message = probeReadErrorMessage(raw, 'r19j');
  assert.ok(!message.includes('My Projects'), `不得泄露含空格目录：${message}`);
  assert.ok(!message.includes('ZongHen'), `不得泄露项目目录名：${message}`);
  assert.ok(!message.includes('data.jsonl'), `不得泄露文件名：${message}`);
  assert.ok(message.includes('Failed to open'), `前置描述必须保留：${message}`);
  assert.ok(message.includes('because access was denied'), `后续描述必须保留：${message}`);
});

test('R33-19-K 路径结束边界：行末、括号、逗号、分号都不能带残段', () => {
  const atEnd = probeReadErrorMessage('Failed to open D:\\My Projects\\ZongHen\\data.jsonl', 'r19k1');
  assert.ok(!atEnd.includes('My Projects'), `行末路径不得泄露：${atEnd}`);

  const inParens = probeReadErrorMessage('(D:\\My Projects\\ZongHen\\data.jsonl) is locked', 'r19k2');
  assert.ok(!inParens.includes('My Projects'), `括号内路径不得泄露：${inParens}`);
  assert.ok(inParens.includes(') is locked'), `括号后的描述必须保留：${inParens}`);

  const comma = probeReadErrorMessage('open /home/user name/data.jsonl, then retry', 'r19k3');
  assert.ok(!comma.includes('user name'), `逗号前路径不得泄露：${comma}`);
  assert.ok(comma.includes(', then retry'), `逗号后的描述必须保留：${comma}`);

  const semicolon = probeReadErrorMessage('open /home/user name/data.jsonl; retry later', 'r19k4');
  assert.ok(!semicolon.includes('user name'), `分号前路径不得泄露：${semicolon}`);
  assert.ok(semicolon.includes('; retry later'), `分号后的描述必须保留：${semicolon}`);
});

test('R33-19-L 同一条消息里的多条路径：逐条脱敏且连接词保留', () => {
  const drive = probeReadErrorMessage('open D:\\a\\b.jsonl and D:\\c\\d.jsonl failed', 'r19l1');
  assert.ok(!drive.includes('b.jsonl'), `盘符多路径不得泄露：${drive}`);
  assert.ok(!drive.includes('d.jsonl'), `盘符多路径不得泄露：${drive}`);
  assert.ok(drive.includes('and'), `连接词必须保留：${drive}`);
  assert.ok(drive.includes('failed'), `结束描述必须保留：${drive}`);

  const posix = probeReadErrorMessage('read /home/user name/a.jsonl and /root/b.jsonl failed', 'r19l2');
  assert.ok(!posix.includes('user name'), `POSIX 多路径不得泄露：${posix}`);
  assert.ok(!posix.includes('/root'), `POSIX 多路径不得泄露：${posix}`);
  assert.ok(posix.includes('and'), `连接词必须保留：${posix}`);

  const unc = probeReadErrorMessage('read \\\\srv\\team share\\a.jsonl then \\\\srv\\b\\c.jsonl', 'r19l3');
  assert.ok(!unc.includes('team share'), `UNC 多路径不得泄露：${unc}`);
  assert.ok(!unc.includes('srv'), `UNC 多路径不得泄露主机：${unc}`);
  assert.ok(unc.includes('then'), `连接词必须保留：${unc}`);
});

test('R33-19-M file:// 与相对路径：前缀不得留下残形', () => {
  const fileDrive = probeReadErrorMessage("ENOENT: no such file or directory, open 'file://C:/Users/John Doe/data.jsonl'", 'r19m1');
  assert.ok(!fileDrive.includes('John Doe'), `file:// 盘符不得泄露：${fileDrive}`);
  assert.ok(!fileDrive.includes('file://'), `不得残留 file:// 前缀：${fileDrive}`);
  assert.ok(fileDrive.includes('ENOENT'), `错误码语义必须保留：${fileDrive}`);

  const filePosix = probeReadErrorMessage("ENOENT: no such file or directory, open 'file:///home/alice/data.jsonl'", 'r19m2');
  assert.ok(!filePosix.includes('alice'), `file:/// POSIX 不得泄露：${filePosix}`);
  assert.ok(!filePosix.includes('file:'), `不得残留 file: 前缀：${filePosix}`);

  const parent = probeReadErrorMessage("EACCES: permission denied, open '../private/data.jsonl'", 'r19m3');
  assert.ok(!parent.includes('private'), `../ 相对路径不得泄露：${parent}`);

  const current = probeReadErrorMessage("EACCES: permission denied, open './temp/store.jsonl'", 'r19m4');
  assert.ok(!current.includes('store.jsonl'), `./ 相对路径不得泄露：${current}`);
});

test('R33-19-N 反例：普通错误文本不得被误伤', () => {
  const cases = [
    'C: drive information is unavailable',
    'file format is invalid',
    'The file: configuration.json is missing',
    'The user name contains spaces',
    'The directory is not accessible',
    'Permission denied while opening configuration file',
  ];
  for (const raw of cases) {
    const message = probeReadErrorMessage(raw, `r19n${cases.indexOf(raw)}`);
    assert.equal(message, raw, `普通错误文本被改写：${raw} → ${message}`);
  }
});

test('R33-19-O 中文与 Unicode 路径、连续空格：路径脱敏而中文描述保留', () => {
  const zh = probeReadErrorMessage('读取失败：/home/用户 名/数据/store.jsonl 不可用', 'r19o1');
  assert.ok(!zh.includes('用户 名'), `中文路径不得泄露：${zh}`);
  assert.ok(!zh.includes('store.jsonl'), `中文路径文件名不得泄露：${zh}`);
  assert.ok(zh.includes('读取失败'), `中文前置描述必须保留：${zh}`);
  assert.ok(zh.includes('不可用'), `中文后续描述必须保留：${zh}`);

  const spaces = probeReadErrorMessage("EACCES: permission denied, open 'D:\\My   Projects\\ZongHen\\data.jsonl'", 'r19o2');
  assert.ok(!spaces.includes('Projects'), `连续空格目录不得泄露：${spaces}`);
  assert.ok(!spaces.includes('ZongHen'), `连续空格路径后续段不得泄露：${spaces}`);
  assert.ok(spaces.includes('permission denied'), `普通错误描述必须保留：${spaces}`);
});

/* ===================== R33-20：路径内部合法标点（R33-P2-3） =====================
 * 括号、方括号、逗号、分号都是合法文件名字符。旧 token 把它们一律当边界，
 * 结果只脱敏到第一个标点为止，项目名尾段、文件名照样进诊断响应。
 * 以下用例全部经真实 Store.readDiagnostics() 调用链，并同时锁定「路径之外的内容必须保留」。
 */

test('R33-20-A Windows 路径包含圆括号：整段脱敏', () => {
  const raw = "EACCES: permission denied, open 'D:\\Projects (old)\\ZongHen\\data.jsonl'";
  const message = probeReadErrorMessage(raw, 'r20a');
  assert.equal(message, 'EACCES: permission denied, open <path>', `圆括号路径必须整段脱敏：${message}`);
});

test('R33-20-B Windows 路径包含方括号：整段脱敏', () => {
  const message = probeReadErrorMessage('open D:\\Projects [backup]\\ZongHen\\data.jsonl', 'r20b');
  assert.equal(message, 'open <path>', `方括号路径必须整段脱敏：${message}`);
});

test('R33-20-C Windows 路径包含逗号：整段脱敏', () => {
  const message = probeReadErrorMessage('open D:\\Projects, old\\ZongHen\\data.jsonl', 'r20c');
  assert.equal(message, 'open <path>', `含逗号路径必须整段脱敏：${message}`);
});

test('R33-20-D Windows 路径包含分号：整段脱敏', () => {
  const message = probeReadErrorMessage('open D:\\Projects;old\\ZongHen\\data.jsonl', 'r20d');
  assert.equal(message, 'open <path>', `含分号路径必须整段脱敏：${message}`);
});

test('R33-20-E UNC 路径包含圆括号：整段脱敏', () => {
  const message = probeReadErrorMessage('open \\\\srv\\share (old)\\a.jsonl', 'r20e');
  assert.equal(message, 'open <path>', `UNC 圆括号路径必须整段脱敏：${message}`);
});

test('R33-20-F UNC 路径包含逗号和分号：整段脱敏', () => {
  const message = probeReadErrorMessage('open \\\\srv\\share, old;team\\a.jsonl', 'r20f');
  assert.equal(message, 'open <path>', `UNC 含逗号分号路径必须整段脱敏：${message}`);
});

test('R33-20-G POSIX 路径包含括号：整段脱敏', () => {
  const message = probeReadErrorMessage('open /tmp/proj (old)/data.jsonl', 'r20g');
  assert.equal(message, 'open <path>', `POSIX 圆括号路径必须整段脱敏：${message}`);
});

test('R33-20-H POSIX 路径包含方括号：整段脱敏', () => {
  const message = probeReadErrorMessage('open /tmp/proj [backup]/data.jsonl', 'r20h');
  assert.equal(message, 'open <path>', `POSIX 方括号路径必须整段脱敏：${message}`);
});

test('R33-20-I POSIX 路径包含逗号和分号：整段脱敏', () => {
  const message = probeReadErrorMessage('open /tmp/proj, old;x/data.jsonl', 'r20i');
  assert.equal(message, 'open <path>', `POSIX 含逗号分号路径必须整段脱敏：${message}`);
});

test('R33-20-J 路径后跟逗号及错误描述：路径脱敏，描述保留', () => {
  const message = probeReadErrorMessage('open D:\\a\\b.jsonl, permission denied', 'r20j');
  assert.equal(message, 'open <path>, permission denied', `逗号属于句子而不是路径：${message}`);
});

test('R33-20-K 路径后跟括号段：整段并入路径，括号内文字不得残留', () => {
  const message = probeReadErrorMessage('open D:\\a\\b.jsonl (EACCES)', 'r20k');
  assert.equal(message, 'open <path>', `有歧义的括号段必须并入路径：${message}`);
  assert.ok(!message.includes('EACCES'), `括号内文字不得残留：${message}`);
  assert.ok(!message.includes('b.jsonl'), `文件名不得残留：${message}`);
});

test('R33-20-L 同一消息存在多条标点路径：全部脱敏', () => {
  const message = probeReadErrorMessage('open D:\\a\\b.jsonl and D:\\c\\d (1).jsonl failed', 'r20l');
  assert.equal(message, 'open <path> and <path> failed', `多条标点路径必须逐条脱敏：${message}`);
});

/* ===================== R33-21：单级 POSIX 绝对路径（R33-P2-4） =====================
 * 旧规则要求「至少一级目录 + 末段」，`/root`、`/tmp`、`/etc`、`/private` 这类单级绝对路径
 * 完全匹配不到，原样进诊断响应。以下锁定单级、目录结尾、含空格末段与 URL 反例。
 */

test('R33-21-A 单级 POSIX 路径 /root：完整脱敏', () => {
  const message = probeReadErrorMessage('open /root', 'r21a');
  assert.equal(message, 'open <path>', `/root 必须完整脱敏：${message}`);
});

test('R33-21-B 单级 POSIX 路径 /tmp：完整脱敏', () => {
  const message = probeReadErrorMessage('open /tmp', 'r21b');
  assert.equal(message, 'open <path>', `/tmp 必须完整脱敏：${message}`);
});

test('R33-21-C 单级 POSIX 路径 /etc：完整脱敏', () => {
  const message = probeReadErrorMessage('open /etc', 'r21c');
  assert.equal(message, 'open <path>', `/etc 必须完整脱敏：${message}`);
});

test('R33-21-D 单级 POSIX 路径 /private：完整脱敏', () => {
  const message = probeReadErrorMessage('open /private', 'r21d');
  assert.equal(message, 'open <path>', `/private 必须完整脱敏：${message}`);
});

test('R33-21-E 目录形式 /root/：按目录整体脱敏', () => {
  const message = probeReadErrorMessage('open /root/', 'r21e');
  assert.equal(message, 'open <path>', `/root/ 必须按目录整体脱敏：${message}`);
});

test('R33-21-F /tmp 下含空格目录：完整脱敏', () => {
  const message = probeReadErrorMessage('open /tmp/project backup', 'r21f');
  assert.equal(message, 'open <path>', `含空格目录必须完整脱敏：${message}`);
});

test('R33-21-G /home 下含空格用户名：完整脱敏', () => {
  const message = probeReadErrorMessage('open /home/John Doe', 'r21g');
  assert.equal(message, 'open <path>', `含空格用户名必须完整脱敏：${message}`);
});

test('R33-21-H 单级路径后跟错误描述：描述保留', () => {
  const message = probeReadErrorMessage('open /root: permission denied', 'r21h');
  assert.equal(message, 'open <path>: permission denied', `单级路径后的描述必须保留：${message}`);
});

test('R33-21-I 单级路径与多级路径混合：全部脱敏', () => {
  const message = probeReadErrorMessage('open /root and /home/John Doe/ZongHen', 'r21i');
  assert.equal(message, 'open <path> and <path>', `单级与多级路径必须都脱敏：${message}`);

  const withTail = probeReadErrorMessage('read /root/a.jsonl then /home/John Doe/b.jsonl failed', 'r21i2');
  assert.equal(withTail, 'read <path> then <path> failed', `末段带扩展名时描述必须保留：${withTail}`);
});

test('R33-21-J URL 路径反例：不得误伤', () => {
  const cases = ['GET https://example.com/api/test', 'http://localhost:3000/health'];
  for (const raw of cases) {
    const dir = mkTmp(`r21j${cases.indexOf(raw)}`);
    try {
      const broken = withReadErrorContaining(raw, () => new Store(dir));
      const diag = broken.readDiagnostics();
      const message = String(diag.files.findings.errorMessage || '');
      // URL 里的 `s:/`、`p:/` 会被 assertNoAbsolutePath 的盘符规则误判成绝对路径，
      // 这里直接比对脱敏结果本身，不套用那个粗粒度辅助断言（helper 不改动，避免影响其它用例）。
      assert.equal(message, raw, `URL 不得被当成文件系统路径：${raw} → ${message}`);
      assert.ok(!JSON.stringify(diag).includes(dir), '诊断不得包含真实数据目录');
    } finally {
      rmTmp(dir);
    }
  }
});

test('R33-21-K 连续调用一致性：g 正则不得因 lastIndex 产生漂移', () => {
  const raw = 'open D:\\Projects (old)\\ZongHen\\data.jsonl, permission denied';
  const first = probeReadErrorMessage(raw, 'r21k1');
  const second = probeReadErrorMessage(raw, 'r21k2');
  const third = probeReadErrorMessage(raw, 'r21k3');
  assert.equal(first, 'open <path>, permission denied', `首次调用结果不符：${first}`);
  assert.equal(second, first, `第二次调用必须与第一次一致：${second}`);
  assert.equal(third, first, `第三次调用必须与第一次一致：${third}`);
});

test('R33-21-L 单级 POSIX 脱敏后诊断对象字段完整', () => {
  const dir = mkTmp('r21l');
  try {
    const broken = withReadErrorContaining('open /root/data.jsonl', () => new Store(dir));
    const diag = broken.readDiagnostics();
    assertNoAbsolutePath(diag, dir, 'R33-21-L');
    assert.equal(diag.dataDir, '<path>', 'dataDir 必须为占位符');
    assert.equal(typeof diag.storeState, 'string', 'storeState 字段必须保留');
    assert.ok(diag.files && typeof diag.files === 'object', 'files 字段必须保留');
    assert.equal(diag.files.findings.errorCode, 'EACCES', 'errorCode 必须保留');
    assert.equal(typeof diag.files.findings.errorMessage, 'string', 'errorMessage 必须保留');
    assert.ok(Object.prototype.hasOwnProperty.call(diag.files.findings, 'line'), 'line 字段必须保留');
    assert.ok(Object.prototype.hasOwnProperty.call(diag.files.findings, 'state'), 'files[].state 必须保留');
    assert.ok(!JSON.stringify(diag).includes('/root'), `单级 POSIX 路径不得泄露：${JSON.stringify(diag)}`);
  } finally {
    rmTmp(dir);
  }
});

test('R33-21-M 普通文本与词内斜杠反例：不得误伤', () => {
  const cases = [
    'C: drive is unavailable',
    'file format is invalid',
    'file: configuration.json',
    'application/json',
    'language/javascript',
    'permission denied',
  ];
  cases.forEach((raw, idx) => {
    const message = probeReadErrorMessage(raw, `r21m${idx}`);
    assert.equal(message, raw, `普通文本不得被脱敏：${raw} → ${message}`);
  });
});

/* ===================== R33-22：末段内部标点与句尾标点（R33-P2-3 第三次修复） =====================
 * 第二次修复只覆盖了「末段以扩展名收尾」的标点场景。无扩展名的末段（`report,secret`、
 * `report(foo)`、`report[backup]`）仍在第一个标点处截断，尾部 `,secret`、`)`、`]` 照样进诊断响应。
 * 下面锁定「标点成对或成串出现时属于路径，孤立句尾标点属于句子」的行为，全部经真实调用链。
 */

test('R33-22-A Windows 无扩展名末段含逗号：整段脱敏', () => {
  const message = probeReadErrorMessage('open D:\\data\\report,secret', 'r22a');
  assert.equal(message, 'open <path>', `末段逗号必须并入路径：${message}`);
});

test('R33-22-B Windows 无扩展名末段含分号：整段脱敏', () => {
  const message = probeReadErrorMessage('open D:\\data\\report;secret', 'r22b');
  assert.equal(message, 'open <path>', `末段分号必须并入路径：${message}`);
});

test('R33-22-C Windows 无扩展名末段含圆括号：整段脱敏', () => {
  const bare = probeReadErrorMessage('open D:\\data\\report(foo)', 'r22c1');
  assert.equal(bare, 'open <path>', `末段圆括号必须并入路径：${bare}`);

  const deep = probeReadErrorMessage('open D:\\Projects\\report(final)', 'r22c2');
  assert.equal(deep, 'open <path>', `多级目录下末段圆括号必须并入路径：${deep}`);
});

test('R33-22-D Windows 无扩展名末段含方括号：整段脱敏', () => {
  const bare = probeReadErrorMessage('open D:\\data\\report[foo]', 'r22d1');
  assert.equal(bare, 'open <path>', `末段方括号必须并入路径：${bare}`);

  const deep = probeReadErrorMessage('open D:\\Projects\\report[backup]', 'r22d2');
  assert.equal(deep, 'open <path>', `多级目录下末段方括号必须并入路径：${deep}`);
});

test('R33-22-E Windows 含空格目录与末段标点同时出现：整段脱敏', () => {
  const comma = probeReadErrorMessage('open D:\\My Projects (old)\\ZongHen\\data,secret', 'r22e1');
  assert.equal(comma, 'open <path>', `含空格目录与末段逗号必须整体脱敏：${comma}`);

  const semi = probeReadErrorMessage('open D:\\My Projects [backup]\\ZongHen\\data;secret', 'r22e2');
  assert.equal(semi, 'open <path>', `含空格目录与末段分号必须整体脱敏：${semi}`);
});

test('R33-22-F UNC 无扩展名末段标点：整段脱敏', () => {
  const cases = [
    'open \\\\server\\share\\report,secret',
    'open \\\\server\\share\\report;secret',
    'open \\\\server\\share\\report(final)',
    'open \\\\server\\share\\report[backup]',
  ];
  cases.forEach((raw, idx) => {
    const message = probeReadErrorMessage(raw, `r22f${idx}`);
    assert.equal(message, 'open <path>', `UNC 末段标点必须整体脱敏：${raw} -> ${message}`);
  });
});

test('R33-22-G UNC 含空格共享名与末段逗号：整段脱敏', () => {
  const message = probeReadErrorMessage('open \\\\192.168.1.10\\Project Data\\report,secret', 'r22g');
  assert.equal(message, 'open <path>', `含空格共享名与末段逗号必须整体脱敏：${message}`);
});

test('R33-22-H POSIX 无扩展名末段含逗号与分号：整段脱敏', () => {
  const comma = probeReadErrorMessage('open /home/user/report,secret', 'r22h1');
  assert.equal(comma, 'open <path>', `POSIX 末段逗号必须整体脱敏：${comma}`);

  const semi = probeReadErrorMessage('open /home/user/report;secret', 'r22h2');
  assert.equal(semi, 'open <path>', `POSIX 末段分号必须整体脱敏：${semi}`);
});

test('R33-22-I POSIX 无扩展名末段含括号与方括号：整段脱敏', () => {
  const paren = probeReadErrorMessage('open /home/user/report(final)', 'r22i1');
  assert.equal(paren, 'open <path>', `POSIX 末段圆括号必须整体脱敏：${paren}`);

  const bracket = probeReadErrorMessage('open /home/user/report[backup]', 'r22i2');
  assert.equal(bracket, 'open <path>', `POSIX 末段方括号必须整体脱敏：${bracket}`);
});

test('R33-22-J POSIX 含空格目录与末段标点同时出现：整段脱敏', () => {
  const paren = probeReadErrorMessage('open /tmp/My Project (old)/data.jsonl', 'r22j1');
  assert.equal(paren, 'open <path>', `含空格目录与括号段必须整体脱敏：${paren}`);

  const bracket = probeReadErrorMessage('open /tmp/My Project [backup]/data.jsonl', 'r22j2');
  assert.equal(bracket, 'open <path>', `含空格目录与方括号段必须整体脱敏：${bracket}`);
});

test('R33-22-K 有扩展名路径后的句尾逗号：标点与描述都保留', () => {
  const message = probeReadErrorMessage('D:\\data\\report.jsonl, permission denied', 'r22k');
  assert.equal(message, '<path>, permission denied', `句尾逗号属于句子：${message}`);
});

test('R33-22-L 有扩展名路径后的括号与方括号段：无法证明路径已结束，整段并入路径', () => {
  const paren = probeReadErrorMessage('D:\\Projects\\report.jsonl (permission denied)', 'r22l1');
  assert.equal(paren, '<path>', `括号段必须并入路径：${paren}`);
  assert.ok(!paren.includes('report.jsonl'), `文件名不得残留：${paren}`);
  assert.ok(!paren.includes('permission denied'), `括号内文字不得残留：${paren}`);

  const bracket = probeReadErrorMessage('D:\\Projects\\report.jsonl [permission denied]', 'r22l2');
  assert.equal(bracket, '<path>', `方括号段必须并入路径：${bracket}`);
  assert.ok(!bracket.includes('report.jsonl'), `文件名不得残留：${bracket}`);
  assert.ok(!bracket.includes('permission denied'), `方括号内文字不得残留：${bracket}`);
});

test('R33-22-M 多路径与连续标点：逐条脱敏且连接符保留', () => {
  const mixed = probeReadErrorMessage('open D:\\Project (old)\\data,secret and /home/John Doe/report[backup]', 'r22m1');
  assert.equal(mixed, 'open <path> and <path>', `混合平台多路径必须逐条脱敏：${mixed}`);

  const cont = probeReadErrorMessage('open D:\\data\\report,secret; /tmp/project (old)/report[backup]', 'r22m2');
  assert.equal(cont, 'open <path>; <path>', `连续标点分隔的多路径必须逐条脱敏：${cont}`);
});

test('R33-22-N 普通文本反例：标点不得被当成路径', () => {
  const cases = [
    'open report, secret',
    'error: report; retry',
    'see (permission denied)',
    'C: drive is unavailable',
  ];
  cases.forEach((raw, idx) => {
    const message = probeReadErrorMessage(raw, `r22n${idx}`);
    assert.equal(message, raw, `普通文本被误改写：${raw} -> ${message}`);
  });
});

/* ===================== R33-23：POSIX 连续空格路径（R33-P2-4 第三次修复） =====================
 * 第二次修复后 `/My Folder` 只脱敏到 `/My`，`/tmp/a b c` 只脱敏到 `/tmp/a`，
 * 空格之后的目录名与文件名继续出现在诊断响应里。以下锁定单级、多级、连续空格段的完整脱敏，
 * 以及 URL 反例、描述不吞并、连续调用一致性。
 */

test('R33-23-A 单级 POSIX 路径：完整脱敏', () => {
  const cases = ['open /root', 'open /tmp', 'open /etc', 'open /private'];
  cases.forEach((raw, idx) => {
    const message = probeReadErrorMessage(raw, `r23a${idx}`);
    assert.equal(message, 'open <path>', `单级 POSIX 路径必须完整脱敏：${raw} -> ${message}`);
  });
});

test('R33-23-B 单级 POSIX 文件名：完整脱敏', () => {
  const message = probeReadErrorMessage('open /config.json', 'r23b');
  assert.equal(message, 'open <path>', `单级文件路径必须完整脱敏：${message}`);
});

test('R33-23-C 单级 POSIX 路径含空格：完整脱敏', () => {
  const cases = ['open /My Folder', 'open /Program Data', 'open /report backup'];
  cases.forEach((raw, idx) => {
    const message = probeReadErrorMessage(raw, `r23c${idx}`);
    assert.equal(message, 'open <path>', `含空格单级路径必须完整脱敏：${raw} -> ${message}`);
  });
});

test('R33-23-D 单级 POSIX 路径含空格与文件名：完整脱敏', () => {
  const message = probeReadErrorMessage('open /settings final.json', 'r23d');
  assert.equal(message, 'open <path>', `含空格的文件名必须完整脱敏：${message}`);
});

test('R33-23-E 多级 POSIX 路径含连续空格目录：完整脱敏', () => {
  const message = probeReadErrorMessage('open /tmp/a b c', 'r23e');
  assert.equal(message, 'open <path>', `连续空格目录段必须完整脱敏：${message}`);
});

test('R33-23-F 多级 POSIX 路径含空格目录与文件名：完整脱敏', () => {
  const spaced = probeReadErrorMessage('open /tmp/a b c/data.jsonl', 'r23f1');
  assert.equal(spaced, 'open <path>', `空格目录下的文件必须完整脱敏：${spaced}`);

  const mixed = probeReadErrorMessage('open /tmp/project backup/data.jsonl', 'r23f2');
  assert.equal(mixed, 'open <path>', `空格目录名下的文件必须完整脱敏：${mixed}`);
});

test('R33-23-G 多级连续空格目录段：完整脱敏且描述保留', () => {
  const message = probeReadErrorMessage('open /tmp/a b c/d e f/report.jsonl', 'r23g1');
  assert.equal(message, 'open <path>', `连续多级空格目录必须完整脱敏：${message}`);

  const withTail = probeReadErrorMessage('open /tmp/a b c/d e f/report.jsonl; retry', 'r23g2');
  assert.equal(withTail, 'open <path>; retry', `路径后的分号描述必须保留：${withTail}`);
});

test('R33-23-H 用户名含空格的多级 POSIX 路径：完整脱敏', () => {
  const single = probeReadErrorMessage('open /home/John Doe', 'r23h1');
  assert.equal(single, 'open <path>', `/home 后含空格用户名必须完整脱敏：${single}`);

  const deep = probeReadErrorMessage('open /home/John Doe/ZongHen', 'r23h2');
  assert.equal(deep, 'open <path>', `含空格用户名的多级路径必须完整脱敏：${deep}`);
});

test('R33-23-I 括号目录与方括号文件名组合：完整脱敏', () => {
  const message = probeReadErrorMessage('open /home/John Doe/Project (old)/report[backup].jsonl', 'r23i');
  assert.equal(message, 'open <path>', `括号目录与方括号文件名必须整体脱敏：${message}`);
});

test('R33-23-J URL 与空格路径混合：URL 不得误伤', () => {
  const cases = [
    ['GET https://example.com/api/test', 'GET https://example.com/api/test'],
    ['GET https://example.com/a b', 'GET https://example.com/a b'],
    ['open /home/John Doe/ZongHen and https://example.com/api/test', 'open <path> and https://example.com/api/test'],
    ['open /tmp/a b c then https://example.com/x', 'open <path> then https://example.com/x'],
  ];
  cases.forEach(([raw, expect], idx) => {
    const dir = mkTmp(`r23j${idx}`);
    try {
      const broken = withReadErrorContaining(raw, () => new Store(dir));
      const diag = broken.readDiagnostics();
      const message = String(diag.files.findings.errorMessage || '');
      // URL 里的 `s:/`、`p:/` 会被 assertNoAbsolutePath 的盘符规则误判成绝对路径，
      // 这里直接比对脱敏结果本身，不套用那个粗粒度辅助断言（helper 不改动，避免影响其它用例）。
      assert.equal(message, expect, `URL 混合场景脱敏不符：${raw} -> ${message}`);
      assert.ok(!JSON.stringify(diag).includes(dir), '诊断不得包含真实数据目录');
    } finally {
      rmTmp(dir);
    }
  });
});

test('R33-23-K 连续调用一致性：g 正则不得因 lastIndex 产生漂移', () => {
  const raw = 'open /tmp/a b c/d e f/report.jsonl';
  const first = probeReadErrorMessage(raw, 'r23k1');
  const second = probeReadErrorMessage(raw, 'r23k2');
  const third = probeReadErrorMessage(raw, 'r23k3');
  assert.equal(first, 'open <path>', `首次调用结果不符：${first}`);
  assert.equal(second, first, `第二次调用必须与第一次一致：${second}`);
  assert.equal(third, first, `第三次调用必须与第一次一致：${third}`);
});

test('R33-23-L 中文与 Unicode 空格路径：路径脱敏而中文描述保留', () => {
  const message = probeReadErrorMessage('读取失败：/home/用户 名/数据/store.jsonl 不可用', 'r23l');
  assert.ok(!message.includes('用户 名'), `中文路径不得泄露：${message}`);
  assert.ok(!message.includes('store.jsonl'), `中文路径文件名不得泄露：${message}`);
  assert.ok(message.includes('读取失败'), `中文前置描述必须保留：${message}`);
  assert.ok(message.includes('不可用'), `中文后续描述必须保留：${message}`);
});

test('R33-23-M 空格路径后的错误描述不吞并，诊断字段保持完整', () => {
  // 第二十二轮（R33-21-01）：`permission denied` 与合法目录名同形，词表不再是边界证据，
  // 整段并入 `<path>`；宁可吞掉描述，也不允许空格目录名留在诊断里。
  const desc = probeReadErrorMessage('open /tmp/My Project permission denied', 'r23m1');
  assert.equal(desc, 'open <path>', `描述词同形目录名必须整段脱敏：${desc}`);
  assert.ok(!desc.includes('permission'), `描述词不得残留：${desc}`);
  assert.ok(!desc.includes('My Project'), `空格目录名不得残留：${desc}`);

  const single = probeReadErrorMessage('open /My Folder: permission denied', 'r23m2');
  assert.equal(single, 'open <path>: permission denied', `单级空格路径后的描述必须保留：${single}`);

  const multi = probeReadErrorMessage('open /home/John Doe/ZongHen: not found', 'r23m3');
  assert.equal(multi, 'open <path>: not found', `多级空格路径后的描述必须保留：${multi}`);

  const dir = mkTmp('r23m4');
  try {
    const broken = withReadErrorContaining('open /home/John Doe/ZongHen: not found', () => new Store(dir));
    const diag = broken.readDiagnostics();
    assert.equal(diag.dataDir, '<path>', 'dataDir 必须为占位符');
    assert.equal(typeof diag.storeState, 'string', 'storeState 字段必须保留');
    assert.ok(diag.files && typeof diag.files === 'object', 'files 字段必须保留');
    assert.ok(Array.isArray(diag.errors), 'errors 字段必须保留为数组');
    assert.equal(diag.files.findings.errorCode, 'EACCES', 'errorCode 必须保留');
    assert.equal(diag.files.findings.errorMessage, 'open <path>: not found', 'errorMessage 必须已脱敏');
    assert.ok(Object.prototype.hasOwnProperty.call(diag.files.findings, 'line'), 'line 字段必须保留');
    assert.ok(Object.prototype.hasOwnProperty.call(diag.files.findings, 'state'), 'files[].state 必须保留');
    assert.ok(!JSON.stringify(diag).includes(dir), '诊断不得包含真实数据目录');
    assert.ok(!JSON.stringify(diag).includes('ZongHen'), '诊断不得包含路径尾段');
  } finally {
    rmTmp(dir);
  }
});


/* ===================== R33-24：Windows 小写空格路径脱敏（第二十轮第一阶段） =====================
 * 上一轮末段规则用「空格段首字符不是小写字母」区分路径与自然语言。这个前提不成立：
 * Windows 文件系统允许目录名以任意大小写开头，`D:\Users\alice\my folder` 因此只脱敏到 `my`，
 * `folder` 直接进诊断响应（实际输出 `<path> folder`）。
 *
 * 以下用例把边界判据从「大小写」换成「描述词黑名单 + 结构判据」后的行为固定下来，
 * 全部经真实 Store.readDiagnostics() 调用链。无引号、无扩展名的 Windows 路径与自然语言之间
 * 存在固有歧义，取舍见第二十轮第一阶段报告「已知限制」一节。
 */

test('R33-24-A Windows 小写空格目录：整条路径脱敏', () => {
  const message = probeReadErrorMessage('D:\\Users\\alice\\my folder', 'r24a');
  assert.equal(message, '<path>', `小写空格目录必须整段脱敏：${message}`);
});

test('R33-24-B Windows 含空格项目目录：整条路径脱敏', () => {
  const message = probeReadErrorMessage('D:\\My Projects\\ZongHen', 'r24b');
  assert.equal(message, '<path>', `含空格项目目录必须整段脱敏：${message}`);
});

test('R33-24-C 小写空格路径后接 permission denied：描述保留', () => {
  // 第二十二轮（R33-21-01）：`D:\data\my permission denied` 是同一种结构，那里的
  // `permission denied` 是目录名。词表判不出差别，只能整段脱敏 —— 断言随之收紧。
  const message = probeReadErrorMessage('D:\\data\\my folder permission denied', 'r24c');
  assert.equal(message, '<path>', `描述词不得作为路径边界：${message}`);
  assert.ok(!message.includes('permission'), `描述词不得残留：${message}`);
  assert.ok(!message.includes('my folder'), `空格目录名不得残留：${message}`);
});

test('R33-24-D 小写空格路径后接 access failed：描述保留', () => {
  // 第二十二轮（R33-21-01）：同 C，`access failed` 可能是目录名，整段脱敏。
  const message = probeReadErrorMessage('D:\\data\\my folder access failed', 'r24d');
  assert.equal(message, '<path>', `access 不得作为路径边界：${message}`);
  assert.ok(!message.includes('access'), `描述词不得残留：${message}`);
  assert.ok(!message.includes('my folder'), `空格目录名不得残留：${message}`);
});

test('R33-24-E 小写空格路径后接 error：整段安全降级', () => {
  // R33-25 收敛：`D:\data\my folder error` 与 `D:\data\my error` 在结构上完全同形 ——
  // 都是「无扩展名空格路径 + 单个描述词」，靠词表断开就等于承认 `error` 一定是描述，
  // 而 `D:\data\my error` 里它恰恰是目录名（第二十一轮 A 组的泄露事故）。
  // 单描述词一律不裁，宁可让描述被吞，也不允许路径残段留在诊断响应里。
  const message = probeReadErrorMessage('D:\\data\\my folder error', 'r24e');
  assert.equal(message, '<path>', `单描述词不得作为截断依据：${message}`);
});

test('R33-24-F 空格目录下多级文件路径：整条路径脱敏', () => {
  const message = probeReadErrorMessage('D:\\data\\my folder\\src\\index.js', 'r24f');
  assert.equal(message, '<path>', `空格目录下的文件路径必须整段脱敏：${message}`);
});

test('R33-24-G 空格目录下文件路径后接标点与描述：标点和描述保留', () => {
  const message = probeReadErrorMessage('D:\\data\\my folder\\src\\index.js, permission denied', 'r24g');
  assert.equal(message, '<path>, permission denied', `标点与描述必须保留：${message}`);
});

test('R33-24-H UNC 共享名与目录含空格：整条路径脱敏', () => {
  const message = probeReadErrorMessage('\\\\server\\my share\\my folder\\file.jsonl', 'r24h');
  assert.equal(message, '<path>', `UNC 含空格路径必须整段脱敏：${message}`);
});

test('R33-24-I POSIX 空格目录多级路径：整条路径脱敏', () => {
  const message = probeReadErrorMessage('/home/my folder/project', 'r24i');
  assert.equal(message, '<path>', `POSIX 空格目录必须整段脱敏：${message}`);
});

test('R33-24-J POSIX 小写空格路径后接 permission denied：描述保留', () => {
  // 第二十二轮（R33-21-01）：POSIX 侧同理，`/tmp/permission denied` 是合法目录，整段脱敏。
  const message = probeReadErrorMessage('/tmp/my folder permission denied', 'r24j');
  assert.equal(message, '<path>', `POSIX 描述词不得作为边界：${message}`);
  assert.ok(!message.includes('permission'), `描述词不得残留：${message}`);
  assert.ok(!message.includes('my folder'), `空格目录名不得残留：${message}`);
});

test('R33-24-K 两条 POSIX 空格路径：分别脱敏', () => {
  const message = probeReadErrorMessage('/tmp/my folder and /home/another folder', 'r24k');
  assert.equal(message, '<path> and <path>', `两条路径必须分别脱敏：${message}`);
});

test('R33-24-L POSIX 连续空格段目录下的文件：整条路径脱敏', () => {
  const message = probeReadErrorMessage('/tmp/a b c/data.jsonl', 'r24l');
  assert.equal(message, '<path>', `连续空格目录下的文件必须整段脱敏：${message}`);
});

test('R33-24-M 无路径的普通英文句子：不得误判', () => {
  const message = probeReadErrorMessage('The folder permission was denied', 'r24m');
  assert.equal(message, 'The folder permission was denied', `普通句子不得被脱敏：${message}`);
  assert.ok(!message.includes('<path>'), `普通句子不得出现占位符：${message}`);
});

test('R33-24-N 含 folder 的普通英文句子：不得误判', () => {
  const message = probeReadErrorMessage('The file is in my folder', 'r24n');
  assert.equal(message, 'The file is in my folder', `普通句子不得被脱敏：${message}`);
  assert.ok(!message.includes('<path>'), `普通句子不得出现占位符：${message}`);
});

test('R33-24-O file:// 形式含空格路径：整条路径脱敏', () => {
  const message = probeReadErrorMessage('file:///D:/My Projects/file.jsonl', 'r24o');
  assert.equal(message, '<path>', `file:// 含空格路径必须整段脱敏：${message}`);
});

test('R33-24-P 多条 Windows 空格路径与描述混合：每条独立脱敏', () => {
  const message = probeReadErrorMessage('open D:\\Alpha Beta\\src\\a.js and D:\\Gamma Delta\\b.js failed', 'r24p');
  assert.equal(message, 'open <path> and <path> failed', `每条路径必须独立脱敏：${message}`);
  assert.ok(!message.includes('Alpha'), `不得泄露第一段路径：${message}`);
  assert.ok(!message.includes('Gamma'), `不得泄露第二段路径：${message}`);
});

test('R33-24-Q 含括号与句尾标点的 Windows 路径：路径完整脱敏', () => {
  const message = probeReadErrorMessage('open D:\\Alpha Beta\\report(final), retry', 'r24q');
  assert.equal(message, 'open <path>, retry', `成对括号必须并入路径、句尾逗号保留：${message}`);

  const semi = probeReadErrorMessage('open D:\\Alpha Beta\\report(final); retry', 'r24q2');
  assert.equal(semi, 'open <path>; retry', `分号必须保留在路径之外：${semi}`);
});

/* ===================== R33-24 加固：描述词扩充后的反例保护 =====================
 * 描述词表扩充到 access / is / are / was / were 等词之后，最容易出现的退化是
 * 「把描述词当路径」或「把合法目录名当描述词」。下面锁定两侧边界。
 *
 * 第二十二轮（R33-21-01）起描述词表整体删除：两条边界里「词表保留描述」这一侧不再成立，
 * 统一改为整段脱敏。测试名称保留不动，只把断言收紧到更强的一侧。
 */

test('R33-24 加固：扩充的描述词仍原样保留', () => {
  const missing = probeReadErrorMessage('open D:\\data\\report is missing', 'r24x1');
  assert.equal(missing, 'open <path>', `is 不得作为路径边界：${missing}`);
  assert.ok(!missing.includes('is missing'), `描述词不得残留：${missing}`);

  const notFound = probeReadErrorMessage('open D:\\data\\report was not found', 'r24x2');
  assert.equal(notFound, 'open <path>', `was 不得作为路径边界：${notFound}`);
  assert.ok(!notFound.includes('was not found'), `描述词不得残留：${notFound}`);
});

test('R33-24 加固：常见目录名不被描述词表误伤', () => {
  const data = probeReadErrorMessage('open D:\\My App\\data', 'r24x3');
  assert.equal(data, 'open <path>', `data 必须并入路径：${data}`);

  const backup = probeReadErrorMessage('open /tmp/My App backup', 'r24x4');
  assert.equal(backup, 'open <path>', `backup 必须并入路径：${backup}`);
});

test('R33-24 加固：连续调用结果稳定', () => {
  const raw = 'D:\\data\\my folder access failed';
  const first = probeReadErrorMessage(raw, 'r24x5');
  const second = probeReadErrorMessage(raw, 'r24x6');
  assert.equal(first, second, `同一输入连续两次结果必须一致：${first} vs ${second}`);
  assert.equal(first, '<path>', `稳定结果必须是整段脱敏形态：${first}`);
});

/* ===================== R33-25：绝对路径残留的结构化收敛（第二十一轮定向修复） =====================
 * 第二十轮靠「描述词黑名单 + 固定 3 段上限」收边界，两类残留同时存在：
 * ① 合法目录名撞上描述词 —— `D:\data\my error` 输出 `<path> error`，`error` 是目录名不是描述；
 * ② 空格段超过 3 段 —— `D:\data\my folder extra words here` 输出 `<path> here`。
 * 本轮改为「结构扫描定上界 + 尾部描述裁剪」：词表不再是边界判据，段数没有上限。
 * 以下用例全部经 Store.readDiagnostics() → 错误消息处理 → sanitizeErrorMessage() 真实调用链。
 */

/** 只取脱敏后的 errorMessage；反例需要保留 URL / 普通文本，因此不做绝对路径整体断言 */
function probeSanitizedMessage(rawMessage, tag) {
  const dir = mkTmp(tag);
  try {
    const broken = withReadErrorContaining(rawMessage, () => new Store(dir));
    const diag = broken.readDiagnostics();
    return String(diag.files.findings.errorMessage || '');
  } finally {
    rmTmp(dir);
  }
}

/**
 * [编号, 原始消息, 期望结果, 不得残留的片段]
 * 期望值写精确串：安全用例要求路径整段消失，可读性用例要求描述原样保留，反例要求一字不改。
 */
const R33_25_EXPECTATIONS = [
  // ---- Windows：描述词同名目录 + 超长空格段 ----
  ['R33-25-A', 'D:\\data\\my error', '<path>', ['my error', 'data']],
  ['R33-25-B', 'D:\\data\\my file', '<path>', ['my file', 'data']],
  ['R33-25-C', 'D:\\data\\my directory', '<path>', ['my directory', 'data']],
  ['R33-25-D', 'D:\\data\\my and folder', '<path>', ['my and folder', 'data']],
  ['R33-25-E', 'D:\\data\\error report', '<path>', ['error report', 'data']],
  ['R33-25-F', 'D:\\data\\file system', '<path>', ['file system', 'data']],
  ['R33-25-G', 'D:\\data\\directory backup', '<path>', ['directory backup', 'data']],
  ['R33-25-H', 'D:\\data\\my folder extra words here', '<path>', ['extra words here', 'my folder']],
  ['R33-25-I', 'D:\\data\\my big long folder', '<path>', ['big long folder', 'my big']],
  ['R33-25-J', 'D:\\Users\\Administrator\\Desktop\\My Projects\\ZongHen', '<path>',
    ['My Projects', 'ZongHen', 'Administrator']],
  ['R33-25-K', 'D:\\data\\My Folder\\src\\index.js', '<path>', ['My Folder', 'index.js']],
  // 第二十二轮（R33-21-01）：`permission denied` / `access failed` 等与合法目录名同形，
  // 词表裁剪已删除，整段并入 `<path>`；forbidden 同步补上描述词本身。
  ['R33-25-L', 'D:\\data\\my folder permission denied', '<path>', ['my folder', 'data', 'permission denied']],
  ['R33-25-M', 'D:\\data\\my folder access failed', '<path>', ['my folder', 'data', 'access failed']],
  ['R33-25-N', 'D:\\data\\my folder was not found', '<path>', ['my folder', 'data', 'was not found']],
  ['R33-25-O', 'D:\\data\\my folder is missing', '<path>', ['my folder', 'data', 'is missing']],
  // ---- UNC ----
  ['R33-25-P', '\\\\server\\my share\\my error\\file.jsonl', '<path>',
    ['my share', 'file.jsonl', 'server']],
  ['R33-25-Q', '\\\\server\\permission denied\\my folder\\app.js', '<path>',
    ['permission denied', 'my folder', 'app.js']],
  ['R33-25-R', '\\\\nas01\\backup and archive\\project data\\report.json', '<path>',
    ['backup and archive', 'project data', 'report.json']],
  ['R33-25-S', '\\\\server\\My Projects\\ZongHen', '<path>', ['My Projects', 'ZongHen']],
  // ---- POSIX ----
  ['R33-25-T', '/tmp/my error', '<path>', ['my error']],
  ['R33-25-U', '/home/my file/project', '<path>', ['my file', 'project']],
  ['R33-25-V', '/var/data/directory backup', '<path>', ['directory backup']],
  ['R33-25-W', '/tmp/my folder extra words here', '<path>', ['extra words here', 'my folder']],
  ['R33-25-X', '/home/user/My Projects/ZongHen', '<path>', ['My Projects', 'ZongHen']],
  ['R33-25-Y', '/tmp/a b c d e f/report.json', '<path>', ['a b c d e f', 'report.json']],
  // ---- 路径内部合法标点 ----
  ['R33-25-Z1', 'D:\\data\\report(final)', '<path>', ['report', 'final']],
  ['R33-25-Z2', 'D:\\data\\report[final]', '<path>', ['report', 'final']],
  ['R33-25-Z3', 'D:\\data\\report,secret', '<path>', ['report', 'secret']],
  ['R33-25-Z4', 'D:\\data\\report;secret', '<path>', ['report', 'secret']],
  ['R33-25-Z5', 'D:\\data\\report:secret', '<path>', ['report', 'secret']],
  ['R33-25-Z6', '/tmp/report(final)', '<path>', ['report', 'final']],
  ['R33-25-Z7', '/tmp/report[final]', '<path>', ['report', 'final']],
  // ---- 多路径：连接词保留，每条路径分别脱敏 ----
  ['R33-25-Z8', 'open D:\\Alpha Beta\\src\\a.js and D:\\Gamma Delta\\b.js failed',
    'open <path> and <path> failed', ['Alpha Beta', 'Gamma Delta', 'a.js', 'b.js']],
  ['R33-25-Z9', 'Failed to read /tmp/my folder and /home/another error',
    'Failed to read <path> and <path>', ['my folder', 'another error']],
  ['R33-25-Z10', 'D:\\data\\my error; /tmp/my file; \\\\server\\my share\\report.json',
    '<path>; <path>; <path>', ['my error', 'my file', 'my share', 'report.json']],
  // ---- 普通文本 / URL / MIME 反例：不得误伤 ----
  ['R33-25-X1', 'The folder permission was denied', 'The folder permission was denied', ['<path>']],
  ['R33-25-X2', 'The file is in my folder', 'The file is in my folder', ['<path>']],
  ['R33-25-X3', 'file format is invalid', 'file format is invalid', ['<path>']],
  ['R33-25-X4', 'application/json', 'application/json', ['<path>']],
  ['R33-25-X5', 'https://example.com/a/b', 'https://example.com/a/b', ['<path>']],
  ['R33-25-X6', 'http://localhost:43117/health', 'http://localhost:43117/health', ['<path>']],
  ['R33-25-X7', 'D: drive information is unavailable', 'D: drive information is unavailable', ['<path>']],
  ['R33-25-X8', 'The directory is missing', 'The directory is missing', ['<path>']],
  ['R33-25-X9', 'The error was not found', 'The error was not found', ['<path>']],
];

test('R33-25 路径残留收敛：Windows / UNC / POSIX / 标点 / 多路径 / 反例', () => {
  let index = 0;
  for (const [id, raw, expected, forbidden] of R33_25_EXPECTATIONS) {
    index += 1;
    const message = probeSanitizedMessage(raw, `r25p${index}`);
    assert.equal(message, expected, `${id} 脱敏结果不符：${raw} → ${message}`);
    for (const piece of forbidden) {
      assert.ok(!message.includes(piece), `${id} 不得残留「${piece}」：${message}`);
    }
  }
});

/* ===================== R33-SEC：独立安全测试集 =====================
 * 判定标准不是「出现了 <path>」，而是「原始路径片段彻底消失」。
 * 每一条都直接检查最终诊断对象（含所有字段）里没有任何一段原文。
 */

/** 断言整份诊断对象里不含这些片段 */
function assertNoFragments(diag, fragments, label) {
  const text = JSON.stringify(diag);
  for (const fragment of fragments) {
    assert.ok(!text.includes(fragment), `${label}：诊断不得包含片段「${fragment}」`);
  }
}

/** 让 Store 读取失败并返回整份诊断对象，供安全断言使用 */
function probeDiagnosticsWithMessage(rawMessage, tag) {
  const dir = mkTmp(tag);
  try {
    const broken = withReadErrorContaining(rawMessage, () => new Store(dir));
    return { diag: broken.readDiagnostics(), dir };
  } finally {
    rmTmp(dir);
  }
}

test('R33-SEC-01 描述词同名目录：整条路径从诊断对象中消失', () => {
  for (const [tag, raw, fragments] of [
    ['sec01a', 'D:\\data\\my error', ['my error', 'D:\\data\\my']],
    ['sec01b', 'D:\\data\\my file', ['my file', 'D:\\data\\my']],
    ['sec01c', 'D:\\data\\my and folder', ['my and folder']],
    ['sec01d', '/tmp/my error', ['my error']],
  ]) {
    const { diag } = probeDiagnosticsWithMessage(raw, tag);
    assertNoFragments(diag, fragments, tag);
    assert.equal(diag.files.findings.errorMessage, '<path>', `${tag}：必须整体降级为占位符`);
  }
});

test('R33-SEC-02 超长空格段：不存在段数上限，尾段不得漏出', () => {
  const { diag } = probeDiagnosticsWithMessage('D:\\data\\my folder extra words here', 'sec02a');
  assertNoFragments(diag, ['extra words here', 'my folder', 'D:\\data'], 'sec02a');
  assert.equal(diag.files.findings.errorMessage, '<path>', 'sec02a：必须整体降级为占位符');

  const long = probeDiagnosticsWithMessage('D:\\a\\b c\\d e f\\g h i j\\k l m n o\\p q r s t\\u.jsonl', 'sec02b');
  assertNoFragments(long.diag, ['k l m n o', 'p q r s t', 'u.jsonl'], 'sec02b');
});

test('R33-SEC-03 UNC 共享名与目录段全部消失', () => {
  const { diag } = probeDiagnosticsWithMessage('\\\\server\\my share\\my error\\file.jsonl', 'sec03a');
  assertNoFragments(diag, ['server', 'my share', 'my error', 'file.jsonl'], 'sec03a');
  assert.equal(diag.files.findings.errorMessage, '<path>', 'sec03a：必须整体降级为占位符');
});

test('R33-SEC-04 多路径混合：每一条都被脱敏，连接词保留', () => {
  const { diag } = probeDiagnosticsWithMessage(
    'D:\\data\\my error; /tmp/my file; \\\\server\\my share\\report.json',
    'sec04',
  );
  assertNoFragments(diag, ['my error', 'my file', 'my share', 'report.json'], 'sec04');
  assert.equal(diag.files.findings.errorMessage, '<path>; <path>; <path>', 'sec04：三条路径都必须脱敏');
});

test('R33-SEC-05 深层路径：任意一层都不得残留', () => {
  const depth = 24;
  const segments = Array.from({ length: depth }, (_, i) => `seg${i}`);
  const raw = `D:\\${segments.join('\\')}\\tail file.jsonl`;
  const { diag } = probeDiagnosticsWithMessage(raw, 'sec05');
  assertNoFragments(diag, ['seg23', 'seg12', 'tail file.jsonl'], 'sec05');
  assert.equal(diag.files.findings.errorMessage, '<path>', 'sec05：深层路径必须整体降级为占位符');
});

test('R33-SEC-06 边界无法判定时安全降级：宁吞描述不漏路径', () => {
  // 末尾是单个描述词、无引号无扩展名，结构上无法证明它是句子的一部分 —— 一并脱敏
  const single = probeReadErrorMessage('D:\\data\\my folder error', 'sec06a');
  assert.equal(single, '<path>', `sec06a：边界不明时必须整段降级：${single}`);

  // 第二十二轮（R33-21-01）：连续描述词同样是合法目录名的形态，一律整段降级
  const double = probeReadErrorMessage('D:\\data\\my folder permission denied', 'sec06b');
  assert.equal(double, '<path>', `sec06b：连续描述词也必须整段降级：${double}`);
  assert.ok(!double.includes('permission denied'), `sec06b：描述词不得残留：${double}`);
});

test('R33-SEC-07 描述原文不得出现在诊断其他字段里', () => {
  const { diag } = probeDiagnosticsWithMessage('D:\\data\\my error', 'sec07');
  const serialized = JSON.stringify(diag);
  assert.ok(!serialized.includes('D:\\\\data\\\\my'), `sec07：序列化后不得出现原路径：${serialized.slice(0, 200)}`);
  assert.equal(diag.dataDir, '<path>', 'sec07：dataDir 必须保持占位符');
  assert.equal(diag.files.findings.errorCode, 'EACCES', 'sec07：错误码必须保留');
});

/* ===================== R33-25 性能与稳定性 ===================== */

test('R33-25-PERF 超长输入：耗时有界且尾段不泄漏', () => {
  const segments = Array.from({ length: 200 }, (_, i) => `segment${i}`);
  const raw = `D:\\${segments.join('\\')}\\deep file.jsonl`;
  const startedAt = Date.now();
  const message = probeSanitizedMessage(raw, 'r25perf1');
  const cost = Date.now() - startedAt;
  assert.ok(cost < 3000, `超长路径处理耗时必须可控：${cost}ms`);
  assert.equal(message, '<path>', '超长路径必须整体降级为占位符');
  assert.ok(!message.includes('segment199'), `尾段不得残留：${message.slice(0, 100)}`);
});

test('R33-25-PERF 多路径并列：逐条脱敏且连接词保留', () => {
  const raw = 'open D:\\p1\\a.js and D:\\p2\\b.js and /tmp/p3/c.js and \\\\srv\\share\\d.js';
  const message = probeSanitizedMessage(raw, 'r25perf2');
  assert.equal(message, 'open <path> and <path> and <path> and <path>', `逐条脱敏不符：${message}`);
});

test('R33-25-STABLE 连续调用无状态残留', () => {
  const raw = 'D:\\data\\my error';
  const first = probeSanitizedMessage(raw, 'r25st1');
  const second = probeSanitizedMessage(raw, 'r25st2');
  assert.equal(first, second, `同一输入连续两次结果必须一致：${first} vs ${second}`);
  assert.equal(first, '<path>', `结果必须是脱敏形态：${first}`);
});

/* ===================== R33-22：描述词与合法目录名冲突（第二十二轮定向修复 R33-21-01） =====================
 * 第二十一轮用「连续两个以上描述词」判定路径尾部描述，但合法目录名可以是同样的词：
 * `D:\data\my permission denied` 里 `permission denied` 就是目录名本身，被裁掉就等于泄露路径。
 * 第二十二轮删除词表裁剪，尾部边界只由结构事实决定（扩展名、句末标点、连接词后新路径）：
 * 判不出来就整段并入 `<path>`——宁可吞描述，不允许留下路径片段。
 *
 * 命名说明：历史测试已占用 R33-22-A~N 与 R33-23-A~M，本轮新增用例统一用 R + 两位序号，避免撞号。
 */

/** [编号, 原始消息, 不得残留片段]：全部要求整段脱敏为 `<path>` */
const R33_22_PATH_EXPECTATIONS = [
  ['R33-22-R01', 'D:\\data\\my permission denied', ['permission denied', 'my ', 'data']],
  ['R33-22-R02', 'D:\\data\\permission denied', ['permission denied', 'data']],
  ['R33-22-R03', 'D:\\data\\my error', ['my error', 'data']],
  ['R33-22-R04', 'D:\\data\\my file', ['my file', 'data']],
  ['R33-22-R05', 'D:\\data\\my access denied', ['access denied', 'my ', 'data']],
  ['R33-22-R06', 'D:\\data\\my directory', ['my directory', 'data']],
  ['R33-22-R07', 'D:\\data\\my and folder', ['my and folder', 'data']],
  ['R33-22-R08', '/tmp/my permission denied', ['permission denied', 'my ', 'tmp']],
  ['R33-22-R09', '/tmp/permission denied', ['permission denied', 'tmp']],
  ['R33-22-R10', '/root/my error', ['my error', 'root']],
  ['R33-22-R11', '\\\\server\\share\\permission denied', ['permission denied', 'share', 'server']],
  ['R33-22-R12', '\\\\server\\share\\my error', ['my error', 'share', 'server']],
];

test('R33-22-R01~R12 描述词同名目录名：整段脱敏且路径片段不得残留', () => {
  let index = 0;
  for (const [id, raw, forbidden] of R33_22_PATH_EXPECTATIONS) {
    index += 1;
    const message = probeSanitizedMessage(raw, `r22p${index}`);
    assert.equal(message, '<path>', `${id} 必须整段脱敏：${raw} → ${message}`);
    for (const piece of forbidden) {
      assert.ok(!message.includes(piece), `${id} 不得残留「${piece}」：${message}`);
    }
  }
});

test('R33-22-R13 错误码与有明确边界的描述必须保留，路径整段消失', () => {
  const raw = "EACCES: permission denied, open 'D:\\data\\my permission denied'";
  const { diag } = probeDiagnosticsWithMessage(raw, 'r22p13');
  const message = String(diag.files.findings.errorMessage || '');
  assert.equal(message, 'EACCES: permission denied, open <path>',
    `错误码与逗号后的描述必须保留、路径必须消失：${message}`);
  assert.ok(!message.includes('my permission denied'), `路径片段不得残留：${message}`);
  assertNoFragments(diag, ['my permission denied'], 'R33-22-R13');
  assert.equal(diag.files.findings.errorCode, 'EACCES', 'errorCode 字段必须保留');
});

/* ===================== R33-23：空格后的括号与方括号路径段（第二十二轮定向修复 R33-21-02） =====================
 * 旧实现把「空格后的括号」当成描述前兆：`D:\data\report (final)` 只吞到 `report`，
 * `(final)` 原样留在诊断里。括号、方括号与空格本身就是合法文件名的一部分，
 * 因此默认并入路径；只有末段已带扩展名、括号闭合、闭合后立即是边界时才算描述（`a.jsonl (EACCES)`）。
 * 未闭合括号一律按路径内容处理：宁多吞，不漏路径。
 */

/** [编号, 原始消息, 期望结果, 不得残留片段] */
const R33_23_EXPECTATIONS = [
  ['R33-23-R01', 'D:\\data\\report (final)', '<path>', ['report', 'final', 'data']],
  ['R33-23-R02', 'D:\\data\\report [backup]', '<path>', ['report', 'backup', 'data']],
  ['R33-23-R03', 'D:\\data\\release (old version)', '<path>', ['release', 'old version', 'data']],
  ['R33-23-R04', 'D:\\data\\backup [2026 archive]', '<path>', ['backup', 'archive', 'data']],
  ['R33-23-R05', 'D:\\data\\report (final)\\data.jsonl', '<path>', ['report', 'final', 'data.jsonl']],
  ['R33-23-R06', 'D:\\data\\report [backup]\\data.jsonl', '<path>', ['report', 'backup', 'data.jsonl']],
  ['R33-23-R07', '/tmp/report (final)', '<path>', ['report', 'final', 'tmp']],
  ['R33-23-R08', '/tmp/project [private data]', '<path>', ['project', 'private data', 'tmp']],
  ['R33-23-R09', '\\\\server\\share\\report (backup)', '<path>', ['report', 'backup', 'share']],
  ['R33-23-R10', '\\\\server\\share\\project [archive]', '<path>', ['project', 'archive', 'share']],
  ['R33-23-R11', '(D:\\data\\report (final)) is locked', '(<path>) is locked', ['report', 'final', 'data']],
  ['R33-23-R12', 'D:\\data\\report (final) access denied', '<path>', ['report', 'final', 'access denied', 'data']],
  ['R33-23-R13', 'D:\\data\\report [backup]; retry later', '<path>; retry later', ['report', 'backup', 'data']],
  ['R33-23-R14', 'D:\\data\\report (final) and D:\\backup [old]', '<path> and <path>',
    ['report', 'final', 'backup', '[old]', 'data']],
  ['R33-23-R15', 'D:\\data\\report (unfinished', '<path>', ['report', 'unfinished', 'data']],
];

test('R33-23-R01~R15 空格后的括号/方括号路径段：完整脱敏且不吞后续独立路径', () => {
  let index = 0;
  for (const [id, raw, expected, forbidden] of R33_23_EXPECTATIONS) {
    index += 1;
    const message = probeSanitizedMessage(raw, `r23p${index}`);
    assert.equal(message, expected, `${id} 脱敏结果不符：${raw} → ${message}`);
    for (const piece of forbidden) {
      assert.ok(!message.includes(piece), `${id} 不得残留「${piece}」：${message}`);
    }
  }
});

test('R33-23-R16 带扩展名路径后的括号段并入路径（扩展名不足以证明路径结束）', () => {
  const message = probeSanitizedMessage('open D:\\data\\report.jsonl (EACCES)', 'r23p16');
  assert.equal(message, 'open <path>', `括号段必须并入路径：${message}`);
  assert.ok(!message.includes('report.jsonl'), `文件名不得残留：${message}`);
  assert.ok(!message.includes('EACCES'), `括号内文字不得残留：${message}`);
});

/* ===================== R33-22-SEC：普通文本 / URL / MIME 反例 =====================
 * 安全加固最常见的副作用是「宁可多吞」演变成「乱吞」：普通英文句子被整段替换、
 * URL 与 MIME 被当成路径。这里锁死反例方向，要求一字不改。
 */

const R33_22_PLAIN_TEXT_CASES = [
  ['R33-22-T01', 'permission denied'],
  ['R33-22-T02', 'access failed'],
  ['R33-22-T03', 'error occurred'],
  ['R33-22-T04', 'file not found'],
  ['R33-22-T05', 'the final report is ready'],
  ['R33-22-T06', 'please retry later'],
];

test('R33-22-T 普通描述文本：不得被无条件替换为 <path>', () => {
  let index = 0;
  for (const [id, raw] of R33_22_PLAIN_TEXT_CASES) {
    index += 1;
    const message = probeSanitizedMessage(raw, `r22t${index}`);
    assert.equal(message, raw, `${id} 普通文本必须原样保留：${raw} → ${message}`);
    assert.ok(!message.includes('<path>'), `${id} 不得出现占位符：${message}`);
  }
});

test('R33-22-U URL / 协议 / MIME 反例：语义不得破坏，file:// 仍按路径脱敏', () => {
  const keep = [
    ['R33-22-U01', 'https://example.com/private/data'],
    ['R33-22-U02', 'http://localhost:43117/health'],
    ['R33-22-U03', 'application/json'],
    ['R33-22-U04', 'text/plain'],
  ];
  let index = 0;
  for (const [id, raw] of keep) {
    index += 1;
    const message = probeSanitizedMessage(raw, `r22u${index}`);
    assert.equal(message, raw, `${id} URL/协议/MIME 必须原样保留：${raw} → ${message}`);
  }
  const fileUrl = probeSanitizedMessage('file:///home/user/data.jsonl', 'r22u5');
  assert.equal(fileUrl, '<path>', `file:// 指向文件系统路径时必须脱敏：${fileUrl}`);
});

/* ===================== R33-23-PERF：逐字符扫描性能与异常输入（第二十二轮） =====================
 * 逐字符扫描 + 括号配对是潜在性能风险：未闭合括号若每次都扫到串尾就是 O(n²)。
 * 每条记录「输入长度 / 执行次数 / 耗时」，并对每类输入给出耗时上限。
 */

test('R33-23-PERF 超长与异常输入：耗时有界、不崩溃、尾段不泄漏', () => {
  // 第三项 plain=true 表示该输入不含路径起点，输出必须保持普通文本（不得出现 <path>）
  const cases = [
    ['1KB 深路径', `D:\\${'seg\\'.repeat(210)}tail.jsonl`, false],
    ['10KB 深路径', `D:\\${'seg\\'.repeat(2100)}tail.jsonl`, false],
    ['100KB 深路径', `D:\\${'seg\\'.repeat(21000)}tail.jsonl`, false],
    ['多路径并列', `open ${Array.from({ length: 200 }, (_, i) => `D:\\p${i}\\a.js`).join(' and ')}`, false],
    ['大量空格', `D:\\${' '.repeat(20000)}tail.jsonl`, false],
    ['大量括号', `D:\\${'(a)'.repeat(8000)}`, false],
    ['大量未闭合括号', `D:\\${'(a '.repeat(8000)}`, false],
    ['大量逗号分号冒号', `D:\\a${',:;'.repeat(8000)}`, false],
    ['分号后长描述', `D:\\data\\a.jsonl; ${'word '.repeat(8000)}`, false],
    ['路径起点密集', 'C:\\a'.repeat(8000), false],
    ['无路径起点', 'permission denied '.repeat(4000), true],
  ];
  const report = [];
  let index = 0;
  for (const [label, raw, plain] of cases) {
    index += 1;
    const startedAt = Date.now();
    const message = probeSanitizedMessage(raw, `r23perf${index}`);
    const cost = Date.now() - startedAt;
    report.push(`${label}: ${raw.length}B / 1 次 / ${cost}ms / 输出 ${message.length} 字符`);
    console.log(`R33-23-PERF 单项：${label} ${raw.length}B 1 次 ${cost}ms`);
    assert.ok(Number.isFinite(cost) && cost < 5000, `${label} 耗时必须可控（${cost}ms，长度 ${raw.length}）`);
    if (plain) {
      assert.ok(!message.includes('<path>'), `${label} 纯文本不得出现占位符：${message.slice(0, 80)}`);
      assert.ok(message.startsWith('permission denied'), `${label} 纯文本必须原样保留：${message.slice(0, 80)}`);
    } else {
      assert.ok(!message.includes('tail.jsonl'), `${label} 尾段不得残留：${message.slice(0, 80)}`);
    }
  }
  assert.equal(report.length, cases.length, '性能用例数量必须完整');
  console.log(`R33-23-PERF 明细：${report.join(' | ')}`);
});
/* ===================== R33-23-X：扩展名后圆括号与方括号路径段（第二十三轮） =====================
 * 第二十二轮把「末段已带扩展名 + 括号能闭合 + 闭合后即边界」当成路径结束的结构证据，
 * 但 `D:\data\report.json (final)` 三条全占，它同样可以是完整文件名；
 * 方括号分支则在 `hasExtension` 处提前收手，`report.json [backup]` 直接漏出 `[backup]`。
 * 本轮删除该推断：括号族段默认属于路径名，分组内的空格、标点、扩展名都不构成边界。
 * 以下用例全部经 Store.readDiagnostics() → sanitizeErrorMessage() → redactPaths() 真实调用链。
 */

/** 取括号/方括号内部的文字，用于断言「括号内容不得残留在诊断里」 */
function bracketInnerSegments(raw) {
  const segments = [];
  const pattern = /[\(\[]([^\)\]]*)[\)\]]/g;
  let found = pattern.exec(raw);
  while (found !== null) {
    const inner = found[1].trim();
    if (inner) segments.push(inner);
    found = pattern.exec(raw);
  }
  return segments;
}

/**
 * [编号, 原始消息, 期望输出, 额外不得残留的片段]
 * 期望输出写精确串：括号族段一律并入路径，句尾标点与分组外的独立描述原样保留。
 */
const R33_23_X_EXPECTATIONS = [
  // ---- 圆括号：扩展名不足以证明路径结束（R33-22-01）----
  ['R33-23-X01', 'D:\\data\\report.json (final)', '<path>', ['report.json', 'data']],
  ['R33-23-X02', 'D:\\data\\report.json (old version)', '<path>', ['report.json', 'old version']],
  ['R33-23-X03', 'D:\\data\\report.json (EACCES)', '<path>', ['report.json', 'EACCES']],
  ['R33-23-X04', 'D:\\data\\report.json (permission denied)', '<path>', ['report.json', 'denied']],
  ['R33-23-X05', 'D:\\data\\release.tar.gz (backup)', '<path>', ['release.tar.gz', 'backup']],
  ['R33-23-X06', 'D:\\data\\archive.zip (2026)', '<path>', ['archive.zip', '2026']],
  ['R33-23-X07', 'D:\\data\\report.json (final version).bak', '<path>', ['report.json', 'version', '.bak']],
  ['R33-23-X08', '/tmp/report.json (final)', '<path>', ['report.json', 'tmp']],
  ['R33-23-X09', '/tmp/archive.tar.gz (old version)', '<path>', ['archive.tar.gz', 'old version']],
  ['R33-23-X10', '\\\\server\\share\\report.json (backup)', '<path>', ['report.json', 'share']],
  // ---- 方括号：不得在 hasExtension 处提前收手（R33-22-02）----
  ['R33-23-X11', 'D:\\data\\report.json [backup]', '<path>', ['report.json', 'backup']],
  ['R33-23-X12', 'D:\\data\\report.json [old version]', '<path>', ['report.json', 'old version']],
  ['R33-23-X13', 'D:\\data\\report.json [permission denied]', '<path>', ['report.json', 'denied']],
  ['R33-23-X14', 'D:\\data\\release.tar.gz [2026 archive]', '<path>', ['release.tar.gz', '2026 archive']],
  ['R33-23-X15', 'D:\\data\\report.json [backup] extra', '<path> extra', ['report.json', 'backup']],
  ['R33-23-X16', 'D:\\data\\report.json [backup]\\data.json', '<path>', ['report.json', 'backup']],
  ['R33-23-X17', '/tmp/report.json [private data]', '<path>', ['report.json', 'private data']],
  ['R33-23-X18', '/tmp/archive.zip [old version]', '<path>', ['archive.zip', 'old version']],
  ['R33-23-X19', '\\\\server\\share\\report.json [archive]', '<path>', ['report.json', 'archive']],
  // ---- 组合反例：括号与句尾标点、多条路径 ----
  ['R33-23-X20', '(D:\\data\\report.json (final)) is locked', '(<path>) is locked', ['report.json', 'final']],
  ['R33-23-X21', 'D:\\data\\report.json (final) access denied', '<path> access denied', ['report.json', 'final']],
  ['R33-23-X22', 'D:\\data\\report.json [backup]; retry later', '<path>; retry later', ['report.json', 'backup']],
  ['R33-23-X23', 'D:\\data\\a.json and D:\\backup\\b.json', '<path> and <path>', ['a.json', 'backup', 'b.json']],
  // ---- 自造独立反例：本轮实现没有针对这些串写特例 ----
  ['R33-23-X24', 'D:\\data\\a (b (c)) d.json', '<path>', ['d.json']],
  ['R33-23-X25', 'D:\\data\\a [x [y]] z.json', '<path>', ['z.json']],
  ['R33-23-X26', 'D:\\data\\a.json (unclosed', '<path>', ['a.json', 'unclosed']],
  ['R33-23-X27', 'D:\\data\\a [unclosed', '<path>', ['unclosed']],
  ['R33-23-X28', 'C:\\Users\\A B\\file name (v2) [final].json', '<path>', ['file name', '(v2)', '[final]']],
  ['R33-23-X29', 'D:\\a.json (x) /tmp/b.json', '<path> <path>', ['a.json', 'b.json', 'tmp']],
  ['R33-23-X30', 'D:\\data\\a.json (1) (2) (3) text', '<path> text', ['a.json', '(1)', '(2)']],
  ['R33-23-X31', 'D:\\data\\a.json[backup] more', '<path> more', ['a.json[backup]', 'backup']],
  ['R33-23-X32', 'D:\\\u6570\u636e\\\u62a5\u544a (\u6700\u7ec8).json', '<path>', ['\u62a5\u544a', '\u6700\u7ec8']],
  ['R33-23-X33', 'D:\\data\\(x)\\a.json', '<path>', ['(x)', 'a.json']],
  ['R33-23-X34', 'D:\\data\\a.json (EACCES) after', '<path> after', ['a.json', 'EACCES']],
];

test('R33-23-X 扩展名后括号族段：整段并入路径，括号内容零残留', () => {
  let index = 0;
  for (const [id, raw, expected, forbidden] of R33_23_X_EXPECTATIONS) {
    index += 1;
    const message = probeSanitizedMessage(raw, `r23x${index}`);
    assert.equal(message, expected, `${id} 脱敏结果不符：${raw} → ${message}`);
    for (const piece of forbidden) {
      assert.ok(!message.includes(piece), `${id} 不得残留「${piece}」：${message}`);
    }
    for (const inner of bracketInnerSegments(raw)) {
      assert.ok(!message.includes(inner), `${id} 括号内容不得残留「${inner}」：${message}`);
    }
  }
  assert.equal(R33_23_X_EXPECTATIONS.length, 34, '本轮反例数量必须完整');
});

test('R33-23-XSEC 括号族修复不得误伤：URL、MIME、普通文本、多路径连接符', () => {
  const keep = [
    ['R33-23-XS1', 'https://example.com/private/data'],
    ['R33-23-XS2', 'http://localhost:43117/health'],
    ['R33-23-XS3', 'application/json'],
    ['R33-23-XS4', 'text/plain'],
    ['R33-23-XS5', 'the final report is ready'],
    ['R33-23-XS6', 'permission denied'],
    ['R33-23-XS7', 'see the note [1] here'],
    ['R33-23-XS8', 'The report (final) is ready'],
  ];
  let index = 0;
  for (const [id, raw] of keep) {
    index += 1;
    const message = probeSanitizedMessage(raw, `r23xs${index}`);
    assert.equal(message, raw, `${id} 不得被替换：${raw} → ${message}`);
    assert.ok(!message.includes('<path>'), `${id} 不得出现占位符：${message}`);
  }
  const withUrl = probeSanitizedMessage('D:\\a (1) and https://x/y', 'r23xs9');
  assert.equal(withUrl, '<path> and https://x/y', `括号路径与 URL 并存时 URL 必须保留：${withUrl}`);
  const fileUrl = probeSanitizedMessage('file:///home/user/data.jsonl', 'r23xs10');
  assert.equal(fileUrl, '<path>', `file:// 指向文件系统路径必须脱敏：${fileUrl}`);
});

/* ===================== R33-23-XPERF：括号族压力输入（第二十三轮） =====================
 * 取消「先配对再判断」之后，扫描必须是单遍线性：括号只增计数，不做回扫。
 * 三档规模 × 十一类输入，逐条记录输入长度、耗时、输出长度与残留情况。
 */

test('R33-23-XPERF 括号族压力输入 1KB/10KB/100KB：耗时有界、无路径残留、无异常', () => {
  const builders = [
    ['多层嵌套圆括号', (n) => `D:\\${'(a '.repeat(Math.max(1, Math.floor(n / 3)))}${')'.repeat(Math.max(1, Math.floor(n / 3)))}`, false],
    ['大量未闭合圆括号', (n) => `D:\\${'(a '.repeat(Math.max(1, Math.floor(n / 3)))}`, false],
    ['大量方括号', (n) => `D:\\${'[b]'.repeat(Math.max(1, Math.floor(n / 3)))}`, false],
    ['大量未闭合方括号', (n) => `D:\\${'[b '.repeat(Math.max(1, Math.floor(n / 3)))}`, false],
    ['圆方括号交替嵌套', (n) => `D:\\${'([a '.repeat(Math.max(1, Math.floor(n / 4)))}`, false],
    ['密集路径起点加括号', (n) => `${'C:\\a (b) '.repeat(Math.max(1, Math.floor(n / 9)))}`, false],
    ['大量空格后接括号', (n) => `D:\\a.json${' '.repeat(Math.max(1, n))}[backup]`, false],
    ['超长文件名加括号', (n) => `D:\\${'x'.repeat(Math.max(1, n))}.json (final)`, false],
    ['大量标点加括号', (n) => `D:\\a${',;:([x])'.repeat(Math.max(1, Math.floor(n / 9)))}`, false],
    ['多条路径连续加括号', (n) => `${Array.from({ length: Math.max(1, Math.floor(n / 20)) }, () => 'D:\\p (q)\\a.js').join(' and ')}`, false],
    ['超长自然语言', (n) => `${'the final report is ready '.repeat(Math.max(1, Math.floor(n / 26)))}`, true],
  ];
  const sizes = [1024, 10240, 102400];
  const records = [];
  let index = 0;
  for (const [label, build, plain] of builders) {
    for (const size of sizes) {
      index += 1;
      const raw = build(size);
      const startedAt = Date.now();
      const message = probeSanitizedMessage(raw, `r23xperf${index}`);
      const cost = Date.now() - startedAt;
      records.push(`${label}@${size}: ${raw.length}B/${cost}ms/${message.length}字符`);
      console.log(`R33-23-XPERF 单项：${label} 目标${size}B 实际${raw.length}B ${cost}ms 输出${message.length}`);
      assert.ok(Number.isFinite(cost) && cost < 5000, `${label}@${size} 耗时必须可控（${cost}ms）`);
      if (plain) {
        assert.ok(!message.includes('<path>'), `${label}@${size} 纯文本不得出现占位符`);
      } else {
        assert.ok(!message.includes('backup'), `${label}@${size} 方括号内容不得残留：${message.slice(0, 80)}`);
        assert.ok(!message.includes('.json'), `${label}@${size} 文件名不得残留：${message.slice(0, 80)}`);
      }
    }
  }
  assert.equal(records.length, builders.length * sizes.length, '压力用例组合数量必须完整');
  console.log(`R33-23-XPERF 明细：${records.join(' | ')}`);
});

/* ===== R33-24M 混合括号类型导致路径提前截断（R33-24M-01） ===== */
const R33_24_PREFIX = 'EACCES: permission denied, open ';

/** 经真实调用链取脱敏后的 errorMessage */
function probeR33_24(pathText) {
  return probeReadErrorMessage(`${R33_24_PREFIX}${pathText}`, 'r24');
}

/** 混合括号路径必须整段脱敏：只剩占位符，不残留任何尾部片段 */
function assertR33_24FullRedaction(pathText, tag) {
  const message = probeR33_24(pathText);
  assert.equal(message, `${R33_24_PREFIX}<path>`,
    `R33-24M ${tag}：混合括号路径必须整段脱敏（${pathText}），实际 ${message}`);
  for (const forbidden of ['secret', '.json', ']', ')']) {
    assert.ok(!message.includes(forbidden),
      `R33-24M ${tag}：不得残留 ${forbidden}（${message}）`);
  }
}

/**
 * 旧实现三个独立深度计数器：某类深度为 0 时，该类型闭合符被当成「分组外孤立闭合符」，
 * 于是 `(a]secret).json` 在 `]` 处提前收手。有类型分组栈只认与栈顶配对的闭合符。
 */
test('R33-24M-A 圆括号与方括号混合：不得在其他类型闭合符处提前截断', () => {
  const paths = [
    'D:\\data\\report (a]secret).json',
    'D:\\data\\report [a)secret].json',
    'D:\\data\\report (a[b]c).json',
    'D:\\data\\report [a(b)c].json',
    'D:\\data\\report (a[b{c}]d).json',
    'D:\\data\\report [a(b{c})d].json',
    'D:\\data\\report (a[b{c[d]e}f]g).json',
    'D:\\data\\report [a(b{c[d}e]f)g].json',
  ];
  for (const item of paths) {
    assertR33_24FullRedaction(item, 'A');
  }
});

test('R33-24M-B 花括号混合：花括号内外其他类型闭合符都属路径内容', () => {
  const paths = [
    'D:\\data\\report {a]secret}.json',
    'D:\\data\\report {a)secret}.json',
    'D:\\data\\report (a{b}c).json',
    'D:\\data\\report [a{b}c].json',
    'D:\\data\\report {a[b]c}.json',
    'D:\\data\\report {a(b)c}.json',
  ];
  for (const item of paths) {
    assertR33_24FullRedaction(item, 'B');
  }
});

test('R33-24M-C 不匹配闭合符：分组内不配对的闭合符是路径名字符', () => {
  const paths = [
    'D:\\data\\report (secret].json',
    'D:\\data\\report [secret).json',
    'D:\\data\\report {secret).json',
    'D:\\data\\report (secret}.json',
    'D:\\data\\report [secret}.json',
    'D:\\data\\report {secret].json',
  ];
  for (const item of paths) {
    assertR33_24FullRedaction(item, 'C');
  }
});

test('R33-24M-D 未闭合混合分组：安全吞到串尾，不得提前收手', () => {
  const paths = [
    'D:\\data\\report (a[b',
    'D:\\data\\report [a{b',
    'D:\\data\\report {a(b',
    'D:\\data\\report (a[b{c',
    'D:\\data\\report [a{b(c',
    'D:\\data\\report {a(b[c',
  ];
  for (const item of paths) {
    assertR33_24FullRedaction(item, 'D');
  }
});

test('R33-24M-E 多路径混合：两条路径分别脱敏，连接词保留', () => {
  const message = probeR33_24('D:\\data\\a (x]secret).json and D:\\backup\\b [y)secret].json');
  assert.equal(message, `${R33_24_PREFIX}<path> and <path>`,
    `R33-24M E：多路径混合必须分别脱敏，实际 ${message}`);
  assert.ok(!message.includes('secret'), 'R33-24M E：不得残留路径尾部');
});

test('R33-24M-F POSIX 绝对路径混合括号', () => {
  const paths = [
    '/tmp/report (a]secret).json',
    '/home/user/report [a)secret].json',
    '/var/data/report {a]secret}.json',
  ];
  for (const item of paths) {
    assertR33_24FullRedaction(item, 'F');
  }
});

test('R33-24M-G UNC 路径混合括号', () => {
  const paths = [
    '\\\\server\\share\\report (a]secret).json',
    '\\\\server\\share\\report [a)secret].json',
    '\\\\server\\share\\report {a]secret}.json',
  ];
  for (const item of paths) {
    assertR33_24FullRedaction(item, 'G');
  }
});

test('R33-24M-H 既有边界规则不得回退：扩展名、括号后缀、连接词、file 协议', () => {
  const expectations = [
    ['file:///home/user/private/data.json', `${R33_24_PREFIX}<path>`],
    ['D:\\data\\report.json (final) is locked', `${R33_24_PREFIX}<path> is locked`],
    ['D:\\data\\report.json [backup] retry', `${R33_24_PREFIX}<path> retry`],
    ['D:\\Alpha Beta\\report.json, retry', `${R33_24_PREFIX}<path>, retry`],
    ['D:\\data\\a.json and D:\\backup\\b.json', `${R33_24_PREFIX}<path> and <path>`],
  ];
  for (const [item, expected] of expectations) {
    assert.equal(probeR33_24(item), expected, `R33-24M H：既有边界规则不得回退（${item}）`);
  }
});

test('R33-24M-I 普通文本、URL、MIME 不因分组栈改动而变色', () => {
  const raws = [
    'EACCES: permission denied',
    'unsupported type application/json for upload',
    'see the note [1] and (final) here',
    'request to https://example.com/api/v1/data.json failed',
  ];
  for (const raw of raws) {
    assert.equal(probeSanitizedMessage(raw, 'r24i'), raw, `R33-24M I：不得改动普通文本（${raw}）`);
  }
});

test('R33-24M-J 混合括号大规模输入：整段脱敏且耗时可控', () => {
  const unit = '(a]secret{b)tail}.json';
  for (const size of [1024, 10 * 1024, 100 * 1024]) {
    let body = 'D:\\data\\';
    while (body.length < size) {
      body += unit;
    }
    body = body.slice(0, size);
    const startedAt = Date.now();
    const message = probeR33_24(body);
    const cost = Date.now() - startedAt;
    assert.equal(message, `${R33_24_PREFIX}<path>`,
      `R33-24M J：${size}B 混合括号必须整段脱敏，实际输出 ${message.length} 字符`);
    assert.ok(!message.includes('secret'), `R33-24M J：${size}B 不得残留路径尾部`);
    assert.ok(cost < 3000, `R33-24M J：${size}B 耗时必须可控（${cost}ms）`);
    console.log(`R33-24M-J ${size}B ${cost}ms 输出${message.length}字符`);
  }
});
