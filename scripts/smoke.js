#!/usr/bin/env node
/**
 * 端到端冒烟测试：不需要 Trae、不需要 LLM Key。
 * 启动 daemon → 投递一个「故意写坏」的变更 → 断言命中内置规则 → 验证门禁与规则文件。
 *
 * 用法: node scripts/smoke.js
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const daemonEntry = path.join(root, 'packages', 'daemon', 'bin', 'daemon.js');

// 异常退出时也要回收 daemon 子进程，避免脚本挂死
let activeChild = null;
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-smoke-'));
const port = 43999;

const bad = [
  'diff --git a/src/demo.js b/src/demo.js',
  '--- a/src/demo.js',
  '+++ b/src/demo.js',
  '@@ -1,3 +1,12 @@',
  ' export function pay(amount) {',
  '+  const apiKey = "sk-live-9f8a7b6c5d4e3f2a1b";',
  '+  debugger;',
  '+  try {',
  '+    return fetch("/pay", { method: "POST", body: amount });',
  '+  } catch (e) {}',
  '+  if (amount == null) { console.log("no amount"); }',
  '+  const data: any = eval(amount);',
  '+  // TODO: 补测试',
  ' }',
].join('\n');

function log(msg) {
  console.log(msg);
}

async function main() {
  const child = spawn(process.execPath, [daemonEntry, '--workspace', workspace, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // 临时工作区 + 本机端口：显式关闭鉴权，鉴权行为由 p1-http-security 覆盖
    env: {
      ...process.env,
      ZONGHEN_API_KEY: '',
      ZONGHEN_MODEL: '',
      ZONGHEN_REQUIRE_AUTH: '0',
    },
  });
  activeChild = child;
  let ready = false;
  child.stdout.on('data', (d) => {
    const s = d.toString();
    process.stdout.write(`  daemon| ${s}`);
    if (s.includes('daemon 已启动')) ready = true;
  });
  child.stderr.on('data', (d) => process.stdout.write(`  daemon! ${d.toString()}`));

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40 && !ready; i += 1) {
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!ready) throw new Error('daemon 启动超时');

  const health = await (await fetch(`${base}/health`)).json();
  log(`\n[1] health: workspace=${health.workspace} llmEnabled=${health.llmEnabled}`);

  const res = await (
    await fetch(`${base}/api/changes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: 'src/demo.js', language: 'javascript', diff: bad, trigger: 'smoke' }),
    })
  ).json();

  log(`[2] 审查完成: 新增 ${res.created} 条，更新 ${res.updated} 条`);
  for (const note of res.notes || []) log(`    备注: ${note}`);

  const rules = ['hardcoded-secret', 'no-debugger', 'empty-catch', 'dangerous-eval'];
  const hit = new Set((res.findings || []).map((f) => f.rule));
  for (const r of rules) {
    const ok = hit.has(r);
    log(`    ${ok ? 'PASS' : 'FAIL'} 命中规则 ${r}`);
    if (!ok) process.exitCode = 1;
  }

  const gate = await (await fetch(`${base}/api/gate`)).json();
  log(`[3] 门禁: pass=${gate.pass} 阻塞 ${gate.blocking?.length ?? 0} 条`);
  if (gate.pass) {
    log('    FAIL 期望门禁拦截（存在 blocker）');
    process.exitCode = 1;
  } else {
    log('    PASS 门禁正确拦截');
  }

  const rulesFile = path.join(workspace, '.trae', 'rules', 'assistant-review.md');
  const exists = fs.existsSync(rulesFile);
  log(`[4] 规则回灌文件: ${exists ? 'PASS' : 'FAIL'} ${rulesFile}`);
  if (!exists) process.exitCode = 1;
  else log(`    内容预览: ${fs.readFileSync(rulesFile, 'utf8').split('\n').slice(0, 6).join(' / ')}`);

  const listed = await (await fetch(`${base}/api/findings?status=open`)).json();
  log(`[5] 未处理意见: ${listed.count} 条`);

  const ack = await (
    await fetch(`${base}/api/findings/${encodeURIComponent(listed.findings[0].id)}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'fixed' }),
    })
  ).json();
  log(`[6] 状态流转: ${ack.ok ? 'PASS' : 'FAIL'} → ${ack.finding?.status}`);

  const afterAck = await (await fetch(`${base}/api/findings?status=open`)).json();
  const regression = afterAck.findings.some(
    (f) => f.rule === listed.findings[0].rule && f.line === listed.findings[0].line,
  );
  log(`[7] 已修复项不再复活: ${regression ? 'WARN 仍存在同位置问题（可能同指纹）' : 'PASS'}`);

  activeChild?.kill();
  await new Promise((r) => setTimeout(r, 300));
  log(`\n冒烟测试结束，exitCode=${process.exitCode ?? 0}`);
  log(`临时工作区: ${workspace}`);
}

main()
  .catch((err) => {
    console.error(`冒烟测试异常: ${err?.message || err}`);
    process.exitCode = 1;
  })
  .finally(() => {
    activeChild?.kill();
  });
