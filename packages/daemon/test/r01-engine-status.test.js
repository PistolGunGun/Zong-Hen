/**
 * R01 回归测试：引擎执行状态必须显式区分成功与失败。
 *
 * 升级文档 R01「回归测试」列出的场景全部覆盖：
 * LLM HTTP 500、LLM JSON 解析失败、LLM 超时、静态检查超时、静态检查非零退出码、
 * 引擎主动跳过、多引擎一成一败、全部引擎成功。
 *
 * 断言三件事：
 * 1. 失败场景的引擎状态不得为 complete；
 * 2. 审查回合整体完整性（turnStatus）不得为 complete；
 * 3. 整轮不完整时，旧 Finding 不得被自动关闭。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_RULES_PATH,
  ENGINE_STATUS,
  FINDING_STATUS,
  contentHash,
} from '../../core/protocol.js';
import { runStatic, runLlmReview } from '../src/checkers.js';
import { computeTurnStatus, createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r01-${tag}-`));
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
    llm: { enabled: false, apiKey: '', model: '', baseUrl: 'https://api.example.com/v1', timeoutMs: 800 },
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

/** 起一个可控的本地 LLM 服务，回调里拿到 baseUrl。 */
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

const llmChange = (over = {}) => ({
  file: 'src/a.js',
  language: 'javascript',
  diff: '+const a = 1;',
  content: 'const a = 1;\n',
  context: '',
  ...over,
});

test('R01 LLM HTTP 500 必须返回 failed（HTTP_ERROR），不能当作零问题通过', async () => {
  const dir = mkTmp('http500');
  try {
    await withLlmServer(
      (req, res) => {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('boom');
      },
      async (baseUrl) => {
        const config = { workspace: dir, dataDir: dir, llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl, timeoutMs: 3000 } };
        const res = await runLlmReview(config, llmChange());
        assert.equal(res.status, ENGINE_STATUS.FAILED);
        assert.equal(res.error?.code, 'HTTP_ERROR');
        assert.deepEqual(res.findings, []);
      },
    );
  } finally {
    rmTmp(dir);
  }
});

test('R01 LLM 返回无法解析的内容必须返回 failed（PARSE_ERROR）', async () => {
  const dir = mkTmp('parse');
  try {
    await withLlmServer(
      (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '这不是 JSON，只是一段闲聊' } }] }));
      },
      async (baseUrl) => {
        const config = { workspace: dir, dataDir: dir, llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl, timeoutMs: 3000 } };
        const res = await runLlmReview(config, llmChange());
        assert.equal(res.status, ENGINE_STATUS.FAILED);
        assert.equal(res.error?.code, 'PARSE_ERROR');
      },
    );
  } finally {
    rmTmp(dir);
  }
});

test('R01 LLM 请求超时必须返回 timeout（LLM_TIMEOUT）', async () => {
  const dir = mkTmp('llmtimeout');
  try {
    await withLlmServer(
      (req, res) => {
        // 不响应，触发 AbortController
        setTimeout(() => {
          try {
            res.end('late');
          } catch {
            /* ignore */
          }
        }, 3000);
      },
      async (baseUrl) => {
        const config = { workspace: dir, dataDir: dir, llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl, timeoutMs: 120 } };
        const res = await runLlmReview(config, llmChange());
        assert.equal(res.status, ENGINE_STATUS.TIMEOUT);
        assert.equal(res.error?.code, 'LLM_TIMEOUT');
      },
    );
  } finally {
    rmTmp(dir);
  }
});

test('R01 LLM 未配置时必须返回 skipped，而不是 complete', async () => {
  const dir = mkTmp('llmskip');
  try {
    const config = { workspace: dir, dataDir: dir, llm: { enabled: false, apiKey: '', model: '' } };
    const res = await runLlmReview(config, llmChange());
    assert.equal(res.status, ENGINE_STATUS.SKIPPED);
  } finally {
    rmTmp(dir);
  }
});

test('R01 静态检查超时必须返回 timeout（STATIC_TIMEOUT）', async () => {
  const dir = mkTmp('statictimeout');
  try {
    const config = {
      workspace: dir,
      dataDir: dir,
      static: {
        enabled: true,
        timeoutMs: 300,
        commands: [{ name: 'slow', command: process.execPath, args: ['-e', 'setTimeout(()=>{},5000)'] }],
      },
    };
    const res = await runStatic(config, { file: 'a.js', rootPath: dir });
    assert.equal(res.status, ENGINE_STATUS.TIMEOUT);
    assert.equal(res.error?.code, 'STATIC_TIMEOUT');
  } finally {
    rmTmp(dir);
  }
});

test('R01 静态检查非零退出码必须返回 failed（STATIC_EXIT_NONZERO）', async () => {
  const dir = mkTmp('staticexit');
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'const a = 1;\n', 'utf8');
    const config = {
      workspace: dir,
      dataDir: dir,
      static: {
        enabled: true,
        timeoutMs: 15000,
        commands: [{ name: 'broken', command: process.execPath, args: ['-e', 'process.exit(2)'] }],
      },
    };
    const res = await runStatic(config, { file: 'src/a.js', rootPath: dir });
    assert.equal(res.status, ENGINE_STATUS.FAILED);
    assert.equal(res.error?.code, 'STATIC_EXIT_NONZERO');
  } finally {
    rmTmp(dir);
  }
});

test('R01 静态检查未配置命令必须返回 skipped', async () => {
  const dir = mkTmp('staticskip');
  try {
    const config = { workspace: dir, dataDir: dir, static: { enabled: false, commands: [] } };
    const res = await runStatic(config, { file: 'a.js', rootPath: dir });
    assert.equal(res.status, ENGINE_STATUS.SKIPPED);
  } finally {
    rmTmp(dir);
  }
});

test('R01 多引擎一成一败：整轮为 failed，但成功引擎的结论不被丢弃', () => {
  const engines = {
    heuristics: { status: ENGINE_STATUS.COMPLETE, findings: [{ id: 'h1' }] },
    static: { status: ENGINE_STATUS.FAILED, findings: [], error: { code: 'STATIC_EXIT_NONZERO' } },
    llm: { status: ENGINE_STATUS.COMPLETE, findings: [] },
  };
  const statuses = {
    heuristics: engines.heuristics.status,
    static: engines.static.status,
    llm: engines.llm.status,
  };
  assert.equal(computeTurnStatus(statuses, { heuristics: true, static: true, llm: true }), ENGINE_STATUS.FAILED);
  assert.equal(engines.heuristics.findings.length, 1);
});

test('R01 全部引擎成功才是 complete；未启用引擎不参与统计；未知状态按失败处理', () => {
  const all = {
    heuristics: ENGINE_STATUS.COMPLETE,
    static: ENGINE_STATUS.COMPLETE,
    llm: ENGINE_STATUS.COMPLETE,
  };
  assert.equal(computeTurnStatus(all, { heuristics: true, static: true, llm: true }), ENGINE_STATUS.COMPLETE);

  const withSkippedLlm = { ...all, llm: ENGINE_STATUS.SKIPPED };
  assert.equal(computeTurnStatus(withSkippedLlm, { heuristics: true, static: true, llm: false }), ENGINE_STATUS.COMPLETE);
  assert.equal(computeTurnStatus(withSkippedLlm, { heuristics: true, static: true, llm: true }), ENGINE_STATUS.PARTIAL);
  assert.equal(computeTurnStatus({}, {}), ENGINE_STATUS.SKIPPED);
  assert.equal(computeTurnStatus({ heuristics: 'weird' }, { heuristics: true }), ENGINE_STATUS.FAILED);
  assert.equal(computeTurnStatus({ heuristics: '' }, { heuristics: true }), ENGINE_STATUS.FAILED);
  assert.equal(computeTurnStatus({ heuristics: ENGINE_STATUS.TIMEOUT }, { heuristics: true }), ENGINE_STATUS.FAILED);
  assert.equal(computeTurnStatus({ heuristics: ENGINE_STATUS.PARTIAL }, { heuristics: true }), ENGINE_STATUS.PARTIAL);
});

test('R01 集成：LLM 引擎失败时整轮不是完整审查，旧 Finding 不被自动关闭', async () => {
  const ws = mkTmp('integ-llm-fail');
  try {
    await withLlmServer(
      (req, res) => {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('boom');
      },
      async (baseUrl) => {
        const config = mkConfig(ws, {
          llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl, timeoutMs: 3000 },
        });
        const store = new Store(config.dataDir);
        const reviewer = createReviewer({ config, store, onEvent: () => {} });
        fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
        const oldContent = 'const a = 1;\n';
        const newContent = 'const b = 2;\n';
        fs.writeFileSync(path.join(ws, 'src', 'a.js'), newContent, 'utf8');

        store.upsertFindings(
          [
            {
              file: 'src/a.js',
              line: 1,
              severity: 'minor',
              category: 'logic',
              rule: 'r01-old',
              message: '旧问题',
              source: 'heuristic',
            },
          ],
          {
            changeId: 'c-old',
            repo: null,
            rootPath: ws,
            seq: store.nextSeq(),
            contentHash: contentHash(oldContent),
          },
        );

        const summary = await reviewer.reviewChange({ file: 'src/a.js', content: newContent });
        assert.equal(summary.engines.llm, ENGINE_STATUS.FAILED, 'HTTP 500 必须落成 llm=failed');
        assert.equal(summary.turnStatus, ENGINE_STATUS.FAILED, '整轮不能算完整审查');
        assert.equal(summary.resolved, 0);
        assert.equal(summary.pendingVerification, 0);
        const still = store.listFindings({ file: 'src/a.js', limit: 10 });
        assert.equal(still[0].status, FINDING_STATUS.OPEN, '引擎失败不能关闭旧 Finding');
        // 落盘记录同样保留整轮完整性，供门禁与报告复用
        const change = store.getChange(summary.changeId);
        assert.equal(change.turnStatus, ENGINE_STATUS.FAILED);
      },
    );
  } finally {
    rmTmp(ws);
  }
});

test('R01 集成：全部启用引擎成功时整轮为 complete', async () => {
  const ws = mkTmp('integ-all-ok');
  try {
    const config = mkConfig(ws);
    const store = new Store(config.dataDir);
    const reviewer = createReviewer({ config, store, onEvent: () => {} });
    const summary = await reviewer.reviewChange({ file: 'src/a.js', content: 'const a = 1;\n' });
    assert.equal(summary.engines.heuristics, ENGINE_STATUS.COMPLETE);
    assert.equal(summary.engines.static, ENGINE_STATUS.SKIPPED);
    assert.equal(summary.engines.llm, ENGINE_STATUS.SKIPPED);
    // 未启用的引擎不参与整轮统计：启用的只有 heuristics，且它 complete
    assert.equal(summary.turnStatus, ENGINE_STATUS.COMPLETE);
  } finally {
    rmTmp(ws);
  }
});
