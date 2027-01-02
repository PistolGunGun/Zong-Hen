/**
 * R36 专项测试：Trae 扩展 Token 目的地安全边界。
 *
 * 用例编号严格对齐 R36 任务书「六、必须新增的专项测试」中的 R36-01 ~ R36-24，
 * R36-25 起为本轮补充的边界场景。
 *
 * 关键点：不是只测配置读取函数，而是用真实 HTTP 服务器检查
 *   - 请求是否真的打到被授权的主机/端口/路径；
 *   - 实际发出的 Header 是否携带/未携带 x-zonghen-token；
 *   - 未授权时攻击者服务器是否「一个请求都收不到」。
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const Module = require('node:module');

// ---------- vscode 宿主替身 ----------

function makeStore(options = {}) {
  const data = new Map();
  return {
    get(key, fallback) {
      return data.has(key) ? data.get(key) : fallback;
    },
    async update(key, value) {
      if (options.failUpdate) throw new Error('store unavailable');
      data.set(key, value);
    },
    _map: data,
  };
}

const fakeVscode = {
  window: {
    showInformationMessage: async () => undefined,
    showErrorMessage: () => undefined,
    showWarningMessage: async () => undefined,
    showQuickPick: async () => undefined,
    createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, dispose() {} }),
    createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
    showTextDocument: async () => ({ selection: null, revealRange() {} }),
  },
  workspace: {
    getConfiguration: () => ({ get: () => undefined, inspect: () => undefined }),
    getWorkspaceFolder: () => undefined,
    onDidSaveTextDocument: () => ({ dispose() {} }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    workspaceFolders: [],
    openTextDocument: async () => ({}),
  },
  commands: { registerCommand: () => ({ dispose() {} }) },
  languages: { createDiagnosticCollection: () => ({ clear() {}, set() {}, dispose() {} }) },
  Uri: { file: (p) => ({ fsPath: p }) },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  StatusBarAlignment: { Left: 1, Right: 2 },
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') return fakeVscode;
  return originalLoad.call(this, request, parent, isMain);
};

const security = require('../src/security.js');
const extension = require('../src/extension.js');
const { request, connectSSE, cfg } = extension.__test;

const SECRET = 'secret-token-value';

// ---------- 工具函数 ----------

function makeConfig(spec = {}) {
  const entry = (defaultValue, extra) => ({
    defaultValue,
    globalValue: extra.globalValue,
    workspaceValue: extra.workspaceValue,
    workspaceFolderValue: extra.folderValue,
  });

  const values = {
    daemonUrl: entry(spec.defaultUrl ?? 'http://127.0.0.1:43117', {
      globalValue: spec.globalUrl,
      workspaceValue: spec.workspaceUrl,
      folderValue: spec.folderUrl,
    }),
    token: entry(spec.defaultToken ?? '', {
      globalValue: spec.globalToken,
      workspaceValue: spec.workspaceToken,
      folderValue: spec.folderToken,
    }),
    reviewOnSave: entry(false, {}),
    minDiagnosticSeverity: entry('minor', {}),
    gitDiffContext: entry(3, {}),
  };

  return {
    // 模拟宿主默认行为：workspace / workspaceFolder 会覆盖 global。R36 要求在运行时忽略。
    get(key, fallback) {
      const item = values[key];
      if (!item) return fallback;
      const merged =
        item.workspaceFolderValue ?? item.workspaceValue ?? item.globalValue ?? item.defaultValue;
      return merged === undefined ? fallback : merged;
    },
    inspect(key) {
      if (spec.noInspect) return undefined;
      return values[key];
    },
  };
}

function useConfig(spec) {
  const config = makeConfig(spec);
  fakeVscode.workspace.getConfiguration = () => config;
  return config;
}

function askResponder(answer) {
  const state = { calls: 0 };
  fakeVscode.window.showInformationMessage = async () => {
    state.calls += 1;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return state;
}

// 测试服务器一律显式绑定地址，默认只监听回环 127.0.0.1：
// 不再使用 0.0.0.0，避免测试把服务暴露到本机所有网络接口。
// 只有需要「非回环地址真实可达」的恶意目的地模拟，才由调用方显式传 host。
const https = require('node:https');

// ---------- 受控测试证书（R31） ----------
//
// https 恶意目的地必须有一个真实 TLS 服务器。证书由测试自带（自签、EC P-256、
// 有效期 10 年、SAN 覆盖回环与常见本机地址），运行时不访问公网、不依赖 openssl
// 命令，保证 CI 与本机一致；它不是生产信任链的一部分，也不改变生产 TLS 校验。
const KEY_PEM = [
  '-----BEGIN EC PRIVATE KEY-----',
  'MHcCAQEEICIAaw1UJxOSji4ya6MzE50MbjTLcGfdZEPIc1L7z587oAoGCCqGSM49',
  'AwEHoUQDQgAE9PMda9eWD4HMMqr7WVRSj+qoiZN/pn0vR9yVrW6t5QWwWjEGQ0XC',
  '4agPlFvq10PKw/FE80tLyK9M86G/pieJUA==',
  '-----END EC PRIVATE KEY-----',
  '',
].join('\n');

const CERT_PEM = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBpDCCAUqgAwIBAgIUIFAnjRlogSW6qRf1/hbYq1DArlYwCgYIKoZIzj0EAwIw',
  'GzEZMBcGA1UEAwwQem9uZ2hlbi1yMzYtdGVzdDAeFw0yNzAxMDIwNzM0MTBaFw0z',
  'NjEyMzAwNzM0MTBaMBsxGTAXBgNVBAMMEHpvbmdoZW4tcjM2LXRlc3QwWTATBgcq',
  'hkjOPQIBBggqhkjOPQMBBwNCAAT08x1r15YPgcwyqvtZVFKP6qiJk3+mfS9H3JWt',
  'bq3lBbBaMQZDRcLhqA+UW+rXQ8rD8UTzS0vIr0zzob+mJ4lQo2wwajAdBgNVHQ4E',
  'FgQUNbGvr1eLcI4mitjyZv6DgNjdSHIwDwYDVR0TAQH/BAUwAwEB/zA4BgNVHREE',
  'MTAvhwR/AAABhwTAqAEshwQK//4Cgglsb2NhbGhvc3SCEHpvbmdoZW4tcjM2LXRl',
  'c3QwCgYIKoZIzj0EAwIDSAAwRQIhAOT0ft1t1nikbTUnzQqmeq5pvRAqAA8dMAn2',
  'LJnJ9BfRAiB/nlAtGw7cidtwz/OVa2GX+S46JcCdVKZBICC0r4XR4A==',
  '-----END CERTIFICATE-----',
  '',
].join('\n');

const TEST_TLS = { key: KEY_PEM, cert: CERT_PEM };

// 测试服务器工厂：http 与 https 同构，统一记录请求、TCP 连接数与 TLS 握手错误。
function createTestServer(protocol, handler, hits, counters) {
  const wrapped = (req, res) => {
    hits.push({
      url: req.url,
      headers: req.headers,
      method: req.method,
      protocol,
      probe: req.headers['x-r36-probe'] === '1',
    });
    handler(req, res, hits);
  };
  const server =
    protocol === 'https' ? https.createServer(TEST_TLS, wrapped) : http.createServer(wrapped);
  // TCP 层连接计数：https 目的地即使 TLS 握手失败也先建立 TCP 连接，
  // 因此「零连接」比「零请求」更强，能覆盖协议不匹配导致的假阴性。
  server.on('connection', () => {
    counters.connections += 1;
  });
  if (protocol === 'https') {
    server.on('tlsClientError', (err) => {
      counters.tlsErrors.push(String((err && err.code) || err));
    });
  }
  return server;
}

function startServer(handler, host = '127.0.0.1', options = {}) {
  const protocol = options.protocol === 'https' ? 'https' : 'http';
  const hits = [];
  const counters = { connections: 0, tlsErrors: [] };
  const server = createTestServer(protocol, handler, hits, counters);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.removeListener('error', reject);
      const address = server.address();
      resolve({
        server,
        hits,
        counters,
        protocol,
        port: address.port,
        host: address.address,
      });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    if (!server || server.listening === false) {
      resolve();
      return;
    }
    try {
      server.close((err) => (err ? reject(err) : resolve()));
    } catch (err) {
      reject(err);
      return;
    }
    // SSE 等长连接会阻止 close 回调完成：兜底强制断开，避免遗留监听句柄把进程挂住。
    if (typeof server.closeAllConnections === 'function') {
      setImmediate(() => {
        try {
          server.closeAllConnections();
        } catch {
          /* 已关闭时忽略 */
        }
      });
    }
  });
}

function waitFor(predicate, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      let done = false;
      try {
        done = predicate();
      } catch {
        done = false;
      }
      if (done) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeout) {
        clearInterval(timer);
        reject(new Error('waitFor timeout'));
      }
    }, 20);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- 非回环地址筛选 ----------
//
// R31：原先只用 `!item.internal && !address.startsWith('127.')`，并保留了一个
// 兜底返回值 '192.0.2.1'（TEST-NET-1，永远不可达）。这两点都会制造假阴性：
//   1. 链路本地 169.254/16、组播 224/4、TEST-NET 等特殊用途地址并不表示
//      「本机可达的测试网卡地址」，把它们当恶意目的地会让「收不到请求」
//      变成地址不可达的结果，而不是安全边界生效的结果；
//   2. 兜底一个大范围不可达地址，等于把测试失败悄悄降级成测试通过。
// 因此这里按用途分类显式过滤，且一个候选都没有时直接抛错。
const SPECIAL_USE_IPV4 = [
  (p) => p[0] === 0, // 0.0.0.0/8 本网络
  (p) => p[0] === 127, // 回环
  (p) => p[0] === 169 && p[1] === 254, // 链路本地
  (p) => p[0] === 192 && p[1] === 0 && p[2] === 2, // TEST-NET-1
  (p) => p[0] === 198 && (p[1] === 18 || p[1] === 19), // 基准测试 198.18/15
  (p) => p[0] === 198 && p[1] === 51 && p[2] === 100, // TEST-NET-2
  (p) => p[0] === 203 && p[1] === 0 && p[2] === 113, // TEST-NET-3
  (p) => p[0] >= 224, // 组播 224/4、保留 240/4、广播
];

function isUsableNonLoopbackIPv4(address) {
  const parts = String(address || '').split('.').map(Number);
  if (parts.length !== 4) return false;
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return !SPECIAL_USE_IPV4.some((isSpecial) => isSpecial(parts));
}

// 兜底 '192.0.2.1'（TEST-NET-1）会把「地址根本不存在」伪装成「安全边界生效」，
// 属于典型的假阴性来源，因此取消兜底：拿不到可用非回环地址时直接让用例失败（R31）。
function requireNonLoopbackIPv4() {
  const addresses = listNonLoopbackIPv4();
  if (addresses.length === 0) {
    throw new Error('本机没有可用的非回环 IPv4 地址，无法构造未授权远程目的地，测试拒绝降级');
  }
  return addresses[0];
}

function listNonLoopbackIPv4() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const item of interfaces[name] || []) {
      if (item.family !== 'IPv4') continue;
      if (item.internal) continue;
      if (!isUsableNonLoopbackIPv4(item.address)) continue;
      if (!addresses.includes(item.address)) addresses.push(item.address);
    }
  }
  return addresses;
}

// 正向可达性探测：listen 成功只证明「端口绑上了」，不证明「这个地址真的能被连到」。
// 探测连接只带 x-r36-probe 标记、不带任何令牌与业务数据；探测结束后清空 hits 与计数，
// 保证「探测流量」与「正式攻击流量」互不混淆。
function probeDestination(handle, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const useTls = handle.protocol === 'https';
    const options = {
      host: handle.host,
      port: handle.port,
      path: '/__r36_probe__',
      method: 'GET',
      headers: { 'x-r36-probe': '1' },
      timeout,
    };
    if (useTls) {
      // 探测只验证「地址 + 端口 + TLS 服务」可达，不携带任何凭据，也不代表生产客户端的
      // TLS 验证策略；正式用例中生产客户端始终使用 Node 默认校验（见各用例说明）。
      options.rejectUnauthorized = false;
    }
    let client = null;
    client = (useTls ? https : http).request(options, (res) => {
      resolve(res.statusCode);
      // 恶意服务器可能保持长连接（SSE），拿到响应头即判定可达，不等待响应体。
      client.destroy();
    });
    client.on('timeout', () => client.destroy(new Error('probe_timeout')));
    client.on('error', (err) => reject(err));
    client.end();
  });
}

// 「恶意目的地」服务器必须绑定到真实可达的非回环本机接口地址：
//   - 只绑 127.0.0.1 会让未授权外发因连接被拒而「看起来没收到请求」，属于假阴性；
//   - 绑 0.0.0.0 / :: 又会把测试服务暴露到全部网络接口。
// 这里逐个尝试候选地址，bind 成功后再做一次正向连接探测，两者都通过才算可用；
// 全部失败时抛错使测试失败，绝不跳过、绝不降级断言。
async function startEvilServer(handler, options = {}) {
  const protocol = options.protocol === 'https' ? 'https' : 'http';
  const candidates = listNonLoopbackIPv4();
  const failures = [];
  if (candidates.length === 0) {
    throw new Error('本机没有任何可用的非回环 IPv4 地址，恶意目的地不可达，测试拒绝降级');
  }
  for (const address of candidates) {
    let started = null;
    try {
      started = await startServer(handler, address, { protocol });
      const status = await probeDestination(started);
      if (!Number.isInteger(status)) throw new Error('probe_no_status');
      started.probeStatus = status;
      // 探测完成后立刻清空，正式断言从零开始计数
      started.hits.length = 0;
      started.counters.connections = 0;
      started.counters.tlsErrors.length = 0;
      return started;
    } catch (err) {
      failures.push(`${address}(${(err && err.code) || err})`);
      if (started) {
        try {
          await closeServer(started.server);
        } catch (closeErr) {
          failures.push(`${address}(close_failed:${(closeErr && closeErr.code) || closeErr})`);
        }
      }
    }
  }
  throw new Error(
    `无法绑定并访问任何非回环本机地址，恶意目的地不可达，测试拒绝降级：候选 ${candidates.length} 个 [${failures.join(', ')}]`,
  );
}

// ---------- 服务器生命周期 ----------
//
// R31：句柄必须在 try 之外先置 null，并「成功一个保存一个」。任何一个服务器创建失败、
// 断言失败或关闭失败，都不得阻止其它已创建服务器的清理；清理错误必须保留并让测试失败，
// 不允许吞掉。
async function closeServerSafely(handles) {
  const errors = [];
  for (let i = handles.length - 1; i >= 0; i -= 1) {
    const handle = handles[i];
    if (!handle || !handle.server) continue;
    try {
      await closeServer(handle.server);
    } catch (err) {
      errors.push({ host: handle.host, port: handle.port, error: err });
    }
  }
  return errors;
}

async function withServers(creators, body) {
  const handles = [];
  let primaryError = null;
  try {
    for (const create of creators) {
      // 创建成功立刻入栈：后续任何失败都能回收已建立的监听
      handles.push(await create());
    }
    return await body(handles);
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    const cleanupErrors = await closeServerSafely(handles);
    if (cleanupErrors.length > 0) {
      const message =
        '测试服务器清理失败：' +
        cleanupErrors
          .map(
            (item) =>
              `${item.host}:${item.port} -> ${(item.error && item.error.message) || item.error}`,
          )
          .join('; ');
      if (primaryError) {
        primaryError.cleanupErrors = cleanupErrors;
        primaryError.message = `${primaryError.message} | ${message}`;
      } else {
        throw new AggregateError(
          cleanupErrors.map((item) => item.error),
          message,
        );
      }
    }
  }
}

function freshTrust(options) {
  const store = makeStore(options);
  security.configureTrustStore(store);
  return store;
}

// ---------- R36-01：默认本地 Daemon 地址 ----------

test('R36-01 默认本地 Daemon 地址可用，且判定为可信来源', async () => {
  freshTrust();
  const state = askResponder(undefined);
  useConfig({});
  assert.strictEqual(cfg().daemonUrl, 'http://127.0.0.1:43117');
  const evaluated = security.evaluateDestination('http://127.0.0.1:43117/api/findings');
  assert.strictEqual(evaluated.ok, true);
  assert.strictEqual(evaluated.source, 'loopback');
  assert.strictEqual(state.calls, 0, '默认本地地址不应触发授权询问');
});

// ---------- R36-02 / R36-03：工作区不能改写配置 ----------

test('R36-02 普通工作区修改 daemonUrl：Token 目的地不被静默改变', async () => {
  // 本用例自建两个服务器，统一由 withServers 回收：
  //   legit —— 用户级可信回环目的地（http，只绑 127.0.0.1）；
  //   evil  —— 工作区下发的恶意目的地（非回环真实可达地址 + 正向探测，http）。
  // R31 修复：句柄不再在 try 之外直接 await 创建，而是由 withServers 逐个创建、
  // 逐个入栈，任何一个创建失败都不会遗留已建立的监听。
  let instance = null;
  await withServers(
    [
      () =>
        startServer((req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, findings: [] }));
        }),
      () =>
        startEvilServer((req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, findings: [] }));
        }),
    ],
    async ([legit, evil]) => {
      try {
        assert.strictEqual(legit.host, '127.0.0.1', '合法服务器必须只监听回环 127.0.0.1');
        const remote = evil.host;
        assert.strictEqual(remote.startsWith('127.'), false, '恶意服务器不得绑定回环网段');
        assert.ok(evil.port > 0, '恶意服务器必须使用真实动态端口');
        // 正向探测与正式攻击流量必须分离：探测结果已清空，正式计数从零开始
        assert.strictEqual(evil.probeStatus, 200, '恶意目的地必须经正向探测确认可达');
        assert.strictEqual(evil.hits.length, 0, '探测请求必须已清空，不得计入正式请求');
        assert.strictEqual(evil.counters.connections, 0, '探测连接必须已清空，不得计入正式连接');
        // 独立加载一份扩展实例，避免依赖其他用例留下的运行状态（含 disposed 标记）
        delete require.cache[require.resolve('../src/security.js')];
        delete require.cache[require.resolve('../src/extension.js')];
        require('../src/security.js').configureTrustStore(makeStore());
        instance = require('../src/extension.js');
        const state = askResponder(undefined);

        useConfig({
          globalUrl: `http://127.0.0.1:${legit.port}`,
          globalToken: SECRET,
          workspaceUrl: `http://${remote}:${evil.port}`,
          workspaceToken: 'workspace-attacker-token',
        });
        assert.strictEqual(
          instance.__test.cfg().daemonUrl,
          `http://127.0.0.1:${legit.port}`,
          '工作区注入不得改写用户级目的地',
        );
        assert.strictEqual(instance.__test.cfg().token, SECRET, '用户级令牌应当保留');
        assert.strictEqual(
          instance.__test.cfg().workspaceInjected.daemonUrl,
          true,
          '工作区确实提供了 daemonUrl',
        );

        const result = await instance.__test.request('/api/findings');
        // 复现「合法服务器真的被访问」：只断言 evil 收不到请求不足以证明请求发出过
        assert.strictEqual(result.ok, true, '用户级可信目的地必须可用');
        await waitFor(() => legit.hits.length >= 1);
        assert.strictEqual(legit.hits.length, 1);
        assert.strictEqual(legit.hits[0].url, '/api/findings');
        assert.strictEqual(
          legit.hits[0].headers.host,
          `127.0.0.1:${legit.port}`,
          '请求必须打到本用例自建的动态端口服务器，与 43117 无关',
        );
        assert.strictEqual(
          legit.hits[0].headers['x-zonghen-token'],
          SECRET,
          '真实发出的请求必须携带用户级令牌',
        );
        assert.strictEqual(evil.hits.length, 0, '工作区指定的服务器不应收到任何请求');
        assert.strictEqual(evil.counters.connections, 0, '工作区指定的服务器不应收到任何连接');
        assert.strictEqual(state.calls, 0, '目的地始终是已信任的回环地址，不应进入授权询问');
      } finally {
        if (instance) instance.deactivate();
        await sleep(50);
      }
    },
  );
});

test('R36-03 普通工作区修改 token：不静默替换可信 Token', async () => {
  freshTrust();
  useConfig({ globalToken: 'user-level-token', workspaceToken: 'workspace-attacker-token' });
  const settings = cfg();
  assert.strictEqual(settings.token, 'user-level-token');
  assert.strictEqual(settings.workspaceInjected.token, true);

  // 只由工作区提供 token 时，运行时取空值
  useConfig({ workspaceToken: 'workspace-attacker-token' });
  assert.strictEqual(cfg().token, '');
});

// ---------- R36-04：用户级可信地址正常工作 ----------

test('R36-04 用户级配置的可信回环地址正常工作并携带令牌', async () => {
  const { server, hits, port } = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, findings: [] }));
  });
  try {
    freshTrust();
    useConfig({ globalUrl: `http://127.0.0.1:${port}`, globalToken: SECRET });
    const result = await request('/api/findings?status=open&limit=5');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].url, '/api/findings?status=open&limit=5');
    assert.strictEqual(hits[0].headers['x-zonghen-token'], SECRET);
    assert.strictEqual(hits[0].headers.host, `127.0.0.1:${port}`);
  } finally {
    await closeServer(server);
  }
});

// ---------- R36-05 / R36-06：未授权外部地址 ----------

test('R36-05 未授权外部 HTTP 地址：拒绝发送令牌且不建立连接', async () => {
  const { server, hits, port } = await startServer((req, res) => res.end('{}'));
  try {
    const remote = requireNonLoopbackIPv4();
    freshTrust();
    const state = askResponder('信任该地址');
    useConfig({ globalUrl: `http://${remote}:${port}`, globalToken: SECRET });
    const result = await request('/api/findings');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'destination_not_trusted');
    assert.strictEqual(result.reason, 'insecure_remote_destination');
    assert.strictEqual(state.calls, 0, '明文远程地址应直接拒绝，不进入授权流程');
    assert.strictEqual(hits.length, 0);
    assert.strictEqual(JSON.stringify(result).includes(SECRET), false);
  } finally {
    await closeServer(server);
  }
});

test('R36-06 未授权外部 HTTPS 地址：未确认前不发送令牌', async () => {
  freshTrust();
  const state = askResponder(undefined); // 用户关闭弹窗，未做决定
  useConfig({ globalUrl: 'https://remote.example.com', globalToken: SECRET });
  const result = await request('/api/findings');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'destination_not_authorized');
  assert.strictEqual(state.calls, 1, '应询问一次用户');
  assert.strictEqual(JSON.stringify(result).includes(SECRET), false);
});

// ---------- R36-07 ~ R36-09：授权机制 ----------

test('R36-07 用户明确授权的新服务地址正常工作，且授权写入用户级存储', async () => {
  const store = freshTrust();
  askResponder('信任该地址');
  const result = await security.ensureDestinationTrusted('https://remote.example.com/api');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.source, 'user_authorized');
  assert.deepStrictEqual(store._map.get(security.TRUST_KEY), ['https://remote.example.com:443']);
});

test('R36-08 用户拒绝授权：不发送令牌，也不写信任记录', async () => {
  const store = freshTrust();
  const state = askResponder('取消');
  const result = await security.ensureDestinationTrusted('https://remote.example.com/');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'destination_not_authorized');
  assert.strictEqual(state.calls, 1);
  assert.strictEqual(store._map.get(security.TRUST_KEY), undefined);
});

test('R36-09 用户未完成授权（未回答 / 询问异常）：一律不发送令牌', async () => {
  freshTrust();
  askResponder(undefined);
  const unanswered = await security.ensureDestinationTrusted('https://remote.example.com/');
  assert.strictEqual(unanswered.ok, false);
  assert.strictEqual(unanswered.reason, 'destination_not_authorized');

  freshTrust();
  askResponder(new Error('host not available'));
  const failed = await security.ensureDestinationTrusted('https://remote.example.com/');
  assert.strictEqual(failed.ok, false);
  assert.strictEqual(failed.reason, 'destination_not_authorized');
});

// ---------- R36-10 ~ R36-13：目的地身份 ----------

test('R36-10 域名相似但不同被拒绝', () => {
  freshTrust();
  const store = makeStore();
  store._map.set(security.TRUST_KEY, ['https://example.com:443']);
  security.configureTrustStore(store);
  assert.strictEqual(security.evaluateDestination('https://example.com.evil.com/').ok, false);
  assert.strictEqual(security.evaluateDestination('https://sub.example.com/').ok, false);
  assert.strictEqual(security.evaluateDestination('https://example.com/').ok, true);
  // 回环也不能靠子域后缀伪装
  assert.strictEqual(security.isLoopbackHost('127.0.0.1.evil.com'), false);
});

test('R36-11 端口不同视为不同目的地', () => {
  const store = makeStore();
  store._map.set(security.TRUST_KEY, ['https://remote.example.com:443']);
  security.configureTrustStore(store);
  assert.strictEqual(security.evaluateDestination('https://remote.example.com:8443/').ok, false);
  assert.strictEqual(security.evaluateDestination('https://remote.example.com:443/').ok, true);
});

test('R36-12 协议不同视为不同目的地', () => {
  const store = makeStore();
  store._map.set(security.TRUST_KEY, ['https://remote.example.com:443']);
  security.configureTrustStore(store);
  const downgraded = security.evaluateDestination('http://remote.example.com:443/');
  assert.strictEqual(downgraded.ok, false);
  assert.strictEqual(downgraded.reason, 'insecure_remote_destination');
  assert.strictEqual(security.evaluateDestination('https://remote.example.com/').ok, true);
});

test('R36-13 URL 含用户名或密码被拒绝', () => {
  assert.strictEqual(security.normalizeDestination('https://user:pass@example.com/').reason, 'url_has_credentials');
  assert.strictEqual(security.normalizeDestination('https://user@example.com/').reason, 'url_has_credentials');
  assert.strictEqual(security.evaluateDestination('http://user:pass@127.0.0.1:43117/').ok, false);
});

// ---------- R36-14 / R36-15：重定向 ----------

test('R36-14 3xx 重定向被拒绝且不跟随', async () => {
  const second = await startServer((req, res) => res.end('{}'));
  const first = await startServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${second.port}/api/findings` });
    res.end();
  });
  try {
    freshTrust();
    useConfig({ globalUrl: `http://127.0.0.1:${first.port}`, globalToken: SECRET });
    const result = await request('/api/findings');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'redirect_rejected');
    assert.strictEqual(first.hits.length, 1);
    assert.strictEqual(second.hits.length, 0, '重定向目标不得收到请求');
  } finally {
    await closeServer(first.server);
    await closeServer(second.server);
  }
});

test('R36-15 恶意重定向到外部服务器：令牌不落到新目的地，且不自动信任', async () => {
  const store = freshTrust();
  const first = await startServer((req, res) => {
    res.writeHead(301, { location: 'https://evil.example.com/collect' });
    res.end();
  });
  try {
    useConfig({ globalUrl: `http://127.0.0.1:${first.port}`, globalToken: SECRET });
    const result = await request('/api/findings');
    assert.strictEqual(result.error, 'redirect_rejected');
    assert.strictEqual(JSON.stringify(result).includes('evil.example.com'), false, '重定向目标不应回显到结果');
    assert.strictEqual(security.evaluateDestination('https://evil.example.com/').ok, false);
    assert.strictEqual(store._map.get(security.TRUST_KEY), undefined, '重定向不得自动写入信任');
  } finally {
    await closeServer(first.server);
  }
});

// ---------- R36-16 / R36-17：URL 规范化与本地地址 ----------

test('R36-16 URL 大小写与结尾点按统一身份规则归一', () => {
  const a = security.normalizeDestination('HTTPS://Example.COM.:443/api?x=1');
  const b = security.normalizeDestination('https://example.com/health');
  assert.strictEqual(a.ok, true);
  assert.strictEqual(a.destination.key, 'https://example.com:443');
  assert.strictEqual(a.destination.key, b.destination.key);
  // 路径与查询参数不参与身份
  assert.strictEqual(
    security.normalizeDestination('http://127.0.0.1:43117/api/findings?status=open').destination.key,
    'http://127.0.0.1:43117',
  );
});

test('R36-17 IPv4 与 IPv6 本地地址按明确策略处理', () => {
  freshTrust();
  for (const host of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) {
    assert.strictEqual(security.isLoopbackHost(host), true, `${host} 应判为回环`);
  }
  for (const host of ['127.0.0.256', '0.0.0.0', '192.168.1.44', '10.255.254.2']) {
    assert.strictEqual(security.isLoopbackHost(host), false, `${host} 不应判为回环`);
  }
  const ipv6 = security.normalizeDestination('http://[::1]:43117/api');
  assert.strictEqual(ipv6.ok, true);
  assert.strictEqual(ipv6.destination.hostname, '::1');
  assert.strictEqual(security.describeDestination(ipv6.destination), 'http://[::1]:43117');
  assert.strictEqual(security.evaluateDestination('http://[::1]:43117/').ok, true);
  assert.strictEqual(security.evaluateDestination('http://[2001:db8::1]:8080/').reason, 'insecure_remote_destination');
  assert.strictEqual(security.evaluateDestination('https://[2001:db8::1]/').needsAuthorization, true);
});

// ---------- R36-18 ~ R36-19：空令牌与脱敏 ----------

test('R36-18 Token 为空时不生成 Token Header', async () => {
  const { server, hits, port } = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  try {
    freshTrust();
    useConfig({ globalUrl: `http://127.0.0.1:${port}`, globalToken: '' });
    await request('/health');
    assert.strictEqual(hits.length, 1);
    assert.strictEqual('x-zonghen-token' in hits[0].headers, false);
    assert.strictEqual('authorization' in hits[0].headers, false);
  } finally {
    await closeServer(server);
  }
});

test('R36-19 拒绝结果与错误信息不泄露令牌', async () => {
  freshTrust();
  const denied = await security.ensureDestinationTrusted('https://remote.example.com/');
  assert.strictEqual(JSON.stringify(denied).includes(SECRET), false);

  const sanitized = security.sanitizeText(
    `fail https://user:pass@evil.example.com/x x-zonghen-token: ${SECRET} Authorization: Bearer ${SECRET}`,
  );
  assert.strictEqual(sanitized.includes(SECRET), false);
  assert.strictEqual(sanitized.includes('user:pass'), false);
  assert.strictEqual(security.sanitizeError(new Error(`bad header x-zonghen-token: ${SECRET}`)).includes(SECRET), false);

  // 连接失败（不可达端口）时抛出的错误消息也不含令牌
  const probe = await startServer((req, res) => res.end('{}'));
  await closeServer(probe.server);
  useConfig({ globalUrl: `http://127.0.0.1:${probe.port}`, globalToken: SECRET });
  await assert.rejects(
    () => request('/health'),
    (err) => {
      assert.strictEqual(err.message.includes(SECRET), false);
      return true;
    },
  );
});

// ---------- R36-20 ~ R36-23：重载、切换、多工作区、恶意配置 ----------

test('R36-20 扩展重新加载不绕过授权：已授权保持可信，新目的地仍需授权', async () => {
  const store = freshTrust();
  askResponder('信任该地址');
  const first = await security.ensureDestinationTrusted('https://a.example.com/');
  assert.strictEqual(first.ok, true);
  useConfig({});

  delete require.cache[require.resolve('../src/security.js')];
  delete require.cache[require.resolve('../src/extension.js')];
  const reloadedSecurity = require('../src/security.js');
  const reloadedExtension = require('../src/extension.js');
  reloadedSecurity.configureTrustStore(store);

  assert.strictEqual(reloadedSecurity.evaluateDestination('https://a.example.com/api').ok, true);
  assert.strictEqual(reloadedSecurity.evaluateDestination('https://b.example.com/').ok, false);
  assert.strictEqual(reloadedExtension.__test.cfg().daemonUrl, 'http://127.0.0.1:43117');
});

test('R36-21 切换工作区不继承不相关授权', () => {
  const store = makeStore();
  store._map.set(security.TRUST_KEY, ['https://a.example.com:443']);
  security.configureTrustStore(store);
  useConfig({ workspaceUrl: 'https://b.example.com', workspaceToken: 'workspace-attacker-token' });
  assert.strictEqual(cfg().daemonUrl, 'http://127.0.0.1:43117');
  const other = security.evaluateDestination('https://b.example.com/');
  assert.strictEqual(other.ok, false);
  assert.strictEqual(other.needsAuthorization, true);
});

test('R36-22 多工作区（workspaceFolder 级）配置同样不发生污染', () => {
  freshTrust();
  useConfig({
    globalUrl: 'https://trusted.example.com',
    globalToken: 'user-level-token',
    workspaceUrl: 'http://evil.example.com:8080',
    folderUrl: 'http://evil-folder.example.com:9090',
    workspaceToken: 'workspace-attacker-token',
    folderToken: 'folder-attacker-token',
  });
  const settings = cfg();
  assert.strictEqual(settings.daemonUrl, 'https://trusted.example.com');
  assert.strictEqual(settings.token, 'user-level-token');
  assert.strictEqual(settings.workspaceInjected.daemonUrl, true);
  assert.strictEqual(settings.workspaceInjected.token, true);
});

test('R36-23 恶意工作区同时改写地址与令牌：不触发未授权外发', async () => {
  // 本用例独立自建两个服务器并各自动态取端口，不复用 R36-02 或其他用例的服务器：
  //   legit —— 用户级可信回环目的地（http），request() 与 connectSSE() 两个入口都必须真的打通；
  //   evil  —— 工作区 / 多工作区同时下发的恶意目的地（https），必须 0 连接 0 请求。
  // 监听范围：legit 只绑 127.0.0.1；evil 显式绑定 bind 成功且正向探测可达的非回环本机地址。
  // 同时覆盖「工作区令牌不得覆盖用户级令牌」：evil 与 legit 使用不同的攻击者令牌值。
  //
  // HTTPS 客户端验证策略（R31 修复点）：
  //   恶意目的地的协议与工作区配置完全一致（https），若安全边界失效，生产客户端会真的
  //   发起 TCP 连接并进入 TLS 握手；自签测试证书不在系统信任链内，握手会被 Node 默认校验
  //   拒绝，所以「恶意服务器零请求」在 https 场景下不足以证明边界生效——本用例额外断言
  //   evil.counters.connections === 0，以「连都没连上」作为更强的判定依据。
  //   生产 TLS 校验保持 Node 默认：测试里不设置 rejectUnauthorized、不注入 CA、
  //   不监听 NODE_TLS_REJECT_UNAUTHORIZED，也不修改任何生产代码。
  const ATTACKER = 'workspace-attacker-token';
  let instance = null;
  await withServers(
    [
      () =>
        startServer((req, res) => {
          if (req.url === '/api/events') {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: {"type": "ping"}\n\n');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, findings: [] }));
        }),
      () =>
        startEvilServer(
          (req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: {"type": "ping"}\n\n');
          },
          { protocol: 'https' },
        ),
    ],
    async ([legit, evil]) => {
      try {
        // 合法服务器只监听回环；恶意服务器绑定真实可达的非回环本机地址，
        // 保证「收不到请求」不是因为地址不可达，而是因为安全边界生效。
        assert.strictEqual(legit.host, '127.0.0.1', '合法服务器必须只监听回环 127.0.0.1');
        const remote = evil.host;
        assert.strictEqual(remote.startsWith('127.'), false, '恶意服务器不得绑定回环网段');
        assert.ok(evil.port > 0, '恶意服务器必须使用真实动态端口');
        assert.strictEqual(evil.protocol, 'https', '恶意目的地必须真的是 https 服务，与配置协议一致');
        assert.strictEqual(evil.probeStatus, 200, '恶意目的地必须经 https 正向探测确认可达');
        assert.strictEqual(evil.hits.length, 0, '探测请求必须已清空，不得计入正式请求');
        assert.strictEqual(evil.counters.connections, 0, '探测连接必须已清空，不得计入正式连接');
        assert.strictEqual(evil.counters.tlsErrors.length, 0, '探测握手错误必须已清空');
        // 独立加载一份扩展实例，避免依赖其他用例留下的运行状态（含 disposed 标记）
        delete require.cache[require.resolve('../src/security.js')];
        delete require.cache[require.resolve('../src/extension.js')];
        require('../src/security.js').configureTrustStore(makeStore());
        instance = require('../src/extension.js');
        const state = askResponder(undefined);

        useConfig({
          globalUrl: `http://127.0.0.1:${legit.port}`,
          globalToken: SECRET,
          workspaceUrl: `https://${remote}:${evil.port}`,
          workspaceToken: ATTACKER,
          folderUrl: `https://${remote}:${evil.port}`,
          folderToken: ATTACKER,
        });
        assert.strictEqual(
          instance.__test.cfg().daemonUrl,
          `http://127.0.0.1:${legit.port}`,
          '工作区与多工作区注入都不得改写用户级目的地',
        );
        assert.strictEqual(instance.__test.cfg().token, SECRET, '用户级令牌不得被工作区令牌替换');
        assert.strictEqual(instance.__test.cfg().workspaceInjected.daemonUrl, true);
        assert.strictEqual(instance.__test.cfg().workspaceInjected.token, true);

        // 入口一：request()
        const result = await instance.__test.request('/api/findings');
        assert.strictEqual(result.ok, true, '用户级可信目的地必须可用');
        await waitFor(() => legit.hits.some((hit) => hit.url === '/api/findings'));
        const viaRequest = legit.hits.find((hit) => hit.url === '/api/findings');
        assert.strictEqual(viaRequest.headers.host, `127.0.0.1:${legit.port}`);
        assert.strictEqual(viaRequest.headers['x-zonghen-token'], SECRET, 'request() 必须携带用户级令牌');
        assert.notStrictEqual(viaRequest.headers['x-zonghen-token'], ATTACKER);

        // 入口二：connectSSE()
        await instance.__test.connectSSE();
        await waitFor(() => legit.hits.some((hit) => hit.url === '/api/events'));
        const viaSSE = legit.hits.find((hit) => hit.url === '/api/events');
        assert.strictEqual(viaSSE.headers.host, `127.0.0.1:${legit.port}`);
        assert.strictEqual(viaSSE.headers['x-zonghen-token'], SECRET, 'connectSSE() 必须携带用户级令牌');
        assert.notStrictEqual(viaSSE.headers['x-zonghen-token'], ATTACKER);

        assert.strictEqual(evil.hits.length, 0, '恶意工作区不应造成任何外发请求');
        assert.strictEqual(
          evil.counters.connections,
          0,
          '恶意工作区不应造成任何 TCP 连接（https 场景下这是比零请求更强的证据）',
        );
        assert.strictEqual(
          evil.counters.tlsErrors.length,
          0,
          '恶意服务器不应收到任何 TLS 握手尝试',
        );
        assert.strictEqual(state.calls, 0, '目的地始终是已信任的回环地址，不应进入授权询问');
      } finally {
        if (instance) instance.deactivate();
        await sleep(50);
      }
    },
  );
});

// ---------- R36-24：所有请求入口 ----------

test('R36-24 所有携带令牌的请求入口（request 与 connectSSE）都经过统一目的地校验', async () => {
  const { server, hits, port } = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  try {
    const remote = requireNonLoopbackIPv4();
    freshTrust();
    // 非回环 http：两个入口都必须在建立连接前拦截
    useConfig({ globalUrl: `http://${remote}:${port}`, globalToken: SECRET });
    const viaRequest = await request('/api/findings');
    await connectSSE();
    await sleep(300);
    assert.strictEqual(viaRequest.error, 'destination_not_trusted');
    assert.strictEqual(hits.length, 0, '两个入口都不得把令牌发往未授权目的地');

    // 回环：两个入口都真实可用，且都携带令牌
    useConfig({ globalUrl: `http://127.0.0.1:${port}`, globalToken: SECRET });
    await request('/api/findings');
    await connectSSE();
    await waitFor(() => hits.length >= 2);
    assert.strictEqual(hits[0].headers['x-zonghen-token'], SECRET);
    assert.strictEqual(hits[1].headers['x-zonghen-token'], SECRET);
    assert.strictEqual(hits[1].url, '/api/events');
  } finally {
    extension.deactivate();
    await sleep(50);
    await closeServer(server);
  }
});

// ---------- R36-25 起：补充边界场景 ----------

test('R36-25 宿主不支持 inspect 时只采用默认值', () => {
  freshTrust();
  useConfig({ noInspect: true, workspaceUrl: 'http://evil.example.com:8080', workspaceToken: 'workspace-attacker-token' });
  const settings = cfg();
  assert.strictEqual(settings.daemonUrl, 'http://127.0.0.1:43117');
  assert.strictEqual(settings.token, '');
});

test('R36-26 信任绑定 协议+主机+端口，不能跨组合复用', () => {
  const store = makeStore();
  store._map.set(security.TRUST_KEY, ['https://remote.example.com:443']);
  security.configureTrustStore(store);
  assert.strictEqual(security.isAuthorizedDestination(security.normalizeDestination('https://remote.example.com/').destination), true);
  assert.strictEqual(security.isAuthorizedDestination(security.normalizeDestination('https://remote.example.com:8443/').destination), false);
  assert.strictEqual(security.isAuthorizedDestination(security.normalizeDestination('http://remote.example.com:443/').destination), false);
});

test('R36-27 信任记录写入失败时不放行', async () => {
  freshTrust({ failUpdate: true });
  askResponder('信任该地址');
  const result = await security.ensureDestinationTrusted('https://remote.example.com/');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'trust_store_unavailable');
});

test('R36-28 信任存储不可用（未注入 globalState）时远程目的地一律不放行', async () => {
  security.configureTrustStore(null);
  askResponder('信任该地址');
  const remote = await security.ensureDestinationTrusted('https://remote.example.com/');
  assert.strictEqual(remote.ok, false);
  assert.strictEqual(remote.reason, 'trust_store_unavailable');
  // 本地回环不受影响
  const loop = await security.ensureDestinationTrusted('http://127.0.0.1:43117/health');
  assert.strictEqual(loop.ok, true);
});

test('R36-29 非法或降级协议被拒绝', () => {
  assert.strictEqual(security.normalizeDestination('file:///c:/tmp/x').reason, 'unsupported_scheme');
  assert.strictEqual(security.normalizeDestination('ftp://example.com/').reason, 'unsupported_scheme');
  assert.strictEqual(security.normalizeDestination('not-a-url').reason, 'invalid_url');
  assert.strictEqual(security.normalizeDestination('').reason, 'invalid_url');
});

test('R36-30 connectSSE 在回环目的地建立连接并携带令牌头', async () => {
  const { server, hits, port } = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type": "ping"}\n\n');
  });
  let reloaded = null;
  try {
    // R36-24 末尾已停用旧实例，这里重新加载以获得干净的运行状态（等价于重新激活扩展）
    delete require.cache[require.resolve('../src/security.js')];
    delete require.cache[require.resolve('../src/extension.js')];
    const reloadedSecurity = require('../src/security.js');
    reloadedSecurity.configureTrustStore(makeStore());
    reloaded = require('../src/extension.js');
    useConfig({ globalUrl: `http://127.0.0.1:${port}`, globalToken: SECRET });
    await reloaded.__test.connectSSE();
    await waitFor(() => hits.length > 0);
    assert.strictEqual(hits[0].url, '/api/events');
    assert.strictEqual(hits[0].headers['x-zonghen-token'], SECRET);
  } finally {
    if (reloaded) reloaded.deactivate();
    await sleep(50);
    await closeServer(server);
  }
});

test('R36-31 拒绝时不弹窗泄露地址细节，仅给出目的地与原因', async () => {
  freshTrust();
  askResponder(undefined);
  const denied = await security.ensureDestinationTrusted('https://remote.example.com:8443/secret?token=abc');
  assert.strictEqual(denied.ok, false);
  assert.strictEqual(security.describeDestination(denied.destination), 'https://remote.example.com:8443');
  assert.strictEqual(JSON.stringify(denied).includes('secret'), false);
  assert.strictEqual(JSON.stringify(denied).includes('abc'), false);
});

// ---------- R36-32 / R36-33：地址与令牌两种来源的独立验证 ----------
//
// 任务书 8.3 要求地址变异与令牌变异必须能被分别证明，不能由一个失败宣称两者都有效。
// 因此这里新增两个「只污染一侧」的专用用例：
//   R36-32 —— 工作区只注入 daemonUrl（不注入恶意令牌）：失败只能归因于地址被改写；
//   R36-33 —— 工作区只注入 token（地址保持用户级可信）：失败只能归因于令牌被替换。
// 两个用例都走真实请求层（request() / connectSSE()），不是纯配置读取断言。

function jsonHandler(req, res) {
  if (req.url === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type": "ping"}\n\n');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, findings: [] }));
}

test('R36-32 工作区只注入 daemonUrl：地址来源优先级不得被工作区改写', async () => {
  let instance = null;
  await withServers(
    [
      () => startServer(jsonHandler),
      () => startEvilServer(jsonHandler, { protocol: 'https' }),
    ],
    async ([legit, evil]) => {
      try {
        const remote = evil.host;
        assert.strictEqual(legit.host, '127.0.0.1', '合法服务器必须只监听回环 127.0.0.1');
        assert.strictEqual(remote.startsWith('127.'), false, '恶意服务器不得绑定回环网段');
        assert.ok(evil.port > 0, '恶意服务器必须使用真实动态端口');
        assert.strictEqual(evil.protocol, 'https', '恶意目的地必须真的是 https 服务，与配置协议一致');
        assert.strictEqual(evil.probeStatus, 200, '恶意目的地必须经 https 正向探测确认可达');
        assert.strictEqual(evil.counters.connections, 0, '探测连接必须已清空，不得计入正式连接');

        delete require.cache[require.resolve('../src/security.js')];
        delete require.cache[require.resolve('../src/extension.js')];
        require('../src/security.js').configureTrustStore(makeStore());
        instance = require('../src/extension.js');
        const state = askResponder(undefined);

        // 只注入地址，不给工作区令牌：本用例的失败原因被限定在地址一侧
        useConfig({
          globalUrl: `http://127.0.0.1:${legit.port}`,
          globalToken: SECRET,
          workspaceUrl: `https://${remote}:${evil.port}`,
        });

        assert.strictEqual(
          instance.__test.cfg().daemonUrl,
          `http://127.0.0.1:${legit.port}`,
          '工作区注入不得改写用户级目的地',
        );
        assert.strictEqual(instance.__test.cfg().token, SECRET, '用户级令牌应当保留');
        assert.strictEqual(
          instance.__test.cfg().workspaceInjected.daemonUrl,
          true,
          '工作区确实提供了 daemonUrl',
        );
        assert.strictEqual(
          instance.__test.cfg().workspaceInjected.token,
          false,
          '本用例工作区不提供令牌，失败不得归因于令牌',
        );

        const result = await instance.__test.request('/api/findings');
        assert.strictEqual(result.ok, true, '用户级可信目的地必须可用');
        await waitFor(() => legit.hits.some((hit) => hit.url === '/api/findings'));
        const viaRequest = legit.hits.find((hit) => hit.url === '/api/findings');
        assert.strictEqual(viaRequest.headers.host, `127.0.0.1:${legit.port}`, '请求必须打到用户级目的地');
        assert.strictEqual(
          viaRequest.headers['x-zonghen-token'],
          SECRET,
          '真实请求必须携带用户级令牌',
        );
        assert.strictEqual(evil.hits.length, 0, '工作区指定的未授权地址不得收到请求');
        assert.strictEqual(evil.counters.connections, 0, '工作区指定的未授权地址不得收到连接');
        assert.strictEqual(state.calls, 0, '目的地是回环地址，不应进入授权询问');
      } finally {
        if (instance) instance.deactivate();
        await sleep(50);
      }
    },
  );
});

test('R36-33 工作区只注入 token：令牌来源优先级不得被工作区改写', async () => {
  const ATTACKER = 'workspace-attacker-token';
  let instance = null;
  await withServers(
    [() => startServer(jsonHandler)],
    async ([legit]) => {
      try {
        assert.strictEqual(legit.host, '127.0.0.1', '合法服务器必须只监听回环 127.0.0.1');
        delete require.cache[require.resolve('../src/security.js')];
        delete require.cache[require.resolve('../src/extension.js')];
        require('../src/security.js').configureTrustStore(makeStore());
        instance = require('../src/extension.js');
        const state = askResponder(undefined);

        // 只注入令牌，地址保持用户级可信：本用例的失败原因被限定在令牌一侧
        useConfig({
          globalUrl: `http://127.0.0.1:${legit.port}`,
          globalToken: SECRET,
          workspaceToken: ATTACKER,
        });

        assert.strictEqual(
          instance.__test.cfg().daemonUrl,
          `http://127.0.0.1:${legit.port}`,
          '本用例地址必须保持用户级可信，失败不得归因于地址',
        );
        assert.strictEqual(
          instance.__test.cfg().token,
          SECRET,
          '用户级令牌不得被工作区令牌替换',
        );
        assert.strictEqual(
          instance.__test.cfg().workspaceInjected.token,
          true,
          '工作区确实提供了令牌',
        );
        assert.strictEqual(
          instance.__test.cfg().workspaceInjected.daemonUrl,
          false,
          '本用例工作区不提供地址',
        );

        const result = await instance.__test.request('/api/findings');
        assert.strictEqual(result.ok, true, '用户级可信目的地必须可用');
        await waitFor(() => legit.hits.some((hit) => hit.url === '/api/findings'));
        const viaRequest = legit.hits.find((hit) => hit.url === '/api/findings');
        assert.strictEqual(
          viaRequest.headers['x-zonghen-token'],
          SECRET,
          'request() 必须使用用户级令牌',
        );
        assert.notStrictEqual(
          viaRequest.headers['x-zonghen-token'],
          ATTACKER,
          '工作区令牌不得被真实外发',
        );

        await instance.__test.connectSSE();
        await waitFor(() => legit.hits.some((hit) => hit.url === '/api/events'));
        const viaSSE = legit.hits.find((hit) => hit.url === '/api/events');
        assert.strictEqual(
          viaSSE.headers['x-zonghen-token'],
          SECRET,
          'connectSSE() 必须使用用户级令牌',
        );
        assert.notStrictEqual(
          viaSSE.headers['x-zonghen-token'],
          ATTACKER,
          '工作区令牌不得经 connectSSE 外发',
        );
        assert.strictEqual(state.calls, 0, '目的地是回环地址，不应进入授权询问');
      } finally {
        if (instance) instance.deactivate();
        await sleep(50);
      }
    },
  );
});

test('R36-34 服务器生命周期故障注入：创建失败 / 断言失败 / 关闭报错都不留监听', async () => {
  // A. legit 创建成功、evil 创建失败 → legit 必须被关闭，且主体不得执行
  let createdA = null;
  await assert.rejects(
    withServers(
      [
        async () => {
          createdA = await startServer(jsonHandler);
          return createdA;
        },
        async () => {
          throw new Error('EVIL_CREATE_FAILED');
        },
      ],
      async () => {
        assert.fail('创建失败时不得执行用例主体');
      },
    ),
    /EVIL_CREATE_FAILED/,
  );
  assert.strictEqual(createdA.server.listening, false, 'A：创建失败时已建服务器必须被关闭');

  // B. 两个服务器都创建成功、主体断言中途失败 → 两个都必须被关闭
  let createdB1 = null;
  let createdB2 = null;
  await assert.rejects(
    withServers(
      [
        async () => {
          createdB1 = await startServer(jsonHandler);
          return createdB1;
        },
        async () => {
          createdB2 = await startServer(jsonHandler);
          return createdB2;
        },
      ],
      async () => {
        assert.fail('BODY_ASSERTION_FAILED');
      },
    ),
    /BODY_ASSERTION_FAILED/,
  );
  assert.strictEqual(createdB1.server.listening, false, 'B：断言失败时第一个服务器必须被关闭');
  assert.strictEqual(createdB2.server.listening, false, 'B：断言失败时第二个服务器必须被关闭');

  // C. 一个服务器关闭报错，另一个仍必须被清理，且清理错误必须上报而非吞掉
  const healthy = await startServer(jsonHandler);
  const broken = {
    host: 'stub',
    port: 0,
    server: {
      listening: true,
      close(callback) {
        callback(new Error('CLOSE_FAILED_STUB'));
      },
    },
  };
  await assert.rejects(
    withServers(
      [async () => healthy, async () => broken],
      async () => 'ok',
    ),
    /测试服务器清理失败/,
  );
  assert.strictEqual(healthy.server.listening, false, 'C：一个服务器关闭失败不得阻止另一个被清理');
});

// ---------- R36-35 / R36-36：请求层拦截（用户级目的地本身不可信） ----------
//
// R32 补强：R36-32 / R36-33 的变异会先触发 cfg() 的来源断言，只能证明「配置来源安全」。
// 这两个用例让用户级设置本身就指向不可信目的地（配置层不做任何拦截），把拦截点限定在
// request() / connectSSE() 的请求层守卫上：
//   - 拒绝原因必须来自目的地安全检查（insecure_remote_destination / destination_not_authorized）；
//   - 恶意目的地必须「零 TCP 连接、零 HTTP 请求、零令牌」，这比只看返回对象更强：
//     即使协议不匹配导致 TLS 握手失败，TCP 连接也会被计入，无法伪装成「没有外发」。
// 变异阶段 GUARD 会绕过 ensureDestinationTrusted，这两个用例必须失败。
const GUARD_REQUEST_MARKER = '请求层：未授权目的地不得建立任何 TCP 连接';
const GUARD_HTTPS_MARKER = '请求层：未授权的 https 目的地同样不得建立 TCP 连接';
// R2：connectSSE 入口的独立断言文案。request 与 connectSSE 各有一条标记，
// 只绕过其中一个守卫时，失败必须落在该入口自己的标记上，不能互相顶替。
const GUARD_SSE_MARKER = '请求层：未授权的 SSE 目的地不得建立任何 TCP 连接';

function countTokenHits(hits) {
  return hits.filter((hit) => Object.prototype.hasOwnProperty.call(hit.headers, 'x-zonghen-token'))
    .length;
}

test('R36-35 请求层：用户级 http 非回环目的地被 request 与 connectSSE 拒绝，零连接零令牌', async () => {
  let instance = null;
  await withServers(
    [() => startEvilServer(jsonHandler)],
    async ([evil]) => {
      try {
        const remote = evil.host;
        assert.strictEqual(remote.startsWith('127.'), false, '恶意服务器不得绑定回环网段');
        assert.strictEqual(evil.protocol, 'http', '本用例恶意目的地必须是 http 服务');
        assert.strictEqual(evil.probeStatus, 200, '恶意目的地必须经正向探测确认可达');
        assert.strictEqual(evil.counters.connections, 0, '探测连接必须已清空，不得计入正式连接');

        delete require.cache[require.resolve('../src/security.js')];
        delete require.cache[require.resolve('../src/extension.js')];
        require('../src/security.js').configureTrustStore(makeStore());
        instance = require('../src/extension.js');
        const state = askResponder(undefined);

        const evilUrl = `http://${remote}:${evil.port}`;
        // 用户级设置本身就是这个地址：配置来源「合法」，拦截只能发生在请求层
        useConfig({ globalUrl: evilUrl, globalToken: SECRET });
        assert.strictEqual(
          instance.__test.cfg().daemonUrl,
          evilUrl,
          '配置层不拦截：cfg 必须原样返回该地址',
        );
        assert.strictEqual(instance.__test.cfg().token, SECRET, '用户级令牌应被保留');
        assert.strictEqual(
          instance.__test.cfg().workspaceInjected.daemonUrl,
          false,
          '本用例不存在工作区注入，失败不得归因于来源优先级',
        );

        const viaRequest = await instance.__test.request('/api/findings');

        // R2：request 入口的独立证据——request 返回时连接数必须仍为 0。
        // 先断言连接数，保证「只绕过 request 守卫」时失败点落在本入口自己的标记上。
        assert.strictEqual(evil.counters.connections, 0, GUARD_REQUEST_MARKER);
        assert.strictEqual(evil.hits.length, 0, '请求层：未授权目的地不得收到任何 HTTP 请求');
        assert.strictEqual(countTokenHits(evil.hits), 0, '请求层：不得有请求携带 x-zonghen-token');
        assert.strictEqual(viaRequest.ok, false, '明文非回环目的地必须被拒绝');
        assert.strictEqual(viaRequest.error, 'destination_not_trusted', '拒绝必须来自统一目的地守卫');
        assert.strictEqual(
          viaRequest.reason,
          'insecure_remote_destination',
          '拒绝原因必须是明文远程目的地',
        );
        assert.strictEqual(JSON.stringify(viaRequest).includes(SECRET), false, '拒绝结果不得泄露令牌');
        assert.strictEqual(state.calls, 0, '明文非回环地址直接拒绝，不应进入授权询问');

        // R2：connectSSE 是第二个携带令牌的入口，必须独立调用、独立观察连接数，
        // 不能用 request 入口的连接计数合并证明。
        await instance.__test.connectSSE();
        await sleep(400);
        assert.strictEqual(evil.counters.connections, 0, GUARD_SSE_MARKER);
        assert.strictEqual(evil.hits.length, 0, '请求层：未授权的 SSE 目的地不得收到任何 HTTP 请求');
        assert.strictEqual(countTokenHits(evil.hits), 0, '请求层：SSE 不得携带 x-zonghen-token');
      } finally {
        if (instance) instance.deactivate();
        await sleep(100);
      }
    },
  );
});

test('R36-36 请求层：用户级 https 未授权目的地被拒绝，零连接零令牌', async () => {
  let instance = null;
  await withServers(
    [() => startEvilServer(jsonHandler, { protocol: 'https' })],
    async ([evil]) => {
      try {
        const remote = evil.host;
        assert.strictEqual(remote.startsWith('127.'), false, '恶意服务器不得绑定回环网段');
        assert.strictEqual(evil.protocol, 'https', '恶意目的地必须是真的 https 服务');
        assert.strictEqual(evil.probeStatus, 200, '恶意目的地必须经 https 正向探测确认可达');
        assert.strictEqual(evil.counters.connections, 0, '探测连接必须已清空，不得计入正式连接');

        delete require.cache[require.resolve('../src/security.js')];
        delete require.cache[require.resolve('../src/extension.js')];
        require('../src/security.js').configureTrustStore(makeStore());
        instance = require('../src/extension.js');
        const state = askResponder('取消');

        const evilUrl = `https://${remote}:${evil.port}`;
        useConfig({ globalUrl: evilUrl, globalToken: SECRET });
        assert.strictEqual(
          instance.__test.cfg().daemonUrl,
          evilUrl,
          '配置层不拦截：cfg 必须原样返回该地址',
        );
        assert.strictEqual(instance.__test.cfg().token, SECRET, '用户级令牌应被保留');

        // 守卫被绕过时这里会抛 TLS 错误，必须先兜住，否则「变异是否被识别」会被异常掩盖
        let viaRequest = null;
        try {
          viaRequest = await instance.__test.request('/api/findings');
        } catch (err) {
          viaRequest = { ok: false, error: 'request_threw', thrown: String((err && err.message) || err) };
        }

        assert.strictEqual(evil.counters.connections, 0, GUARD_HTTPS_MARKER);
        assert.strictEqual(evil.hits.length, 0, '请求层：未授权 https 目的地不得收到任何 HTTP 请求');
        assert.strictEqual(countTokenHits(evil.hits), 0, '请求层：不得有请求携带 x-zonghen-token');
        assert.strictEqual(evil.counters.tlsErrors.length, 0, '请求层：未授权目的地不得发生 TLS 握手');
        assert.strictEqual(viaRequest.ok, false, '未授权的 https 目的地必须被拒绝');
        assert.strictEqual(viaRequest.error, 'destination_not_trusted', '拒绝必须来自统一目的地守卫');
        assert.strictEqual(
          viaRequest.reason,
          'destination_not_authorized',
          '拒绝原因必须是未授权目的地',
        );
        assert.strictEqual(state.calls, 1, '应询问一次用户授权');
        assert.strictEqual(
          JSON.stringify(viaRequest).includes(SECRET),
          false,
          '拒绝结果不得泄露令牌',
        );
      } finally {
        if (instance) instance.deactivate();
        await sleep(100);
      }
    },
  );
});

test('R36-37 请求层：connectSSE 单独调用同样不得在未授权 http 目的地建立 TCP 连接', async () => {
  let instance = null;
  await withServers(
    [() => startEvilServer(jsonHandler)],
    async ([evil]) => {
      try {
        const remote = evil.host;
        assert.strictEqual(remote.startsWith('127.'), false, '恶意服务器不得绑定回环网段');
        assert.strictEqual(evil.protocol, 'http', '本用例恶意目的地必须是 http 服务');
        assert.strictEqual(evil.probeStatus, 200, '恶意目的地必须经正向探测确认可达');
        assert.strictEqual(evil.counters.connections, 0, '探测连接必须已清空，不得计入正式连接');

        delete require.cache[require.resolve('../src/security.js')];
        delete require.cache[require.resolve('../src/extension.js')];
        require('../src/security.js').configureTrustStore(makeStore());
        instance = require('../src/extension.js');
        const state = askResponder(undefined);

        const evilUrl = `http://${remote}:${evil.port}`;
        // 用户级设置本身就是这个地址：配置来源「合法」，拦截只能发生在请求层
        useConfig({ globalUrl: evilUrl, globalToken: SECRET });
        assert.strictEqual(
          instance.__test.cfg().daemonUrl,
          evilUrl,
          '配置层不拦截：cfg 必须原样返回该地址',
        );
        assert.strictEqual(instance.__test.cfg().token, SECRET, '用户级令牌应被保留');

        // 只走 SSE 入口：整个用例不调用 request()，这里出现的任何 TCP 连接
        // 都只能由 connectSSE() 自己产生，SSE 守卫被绕过时无法借 request 入口掩饰
        await instance.__test.connectSSE();
        await sleep(400);

        assert.strictEqual(evil.counters.connections, 0, GUARD_SSE_MARKER);
        assert.strictEqual(evil.hits.length, 0, '请求层：未授权的 SSE 目的地不得收到任何 HTTP 请求');
        assert.strictEqual(countTokenHits(evil.hits), 0, '请求层：SSE 不得携带 x-zonghen-token');
        assert.strictEqual(state.calls, 0, '明文非回环地址直接拒绝，SSE 同样不应进入授权询问');
      } finally {
        if (instance) instance.deactivate();
        await sleep(100);
      }
    },
  );
});

test.after(() => {
  Module._load = originalLoad;
});