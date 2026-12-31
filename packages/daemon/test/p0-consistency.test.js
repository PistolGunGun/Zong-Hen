// P0 级一致性约束：意见状态机、回合顺序隔离、自动闭环前置条件、审查版本一致性
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACTIVE_STATUSES,
  DEFAULT_RULES_PATH,
  ENGINE_STATUS,
  FINDING_STATUS,
  TERMINAL_STATUSES,
  contentHash,
  isActiveStatus,
  isTerminalStatus,
  normalizeStatus,
} from '../../core/protocol.js';
import { Store } from '../src/store.js';
import { createReviewer } from '../src/reviewer.js';

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-p0-${tag}-`));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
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
    static: { enabled: false },
    llm: { enabled: false, apiKey: '', model: '', baseUrl: 'https://api.example.com/v1' },
    assistant: { enabled: true },
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker', 'major'] },
    budget: { maxLlmCallsPerHour: 60, maxLlmTokensPerHour: 200000 },
    loop: { autoResolve: true },
    context: { enabled: false, radius: 1, maxChars: 6000 },
    review: {},
    ...overrides,
  };
}

const findingBase = {
  file: 'src/a.js',
  line: 1,
  severity: 'minor',
  category: 'logic',
  rule: 'p0-rule',
  message: '示例问题',
  source: 'heuristic',
};

test('状态机：旧值兼容，终态与在办态互斥', () => {
  assert.equal(normalizeStatus('acknowledged'), FINDING_STATUS.ACKED);
  assert.equal(normalizeStatus('pending_verification'), FINDING_STATUS.PENDING_VERIFICATION);
  assert.equal(normalizeStatus(''), FINDING_STATUS.OPEN);
  assert.ok(ACTIVE_STATUSES.includes(FINDING_STATUS.PENDING_VERIFICATION));
  assert.ok(TERMINAL_STATUSES.includes(FINDING_STATUS.WONT_FIX));
  assert.equal(isActiveStatus('open'), true);
  assert.equal(isTerminalStatus('false_positive'), true);
  assert.equal(isActiveStatus('fixed'), false);
});

test('contentHash：同内容同指纹，异内容异指纹且长度稳定', () => {
  const a = contentHash('const a = 1;\n');
  assert.equal(a, contentHash('const a = 1;\n'));
  assert.notEqual(a, contentHash('const a = 2;\n'));
  assert.equal(a.length, 16);
});

test('store：旧回合结果晚到不覆盖新回合结果', () => {
  const ws = mkTmp('seq');
  try {
    const store = new Store(path.join(ws, '.zonghen'));
    const oldSeq = store.nextSeq();
    const newSeq = store.nextSeq();

    const first = store.upsertFindings([{ ...findingBase }], {
      changeId: 'c-new',
      repo: null,
      rootPath: ws,
      seq: newSeq,
      contentHash: 'hash-new',
    });
    assert.equal(first.created.length, 1);

    // 旧回合（seq 更小）迟到写入：必须被丢弃，不得回写旧消息
    const late = store.upsertFindings([{ ...findingBase, suggestion: '旧回合的建议' }], {
      changeId: 'c-old',
      repo: null,
      rootPath: ws,
      seq: oldSeq,
      contentHash: 'hash-old',
    });
    assert.equal(late.staleSkipped, 1);
    assert.equal(late.updated.length, 0);

    const items = store.listFindings({ file: 'src/a.js', limit: 10 });
    assert.equal(items.length, 1);
    assert.equal(items[0].message, '示例问题');
    assert.equal(items[0].contentHash, 'hash-new');
  } finally {
    rmTmp(ws);
  }
});

test('store：setStatus 拒绝非法状态，并记录状态流转来源', () => {
  const ws = mkTmp('status');
  try {
    const store = new Store(path.join(ws, '.zonghen'));
    const { created } = store.upsertFindings([{ ...findingBase, severity: 'major' }], {
      changeId: 'c1',
      repo: null,
      rootPath: ws,
      seq: store.nextSeq(),
    });
    const id = created[0].id;
    assert.throws(() => store.setStatus(id, 'closed'), /非法/);

    const next = store.setStatus(id, FINDING_STATUS.PENDING_VERIFICATION, {
      by: 'review:heuristics',
      reason: '差异范围内未复现',
      changeId: 'c1',
      contentHash: 'abc',
    });
    assert.equal(next.status, FINDING_STATUS.PENDING_VERIFICATION);
    assert.equal(next.lastVerifiedChangeId, 'c1');
    const history = next.statusHistory;
    assert.equal(history[history.length - 1].status, FINDING_STATUS.PENDING_VERIFICATION);
    assert.equal(history[history.length - 1].by, 'review:heuristics');
    assert.equal(history[history.length - 1].reason, '差异范围内未复现');
    assert.equal(store.stats().pendingVerification, 1);
  } finally {
    rmTmp(ws);
  }
});

test('自动闭环：引擎未跑完时，未复现的旧问题不得被关闭', async () => {
  const ws = mkTmp('engines-off');
  const config = mkConfig(ws, { heuristics: { enabled: false }, loop: { autoResolve: true } });
  try {
    const store = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    store.upsertFindings([{ ...findingBase, severity: 'major' }], {
      changeId: 'c0',
      repo: null,
      rootPath: ws,
      seq: store.nextSeq(),
      contentHash: 'hash-old',
    });

    const summary = await reviewer.reviewChange({ file: 'src/a.js', content: 'const a = 1;\n' });
    assert.equal(summary.engines.heuristics, ENGINE_STATUS.SKIPPED);
    assert.equal(summary.resolved, 0);
    assert.equal(summary.pendingVerification, 0);
    const still = store.listFindings({ file: 'src/a.js', limit: 10 });
    assert.equal(still[0].status, FINDING_STATUS.OPEN);
  } finally {
    rmTmp(ws);
  }
});

test('自动闭环：引擎跑完但代码版本未变时，不得判定为已修复', async () => {
  const ws = mkTmp('same-version');
  const config = mkConfig(ws);
  const content = 'const a = 1;\n';
  try {
    const store = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), content, 'utf8');
    store.upsertFindings([{ ...findingBase, severity: 'minor' }], {
      changeId: 'c0',
      repo: null,
      rootPath: ws,
      seq: store.nextSeq(),
      contentHash: contentHash(content),
    });

    const summary = await reviewer.reviewChange({ file: 'src/a.js', content });
    assert.equal(summary.engines.heuristics, ENGINE_STATUS.COMPLETE);
    assert.equal(summary.resolved, 0);
    assert.equal(summary.pendingVerification, 0);
    assert.equal(store.listFindings({ file: 'src/a.js', limit: 10 })[0].status, FINDING_STATUS.OPEN);
  } finally {
    rmTmp(ws);
  }
});

test('自动闭环：重大问题复检未现转待验证，轻微问题可判已修复', async () => {
  const ws = mkTmp('verify');
  const config = mkConfig(ws);
  const newContent = 'const b = 2;\n';
  try {
    const store = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), newContent, 'utf8');

    const { created } = store.upsertFindings(
      [
        { ...findingBase, severity: 'major', rule: 'p0-major', message: '重大问题' },
        { ...findingBase, severity: 'minor', rule: 'p0-minor', message: '轻微问题' },
      ],
      {
        changeId: 'c0',
        repo: null,
        rootPath: ws,
        seq: store.nextSeq(),
        contentHash: 'hash-old',
      },
    );
    assert.equal(created.length, 2);

    const summary = await reviewer.reviewChange({ file: 'src/a.js', content: newContent });
    assert.equal(summary.engines.heuristics, ENGINE_STATUS.COMPLETE);
    assert.equal(summary.pendingVerification, 1);
    assert.equal(summary.resolved, 1);

    const byRule = new Map(store.listFindings({ file: 'src/a.js', limit: 10 }).map((f) => [f.rule, f]));
    assert.equal(byRule.get('p0-major').status, FINDING_STATUS.PENDING_VERIFICATION);
    assert.equal(byRule.get('p0-minor').status, FINDING_STATUS.FIXED);
    assert.equal(byRule.get('p0-minor').lastVerifiedContentHash || null, summary.contentHash);
  } finally {
    rmTmp(ws);
  }
});