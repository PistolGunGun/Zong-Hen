#!/usr/bin/env node
/**
 * v0.2 端到端验证：worktree 隔离、审查回合自动闭环、pre-commit 门禁、预算限流。
 * 全程在临时 git 仓库 + 本地 mock LLM 上跑，不碰真实项目、不消耗真实额度。
 *
 * 用法: node scripts/verify-v02.js
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { makeApi, makeCheck, makePost, sleep, startDaemon, stopDaemon } from './lib/verify-common.js';

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const daemonEntry = path.join(root, 'packages', 'daemon', 'bin', 'daemon.js');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-v02-'));
const port = 44011;
const mockPort = 44012;
const base = `http://127.0.0.1:${port}`;
const api = makeApi(base);
const post = makePost(api);
const configFile = path.join(workspace, '.zonghen', 'config.json');

let exitCode = 0;
const check = makeCheck(() => {
  exitCode = 1;
});
let mockCalls = 0;
let skipped = false;

function skip(label, why) {
  skipped = true;
  console.log(`  SKIP ${label} — ${why}`);
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, windowsHide: true });
    let out = '';
    child.stdout?.on('data', (d) => (out += d.toString()));
    child.stderr?.on('data', (d) => (out += d.toString()));
    child.on('error', (err) => resolve({ code: 127, out: String(err?.message || err) }));
    child.on('close', (code) => resolve({ code: code ?? 0, out }));
  });
}

function writeConfig(overrides = {}) {
  const cfg = {
    llm: {
      enabled: true,
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'mock-key',
      model: 'mock-model',
    },
    budget: { maxConcurrentLlm: 2, maxLlmRequestsPerHour: 30, maxLlmTokensPerHour: 500000 },
    verify: { commands: [{ name: 'node-version', command: 'node', args: ['--version'] }] },
    ...overrides,
  };
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2), 'utf8');
}

const SECRET_DIFF = [
  'diff --git a/src/d.js b/src/d.js',
  '--- a/src/d.js',
  '+++ b/src/d.js',
  '@@ -0,0 +1,2 @@',
  '+export const token = "sk-live-0123456789abcdef";',
  '+export const ok = true;',
].join('\n');

async function main() {
  // mock LLM：证明 LLM 层通路 + 便于验证限流确实作用于这一层
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      mockCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '[{"line":1,"severity":"minor","category":"logic","rule":"mock-llm","message":"mock 深审已通路","suggestion":"无"}]',
              },
            },
          ],
        }),
      );
    });
  });
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

  const gitOk = (await run('git', ['--version'])).code === 0;
  writeConfig();

  // 初始化临时仓库
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.zonghen/\n.trae/\n');
  fs.writeFileSync(path.join(workspace, 'src', 'a.js'), 'export const a = 1;\n');
  if (gitOk) {
    await run('git', ['init', '-q'], { cwd: workspace });
    await run('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace });
    await run('git', ['config', 'user.name', 'ZongHen Test'], { cwd: workspace });
    await run('git', ['config', 'commit.gpgsign', 'false'], { cwd: workspace });
    await run('git', ['add', '-A'], { cwd: workspace });
    await run('git', ['commit', '-q', '-m', 'init'], { cwd: workspace });
  }

  let daemon = await startDaemon({ entry: daemonEntry, workspace, port });
  const health = (await api('/health')).json;
  console.log(`\n[0] health: llmEnabled=${health.llmEnabled} workspace=${workspace}`);
  check('LLM 层已按配置启用', health.llmEnabled === true);

  // ---------- [1] worktree 隔离 ----------
  console.log('\n[1] worktree 隔离');
  if (!gitOk) {
    skip('worktree 隔离', '未检测到 git');
  } else {
    const created = await post('/api/worktrees', { taskId: 'task-1' });
    check('创建 worktree', created.json?.ok === true, created.json?.dir || created.json?.error);
    check('worktree 目录已落盘', created.json?.dir && fs.existsSync(created.json.dir));
    check('分支命名 assistant/task-1', created.json?.branch === 'assistant/task-1');

    const listed = (await api('/api/worktrees')).json;
    check('worktree 可枚举', (listed.count || 0) >= 1, `count=${listed.count}`);

    const evil = await post('/api/worktrees', { taskId: '../evil' });
    check('越界 taskId 被拒绝', evil.status === 400, evil.json?.error);

    const dup = await post('/api/worktrees', { taskId: 'task-1' });
    check('重复创建被拒绝', dup.status === 400, dup.json?.error);

    // ---------- [2] worktree 内验证 ----------
    console.log('\n[2] worktree 验证命令');
    const verified = await post('/api/verify', { taskId: 'task-1' });
    check('verify 执行成功', verified.json?.ok === true, `results=${verified.json?.results?.length}`);
    check('验证命令独立运行', verified.json?.results?.[0]?.ok === true);
    check('主工作区未被污染', fs.existsSync(path.join(workspace, 'src', 'a.js')));

    const removed = await post('/api/worktrees/task-1', {}, 'DELETE');
    check(
      'worktree 可回收',
      removed.json?.ok === true && !fs.existsSync(removed.json?.dir || ''),
      removed.json?.error || removed.json?.notes?.join(','),
    );
    const afterRemove = (await api('/api/worktrees')).json;
    check('回收后不再枚举', (afterRemove.count || 0) === 0, `count=${afterRemove.count}`);
  }

  // ---------- [3] 审查回合自动闭环 ----------
  console.log('\n[3] 审查回合自动闭环');
  const b1 = (
    await post('/api/changes', {
      file: 'src/b.js',
      language: 'javascript',
      diff: [
        'diff --git a/src/b.js b/src/b.js',
        '--- a/src/b.js',
        '+++ b/src/b.js',
        '@@ -0,0 +1,4 @@',
        '+export function b() {',
        '+  debugger;',
        '+  return 1;',
        '+}',
      ].join('\n'),
    })
  ).json;
  const dbg1 = (b1.findings || []).find((f) => f.rule === 'no-debugger');
  check('首次审查命中 debugger', Boolean(dbg1), `line=${dbg1?.line} status=${dbg1?.status}`);

  await post('/api/changes', {
      file: 'src/b.js',
      language: 'javascript',
      diff: [
        'diff --git a/src/b.js b/src/b.js',
        '--- a/src/b.js',
        '+++ b/src/b.js',
        '@@ -1,4 +1,4 @@',
        ' export function b() {',
        '-  debugger;',
        '+  const x = 1;',
        '   return 1;',
        ' }',
      ].join('\n'),
  });
  // v0.5 起：blocker / major 不再直接判 fixed，必须转 pending_verification，由验证结果或人工确认收口
  const openAfter = (await api('/api/findings?status=open&file=src/b.js')).json;
  check('该文件不再有未处理 debugger', !(openAfter.findings || []).some((f) => f.rule === 'no-debugger'));
  const pvList = (await api('/api/findings?status=pending_verification&file=src/b.js')).json;
  const fixedList = (await api('/api/findings?status=fixed&file=src/b.js')).json;
  check(
    '问题消失后闭环为待验证/已修复',
    (pvList.count || 0) + (fixedList.count || 0) >= 1,
    `pending=${pvList.count} fixed=${fixedList.count}`,
  );

  // 反向：diff 未覆盖到的问题不能被误判为已修复
  const c1 = (
    await post('/api/changes', {
      file: 'src/c.js',
      language: 'javascript',
      diff: [
        'diff --git a/src/c.js b/src/c.js',
        '--- a/src/c.js',
        '+++ b/src/c.js',
        '@@ -0,0 +1,10 @@',
        '+const c1 = 1;',
        '+const c2 = 2;',
        '+const c3 = 3;',
        '+const c4 = 4;',
        '+const c5 = 5;',
        '+const c6 = 6;',
        '+const c7 = 7;',
        '+const c8 = 8;',
        '+const c9 = 9;',
        '+  debugger;',
      ].join('\n'),
    })
  ).json;
  const cDbg = (c1.findings || []).find((f) => f.rule === 'no-debugger');
  check('第 10 行 debugger 被记录', cDbg?.line === 10, `line=${cDbg?.line}`);

  const c2 = (
    await post('/api/changes', {
      file: 'src/c.js',
      language: 'javascript',
      diff: [
        'diff --git a/src/c.js b/src/c.js',
        '--- a/src/c.js',
        '+++ b/src/c.js',
        '@@ -1,10 +1,10 @@',
        '-const c1 = 0;',
        '+const c1 = 1;',
        ' const c2 = 2;',
        ' const c3 = 3;',
        ' const c4 = 4;',
        ' const c5 = 5;',
        ' const c6 = 6;',
        ' const c7 = 7;',
        ' const c8 = 8;',
        ' const c9 = 9;',
        '   debugger;',
      ].join('\n'),
    })
  ).json;
  const cOpen = (await api('/api/findings?status=open&file=src/c.js')).json;
  const stillOpen = (cOpen.findings || []).some((f) => f.rule === 'no-debugger' && f.line === 10);
  check('未覆盖行不被误判为已修复', stillOpen && (c2.resolved || 0) === 0, `resolved=${c2.resolved}`);

  // ---------- [4] pre-commit 门禁 ----------
  console.log('\n[4] pre-commit 门禁');
  if (!gitOk) {
    skip('pre-commit 门禁', '未检测到 git');
  } else {
    const hookFile = path.join(workspace, '.git', 'hooks', 'pre-commit');
    const inst = await post('/api/hooks/install', {});
    check('安装 pre-commit hook', inst.json?.ok === true, inst.json?.error);
    check('hook 已写入并带标记', fs.existsSync(hookFile) && fs.readFileSync(hookFile, 'utf8').includes('ZONGHEN'));

    // 真实落盘一份带密钥的文件，保证 index 有内容、hook 一定被 git 调用
    fs.writeFileSync(
      path.join(workspace, 'src', 'd.js'),
      'export const token = "sk-live-0123456789abcdef";\nexport const ok = true;\n',
    );
    await post('/api/changes', { file: 'src/d.js', language: 'javascript', diff: SECRET_DIFF });
    const gate = (await api('/api/gate')).json;
    check(
      '门禁识别 blocker',
      gate.pass === false && (gate.blocking || []).length >= 1,
      `blocking=${gate.blocking?.length}`,
    );

    await run('git', ['add', '-A'], { cwd: workspace });
    const staged = await run('git', ['diff', '--cached', '--name-only'], { cwd: workspace });
    check('存在待提交变更', staged.out.trim().length > 0, `staged=${staged.out.trim().replace(/\n/g, ',')}`);

    const blockedCommit = await run('git', ['commit', '-m', 'should be blocked'], {
      cwd: workspace,
      env: { ...process.env, ZONGHEN_DAEMON: base },
    });
    check(
      'commit 被门禁拦截',
      blockedCommit.code !== 0 && /提交被拦截/.test(blockedCommit.out) && !/nothing to commit/.test(blockedCommit.out),
      `exit=${blockedCommit.code}`,
    );
    const statusAfterBlock = await run('git', ['status', '--porcelain'], { cwd: workspace });
    console.log(`    拦截后工作区状态: ${statusAfterBlock.out.trim().split('\n').slice(0, 5).join(' / ')}`);

    // 逃生门：确认「存在 blocker 的前提下」显式跳过仍能提交
    fs.writeFileSync(path.join(workspace, 'src', 'f.js'), 'export const f = 1;\n');
    await run('git', ['add', '-A'], { cwd: workspace });
    const bypass = await run('git', ['commit', '-m', 'bypass with env'], {
      cwd: workspace,
      env: { ...process.env, ZONGHEN_DAEMON: base, ZONGHEN_SKIP_GATE: '1' },
    });
    check('逃生门可放行', bypass.code === 0, `exit=${bypass.code} ${bypass.out.replace(/\s+/g, ' ').slice(0, 300)}`);

    const unins = await post('/api/hooks/uninstall', {});
    check('卸载 hook 恢复现场', unins.json?.removed === true && !fs.existsSync(hookFile), unins.json?.reason);
  }

  // ---------- [5] LLM 通路 + 预算 ----------
  console.log('\n[5] 预算与限流');
  check('mock LLM 已被调用（LLM 层通路验证）', mockCalls > 0, `calls=${mockCalls}`);
  const budget = (await api('/api/budget')).json;
  check('预算快照可读', budget.ok === true && typeof budget.requestsLastHour === 'number');
  check('token 计入预算', (budget.tokensLastHour || 0) > 0, `tokens=${budget.tokensLastHour}`);

  await stopDaemon(daemon);
  writeConfig({ budget: { maxConcurrentLlm: 1, maxLlmRequestsPerHour: 0, maxLlmTokensPerHour: 1 } });
  daemon = await startDaemon({ entry: daemonEntry, workspace, port });
  // 启动即探活会异步打一次模型请求，等计数稳定后再取基线，避免把探活算成审查请求
  let before = mockCalls;
  for (let i = 0; i < 20; i += 1) {
    await sleep(200);
    if (mockCalls === before) break;
    before = mockCalls;
  }
  const limited = (
    await post('/api/changes', {
      file: 'src/e.js',
      language: 'javascript',
      diff: [
        'diff --git a/src/e.js b/src/e.js',
        '--- a/src/e.js',
        '+++ b/src/e.js',
        '@@ -0,0 +1,2 @@',
        '+export const e = 1;',
        '+export const f = 2;',
      ].join('\n'),
    })
  ).json;
  const notesText = (limited.notes || []).join(' | ');
  check('超预算时 LLM 层被跳过', /llm: 跳过/.test(notesText), notesText);
  check('跳过时不发起模型请求', mockCalls === before, `calls ${before} → ${mockCalls}`);
  check('降级不影响启发式层', Array.isArray(limited.findings));

  await stopDaemon(daemon);
  mock.close();
  await sleep(200);

  console.log(`\n验证结束，exitCode=${exitCode}${skipped ? '（含 SKIP，需人工确认 git 环境）' : ''}`);
  console.log(`临时工作区: ${workspace}`);
  process.exitCode = exitCode;
}

main().catch((err) => {
  console.error(`验证异常: ${err?.message || err}`);
  process.exitCode = 1;
});
