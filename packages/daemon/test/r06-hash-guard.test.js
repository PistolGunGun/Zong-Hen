/**
 * R06 回归测试：缺少 Hash 时禁止自动关闭 Finding。
 *
 * 保守策略：只有「Finding 有 Hash」且「Change 有 Hash」且「两者明确不同」时，
 * 才允许继续进入后续自动关闭条件判断；任一缺失或相同都必须保留 Finding。
 * Hash 不同只是必要条件，审查不完整或已过期时同样不得关闭。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_RULES_PATH, FINDING_STATUS, contentHash } from '../../core/protocol.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r06-${tag}-`));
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

/**
 * 在某个文件上预置一条 OPEN Finding，然后跑一次审查。
 * seedHash 传 undefined 表示「历史 Finding 没有 contentHash」。
 */
async function seedThenReview({ tag, content, seedHash, seedLine = 1, severity = 'minor', overrides = {} }) {
  const ws = mkTmp(tag);
  const config = mkConfig(ws, overrides);
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'a.js'), content, 'utf8');

  const store = new Store(config.dataDir);
  const seededSeq = store.nextSeq();
  const change = store.recordChange({
    id: `c-${tag}`,
    file: 'src/a.js',
    repo: null,
    rootPath: ws,
    seq: seededSeq,
    contentHash: contentHash(content),
    ts: Date.now(),
  });
  const seeded = store.upsertFindings(
    [
      {
        file: 'src/a.js',
        line: seedLine,
        severity,
        category: 'logic',
        rule: `r06-${tag}`,
        message: `R06 历史问题 ${tag}`,
        source: 'heuristic',
        ...(seedHash === undefined ? {} : { contentHash: seedHash }),
      },
    ],
    {
      changeId: change.id,
      repo: null,
      rootPath: ws,
      seq: seededSeq,
      // 只有 Finding 自身带 Hash 时才把该 Hash 作为证据带入；
      // 缺 Hash 的历史记录必须保持缺失形态，不能被审查上下文补成有效证据
      ...(seedHash === undefined ? {} : { contentHash: seedHash }),
    },
  );

  const reviewer = createReviewer({ config, store, onEvent: () => {} });
  // 用全文复检模式：diff 缺少 @@ 头时覆盖行为空，会走 coverage=0 的提前返回，
  // 无法真正验证 Hash 保守分支，因此这里直接给完整内容
  const summary = await reviewer.reviewChange({ file: 'src/a.js', content });
  const after = store.listFindings({ file: 'src/a.js', limit: 10 });
  return { ws, config, store, summary, seeded, after };
}

function byMessage(after, tag) {
  return after.find((f) => f.message === `R06 历史问题 ${tag}`) || null;
}

test('R06 五态之一：Finding 与 Change 的 Hash 相同，不得自动关闭', async () => {
  const content = 'const keep = 1;\n';
  const r = await seedThenReview({ tag: 'same', content, seedHash: contentHash(content) });
  try {
    assert.equal(r.seeded.created.length, 1);
    const one = byMessage(r.after, 'same');
    assert.ok(one, 'Finding 必须仍然存在');
    assert.equal(one.status, FINDING_STATUS.OPEN, 'Hash 相同无法证明问题已消失，不得关闭');
    assert.equal(r.summary.resolved, 0, 'resolved 列表必须为空，不能悄悄计入关闭数');
  } finally {
    r.store.close?.();
    rmTmp(r.ws);
  }
});

test('R06 五态之二：历史 Finding 缺少 Hash，不得自动关闭', async () => {
  const content = 'const keep = 2;\n';
  const r = await seedThenReview({ tag: 'nofindhash', content, seedHash: undefined });
  try {
    const one = byMessage(r.after, 'nofindhash');
    assert.ok(one);
    assert.equal(one.status, FINDING_STATUS.OPEN, '历史 Finding 缺 Hash 时证据不足，必须保留');
    assert.equal(one.contentHash ?? null, null, '缺失字段不得被伪造成有效 Hash');
    assert.equal(r.summary.resolved, 0);
  } finally {
    r.store.close?.();
    rmTmp(r.ws);
  }
});

test('R06 五态之三：Change 无法证明内容 Hash（内容为空），不得自动关闭', async () => {
  const ws = mkTmp('nochangehash');
  const config = mkConfig(ws);
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'const keep = 3;\n', 'utf8');
  const store = new Store(config.dataDir);
  try {
    const seq = store.nextSeq();
    const change = store.recordChange({
      id: 'c-nochangehash',
      file: 'src/a.js',
      repo: null,
      rootPath: ws,
      seq,
      contentHash: contentHash('const keep = 3;\n'),
      ts: Date.now(),
    });
    store.upsertFindings(
      [
        {
          file: 'src/a.js',
          line: 1,
          severity: 'major',
          category: 'logic',
          rule: 'r06-nochangehash',
          message: 'R06 历史问题 nochangehash',
          source: 'heuristic',
          contentHash: 'stale-hash-different',
        },
      ],
      { changeId: change.id, repo: null, rootPath: ws, seq, contentHash: contentHash('const keep = 3;\n') },
    );
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    // 既没有 content 也没有 diff：命中 coverage=0 的保守分支，无法证明内容已变化
    const summary = await reviewer.reviewChange({ file: 'src/a.js' });
    const after = store.listFindings({ file: 'src/a.js', limit: 10 });
    const one = byMessage(after, 'nochangehash');
    assert.ok(one);
    assert.equal(one.status, FINDING_STATUS.OPEN, '无法证明内容变化时不得关闭');
    assert.equal(summary.resolved, 0);
  } finally {
    store.close?.();
    rmTmp(ws);
  }
});

test('R06 五态之四：Hash 不同但审查引擎失败，不得自动关闭', async () => {
  const ws = mkTmp('llmfail');
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"boom"}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const config = mkConfig(ws, {
    llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl: `http://127.0.0.1:${port}/v1`, timeoutMs: 5000 },
  });
  const store = new Store(config.dataDir);
  try {
    const content = 'const v = 1;\n// TODO: 尚未实现\n';
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), content, 'utf8');
    const seq = store.nextSeq();
    const change = store.recordChange({
      id: 'c-llmfail',
      file: 'src/a.js',
      repo: null,
      rootPath: ws,
      seq,
      contentHash: 'historical-hash',
      ts: Date.now(),
    });
    store.upsertFindings(
      [
        {
          file: 'src/a.js',
          line: 2,
          severity: 'major',
          category: 'logic',
          rule: 'r06-llmfail',
          message: 'R06 历史问题 llmfail',
          source: 'llm',
          contentHash: 'historical-hash',
        },
      ],
      { changeId: change.id, repo: null, rootPath: ws, seq, contentHash: 'historical-hash' },
    );
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    const summary = await reviewer.reviewChange({ file: 'src/a.js', content, diff: `+${content}` });
    const after = store.listFindings({ file: 'src/a.js', limit: 10 });
    const one = byMessage(after, 'llmfail');
    assert.ok(one);
    assert.equal(one.status, FINDING_STATUS.OPEN, 'LLM 引擎失败时审查回合不完整，Hash 不同也不能关闭');
    assert.equal(summary.resolved, 0);
    const engines = summary.engines || {};
    assert.notEqual(engines.llm, 'complete', 'HTTP 500 不得记为 complete');
    assert.notEqual(summary.turnStatus, 'complete', '有引擎失败时整轮审查不得记为完整');
  } finally {
    store.close?.();
    await new Promise((resolve) => server.close(resolve));
    rmTmp(ws);
  }
});

test('R06 五态之五：Hash 不同且完整有效审查未复现时，原有自动关闭逻辑正常工作', async () => {
  const content = 'const v = 1;\n';
  const r = await seedThenReview({ tag: 'diffhash', content, seedHash: 'historical-old-hash' });
  try {
    const one = byMessage(r.after, 'diffhash');
    assert.ok(one);
    assert.ok(
      [FINDING_STATUS.FIXED, FINDING_STATUS.PENDING_VERIFICATION].includes(one.status),
      `Hash 明确不同 + 完整审查 + 覆盖范围内未复现，才允许关闭，实际状态 ${one.status}`,
    );
    // minor 严重度走直接关闭；major 会进待验证队列，两者都属于「自动关闭判断正常推进」
    assert.equal(r.summary.resolved + r.summary.pendingVerification, 1);
    const closed = [...r.summary.resolvedFindings, ...r.summary.pendingVerificationFindings];
    assert.equal(closed.length, 1);
    assert.equal(closed[0].rule, 'r06-diffhash', '关闭的必须是被判定为未复现的那条 Finding');
  } finally {
    r.store.close?.();
    rmTmp(r.ws);
  }
});

test('R06 边界：Hash 不同但填写的是当前 Hash（相同），仍不得关闭', async () => {
  const content = 'const v = 2;\n// FIXME: 别动\n';
  const r = await seedThenReview({ tag: 'sameline2', content, seedHash: contentHash(content), seedLine: 2 });
  try {
    const one = byMessage(r.after, 'sameline2');
    assert.ok(one);
    assert.equal(one.status, FINDING_STATUS.OPEN, '同内容再次审查不能用来关闭任何 Finding');
    assert.equal(r.summary.resolved, 0);
  } finally {
    r.store.close?.();
    rmTmp(r.ws);
  }
});
