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
