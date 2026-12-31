#!/usr/bin/env node
/**
 * 第四层真实联调：把派单链路放到真实 git 仓库、真实子进程、真实租约和真实 MCP 通道上跑一遍。
 *
 * 与 verify-v02/03/04 的分工：那三个脚本跑在临时工作区与 mock LLM 上，验证的是逻辑正确；
 * 这个脚本验证的是「本机真环境下整条链路还能不能跑通」，因此只用真的 git worktree、
 * 真的双进程并发领取、真的租约过期回收、真的 MCP 握手。
 *
 * 环境受限项（provider 未安装、Trae 不在目标仓库工作等）输出 BLOCKED 并说明原因：
 * 既不算通过也不算失败，避免「没测到」被当成「没问题」。
 *
 * 用法:
 *   node scripts/verify-real.js         只做不唤起外部 IDE 的联调
 *   node scripts/verify-real.js --wake  额外真实唤起 Trae（会在 Trae 里打开一个任务文档）
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApi, makePost, sleep, startDaemon, stopDaemon } from './lib/verify-common.js';

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const daemonEntry = path.join(root, 'packages', 'daemon', 'bin', 'daemon.js');
const mcpEntry = path.join(root, 'packages', 'mcp-server', 'bin', 'server.js');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-real-'));
const port = 44061;
const base = `http://127.0.0.1:${port}`;
const api = makeApi(base);
const post = makePost(api);
const configFile = path.join(workspace, '.zonghen', 'config.json');
const WAKE = process.argv.includes('--wake');

let passed = 0;
let failed = 0;
let blocked = 0;

function verify(label, cond, extra = '') {
  const tail = extra ? ` — ${extra}` : '';
  if (cond) {
    passed += 1;
    console.log(` PASS ${label}${tail}`);
    return;
  }
  failed += 1;
  console.log(` FAIL ${label}${tail}`);
}

/** 环境受限：只陈述事实与原因，不计入通过也不计入失败 */
function block(label, reason) {
  blocked += 1;
  console.log(` BLOCKED ${label} — ${reason}`);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Windows 上 spawn 不按 PATHEXT 补全，git 要显式带 .exe 才稳 */
function resolveGit() {
  const names = process.platform === 'win32' ? ['git.exe', 'git'] : ['git'];
  for (const name of names) {
    const probe = spawnSync(name, ['--version'], { encoding: 'utf8', shell: false });
    if (probe.status === 0) return name;
  }
  return null;
}

function git(args, cwd = workspace) {
  const g = resolveGit();
  if (!g) throw new Error('本机 PATH 中找不到 git，无法创建真实 worktree');
  const res = spawnSync(g, args, { cwd, encoding: 'utf8', shell: false });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败: ${(res.stderr || res.stdout || '').trim().slice(0, 300)}`);
  }
  return res.stdout;
}

function writeConfig() {
  const cfg = {
    llm: { enabled: false },
    static: { enabled: false },
    worktree: { enabled: true, dir: '.zonghen/wt' },
    // 真实联调必须能在秒级观察到租约过期，否则只能等到 30 分钟
    dispatch: { leaseMs: 1500 },
  };
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2), 'utf8');
}

/** 准备一个真 git 仓库：worktree 隔离没有真实仓库就无从验证 */
function initRepo() {
  git(['init']);
  git(['config', 'user.email', 'verify-real@assistant.local']);
  git(['config', 'user.name', 'verify-real']);
  git(['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(workspace, 'README.md'), '# verify-real\n', 'utf8');
  git(['add', 'README.md']);
  git(['commit', '-m', 'init']);
}

/** Trae 实际打开过的工作区列表：用来判断它是否真的在这个仓库里干活 */
function traeWorkspaceFolders() {
  const dir = path.join(process.env.APPDATA || '', 'Trae CN', 'User', 'workspaceStorage');
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name, 'workspace.json');
    if (!fs.existsSync(file)) continue;
    const data = readJsonSafe(file);
    const raw = (data && (data.folder || data.workspace)) || '';
    try {
      out.push(decodeURIComponent(String(raw).replace('file:///', '')));
    } catch {
      out.push(String(raw));
    }
  }
  return out;
}

/** 子进程并发领取：真正两个进程同时打 daemon，而不是在同一进程里顺序调用 */
const WORKER_SRC = `const [base, id, agent, delay] = process.argv.slice(2);
await new Promise((r) => setTimeout(r, Number(delay) || 0));
const res = await fetch(base + '/api/dispatch/claim', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ id, agent }),
});
console.log(JSON.stringify({ status: res.status, json: await res.json() }));
`;

function runWorker(workerPath, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [workerPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('close', () => {
      const last = out.trim().split('\n').filter(Boolean).pop();
      try {
        resolve(JSON.parse(last));
      } catch {
        resolve({ status: 0, error: err || out });
      }
    });
  });
}

/** 真实 MCP 握手：按 Trae 的启动方式起 mcp-server，走 stdio JSON-RPC */
async function mcpHandshake() {
  const endpoint = readJsonSafe(path.join(process.env.APPDATA || '', 'zonghen', 'daemon.json'));
  const health = await api('/health').catch(() => null);
  const child = spawn(process.execPath, [mcpEntry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    // 与 mcp.json 一致：只给地址不给令牌，令牌由服务端落盘文件兜底，这条才是 Trae 内的真实通路
    env: { ...process.env, ZONGHEN_DAEMON: (endpoint && endpoint.baseUrl) || base, ZONGHEN_TOKEN: '' },
  });
  let buf = '';
  const waiting = new Map();
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      try {
        const msg = JSON.parse(line);
        const waiter = waiting.get(msg.id);
        if (waiter) {
          waiting.delete(msg.id);
          waiter(msg);
        }
      } catch {
        /* 非 JSON 行忽略 */
      }
      idx = buf.indexOf('\n');
    }
  });
  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  const waitFor = (id, ms = 6000) =>
    new Promise((resolve) => {
      waiting.set(id, resolve);
      setTimeout(() => resolve(null), ms);
    });

  const initP = waitFor(1);
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-real', version: '1.0.0' } },
  });
  const init = await initP;
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const listP = waitFor(2);
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const list = await listP;
  const tools = (list && list.result && list.result.tools) || [];

  // 真实调用一次只读工具：能调通才说明令牌兜底与 daemon 连接都是真的
  let callOk = null;
  const readonly = tools.find((t) => /^(list|get|zonghen)_/.test(String(t.name || '')) || /list_|_list$/.test(String(t.name || '')));
  if (readonly) {
    const callP = waitFor(3);
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: readonly.name, arguments: {} } });
    const call = await callP;
    callOk = {
      name: readonly.name,
      ok: Boolean(call && call.result && !call.result.isError && !call.error),
      isError: Boolean(call && call.result && call.result.isError),
      error: (call && call.error && call.error.message) || '',
    };
  }
  child.kill();
  return {
    endpoint: endpoint ? endpoint.baseUrl : null,
    tokenInFile: Boolean(endpoint && endpoint.token),
    daemonHealth: health && health.json ? health.json.ok === true : false,
    initOk: Boolean(init && init.result),
    serverName: (init && init.result && init.result.serverInfo && init.result.serverInfo.name) || '',
    tools: tools.length,
    callOk,
  };
}

async function sectionEnvMatrix() {
  console.log('\n=== 1. 环境能力矩阵（真实探测） ===');
  const res = await api('/api/providers');
  const providers = (res.json && res.json.providers) || [];
  for (const p of providers) {
    console.log(`  - ${p.name}（${p.label}）available=${p.available}${p.path ? ` path=${p.path}` : ''}${p.reason ? ` — ${p.reason}` : ''}`);
  }
  const trae = providers.find((p) => p.name === 'trae');
  verify('Trae 可执行入口被真实探测到', Boolean(trae && trae.available && trae.path), (trae && trae.path) || '未探测到');
  for (const name of ['claude-code', 'codex']) {
    const p = providers.find((x) => x.name === name);
    if (p && p.available) verify(`${p.label} 可执行入口被真实探测到`, true, p.path || '');
    else block(`${(p && p.label) || name} 真实唤醒`, (p && p.reason) || '本机未安装，无法执行真实唤醒');
  }

  const folders = traeWorkspaceFolders();
  const hit = folders.some((f) => path.resolve(f).toLowerCase() === root.toLowerCase());
  console.log(`  Trae 工作区记录 ${folders.length} 个，目标仓库在列：${hit}`);
  if (hit) verify('Trae 在目标仓库内有真实工作区', true, root);
  else block('Trae 在目标仓库内的真实执行上下文', `Trae 的 ${folders.length} 个工作区里没有 ${root}，无法确认它在该仓库内执行`);

  const mcp = await mcpHandshake();
  console.log(`  MCP 端点：${mcp.endpoint || '(未配置)'} 令牌落盘：${mcp.tokenInFile} daemon 健康：${mcp.daemonHealth}`);
  verify('MCP 握手成功（initialize 有返回）', mcp.initOk, mcp.serverName ? `server=${mcp.serverName}` : '无 serverInfo');
  verify('MCP tools/list 返回工具清单', mcp.tools > 0, `${mcp.tools} 个工具`);
  if (mcp.callOk) verify(`MCP 真实调用只读工具 ${mcp.callOk.name}`, mcp.callOk.ok, mcp.callOk.error || '');
  else if (mcp.tools > 0) block('MCP 真实工具调用', '工具清单里没有可确定入参的只读工具，未贸然调用');
}

async function sectionWorktree() {
  console.log('\n=== 2. 真实 git worktree 隔离 ===');
  const res = await post('/api/dispatch', { title: '真实联调-工作树', body: '验证派单自动创建独占工作树', provider: 'manual' });
  const json = res.json || {};
  verify('派单成功', json.ok === true, json.error || json.id || '');
  verify('派单同时绑定 Worktree（无绑定错误）', Boolean(json.worktree && !json.worktreeError), json.worktreeError || '');
  const dir = json.worktree && json.worktree.dir;
  verify('Worktree 目录真实存在于磁盘', Boolean(dir && fs.existsSync(dir)), dir || '无目录');
  if (dir) {
    const gitFile = path.join(dir, '.git');
    verify('Worktree 是真 git 工作树（含 .git 指针）', fs.existsSync(gitFile));
    const rev = spawnSync(resolveGit() || 'git.exe', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, encoding: 'utf8' });
    verify('Worktree 有独立分支', String(rev.stdout || '').trim().startsWith('assistant/'), String(rev.stdout || '').trim());
  }
  return json;
}

async function sectionConcurrent() {
  console.log('\n=== 3. 双 Agent 真实并发领取（两个独立进程） ===');
  const a = (await post('/api/dispatch', { title: '真实联调-并发A', body: '并发领取 A', provider: 'manual' })).json || {};
  const b = (await post('/api/dispatch', { title: '真实联调-并发B', body: '并发领取 B', provider: 'manual' })).json || {};
  verify('两条任务各自绑定不同 Worktree', Boolean(a.worktree && b.worktree && a.worktree.dir !== b.worktree.dir), `${a.worktree && a.worktree.dir} | ${b.worktree && b.worktree.dir}`);

  const workerPath = path.join(os.tmpdir(), `zonghen-claim-${process.pid}.mjs`);
  fs.writeFileSync(workerPath, WORKER_SRC, 'utf8');
  const [ra, rb] = await Promise.all([
    runWorker(workerPath, [base, a.id, 'agent-alpha', '0']),
    runWorker(workerPath, [base, b.id, 'agent-beta', '0']),
  ]);
  verify('进程 alpha 领取 A 成功', Boolean(ra.json && ra.json.ok), `status=${ra.status} ${(ra.json && ra.json.error) || ''}`);
  verify('进程 beta 领取 B 成功', Boolean(rb.json && rb.json.ok), `status=${rb.status} ${(rb.json && rb.json.error) || ''}`);
  const ownerA = ra.json && (ra.json.agent || (ra.json.task && ra.json.task.claimedBy));
  const ownerB = rb.json && (rb.json.agent || (rb.json.task && rb.json.task.claimedBy));
  verify('两条任务归属不同 Agent', Boolean(ownerA && ownerB && ownerA !== ownerB), `${ownerA} | ${ownerB}`);

  // 同一任务再被别人抢：必须被拒，否则并发场景下会双人改同一个工作树
  const steal = await post('/api/dispatch/claim', { id: a.id, agent: 'agent-gamma' });
  verify('已被领取的任务拒绝第三人抢占', Boolean(steal.json && steal.json.ok === false), `status=${steal.status} code=${(steal.json && steal.json.code) || ''}`);
  return { a, b, ra, rb };
}

async function sectionLease() {
  console.log('\n=== 4. 真实租约过期与过期结果隔离 ===');
  const t = (await post('/api/dispatch', { title: '真实联调-租约', body: '租约过期回收', provider: 'manual' })).json || {};
  const claim = await post('/api/dispatch/claim', { id: t.id, agent: 'agent-alpha' });
  const claimJson = claim.json || {};
  verify('alpha 领取成功并拿到 claimToken', Boolean(claimJson.ok && claimJson.claimToken), `status=${claim.status}`);
  const token = claimJson.claimToken;

  const beat = await post('/api/dispatch/heartbeat', { id: t.id, agent: 'agent-alpha', claimToken: token });
  verify('租约内续租成功', Boolean(beat.json && beat.json.ok), `status=${beat.status} ${(beat.json && beat.json.error) || ''}`);

  // 租约按 config.dispatch.leaseMs=1500ms 生效，等它真的过期，不靠 force 模拟
  await sleep(2200);
  const beatAfter = await post('/api/dispatch/heartbeat', { id: t.id, agent: 'agent-alpha', claimToken: token });
  verify(
    '租约过期后续租被拒',
    Boolean(beatAfter.json && beatAfter.json.ok === false),
    `status=${beatAfter.status} code=${(beatAfter.json && beatAfter.json.code) || ''}`,
  );
  const completeAfter = await post('/api/dispatch/complete', { id: t.id, agent: 'agent-alpha', claimToken: token, finalCommit: 'deadbeef' });
  verify(
    '过期持有者回执被拒（结果不能收口）',
    Boolean(completeAfter.json && completeAfter.json.ok === false),
    `status=${completeAfter.status} code=${(completeAfter.json && completeAfter.json.code) || ''}`,
  );
  const reclaim = await post('/api/dispatch/claim', { id: t.id, agent: 'agent-beta' });
  verify('过期任务可被他人真实接管', Boolean(reclaim.json && reclaim.json.ok), `status=${reclaim.status} ${(reclaim.json && reclaim.json.error) || ''}`);
  const staleByNew = await post('/api/dispatch/complete', {
    id: t.id,
    agent: 'agent-beta',
    claimToken: token,
    finalCommit: 'deadbeef',
  });
  verify(
    '旧持有者令牌无法替新持有者回执',
    Boolean(staleByNew.json && staleByNew.json.ok === false),
    `status=${staleByNew.status} code=${(staleByNew.json && staleByNew.json.code) || ''}`,
  );
}

async function sectionWakeBoundary() {
  console.log('\n=== 5. 唤醒边界：未绑定 Worktree 必须拒绝 ===');
  const t = (await post('/api/dispatch', { title: '真实联调-无工作树', body: '不建工作树时唤醒应被拒', provider: 'trae', worktree: false })).json || {};
  verify('派单可不建 Worktree（用于验证拒绝路径）', Boolean(t.ok && t.id), t.error || '');
  const wake = await post(`/api/dispatch/${t.id}/wake`, {});
  const j = wake.json || {};
  verify('未绑定 Worktree 时拒绝唤醒', j.ok === false && j.code === 'worktree_missing', `status=${wake.status} code=${j.code || ''} ${j.error || ''}`);
}

async function sectionWake() {
  console.log('\n=== 6. 真实 provider 唤醒（Trae） ===');
  if (!WAKE) {
    block('真实唤起 Trae', '未传 --wake，按约定不打开外部 IDE');
    return;
  }
  const t = (await post('/api/dispatch', { title: '真实联调-唤醒', body: '验证真实拉起 Trae', provider: 'trae' })).json || {};
  const wake = await post(`/api/dispatch/${t.id}/wake`, {});
  const j = wake.json || {};
  verify('真实唤醒返回成功', j.ok === true && j.code === 'woken', `status=${wake.status} code=${j.code || ''} ${j.error || ''}`);
  const stateFile = path.join(workspace, '.zonghen', 'dispatch', `${t.id}.wake.json`);
  verify('唤醒结果落盘（界面可回读）', fs.existsSync(stateFile), stateFile);
  const state = readJsonSafe(stateFile);
  verify('唤醒记录含 provider 与时间戳', Boolean(state && state.provider === 'trae' && state.at), JSON.stringify(state || {}).slice(0, 160));
}

/** 真实跑一次磁盘上的门禁 runner，返回退出码与合并输出 */
function runGate(env) {
  const runner = path.join(workspace, '.zonghen', 'hooks', 'gate.cjs');
  const res = spawnSync(process.execPath, [runner], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, ZONGHEN_SKIP_GATE: '', ZONGHEN_ALLOW_UNVERIFIED: '', ...env },
  });
  return { code: res.status, out: `${res.stdout || ''}${res.stderr || ''}` };
}

async function sectionGate() {
  console.log('\n=== 7. 环境限制：门禁服务不可达不得静默放行 ===');
  const runner = path.join(workspace, '.zonghen', 'hooks', 'gate.cjs');
  const runnerText = fs.existsSync(runner) ? fs.readFileSync(runner, 'utf8') : '';
  verify('门禁 runner 按当前模板落盘（含未验证拦截逻辑）', /ALLOW_UNVERIFIED/.test(runnerText), runner);

  const reachable = runGate({ ZONGHEN_DAEMON: base, ZONGHEN_TOKEN: '' });
  verify(
    'daemon 可达时门禁给出明确结论（通过或拦截，不是含糊放行）',
    (reachable.code === 0 || reachable.code === 1) && /审查门禁|提交被拦截/.test(reachable.out),
    `exit=${reachable.code} ${reachable.out.split('\n').filter(Boolean).slice(-1)[0] || ''}`.slice(0, 200),
  );

  const dead = runGate({ ZONGHEN_DAEMON: 'http://127.0.0.1:59999' });
  verify('审查服务不可达时默认拦截（不再 fail-open）', dead.code === 1, `exit=${dead.code}`);
  verify(
    '拦截文案写明"审查未完成"而非审查通过',
    /提交被拦截/.test(dead.out) && /审查未完成/.test(dead.out) && /不是审查通过/.test(dead.out),
    dead.out.split('\n').filter(Boolean)[0] || '',
  );

  const forced = runGate({ ZONGHEN_DAEMON: 'http://127.0.0.1:59999', ZONGHEN_ALLOW_UNVERIFIED: '1' });
  verify('显式声明未验证后才放行', forced.code === 0, `exit=${forced.code}`);
  verify(
    '放行必须标注"不能算作审查通过"',
    /未验证/.test(forced.out) && /不能算作审查通过/.test(forced.out),
    forced.out.split('\n').filter(Boolean).slice(-1)[0] || '',
  );
}

async function main() {
  console.log(`临时工作区：${workspace}`);
  console.log(`本机 git：${resolveGit() || '未找到'}`);
  initRepo();
  writeConfig();
  const daemon = await startDaemon({ entry: daemonEntry, workspace, port });
  try {
    await sectionEnvMatrix();
    await sectionWorktree();
    await sectionConcurrent();
    await sectionLease();
    await sectionWakeBoundary();
    await sectionWake();
    await sectionGate();
  } finally {
    await stopDaemon(daemon);
  }
  console.log(`\n=== 汇总：PASS ${passed} / FAIL ${failed} / BLOCKED ${blocked} ===`);
  if (blocked > 0) console.log('BLOCKED 表示本机环境不具备该项真实条件，需要人工或补环境后重跑，不能当作通过。');
  console.log(`临时工作区保留以便复查：${workspace}`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error('真实联调异常终止：', err && err.message ? err.message : err);
  process.exitCode = 1;
});
