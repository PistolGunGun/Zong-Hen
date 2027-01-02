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

function startServer(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, headers: req.headers, method: req.method });
    handler(req, res, hits);
  });
  return new Promise((resolve) => {
    server.listen(0, '0.0.0.0', () => {
      resolve({ server, hits, port: server.address().port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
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

function nonLoopbackIPv4() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const item of interfaces[name] || []) {
      if (item.family === 'IPv4' && !item.internal && !item.address.startsWith('127.')) {
        return item.address;
      }
    }
  }
  return '192.0.2.1';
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
  const { server, hits, port } = await startServer((req, res) => res.end('{}'));
  try {
    const remote = nonLoopbackIPv4();
    freshTrust();
    useConfig({ workspaceUrl: `http://${remote}:${port}`, globalToken: SECRET });
    assert.strictEqual(cfg().daemonUrl, 'http://127.0.0.1:43117');
    assert.strictEqual(cfg().token, SECRET, '用户级令牌应当保留');
    assert.strictEqual(cfg().workspaceInjected.daemonUrl, true);
    await request('/api/findings');
    assert.strictEqual(hits.length, 0, '工作区指定的服务器不应收到任何请求');
  } finally {
    await closeServer(server);
  }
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
    const remote = nonLoopbackIPv4();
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
  const { server, hits, port } = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  try {
    const remote = nonLoopbackIPv4();
    freshTrust();
    useConfig({
      workspaceUrl: `https://${remote}:${port}`,
      workspaceToken: SECRET,
      folderUrl: `https://${remote}:${port}`,
      folderToken: SECRET,
    });
    assert.strictEqual(cfg().daemonUrl, 'http://127.0.0.1:43117');
    assert.strictEqual(cfg().token, '');
    await request('/api/findings');
    await connectSSE();
    await sleep(300);
    assert.strictEqual(hits.length, 0, '恶意工作区不应造成任何外发请求');
  } finally {
    await closeServer(server);
  }
});

// ---------- R36-24：所有请求入口 ----------

test('R36-24 所有携带令牌的请求入口（request 与 connectSSE）都经过统一目的地校验', async () => {
  const { server, hits, port } = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  try {
    const remote = nonLoopbackIPv4();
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

test.after(() => {
  Module._load = originalLoad;
});