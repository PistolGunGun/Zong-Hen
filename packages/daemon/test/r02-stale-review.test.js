/**
 * R02 回归测试：过期审查不得修改最新 Finding。
 *
 * 关键点：有效性判断必须发生在任何状态变更之前，且与写入处于同一临界区。
 * 本文件构造「旧回合慢、新回合快」的并发场景，验证：
 *  - 新回合的 Finding 正常写入；
 *  - 旧回合被判定为过期；
 *  - 旧回合不关闭、不覆盖、不改变新回合的 Finding；
 *  - 历史审查记录仍然保留。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_RULES_PATH, ENGINE_STATUS, FINDING_STATUS, contentHash } from '../../core/protocol.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r02-${tag}-`));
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

/** 起一个本地 LLM 服务，handler 内可执行副作用的回调。 */
async function withLlmServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const emptyLlm = (res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: '[]' } }] }));
};

const findingLlm = (res, finding) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify([finding]) } }] }));
};

test('R02 并发竞争：A（旧回合，慢，空结果）不得关闭 B（新回合）刚写入的 Finding', async () => {
  const ws = mkTmp('race');
  try {
    await withLlmServer(
      (req, res) => {
        // 请求体只用于等待 'end' 事件，缓存下来供本用例按内容区分调用来源
        let _requestBody = '';
        req.on('data', (c) => {
          _requestBody += c;
        });
        req.on('end', () => {
          // 借 A 的引擎执行窗口，模拟 B 回合已经完成：接管更大 seq 并写入自己的 Finding
          const bSeq = storeRef.nextSeq();
          const bChange = storeRef.recordChange({
            id: 'c-b-turn',
            file: 'src/a.js',
            repo: null,
            rootPath: ws,
            seq: bSeq,
            contentHash: contentHash('const b = 2;\n'),
            ts: Date.now(),
          });
          storeRef.upsertFindings(
            [
              {
                file: 'src/a.js',
                line: 1,
                severity: 'minor',
                category: 'logic',
                rule: 'r02-b-turn',
                message: 'B 回合发现的问题',
                source: 'heuristic',
                contentHash: contentHash('const b = 2;\n'),
              },
            ],
            {
              changeId: bChange.id,
              repo: null,
              rootPath: ws,
              seq: bSeq,
              contentHash: contentHash('const b = 2;\n'),
            },
          );
          emptyLlm(res);
        });
      },
      async (baseUrl) => {
        const config = mkConfig(ws, { llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl, timeoutMs: 3000 } });
        const store = new Store(config.dataDir);
        storeRef = store;
        const reviewer = createReviewer({ config, store, onEvent: () => {} });
        const content = 'const b = 2;\n';
        fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
        fs.writeFileSync(path.join(ws, 'src', 'a.js'), content, 'utf8');

        const aSummary = await reviewer.reviewChange({
          file: 'src/a.js',
          content,
          diff: '+const b = 2;',
        });

        // A 必须被判定为过期：superseded_by_newer_turn（不是靠 contentChanged 兜底）
        assert.equal(aSummary.stale, true, 'A 已被新回合接管，必须过期');
        assert.equal(aSummary.created, 0, '过期回合不得创建 Finding');
        assert.equal(aSummary.updated, 0, '过期回合不得更新 Finding');
        assert.equal(aSummary.resolved, 0, '过期回合不得关闭 Finding');
        const recorded = store.getChange(aSummary.changeId);
        assert.match(String(recorded.notes?.join('\n') || ''), /superseded_by_newer_turn/);

        // B 的 Finding 原样保留
        const findings = store.listFindings({ file: 'src/a.js', limit: 10 });
        assert.equal(findings.length, 1);
        assert.equal(findings[0].message, 'B 回合发现的问题', 'A 不得覆盖 B 的 Finding 内容');
        assert.equal(findings[0].status, FINDING_STATUS.OPEN, 'A 不得改变 B 的 Finding 状态');

        // 历史审查记录仍然保留（A 的回合必须留痕，供诊断）
        const changes = store.listChanges({ limit: 20 });
        assert.ok(changes.some((c) => c.id === aSummary.changeId));
        assert.ok(changes.some((c) => c.id === 'c-b-turn'));
      },
    );
  } finally {
    rmTmp(ws);
  }
});

let storeRef = null;

test('R02 审查期间代码再次变化：content_changed 过期，不写 Finding、不关闭旧问题', async () => {
  const ws = mkTmp('content-change');
  try {
    await withLlmServer(
      (req, res) => {
        // 请求体只用于等待 'end' 事件，缓存下来供本用例按内容区分调用来源
        let _requestBody = '';
        req.on('data', (c) => {
          _requestBody += c;
        });
        req.on('end', () => {
          // 引擎执行期间文件被再次保存：本轮结论针对的是旧代码
          fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'const b = 2;\n', 'utf8');
          emptyLlm(res);
        });
      },
      async (baseUrl) => {
        const config = mkConfig(ws, { llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl, timeoutMs: 3000 } });
        const store = new Store(config.dataDir);
        const reviewer = createReviewer({ config, store, onEvent: () => {} });
        const oldContent = 'const a = 1;\n';
        fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
        fs.writeFileSync(path.join(ws, 'src', 'a.js'), oldContent, 'utf8');

        store.upsertFindings(
          [
            {
              file: 'src/a.js',
              line: 1,
              severity: 'minor',
              category: 'logic',
              rule: 'r02-old',
              message: '旧问题',
              source: 'heuristic',
              contentHash: contentHash('const very-old = 0;\n'),
            },
          ],
          {
            changeId: 'c-old',
            repo: null,
            rootPath: ws,
            seq: store.nextSeq(),
            contentHash: contentHash('const very-old = 0;\n'),
          },
        );

        const summary = await reviewer.reviewChange({ file: 'src/a.js', content: oldContent, diff: '+const a = 1;' });
        assert.equal(summary.stale, true);
        assert.equal(summary.resolved, 0, '过期回合不得关闭 Finding');
        assert.match(summary.notes.join('\n'), /本回合结论已过期/);
        const old = store.listFindings({ file: 'src/a.js', limit: 10 });
        assert.equal(old[0].status, FINDING_STATUS.OPEN);
      },
    );
  } finally {
    rmTmp(ws);
  }
});

test('R02 不同文件的并发回合互不影响：两个文件各自写入 Finding', async () => {
  const ws = mkTmp('diff-file');
  try {
    let calls = 0;
    await withLlmServer(
      (req, res) => {
        // 请求体只用于等待 'end' 事件，缓存下来供本用例按内容区分调用来源
        let _requestBody = '';
        req.on('data', (c) => {
          _requestBody += c;
        });
        req.on('end', () => {
          calls += 1;
          const isSlow = _requestBody.includes('const a = 1;');
          const finding = isSlow
            ? { line: 1, severity: 'minor', category: 'logic', message: '文件 A 的问题' }
            : { line: 1, severity: 'minor', category: 'logic', message: '文件 B 的问题' };
          setTimeout(() => findingLlm(res, finding), isSlow ? 150 : 0);
        });
      },
      async (baseUrl) => {
        const config = mkConfig(ws, { llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl, timeoutMs: 3000 } });
        const store = new Store(config.dataDir);
        const reviewer = createReviewer({ config, store, onEvent: () => {} });
        fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
        fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'const a = 1;\n', 'utf8');
        fs.writeFileSync(path.join(ws, 'src', 'b.js'), 'const b = 2;\n', 'utf8');

        const [sa, sb] = await Promise.all([
          reviewer.reviewChange({ file: 'src/a.js', content: 'const a = 1;\n', diff: '+const a = 1;' }),
          reviewer.reviewChange({ file: 'src/b.js', content: 'const b = 2;\n', diff: '+const b = 2;' }),
        ]);
        assert.equal(calls, 2);
        assert.equal(sa.stale, false);
        assert.equal(sb.stale, false);
        assert.equal(sa.created, 1);
        assert.equal(sb.created, 1);
        const aFindings = store.listFindings({ file: 'src/a.js', limit: 10 });
        const bFindings = store.listFindings({ file: 'src/b.js', limit: 10 });
        assert.equal(aFindings[0].message, '文件 A 的问题');
        assert.equal(bFindings[0].message, '文件 B 的问题');
      },
    );
  } finally {
    rmTmp(ws);
  }
});

test('R02 相同 Hash 的重复审查不误判过期：引擎完整时按原逻辑处理', async () => {
  const ws = mkTmp('same-hash');
  try {
    const config = mkConfig(ws);
    const store = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    const content = 'const a = 1;\n';
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), content, 'utf8');
    const first = await reviewer.reviewChange({ file: 'src/a.js', content, diff: '+const a = 1;' });
    const second = await reviewer.reviewChange({ file: 'src/a.js', content, diff: '+const a = 1;' });
    assert.equal(first.stale, false);
    assert.equal(second.stale, false);
    assert.ok(second.turnStatus === ENGINE_STATUS.COMPLETE);
  } finally {
    rmTmp(ws);
  }
});

test('R02 多引擎部分失败：修好一半不算过期，但整轮不完整也就不关闭旧 Finding', async () => {
  const ws = mkTmp('partial');
  try {
    const config = mkConfig(ws, {
      static: {
        enabled: true,
        timeoutMs: 15000,
        commands: [{ name: 'broken', command: process.execPath, args: ['-e', 'process.exit(2)'] }],
      },
    });
    const store = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'const b = 2;\n', 'utf8');
    store.upsertFindings(
      [
        {
          file: 'src/a.js',
          line: 1,
          severity: 'minor',
          category: 'logic',
          rule: 'r02-partial-old',
          message: '旧问题',
          source: 'heuristic',
          contentHash: contentHash('const a = 1;\n'),
        },
      ],
      {
        changeId: 'c-old',
        repo: null,
        rootPath: ws,
        seq: store.nextSeq(),
        contentHash: contentHash('const a = 1;\n'),
      },
    );
    const summary = await reviewer.reviewChange({ file: 'src/a.js', content: 'const b = 2;\n', diff: '+const b = 2;' });
    assert.equal(summary.stale, false, '没有更新回合接管，不得误判过期');
    assert.equal(summary.engines.static, ENGINE_STATUS.FAILED);
    assert.equal(summary.turnStatus, ENGINE_STATUS.FAILED);
    assert.equal(summary.resolved, 0, '整轮不完整不得关闭旧 Finding');
    const left = store.listFindings({ file: 'src/a.js', limit: 10 });
    assert.equal(left[0].status, FINDING_STATUS.OPEN);
  } finally {
    rmTmp(ws);
  }
});
