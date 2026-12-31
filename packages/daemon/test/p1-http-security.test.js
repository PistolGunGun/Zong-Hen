import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';

function mkEnv(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-http-'));
  const workspace = path.join(root, 'ws');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const config = {
    workspace,
    dataDir,
    token: 'test-token',
    llm: { enabled: false, apiKey: '', model: '', baseUrl: '', maxDiffChars: 40000, timeoutMs: 5000 },
    budget: { maxConcurrentLlm: 2, maxLlmRequestsPerHour: 100, maxLlmTokensPerHour: 100000 },
    loop: { autoResolve: false },
    worktree: { enabled: false, dir: '.wt' },
    repos: { enabled: false, cacheTtlMs: 1000 },
    dispatch: { leaseMs: 60000 },
    gate: { blockOnSeverity: ['blocker', 'major'] },
    rules: {},
    cost: { pricePerInputToken: null, pricePerOutputToken: null, currency: 'USD' },
    ...overrides,
  };
  const store = new Store(dataDir);
  const reviewer = createReviewer({ config, store, onEvent: () => {} });
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const { server } = createServer({ config, store, reviewer, logger });
  return { config, store, reviewer, server, root };
}

async function withServer(env, fn) {
  await new Promise((resolve) => env.server.listen(0, '127.0.0.1', resolve));
  const { port } = env.server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => env.server.close(resolve));
  }
}

test('/health 暴露队列、任务、预算、成本与资源聚合，不泄露敏感字段', async () => {
  const env = mkEnv();
  await withServer(env, async (base) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(typeof body.review.queueLength, 'number');
    assert.equal(body.review.tasks.expired, 0);
    assert.equal(typeof body.budget.maxConcurrent, 'number');
    assert.equal(typeof body.resources.rssMb, 'number');
    const text = JSON.stringify(body);
    assert.ok(!text.includes('test-token'), '健康接口不得回显鉴权令牌');
    assert.ok(!text.includes(env.config.llm.apiKey || '<<none>>'));
  });
});

test('CORS 只对本机 Origin 回显，外部站点拿不到 allow-origin', async () => {
  const env = mkEnv();
  await withServer(env, async (base) => {
    const evil = await fetch(`${base}/health`, { headers: { origin: 'https://evil.example.com' } });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);

    const local = await fetch(`${base}/health`, { headers: { origin: 'http://127.0.0.1:5173' } });
    assert.equal(local.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173');

    const none = await fetch(`${base}/health`);
    assert.equal(none.headers.get('access-control-allow-origin'), null);
  });
});

test('未携带令牌访问 /api 返回 401，/health 仍可只读探活', async () => {
  const env = mkEnv();
  await withServer(env, async (base) => {
    const denied = await fetch(`${base}/api/tasks`);
    assert.equal(denied.status, 401);
    const ok = await fetch(`${base}/api/tasks`, { headers: { 'x-zonghen-token': 'test-token' } });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.tasks));
  });
});

test('/api/costs 返回分档统计与免责声明', async () => {
  const env = mkEnv();
  await withServer(env, async (base) => {
    const res = await fetch(`${base}/api/costs`, { headers: { 'x-zonghen-token': 'test-token' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.buckets.measured);
    assert.ok(body.buckets.untracked);
    assert.match(body.disclaimer, /untracked/);
  });
});