/**
 * R04 回归测试：Daemon 重启后审查序号必须单调递增。
 *
 * 修复点：Store._replay() 必须从所有历史来源（Finding.lastSeenSeq、Change.seq、Change.lastSeenSeq）
 * 恢复最大序号，并保证 nextSeq() 永远大于历史最大值；历史缺失/脏数据不得阻断启动。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_RULES_PATH, ENGINE_STATUS, FINDING_STATUS, contentHash } from '../../core/protocol.js';
import { createReviewer } from '../src/reviewer.js';
import { STORE_READ_STATE, STORE_STATE, Store, StoreUnavailableError } from '../src/store.js';

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r04-${tag}-`));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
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

const findingAt = (line, rule, hash, extra = {}) => ({
  file: 'src/a.js',
  line,
  severity: 'minor',
  category: 'logic',
  rule,
  message: `${rule} 的问题`,
  source: 'heuristic',
  contentHash: hash,
  ...extra,
});

test('R04 重启后 nextSeq 必须大于历史最大 Finding.lastSeenSeq', () => {
  const ws = mkTmp('finding-seq');
  try {
    const config = mkConfig(ws);
    const first = new Store(config.dataDir);
    // 历史回合把序号推到 250
    first._seq = 249;
    const seq = first.nextSeq();
    assert.equal(seq, 250);
    first.upsertFindings([findingAt(1, 'r04-a', contentHash('old'))], {
      changeId: 'c-250',
      repo: null,
      rootPath: ws,
      seq,
      contentHash: contentHash('old'),
    });
    const before = first.listFindings({ limit: 10 });
    assert.equal(before[0].lastSeenSeq, 250);

    // 模拟 Daemon 重启：同一 dataDir 重新构造 Store
    const second = new Store(config.dataDir);
    const next = second.nextSeq();
    assert.ok(next > 250, `重启后新序号必须大于历史最大序号，实际 ${next}`);
  } finally {
    rmTmp(ws);
  }
});

test('R04 只从 Change.seq 恢复也能生效（历史 Finding 没有 lastSeenSeq）', () => {
  const ws = mkTmp('change-seq');
  try {
    const config = mkConfig(ws);
    const first = new Store(config.dataDir);
    first.recordChange({ id: 'c-big', file: 'src/b.js', seq: 900, contentHash: 'h' });
    const second = new Store(config.dataDir);
    assert.ok(second.nextSeq() > 900);
  } finally {
    rmTmp(ws);
  }
});

test('R04 只从 Change.lastSeenSeq 恢复也能生效', () => {
  const ws = mkTmp('change-lastseen');
  try {
    const config = mkConfig(ws);
    const first = new Store(config.dataDir);
    first.recordChange({ id: 'c-ls', file: 'src/c.js', lastSeenSeq: 777 });
    const second = new Store(config.dataDir);
    assert.ok(second.nextSeq() > 777);
  } finally {
    rmTmp(ws);
  }
});

test('R04 空 Store 从 1 开始；缺失 seq 与损坏记录不阻断启动', () => {
  const ws = mkTmp('dirty');
  try {
    const config = mkConfig(ws);
    const empty = new Store(config.dataDir);
    assert.equal(empty.nextSeq(), 1);

    // 脏数据：非法 JSON 行、负数、字符串、null、缺 seq
    fs.appendFileSync(path.join(config.dataDir, 'findings.jsonl'), '{not json}\n', 'utf8');
    fs.appendFileSync(
      path.join(config.dataDir, 'findings.jsonl'),
      JSON.stringify({ id: 'f1', message: '无序号历史问题', file: 'src/d.js', line: 1 }) + '\n',
      'utf8',
    );
    fs.appendFileSync(
      path.join(config.dataDir, 'findings.jsonl'),
      JSON.stringify({ id: 'f2', message: '脏序号', lastSeenSeq: 'abc', file: 'src/d.js', line: 2 }) + '\n',
      'utf8',
    );
    fs.appendFileSync(
      path.join(config.dataDir, 'findings.jsonl'),
      JSON.stringify({ id: 'f3', message: '负数序号', lastSeenSeq: -5, file: 'src/d.js', line: 3 }) + '\n',
      'utf8',
    );
    fs.appendFileSync(
      path.join(config.dataDir, 'findings.jsonl'),
      JSON.stringify({ id: 'f4', message: '历史最大序号', lastSeenSeq: 420, file: 'src/d.js', line: 4 }) + '\n',
      'utf8',
    );
    fs.appendFileSync(path.join(config.dataDir, 'changes.jsonl'), 'broken-line\n', 'utf8');
    fs.appendFileSync(
      path.join(config.dataDir, 'changes.jsonl'),
      JSON.stringify({ id: 'c-null', file: 'src/d.js', seq: null }) + '\n',
      'utf8',
    );

    const reopened = new Store(config.dataDir);
    // R33-NEW-4：数据已判定 INVALID_DATA，历史最大序号无法可靠得知，
    // 此时 nextSeq() 必须失败关闭。旧断言 `seq > 0` 恰恰证明的是
    // 「数据已损坏，序号还能随便发」——那是把不可信数据当成可信的帮凶。
    assert.throws(() => reopened.nextSeq(), StoreUnavailableError, 'INVALID_DATA 下不得分配审查序号');
    // 拒绝必须无副作用：内存序号仍停在从历史恢复出的真实最大值（本用例为 420）
    assert.equal(reopened._seq, 420, '被拒绝的 nextSeq 不得推进内存序号');
    // 诊断入口必须始终可用，并显式说明降级原因
    const diag = reopened.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.INVALID_DATA);
    assert.equal(diag.changes, STORE_READ_STATE.INVALID_DATA);
    assert.equal(diag.storeState, STORE_STATE.DEGRADED_INVALID_DATA);
    assert.equal(diag.writable, false, '降级 Store 必须显式标注不可写');
    assert.equal(diag.indexed.findings, 4, '损坏行不得影响可解析的历史 Finding 的保留');
    assert.throws(() => reopened.listFindings({ file: 'src/d.js', limit: 10 }), StoreUnavailableError);

    // 修复数据后重新初始化：序号必须从真实历史最大值继续递增，而不是从 1 重来
    const repairedFindings = [
      JSON.stringify({ id: 'f1', message: '无序号历史问题', file: 'src/d.js', line: 1 }),
      JSON.stringify({ id: 'f2', message: '脏序号', lastSeenSeq: 'abc', file: 'src/d.js', line: 2 }),
      JSON.stringify({ id: 'f3', message: '负数序号', lastSeenSeq: -5, file: 'src/d.js', line: 3 }),
      JSON.stringify({ id: 'f4', message: '历史最大序号', lastSeenSeq: 420, file: 'src/d.js', line: 4 }),
    ].join('\n');
    fs.writeFileSync(path.join(config.dataDir, 'findings.jsonl'), `${repairedFindings}\n`, 'utf8');
    fs.writeFileSync(
      path.join(config.dataDir, 'changes.jsonl'),
      `${JSON.stringify({ id: 'c-null', file: 'src/d.js', seq: null })}\n`,
      'utf8',
    );
    const repaired = new Store(config.dataDir);
    assert.equal(repaired.readDiagnostics().storeState, STORE_STATE.READY);
    assert.equal(repaired.nextSeq(), 421, '修复后序号必须从真实历史最大值 420 继续递增');
  } finally {
    rmTmp(ws);
  }
});

test('R04 重启后新审查能正常更新历史 Finding，而不是被当成过期结果丢弃', async () => {
  const ws = mkTmp('update-after-restart');
  try {
    const config = mkConfig(ws);
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    // 历史 Finding 必须由真实引擎落下：指纹 = file|rule|message|lineBucket，
    // 用虚构 rule 手工造的数据永远匹配不到真实审查结果，那样的断言测不到 R04
    const content = '// TODO: 待补充实现\nconst a = 1;\n';
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), content, 'utf8');

    const first = new Store(config.dataDir);
    first._seq = 499;
    const firstReviewer = createReviewer({ config, store: first, onEvent: () => {} });
    const seeded = await firstReviewer.reviewChange({
      file: 'src/a.js',
      content,
      diff: '+// TODO: 待补充实现',
    });
    assert.equal(seeded.seq, 500, '历史回合序号必须推进到 500');
    assert.equal(seeded.created, 1, '历史回合必须落下一个真实 Finding');
    const seededFinding = first.listFindings({ file: 'src/a.js', limit: 10 })[0];
    assert.equal(seededFinding.lastSeenSeq, 500);

    // 模拟 Daemon 重启：同一 dataDir 重新构造 Store
    const second = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store: second, onEvent: () => {} });
    const summary = await reviewer.reviewChange({
      file: 'src/a.js',
      content,
      diff: '+// TODO: 待补充实现',
    });

    assert.equal(summary.stale, false, '重启后的新回合不能被误判为过期');
    assert.ok(summary.seq > 500, `新回合序号必须大于历史最大序号，实际 ${summary.seq}`);
    assert.equal(summary.updated, 1, '同指纹历史问题必须被正常更新');
    const after = second.listFindings({ file: 'src/a.js', limit: 10 });
    assert.equal(after[0].lastSeenSeq, summary.seq);
    assert.equal(after[0].status, FINDING_STATUS.OPEN);
  } finally {
    rmTmp(ws);
  }
});

test('R04 重启后新审查可以重新打开历史上已修复（FIXED）的问题', async () => {
  const ws = mkTmp('reopen');
  try {
    const config = mkConfig(ws);
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    const content = '// FIXME: 重启后必须能重开\nconst a = 1;\n';
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), content, 'utf8');

    const first = new Store(config.dataDir);
    first._seq = 300;
    const firstReviewer = createReviewer({ config, store: first, onEvent: () => {} });
    const seeded = await firstReviewer.reviewChange({
      file: 'src/a.js',
      content,
      diff: '+// FIXME: 重启后必须能重开',
    });
    assert.equal(seeded.created, 1, '历史回合必须落下一个真实 Finding');
    const seededFinding = first.listFindings({ file: 'src/a.js', limit: 10 })[0];
    first.setStatus(seededFinding.id, FINDING_STATUS.FIXED, { by: 'test' });

    const second = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store: second, onEvent: () => {} });
    const summary = await reviewer.reviewChange({
      file: 'src/a.js',
      content,
      diff: '+// FIXME: 重启后必须能重开',
    });
    assert.equal(summary.turnStatus, ENGINE_STATUS.COMPLETE);
    assert.ok(summary.seq > 301, `重启后新回合序号必须大于历史最大序号，实际 ${summary.seq}`);
    assert.equal(summary.reopened, 1, '重启后同一问题再次出现必须按回归重新打开');
    const after = second.listFindings({ file: 'src/a.js', limit: 10 });
    assert.equal(after[0].status, FINDING_STATUS.OPEN);
  } finally {
    rmTmp(ws);
  }
});
