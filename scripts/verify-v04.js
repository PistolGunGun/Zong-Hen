#!/usr/bin/env node
/**
 * v0.4 端到端验证：双助手协同台前端（静态托管 + 聚合接口 + 派单/时间线 + 鉴权）。
 * 与 v0.2 / v0.3 一致，全部在临时工作区 + 本地 mock LLM 上跑，不碰真实项目。
 *
 * 用法: node scripts/verify-v04.js
 */
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApi, makeCheck, makePost, sleep, startDaemon } from './lib/verify-common.js';

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const daemonEntry = path.join(root, 'packages', 'daemon', 'bin', 'daemon.js');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-v04-'));
const port = 44031;
const mockPort = 44032;
const base = `http://127.0.0.1:${port}`;
const api = makeApi(base);
const post = makePost(api);
const configFile = path.join(workspace, '.zonghen', 'config.json');

let exitCode = 0;
const check = makeCheck(() => {
  exitCode = 1;
});

function writeConfig(extra = {}) {
  const cfg = {
    llm: { enabled: true, baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'mock-key', model: 'mock-model' },
    budget: { maxConcurrentLlm: 2, maxLlmRequestsPerHour: 50, maxLlmTokensPerHour: 900000 },
    ...extra,
  };
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2), 'utf8');
}

// 含 blocker 的变更：debugger + eval + 空 catch
const BAD_DIFF = [
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,1 +1,6 @@',
  '+function run(input) {',
  '+  debugger;',
  '+  eval(input);',
  '+  try { JSON.parse(input); } catch (e) {}',
  '+}',
].join('\n');

async function main() {
  console.log(`临时工作区: ${workspace}`);

  // mock LLM：固定返回空数组，审查只依赖内置规则
  const mock = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '[]' } }] }));
    });
  });
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

  writeConfig();
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'app.js'), 'function run(input) {}\n', 'utf8');
  spawnSync('git', ['init', '-q'], { cwd: workspace });
  spawnSync('git', ['config', 'user.email', 'v04@local'], { cwd: workspace });
  spawnSync('git', ['config', 'user.name', 'v04'], { cwd: workspace });
  spawnSync('git', ['add', '.'], { cwd: workspace });
  spawnSync('git', ['commit', '-qm', 'init'], { cwd: workspace });

  const daemon = await startDaemon({ entry: daemonEntry, workspace, extraArgs: ['--port', String(port)] });
  try {
    // ---------- [1] 静态托管 ----------
    console.log('\n[1] 前端静态托管');
    const page = await api('/');
    check('GET / 返回页面', page.status === 200 && /纵横/.test(page.text), `status=${page.status}`);
    check('页面引用 app.js / app.css', /app\.js/.test(page.text) && /app\.css/.test(page.text));
    // 引用必须是能真正拿到 200 的地址（相对路径在 / 下会解析成 /app.css → 404）
    const assets = [...page.text.matchAll(/(?:href|src)="([^"]+)"/g)]
      .map((m) => m[1])
      .filter((u) => !/^https?:/.test(u));
    const assetResults = await Promise.all(assets.map(async (u) => ({ u, r: await api(u) })));
    const brokenAssets = assetResults.filter((x) => x.r.status !== 200).map((x) => `${x.u}=${x.r.status}`);
    check(
      '页面引用的资源全部可访问',
      brokenAssets.length === 0 && assets.length >= 2,
      brokenAssets.join(',') || assets.join(','),
    );
    const css = await api('/app/app.css');
    check('GET /app/app.css 200', css.status === 200 && /--r-card/.test(css.text));
    const js = await api('/app/app.js');
    check('GET /app/app.js 200', js.status === 200 && /from '\.\/js\/data\.js'/.test(js.text));
    const traverse = await api('/app/..%2f..%2fpackage.json');
    check('路径穿越被拒', traverse.status === 404 || traverse.status === 403, `status=${traverse.status}`);
    const missing = await api('/app/nope.html');
    check('缺失文件 404', missing.status === 404, `status=${missing.status}`);

    // ---------- [2] 聚合接口 ----------
    console.log('\n[2] /api/dashboard 聚合');
    const dash0 = await api('/api/dashboard');
    const d0 = dash0.json || {};
    check('dashboard ok', d0.ok === true);
    check(
      '含协同所需字段',
      [
        'stats',
        'openFindings',
        'changes',
        'worktrees',
        'providers',
        'dispatch',
        'hooks',
        'budget',
        'gate',
        'trend',
      ].every((k) => k in d0),
      Object.keys(d0).join(','),
    );
    check('worktrees 为数组', Array.isArray(d0.worktrees));
    check('providers 有内容', Array.isArray(d0.providers?.providers) && d0.providers.providers.length > 0);
    check(
      'dispatch 返回目录',
      typeof d0.dispatch?.dir === 'string' && d0.dispatch.dir.endsWith('dispatch'),
      d0.dispatch?.dir,
    );
    check('workspace 正确', d0.workspace === workspace);

    // ---------- [3] 变更 → 意见 → 时间线 ----------
    console.log('\n[3] 变更审查与协同时间线');
    const change = await post('/api/changes', {
      file: 'src/app.js',
      content: 'function run(input) {\n  debugger;\n  eval(input);\n  try { JSON.parse(input); } catch (e) {}\n}\n',
      diff: BAD_DIFF,
      language: 'javascript',
      agent: 'trae',
    });
    check('变更被接收', change.json?.ok === true, change.json?.error || '');
    await sleep(700);

    const dash1 = await api('/api/dashboard');
    const d1 = dash1.json || {};
    check('待处理意见出现', (d1.openFindings || []).length > 0, `count=${(d1.openFindings || []).length}`);
    check('blocker 被计入', (d1.blockers || 0) > 0, `blockers=${d1.blockers}`);
    check(
      '最近变更含目标文件',
      (d1.changes || []).some((c) => c.file === 'src/app.js'),
    );

    const tl = await api('/api/timeline?limit=50');
    const events = tl.json?.events || [];
    const kinds = new Set(events.map((e) => e.kind));
    check('时间线有事件', events.length > 0, `count=${events.length}`);
    check('时间线含 change 与 finding', kinds.has('change') && kinds.has('finding'), [...kinds].join(','));
    const sorted = events.every((e, i) => i === 0 || (events[i - 1].ts || 0) >= (e.ts || 0));
    check('时间线按时间倒序', sorted);

    // ---------- [4] 派单通道 ----------
    console.log('\n[4] 派单协作');
    const dg0 = await api('/api/dispatch');
    check('派单列表可读', dg0.json?.ok === true && Array.isArray(dg0.json?.tasks));
    const before = dg0.json?.count || 0;
    const created = await post('/api/dispatch', {
      title: '修复 src/app.js 的 eval 与空 catch',
      body: '按审查意见替换 eval，catch 分支补日志',
      file: 'src/app.js',
      provider: 'trae',
    });
    check('派单成功', created.json?.ok === true && Boolean(created.json?.file), created.json?.error || '');
    const dg1 = await api('/api/dispatch');
    check('派单数 +1', (dg1.json?.count || 0) === before + 1, `${before} → ${dg1.json?.count}`);
    const task = (dg1.json?.tasks || [])[0] || {};
    check('任务标题回读正确', task.title === '修复 src/app.js 的 eval 与空 catch', task.title);
    check('任务记录 provider', /provider：trae/.test(fs.readFileSync(created.json.file, 'utf8')));

    // ---------- [5] 意见状态流转 ----------
    console.log('\n[5] 意见状态流转');
    const target = (d1.openFindings || [])[0] || {};
    const fixed = await post(`/api/findings/${encodeURIComponent(target.id)}/status`, { status: 'fixed' });
    check('状态更新成功', fixed.json?.ok === true && fixed.json?.finding?.status === 'fixed', fixed.json?.error || '');
    await sleep(300);
    const dash2 = await api('/api/dashboard');
    const stillOpen = (dash2.json?.openFindings || []).some((f) => f.id === target.id);
    check('已修意见移出待处理', stillOpen === false);
    const reopen = await post(`/api/findings/${encodeURIComponent(target.id)}/status`, { status: 'open' });
    check('可重新打开', reopen.json?.finding?.status === 'open');

    // ---------- [6] 前后端契约一致 ----------
    console.log('\n[6] 前后端接口契约');
    const appJs = fs.readFileSync(path.join(root, 'packages', 'gui', 'app.js'), 'utf8');
    const serverJs = fs.readFileSync(path.join(root, 'packages', 'daemon', 'src', 'server.js'), 'utf8');
    const feCalls = new Set();
    for (const m of appJs.matchAll(/['"`]\/api\/([a-z0-9-]+)/g)) feCalls.add(m[1]);
    const missingApis = [...feCalls].filter((seg) => !serverJs.includes(`/api/${seg}`));
    check('前端调用的接口在 daemon 均存在', missingApis.length === 0, `missing=${missingApis.join(',')}`);
    check('前端不写死端口', !/127\.0\.0\.1:\d+/.test(appJs));
  } finally {
    daemon.child.kill();
    await sleep(400);
  }

  // ---------- [7] 鉴权与页面可访问性 ----------
  console.log('\n[7] token 鉴权');
  const tokenPort = 44033;
  const tokenDaemon = await startDaemon({
    entry: daemonEntry,
    workspace,
    extraArgs: ['--port', String(tokenPort)],
    env: { ZONGHEN_TOKEN: 'secret-v04', ZONGHEN_REQUIRE_AUTH: '1' },
  });
  const tBase = `http://127.0.0.1:${tokenPort}`;
  try {
    const pageOpen = await fetch(`${tBase}/`);
    check('配置 token 后页面仍可打开', pageOpen.status === 200, `status=${pageOpen.status}`);
    const noToken = await fetch(`${tBase}/api/dashboard`);
    check('无 token 访问 /api 被拒', noToken.status === 401, `status=${noToken.status}`);
    const withHeader = await fetch(`${tBase}/api/dashboard`, { headers: { 'x-zonghen-token': 'secret-v04' } });
    check('带 header 通过', withHeader.status === 200, `status=${withHeader.status}`);
    const withQuery = await fetch(`${tBase}/api/timeline?token=secret-v04`);
    check('query token 通过（SSE 场景）', withQuery.status === 200, `status=${withQuery.status}`);
  } finally {
    tokenDaemon.child.kill();
    mock.close();
  }

  console.log(`\n结果: ${exitCode === 0 ? '全部通过' : '存在失败项'}`);
  process.exit(exitCode);
}

main().catch((err) => {
  console.error('验证异常:', err);
  process.exit(1);
});
