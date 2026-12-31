import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PORT, DEFAULT_RULES_PATH, FINDING_STATUS, RULES_MARKER_BEGIN } from '../../core/protocol.js';
import { loadConfig } from '../src/config.js';
import { engineStatus } from '../src/engines.js';
import { Store } from '../src/store.js';
import { createReviewer } from '../src/reviewer.js';
import { createServer } from '../src/server.js';

// ---------------- 工具函数 ----------------

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-${tag}-`));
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
    worktree: { enabled: false },
    verify: { enabled: false },
    providers: { default: 'trae' },
    context: { enabled: false, radius: 0, maxChars: 4000 },
    ...overrides,
  };
}

function startDaemon(config) {
  const store = new Store(config.dataDir);
  const events = [];
  const reviewer = createReviewer({ config, store, onEvent: (e) => events.push(e) });
  const server = createServer({ config, store, reviewer }).server;
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base,
        store,
        events,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

async function call(base, pathname, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['x-zonghen-token'] = token;
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

const DIFF = [
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,2 +1,3 @@',
  ' const a = 1;',
  '+const b = 2;',
  ' const c = 3;',
  '',
].join('\n');

// ---------------- 引擎就绪判定（纯函数） ----------------

test('engineStatus：默认 B 通道开启、D 通道未配置', () => {
  const status = engineStatus(mkConfig(mkTmp('engine-plain')));
  assert.equal(status.heuristics, true);
  assert.equal(status.static, false);
  assert.deepEqual(status.assistant, { enabled: true, ready: true });
  assert.equal(status.llmApi.enabled, false);
  assert.equal(status.llmApi.ready, false);
});

test('engineStatus：D 通道 ready 需要 enabled + apiKey + model 三者齐备', () => {
  const ws = mkTmp('engine-llm');
  const base = () => mkConfig(ws, { llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl: 'https://x/v1' } });

  assert.equal(engineStatus(base()).llmApi.ready, true);

  const noKey = engineStatus(mkConfig(ws, { llm: { enabled: true, apiKey: '', model: 'm' } }));
  assert.equal(noKey.llmApi.ready, false);
  assert.match(noKey.llmApi.reason, /apiKey/);

  const noModel = engineStatus(mkConfig(ws, { llm: { enabled: true, apiKey: 'k', model: '' } }));
  assert.equal(noModel.llmApi.ready, false);
  assert.match(noModel.llmApi.reason, /model/);

  const off = engineStatus(mkConfig(ws, { llm: { enabled: false, apiKey: 'k', model: 'm' } }));
  assert.equal(off.llmApi.ready, false);
  assert.match(off.llmApi.reason, /未启用/);
});

test('engineStatus：B 通道关闭时 ready 同步为 false', () => {
  const status = engineStatus(mkConfig(mkTmp('engine-assistant-off'), { assistant: { enabled: false } }));
  assert.deepEqual(status.assistant, { enabled: false, ready: false });
});

test('loadConfig：ZONGHEN_ASSISTANT_ENGINE 环境变量可覆盖配置', () => {
  const ws = mkTmp('config-env');
  const prev = process.env.ZONGHEN_ASSISTANT_ENGINE;
  try {
    delete process.env.ZONGHEN_ASSISTANT_ENGINE;
    assert.equal(loadConfig(ws).assistant.enabled, true);

    process.env.ZONGHEN_ASSISTANT_ENGINE = '0';
    assert.equal(loadConfig(ws).assistant.enabled, false);

    process.env.ZONGHEN_ASSISTANT_ENGINE = '1';
    assert.equal(loadConfig(ws).assistant.enabled, true);

    // 配置文件里显式关闭，环境变量置 1 时以环境变量为准
    fs.mkdirSync(path.join(ws, '.zonghen'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, '.zonghen', 'config.json'),
      JSON.stringify({ assistant: { enabled: false } }),
      'utf8',
    );
    assert.equal(loadConfig(ws).assistant.enabled, true);
    delete process.env.ZONGHEN_ASSISTANT_ENGINE;
    assert.equal(loadConfig(ws).assistant.enabled, false);
  } finally {
    if (prev === undefined) delete process.env.ZONGHEN_ASSISTANT_ENGINE;
    else process.env.ZONGHEN_ASSISTANT_ENGINE = prev;
    rmTmp(ws);
  }
});

// ---------------- GET /api/engines ----------------

test('GET /api/engines：返回四路引擎状态，且沿用 token 鉴权', async () => {
  const ws = mkTmp('api-engines');
  const daemon = await startDaemon(mkConfig(ws, { token: 'secret' }));
  try {
    const denied = await call(daemon.base, '/api/engines');
    assert.equal(denied.status, 401);

    const res = await call(daemon.base, '/api/engines', { token: 'secret' });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(typeof res.json.heuristics, 'boolean');
    assert.equal(typeof res.json.static, 'boolean');
    assert.deepEqual(res.json.assistant, { enabled: true, ready: true });
    assert.equal(res.json.llmApi.enabled, false);
    assert.equal(res.json.llmApi.ready, false);
    assert.equal(res.json.llmApi.model, '');
    assert.ok('reason' in res.json.llmApi);
  } finally {
    await daemon.close();
    rmTmp(ws);
  }
});

// ---------------- POST /api/findings ----------------

test('POST /api/findings：assistant 关闭时返回 403 且不入库', async () => {
  const ws = mkTmp('inject-off');
  const daemon = await startDaemon(mkConfig(ws, { assistant: { enabled: false } }));
  try {
    const res = await call(daemon.base, '/api/findings', {
      method: 'POST',
      body: {
        file: 'src/a.js',
        findings: [{ line: 2, severity: 'major', category: 'logic', message: 'x' }],
      },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'assistant_disabled');
    assert.equal(daemon.store.listFindings({ limit: 50 }).length, 0);
  } finally {
    await daemon.close();
    rmTmp(ws);
  }
});

test('POST /api/findings：鉴权失败返回 401', async () => {
  const ws = mkTmp('inject-auth');
  const daemon = await startDaemon(mkConfig(ws, { token: 'secret' }));
  try {
    const res = await call(daemon.base, '/api/findings', {
      method: 'POST',
      body: { file: 'src/a.js', findings: [{ severity: 'major', category: 'logic', message: 'x' }] },
    });
    assert.equal(res.status, 401);
    assert.equal(daemon.store.listFindings({ limit: 50 }).length, 0);

    const ok = await call(daemon.base, '/api/findings', {
      method: 'POST',
      token: 'secret',
      body: { file: 'src/a.js', findings: [{ severity: 'major', category: 'logic', message: 'x' }] },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.created, 1);
  } finally {
    await daemon.close();
    rmTmp(ws);
  }
});

test('POST /api/findings：注入后入库、回灌规则文件、门禁拦截、广播 findings 事件', async () => {
  const ws = mkTmp('inject-flow');
  const config = mkConfig(ws);
  const daemon = await startDaemon(config);
  try {
    const message = 'JWT 校验里把算法固定成了 HS256 以外的值，存在算法混淆风险';
    const res = await call(daemon.base, '/api/findings', {
      method: 'POST',
      body: {
        file: 'src/auth.js',
        findings: [
          {
            line: 12,
            severity: 'blocker',
            category: 'security',
            message,
            suggestion: '显式白名单校验 alg',
            ruleId: 'Auth-Alg-Confusion',
          },
        ],
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.created, 1);
    assert.equal(res.json.updated, 0);
    assert.equal(res.json.skipped, 0);
    assert.equal(res.json.findings.length, 1);

    // 入库：来源为 assistant，ruleId 归一化为小写 rule
    const stored = daemon.store.listFindings({ status: FINDING_STATUS.OPEN, limit: 50 });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].source, 'assistant');
    assert.equal(stored[0].rule, 'auth-alg-confusion');
    assert.equal(stored[0].severity, 'blocker');
    assert.equal(stored[0].status, FINDING_STATUS.OPEN);

    // 规则回灌
    const rulesFile = path.join(ws, DEFAULT_RULES_PATH);
    assert.ok(fs.existsSync(rulesFile), '规则文件应已生成');
    const rulesText = fs.readFileSync(rulesFile, 'utf8');
    assert.ok(rulesText.includes(RULES_MARKER_BEGIN));
    assert.ok(rulesText.includes(message));

    // 门禁：blocker 高于 blockOnSeverity=major，必须拦截
    const gate = await call(daemon.base, '/api/gate');
    assert.equal(gate.status, 200);
    assert.equal(gate.json.pass, false);
    assert.ok(gate.json.blocking.length >= 1);
    assert.equal(gate.json.blocking[0].severity, 'blocker');

    // SSE 广播
    const evt = daemon.events.find((e) => e.type === 'findings' && e.file === 'src/auth.js');
    assert.ok(evt, '应广播 findings 事件');
    assert.equal(evt.summary.source, 'assistant');
  } finally {
    await daemon.close();
    rmTmp(ws);
  }
});

test('POST /api/findings：重复提交同指纹只更新不新增', async () => {
  const ws = mkTmp('inject-dedupe');
  const daemon = await startDaemon(mkConfig(ws));
  const payload = {
    file: 'src/a.js',
    findings: [{ line: 7, severity: 'major', category: 'logic', message: '空指针未判空' }],
  };
  try {
    const first = await call(daemon.base, '/api/findings', { method: 'POST', body: payload });
    assert.equal(first.json.created, 1);

    const second = await call(daemon.base, '/api/findings', { method: 'POST', body: payload });
    assert.equal(second.status, 200);
    assert.equal(second.json.created, 0);
    assert.equal(second.json.updated, 1);
    assert.equal(daemon.store.listFindings({ limit: 50 }).length, 1);

    // 行号落在同一 5 行聚簇、消息大小写/空白差异，也应视为同一条
    const third = await call(daemon.base, '/api/findings', {
      method: 'POST',
      body: {
        file: 'src/a.js',
        findings: [{ line: 9, severity: 'major', category: 'logic', message: '  空指针未判空  ' }],
      },
    });
    assert.equal(third.json.created, 0);
    assert.equal(third.json.updated, 1);
    assert.equal(daemon.store.listFindings({ limit: 50 }).length, 1);
  } finally {
    await daemon.close();
    rmTmp(ws);
  }
});

test('POST /api/findings：非法 severity / 非法 category / 缺字段 / 空数组均返回 400', async () => {
  const ws = mkTmp('inject-invalid');
  const daemon = await startDaemon(mkConfig(ws));
  try {
    const cases = [
      { file: 'src/a.js', findings: [{ severity: 'critical', category: 'logic', message: 'x' }] },
      { file: 'src/a.js', findings: [{ severity: 'major', category: 'unknown', message: 'x' }] },
      { file: 'src/a.js', findings: [{ severity: 'major', category: 'logic' }] },
      { file: 'src/a.js', findings: [] },
      { findings: [{ severity: 'major', category: 'logic', message: 'x' }] },
      { file: 'src/a.js', findings: [{ severity: 'major', category: 'logic', message: 'x', line: -3 }] },
    ];
    for (const body of cases) {
      const res = await call(daemon.base, '/api/findings', { method: 'POST', body });
      assert.equal(res.status, 400, `应拒绝：${JSON.stringify(body)}`);
      assert.equal(res.json.ok, false);
    }
    assert.equal(daemon.store.listFindings({ limit: 50 }).length, 0);
  } finally {
    await daemon.close();
    rmTmp(ws);
  }
});

test('POST /api/findings：B 通道注入的结论不参与自动闭环，未复现也不会被关闭', async () => {
  const ws = mkTmp('inject-resolve');
  const daemon = await startDaemon(mkConfig(ws));
  try {
    const change = await call(daemon.base, '/api/changes', {
      method: 'POST',
      body: { file: 'src/a.js', diff: DIFF },
    });
    assert.equal(change.status, 200);
    const changeId = change.json.changeId;

    const first = await call(daemon.base, '/api/findings', {
      method: 'POST',
      body: {
        changeId,
        file: 'src/a.js',
        findings: [{ line: 2, severity: 'major', category: 'logic', message: '边界条件判断写反了' }],
      },
    });
    assert.equal(first.json.created, 1);
    assert.equal(first.json.resolved, 0);

    // 同一覆盖行换成另一条结论：外部注入来源无法由本地引擎复现，上一条必须保持 open
    const second = await call(daemon.base, '/api/findings', {
      method: 'POST',
      body: {
        changeId,
        file: 'src/a.js',
        findings: [{ line: 2, severity: 'major', category: 'logic', message: '漏了对 null 的分支处理' }],
      },
    });
    assert.equal(second.json.created, 1);
    assert.equal(second.json.resolved, 0);

    const open = daemon.store.listFindings({ status: FINDING_STATUS.OPEN, limit: 50 });
    assert.equal(open.length, 2);
    const fixed = daemon.store.listFindings({ status: FINDING_STATUS.FIXED, limit: 50 });
    assert.equal(fixed.length, 0);
  } finally {
    await daemon.close();
    rmTmp(ws);
  }
});

test('现有接口未被影响：/health 与 GET /api/findings 行为保持不变', async () => {
  const ws = mkTmp('regress');
  const daemon = await startDaemon(mkConfig(ws));
  try {
    const health = await call(daemon.base, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(typeof health.json.llmEnabled, 'boolean');

    await call(daemon.base, '/api/findings', {
      method: 'POST',
      body: { file: 'src/a.js', findings: [{ severity: 'nit', category: 'style', message: '命名不规范' }] },
    });
    const list = await call(daemon.base, '/api/findings');
    assert.equal(list.status, 200);
    assert.equal(list.json.ok, true);
    assert.equal(list.json.count, 1);
    assert.ok(Array.isArray(list.json.findings));
  } finally {
    await daemon.close();
    rmTmp(ws);
  }
});

// 防止误连真实 daemon：测试全程使用随机端口
assert.ok(DEFAULT_PORT > 0);
