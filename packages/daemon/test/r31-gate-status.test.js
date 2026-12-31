/**
 * R31 回归测试：门禁不得忽略 pending_verification。
 *
 * 旧实现 `store.listFindings({ status: FINDING_STATUS.OPEN })`：blocker/major 在自动闭环时
 * 会转成 pending_verification（协议里明确它仍属「继续跟踪」），却因为门禁只查 open 而
 * 直接从阻塞列表消失，等于「未验证即放行」。
 *
 * 现在门禁覆盖 ACTIVE_STATUSES，并对每条候选判定：验证通过 + 带代码版本 + 版本与意见一致
 * 才算解除阻塞；验证失败、缺记录、记录对应旧版本一律继续阻塞。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_RULES_PATH, FINDING_STATUS, contentHash } from '../../core/protocol.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r31-${tag}-`));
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

const CURRENT_HASH = contentHash('const a = 1;\n');

/**
 * 建一条 Finding（可选：直接带验证记录 / 再转成指定状态），返回 gate 用的 reviewer。
 */
function harness(tag, { severity = 'major', status = null, verification = null, findingHash = CURRENT_HASH, metaHash = CURRENT_HASH } = {}) {
  const ws = mkTmp(tag);
  const config = mkConfig(ws);
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  const file = `src/${tag}.js`;
  fs.writeFileSync(path.join(ws, file), 'const a = 1;\n', 'utf8');

  const store = new Store(config.dataDir);
  const seq = store.nextSeq();
  const change = store.recordChange({
    id: `c-${tag}`,
    file,
    repo: null,
    rootPath: ws,
    seq,
    contentHash: CURRENT_HASH,
    ts: Date.now(),
  });
  store.upsertFindings(
    [
      {
        file,
        line: 1,
        severity,
        category: 'logic',
        rule: `r31-${tag}`,
        message: `R31 用例 ${tag}`,
        source: 'heuristic',
        contentHash: findingHash,
        ...(verification ? { verification } : {}),
      },
    ],
    { changeId: change.id, repo: null, rootPath: ws, seq, contentHash: metaHash },
  );
  const seeded = store.listFindings({ file, limit: 5 })[0];
  if (status) store.setStatus(seeded.id, status);

  const reviewer = createReviewer({ config, store, onEvent: () => {} });
  return { ws, store, reviewer, file };
}

function cleanup(ctx) {
  rmTmp(ctx.ws);
}

/* ------------------------------ 未闭环状态一律阻塞 ------------------------------ */

test('R31-A OPEN blocker → 阻塞', () => {
  const ctx = harness('a', { severity: 'blocker' });
  try {
    const result = ctx.reviewer.gate(null);
    assert.equal(result.pass, false);
    assert.equal(result.blocking.length, 1);
    assert.equal(result.blocking[0].blockReason, 'status_open');
  } finally {
    cleanup(ctx);
  }
});

test('R31-B OPEN major → 阻塞', () => {
  const ctx = harness('b', { severity: 'major' });
  try {
    assert.equal(ctx.reviewer.gate(null).pass, false);
  } finally {
    cleanup(ctx);
  }
});

test('R31-C OPEN minor 不属阻塞级别 → 放行', () => {
  const ctx = harness('c', { severity: 'minor' });
  try {
    const result = ctx.reviewer.gate(null);
    assert.equal(result.pass, true);
    assert.equal(result.totalOpen, 1, '不阻塞也要计入未处理总数，便于观测');
  } finally {
    cleanup(ctx);
  }
});

test('R31-D PENDING_VERIFICATION blocker 且无验证记录 → 必须阻塞（旧实现会放行）', () => {
  const ctx = harness('d', { severity: 'blocker', status: FINDING_STATUS.PENDING_VERIFICATION });
  try {
    const result = ctx.reviewer.gate(null);
    assert.equal(result.pass, false, '未验证的修复不能被当成已修复');
    assert.equal(result.blocking.length, 1);
    assert.equal(result.blocking[0].blockReason, 'pending_without_verification');
    assert.equal(result.pendingVerificationBlocking, 1);
  } finally {
    cleanup(ctx);
  }
});

test('R31-E PENDING_VERIFICATION major 且无验证记录 → 必须阻塞', () => {
  const ctx = harness('e', { severity: 'major', status: FINDING_STATUS.PENDING_VERIFICATION });
  try {
    assert.equal(ctx.reviewer.gate(null).pass, false);
  } finally {
    cleanup(ctx);
  }
});

test('R31-F ACKED / IN_PROGRESS 也在跟踪中 → 阻塞', () => {
  const acked = harness('f1', { severity: 'blocker', status: FINDING_STATUS.ACKED });
  const inprogress = harness('f2', { severity: 'major', status: FINDING_STATUS.IN_PROGRESS });
  try {
    const r1 = acked.reviewer.gate(null);
    assert.equal(r1.pass, false);
    assert.equal(r1.blocking[0].blockReason, 'status_acked');
    assert.equal(inprogress.reviewer.gate(null).pass, false);
  } finally {
    cleanup(acked);
    cleanup(inprogress);
  }
});

/* ------------------------------ 验证证据的判定 ------------------------------ */

test('R31-G 验证通过且版本一致 → 解除阻塞', () => {
  const ctx = harness('g', {
    severity: 'blocker',
    status: FINDING_STATUS.PENDING_VERIFICATION,
    verification: { status: 'passed', contentHash: CURRENT_HASH, ts: Date.now() },
  });
  try {
    const result = ctx.reviewer.gate(null);
    assert.equal(result.pass, true, '有对应当前版本的有效验证证据才允许放行');
    assert.equal(result.pendingVerificationBlocking, 0);
  } finally {
    cleanup(ctx);
  }
});

test('R31-H 验证失败 → 继续阻塞', () => {
  const ctx = harness('h', {
    severity: 'blocker',
    status: FINDING_STATUS.PENDING_VERIFICATION,
    verification: { status: 'failed', contentHash: CURRENT_HASH, ts: Date.now() },
  });
  try {
    const result = ctx.reviewer.gate(null);
    assert.equal(result.pass, false);
    assert.equal(result.blocking[0].blockReason, 'pending_verification_failed');
  } finally {
    cleanup(ctx);
  }
});

test('R31-I 验证记录缺代码版本 → 不可信，继续阻塞', () => {
  const ctx = harness('i', {
    severity: 'blocker',
    status: FINDING_STATUS.PENDING_VERIFICATION,
    verification: { status: 'passed', ts: Date.now() },
  });
  try {
    const result = ctx.reviewer.gate(null);
    assert.equal(result.pass, false);
    assert.equal(result.blocking[0].blockReason, 'pending_verification_without_version');
  } finally {
    cleanup(ctx);
  }
});

test('R31-J 验证记录对应旧代码 Hash → 证据已失效，继续阻塞', () => {
  const ctx = harness('j', {
    severity: 'major',
    status: FINDING_STATUS.PENDING_VERIFICATION,
    verification: { status: 'passed', contentHash: 'old-code-hash', ts: Date.now() },
  });
  try {
    const result = ctx.reviewer.gate(null);
    assert.equal(result.pass, false);
    assert.equal(result.blocking[0].blockReason, 'pending_verification_version_mismatch');
  } finally {
    cleanup(ctx);
  }
});

test('R31-K 意见本身没有 Hash 时不能被验证记录顶掉', () => {
  const ctx = harness('k', {
    severity: 'blocker',
    status: FINDING_STATUS.PENDING_VERIFICATION,
    findingHash: null,
    metaHash: null,
    verification: { status: 'passed', contentHash: CURRENT_HASH, ts: Date.now() },
  });
  try {
    const result = ctx.reviewer.gate(null);
    assert.equal(result.pass, false, '意见没有版本指纹，就无法证明验证的是它，只能继续阻塞');
    assert.equal(result.blocking[0].blockReason, 'pending_verification_version_mismatch');
  } finally {
    cleanup(ctx);
  }
});

test('R31-L 验证被跳过（skipped）不算通过', () => {
  const ctx = harness('l', {
    severity: 'blocker',
    status: FINDING_STATUS.PENDING_VERIFICATION,
    verification: { status: 'skipped', contentHash: CURRENT_HASH, ts: Date.now() },
  });
  try {
    assert.equal(ctx.reviewer.gate(null).pass, false);
  } finally {
    cleanup(ctx);
  }
});

/* ------------------------------ 终态与混合场景 ------------------------------ */

test('R31-M 已置终态（fixed）的 blocker → 不再阻塞', () => {
  const ctx = harness('m', { severity: 'blocker', status: FINDING_STATUS.FIXED });
  try {
    assert.equal(ctx.reviewer.gate(null).pass, true);
  } finally {
    cleanup(ctx);
  }
});

test('R31-N 混合状态：只拦未验证的阻塞项，不牵连已闭环的', () => {
  const ws = mkTmp('n');
  try {
    const config = mkConfig(ws);
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    const store = new Store(config.dataDir);
    const seq = store.nextSeq();
    const mk = (name, severity) => {
      const file = `src/${name}.js`;
      fs.writeFileSync(path.join(ws, file), 'const a = 1;\n', 'utf8');
      return {
        file,
        line: 1,
        severity,
        category: 'logic',
        rule: `r31-${name}`,
        message: `R31 混合 ${name}`,
        source: 'heuristic',
        contentHash: CURRENT_HASH,
      };
    };
    const change = store.recordChange({ id: 'c-n', file: 'src/n.js', repo: null, rootPath: ws, seq, contentHash: CURRENT_HASH, ts: Date.now() });
    store.upsertFindings([mk('n1', 'minor'), mk('n2', 'blocker'), mk('n3', 'major')], {
      changeId: change.id,
      repo: null,
      rootPath: ws,
      seq,
      contentHash: CURRENT_HASH,
    });
    const byName = (name) => store.listFindings({ file: `src/${name}.js`, limit: 5 })[0];
    store.setStatus(byName('n2').id, FINDING_STATUS.PENDING_VERIFICATION);
    store.setStatus(byName('n3').id, FINDING_STATUS.FIXED);

    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    const result = reviewer.gate(null);
    assert.equal(result.pass, false);
    assert.equal(result.blocking.length, 1, '只有未验证的 blocker 该拦');
    assert.equal(result.blocking[0].file, 'src/n2.js');
    assert.equal(result.pendingVerificationBlocking, 1);
    assert.equal(result.totalOpen, 2, 'minor 与 pending 都还在跟踪中，已 fixed 的不算');
  } finally {
    rmTmp(ws);
  }
});
