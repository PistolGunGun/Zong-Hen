/**
 * R11 回归测试：文件状态无法确认时禁止自动关闭 Finding。
 *
 * 旧实现把「读取失败」当成「文件没变」：`catch { return false }`。
 * 于是文件被删、被移走、权限不足时，系统在完全无法确认当前代码是否仍是本轮审查的代码的情况下，
 * 依然认为结论有效，并据此自动关闭问题。
 *
 * 现在改为三态：
 *   valid        可读且 Hash 一致 → 允许继续走自动关闭条件
 *   stale        可读但 Hash 不同 → 不得关闭
 *   unverifiable 不存在 / 不可读 / 路径非法 → 不得关闭，且原因必须写入诊断
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_RULES_PATH, FINDING_STATUS, contentHash } from '../../core/protocol.js';
import { FILE_STATE, createReviewer, fileVersionState } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r11-${tag}-`));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function mkConfig(workspace, overrides = {}) {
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
    ...overrides,
  };
}

/** 建一条历史 Finding（Hash 与当前内容不同，即「旧代码上的问题」）+ 一轮待审查变更 */
function harness(tag, content = 'const a = 1;\n', severity = 'major') {
  const ws = mkTmp(tag);
  const config = mkConfig(ws);
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'a.js'), content, 'utf8');
  const store = new Store(config.dataDir);
  const seq = store.nextSeq();
  const change = store.recordChange({
    id: `c-${tag}`,
    file: 'src/a.js',
    repo: null,
    rootPath: ws,
    seq,
    contentHash: contentHash(content),
    ts: Date.now(),
  });
  store.upsertFindings(
    [
      {
        file: 'src/a.js',
        line: 1,
        severity,
        category: 'logic',
        rule: `r11-${tag}`,
        message: `R11 历史问题 ${tag}`,
        source: 'heuristic',
        contentHash: 'old-code-hash',
      },
    ],
    { changeId: change.id, repo: null, rootPath: ws, seq, contentHash: contentHash(content) },
  );
  const reviewer = createReviewer({ config, store, onEvent: () => {} });
  return { ws, config, store, reviewer, content };
}

function findingOf(store, tag) {
  return (
    store.listFindings({ file: 'src/a.js', limit: 20 }).find((f) => f.message === `R11 历史问题 ${tag}`) || null
  );
}

/* ------------------------------ 单元层：三态判定 ------------------------------ */

test('R11 单元：文件可读且 Hash 一致 → valid', () => {
  const root = mkTmp('unit-valid');
  try {
    const file = path.join(root, 'a.js');
    fs.writeFileSync(file, 'const a = 1;\n', 'utf8');
    const state = fileVersionState({ rootPath: root, file: 'a.js', contentHash: contentHash('const a = 1;\n') });
    assert.equal(state.state, FILE_STATE.VALID);
    assert.equal(state.reason, 'hash_match');
    assert.equal(state.error, null);
  } finally {
    rmTmp(root);
  }
});

test('R11 单元：文件可读但 Hash 不同 → stale', () => {
  const root = mkTmp('unit-stale');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), 'const a = 2;\n', 'utf8');
    const state = fileVersionState({ rootPath: root, file: 'a.js', contentHash: contentHash('const a = 1;\n') });
    assert.equal(state.state, FILE_STATE.STALE);
    assert.equal(state.reason, 'content_changed');
  } finally {
    rmTmp(root);
  }
});

test('R11 单元：文件不存在 / 被删除 / 是目录 / 路径非法 → unverifiable 且带原因', () => {
  const root = mkTmp('unit-unverifiable');
  try {
    // 不存在
    const missing = fileVersionState({ rootPath: root, file: 'nope.js', contentHash: 'h' });
    assert.equal(missing.state, FILE_STATE.UNVERIFIABLE);
    assert.equal(missing.reason, 'file_missing');
    assert.ok(missing.error, '必须带上错误原文，便于事后判断是读不到还是内容变了');

    // 是目录（readFileSync 会抛 EISDIR / ENOTDIR，绝不能被当成「未过期」）
    fs.mkdirSync(path.join(root, 'adir.js'));
    const dir = fileVersionState({ rootPath: root, file: 'adir.js', contentHash: 'h' });
    assert.equal(dir.state, FILE_STATE.UNVERIFIABLE);
    assert.equal(dir.reason, 'not_a_file');

    // 缺少 file / rootPath
    assert.equal(fileVersionState({ rootPath: root, file: '', contentHash: 'h' }).reason, 'invalid_path');
    assert.equal(fileVersionState({ file: 'a.js', contentHash: 'h' }).reason, 'invalid_path');

    // 路径含 NUL 之类的非法字符
    const illegal = fileVersionState({ rootPath: root, file: 'bad\u0000name.js', contentHash: 'h' });
    assert.equal(illegal.state, FILE_STATE.UNVERIFIABLE);
    assert.equal(illegal.reason, 'invalid_path');

    // 父级不是目录（ENOTDIR）
    fs.writeFileSync(path.join(root, 'plain.txt'), 'x', 'utf8');
    const notDir = fileVersionState({ rootPath: root, file: path.join('plain.txt', 'a.js'), contentHash: 'h' });
    assert.equal(notDir.state, FILE_STATE.UNVERIFIABLE);
  } finally {
    rmTmp(root);
  }
});

test('R11 单元：没有版本证据（无 contentHash）时保持既有语义，不伪造成 unverifiable', () => {
  const state = fileVersionState({ rootPath: '/tmp', file: 'a.js', contentHash: '' });
  assert.equal(state.state, FILE_STATE.VALID);
  assert.equal(state.reason, 'no_version_evidence');
});

/* ------------------------------ 集成层：审查链路 ------------------------------ */

test('R11 集成：审查前文件被删除 → unverifiable，不关闭 Finding，记录保留且带诊断', async () => {
  const h = harness('deleted');
  try {
    fs.rmSync(path.join(h.ws, 'src', 'a.js'));
    const summary = await h.reviewer.reviewChange({ file: 'src/a.js', content: h.content });

    assert.equal(summary.stale, true, '无法确认文件状态时本轮结论必须作废');
    assert.equal(summary.fileState, FILE_STATE.UNVERIFIABLE);
    assert.equal(summary.fileStateReason, 'file_missing');
    assert.ok(summary.fileStateError, '诊断必须写明读取失败原因');
    assert.equal(summary.resolved, 0, 'unverifiable 不得触发自动关闭');
    assert.equal(findingOf(h.store, 'deleted').status, FINDING_STATUS.OPEN, '历史 Finding 必须保留');

    // 审查记录本身必须保留（含诊断），便于事后回答「为什么这轮没关闭任何问题」
    const change = h.store.getChange(summary.changeId);
    assert.ok(change, '审查记录不得因文件不可读而丢失');
    assert.equal(change.stale, true);
    assert.equal(change.fileState, FILE_STATE.UNVERIFIABLE);
    assert.match(summary.notes.join('\n'), /无法确认本轮审查针对的文件状态/, '诊断说明必须可读');
  } finally {
    h.store.close?.();
    rmTmp(h.ws);
  }
});

test('R11 集成：审查期间文件被改（Hash 不同）→ stale，不关闭 Finding', async () => {
  const h = harness('changed');
  try {
    fs.writeFileSync(path.join(h.ws, 'src', 'a.js'), 'const a = 999;\n', 'utf8');
    const summary = await h.reviewer.reviewChange({ file: 'src/a.js', content: h.content });
    assert.equal(summary.stale, true);
    assert.equal(summary.fileState, FILE_STATE.STALE);
    assert.equal(summary.fileStateReason, 'content_changed');
    assert.equal(summary.resolved, 0);
    assert.equal(findingOf(h.store, 'changed').status, FINDING_STATUS.OPEN);
  } finally {
    h.store.close?.();
    rmTmp(h.ws);
  }
});

test('R11 集成：文件变成目录 → unverifiable，审查诊断写明无法验证', async () => {
  const h = harness('dir');
  try {
    const target = path.join(h.ws, 'src', 'a.js');
    fs.rmSync(target);
    fs.mkdirSync(target);
    const summary = await h.reviewer.reviewChange({ file: 'src/a.js', content: h.content });
    assert.equal(summary.fileState, FILE_STATE.UNVERIFIABLE);
    assert.equal(summary.fileStateReason, 'not_a_file');
    assert.equal(summary.resolved, 0);
    assert.equal(findingOf(h.store, 'dir').status, FINDING_STATUS.OPEN);
  } finally {
    h.store.close?.();
    rmTmp(h.ws);
  }
});

test('R11 正例对照：文件可读且 Hash 一致（valid）时原有自动关闭照常生效', async () => {
  // minor 严重度：非重大问题的自动关闭直接进入 fixed（重大问题会走 pending_verification）
  const h = harness('valid', 'const ok = 1;\n', 'minor');
  try {
    // 内容干净、审查引擎完整、Finding 的 Hash 与当前内容不同 → 允许自动关闭
    const summary = await h.reviewer.reviewChange({ file: 'src/a.js', content: 'const ok = 1;\n' });
    assert.equal(summary.fileState, FILE_STATE.VALID, '可读且一致时必须是 valid');
    assert.equal(summary.stale, false);
    assert.equal(summary.resolved, 1, 'valid 分支不得被三态改造误伤，自动关闭必须照常工作');
    assert.equal(findingOf(h.store, 'valid').status, FINDING_STATUS.FIXED);
  } finally {
    h.store.close?.();
    rmTmp(h.ws);
  }
});
