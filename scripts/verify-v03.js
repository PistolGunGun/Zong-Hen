#!/usr/bin/env node
/**
 * v0.3 端到端验证：多 agent provider 抽象、审查历史与趋势报告、变更级上下文补全。
 * 与 v0.2 同样在临时工作区 + 本地 mock LLM 上跑，不碰真实项目、不消耗真实额度。
 *
 * 用法: node scripts/verify-v03.js
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApi, makeCheck, makePost, sleep, startDaemon } from './lib/verify-common.js';

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const daemonEntry = path.join(root, 'packages', 'daemon', 'bin', 'daemon.js');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-v03-'));
const port = 44021;
const mockPort = 44022;
const base = `http://127.0.0.1:${port}`;
const api = makeApi(base);
const post = makePost(api);
const configFile = path.join(workspace, '.zonghen', 'config.json');

let exitCode = 0;
const check = makeCheck(() => {
  exitCode = 1;
});
let mockCalls = 0;
let lastUserPrompt = '';

function writeConfig() {
  const cfg = {
    llm: {
      enabled: true,
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'mock-key',
      model: 'mock-model',
    },
    budget: { maxConcurrentLlm: 2, maxLlmRequestsPerHour: 50, maxLlmTokensPerHour: 900000 },
    providers: { default: 'trae' },
    context: { enabled: true, radius: 8 },
  };
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2), 'utf8');
}

// ---- 用于上下文补全的被审查文件：14 行，eval 落在第 12 行 ----
const CTX_LINES = [
  "import fs from 'fs';",
  "import { helper } from './helper.js';",
  '',
  'const MAX = 10;',
  '',
  'function loadConfig(file) {',
  "  const raw = fs.readFileSync(file, 'utf8');",
  '  if (!raw) {',
  '    return null;',
  '  }',
  '  const parsed = JSON.parse(raw);',
  '  eval(parsed.code);',
  '  return parsed;',
  '}',
];
const CTX_CONTENT = `${CTX_LINES.join('\n')}\n`;
const CTX_DIFF = [
  'diff --git a/src/ctx.js b/src/ctx.js',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/ctx.js',
  `@@ -0,0 +1,${CTX_LINES.length} @@`,
  ...CTX_LINES.map((l) => `+${l}`),
].join('\n');

function diffFor(file, startLine, added) {
  return [
    `diff --git a/${file} b/${file}`,
    '--- a/' + file,
    '+++ b/' + file,
    `@@ -${startLine},0 +${startLine},${added.length} @@`,
    ...added.map((l) => `+${l}`),
  ].join('\n');
}

async function main() {
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      mockCalls += 1;
      try {
        const parsed = JSON.parse(body);
        const user = (parsed.messages || []).find((m) => m.role === 'user');
        lastUserPrompt = String(user?.content || '');
      } catch {
        lastUserPrompt = '';
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '[]' } }] }));
    });
  });
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

  writeConfig();
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'ctx.js'), CTX_CONTENT, 'utf8');

  const daemon = await startDaemon({ entry: daemonEntry, workspace, port });

  try {
    const health = await api('/health');
    check('daemon 健康', health.json?.ok === true);

    // ---------------- [1] 多 agent provider 抽象 ----------------
    console.log('\n[1] provider 抽象');
    const providers = await api('/api/providers');
    const names = (providers.json?.providers || []).map((p) => p.name);
    check(
      'provider 列表完整',
      ['trae', 'claude-code', 'codex', 'manual'].every((n) => names.includes(n)),
      `names=${names.join(',')}`,
    );
    check('默认 provider 读取配置', providers.json?.default === 'trae', `default=${providers.json?.default}`);
    const manual = (providers.json?.providers || []).find((p) => p.name === 'manual');
    check('manual 恒可用', manual?.available === true);
    const traeP = (providers.json?.providers || []).find((p) => p.name === 'trae');
    check(
      'trae 可用性如实探测',
      typeof traeP?.available === 'boolean' && typeof traeP?.reason === 'string',
      `${traeP?.reason}`,
    );

    const d1 = await post('/api/dispatch', { title: '修一下 eval', provider: 'manual', file: 'src/ctx.js' });
    check('派发到 manual 成功', d1.json?.ok === true && Boolean(d1.json?.file), `id=${d1.json?.id}`);
    check('manual 不产生唤醒命令', d1.json?.wake === null);
    check('任务文件已落盘', d1.json?.file ? fs.existsSync(d1.json.file) : false);
    check(
      '任务文件含目标文件信息',
      d1.json?.file ? fs.readFileSync(d1.json.file, 'utf8').includes('src/ctx.js') : false,
    );

    const d2 = await post('/api/dispatch', { title: '修一下 eval', provider: 'claude-code' });
    check('派发到 claude-code 给出命令', String(d2.json?.wake || '').includes('claude'), `wake=${d2.json?.wake}`);
    check('不可用 provider 如实标记', d2.json?.providerAvailable === false || d2.json?.providerAvailable === true);

    const d3 = await post('/api/dispatch', { title: 'x', provider: 'nope' });
    check('未知 provider 被拒绝', d3.status === 400, `status=${d3.status}`);
    const d4 = await post('/api/dispatch', { provider: 'manual' });
    check('缺 title 被拒绝', d4.status === 400);

    // ---------------- [2] 变更级上下文补全 ----------------
    console.log('\n[2] 变更级上下文补全');
    const ctx = await post('/api/context', { file: 'src/ctx.js', diff: CTX_DIFF });
    check('上下文可用', ctx.json?.available === true, ctx.json?.reason || '');
    check('定位到变更行 12', (ctx.json?.changedLines || []).includes(12), `changed=${ctx.json?.changedLines}`);
    check('片段数收敛为 1 段', (ctx.json?.spans || []).length === 1, `spans=${JSON.stringify(ctx.json?.spans)}`);
    const excerpt = ctx.json?.excerpts?.[0]?.text || '';
    check('片段含未变更的周边代码', excerpt.includes('function loadConfig') && excerpt.includes('return parsed;'));
    check(
      '片段带行号',
      excerpt.split('\n').every((l) => /^\s*\d+ \| /.test(l)),
      excerpt.split('\n')[0],
    );
    check(
      '捕获文件导入',
      (ctx.json?.imports || []).some((s) => s.includes("import fs from 'fs'")),
      `imports=${(ctx.json?.imports || []).length}`,
    );
    check(
      '识别变更所在符号',
      (ctx.json?.symbols || []).some((s) => s.name === 'loadConfig'),
      JSON.stringify((ctx.json?.symbols || []).map((s) => s.name)),
    );

    const ctxOutside = await post('/api/context', { file: '../../etc/passwd', diff: CTX_DIFF });
    check('拒绝读工作区外文件', ctxOutside.json?.available === false, ctxOutside.json?.reason);
    const ctxNoDiff = await post('/api/context', { file: 'src/ctx.js', diff: '' });
    check('无新增行时如实不可用', ctxNoDiff.json?.available === false, ctxNoDiff.json?.reason);

    const reviewWithCtx = await post('/api/changes', {
      file: 'src/ctx.js',
      content: CTX_CONTENT,
      diff: CTX_DIFF,
    });
    check('审查摘要携带上下文统计', Boolean(reviewWithCtx.json?.context), JSON.stringify(reviewWithCtx.json?.context));
    check(
      '上下文已注入 LLM 提示词',
      lastUserPrompt.includes('变更处上下文') && lastUserPrompt.includes('function loadConfig'),
      `promptLen=${lastUserPrompt.length}`,
    );
    check(
      '启发式层仍命中 dangerous-eval',
      (reviewWithCtx.json?.findings || []).some((f) => f.rule === 'dangerous-eval'),
    );

    // ---------------- [3] 审查历史与趋势 ----------------
    console.log('\n[3] 审查历史与趋势');
    fs.writeFileSync(path.join(workspace, 'src', 'a.js'), 'export const a = 1;\ndebugger;\n', 'utf8');
    const r1 = await post('/api/changes', {
      file: 'src/a.js',
      content: 'export const a = 1;\ndebugger;\n',
      diff: diffFor('src/a.js', 1, ['export const a = 1;', 'debugger;']),
    });
    check('第二条变更产出问题', (r1.json?.findings || []).length > 0, `n=${r1.json?.findings?.length}`);

    const findings = await api('/api/findings');
    const all = findings.json?.findings || [];
    check('findings 可枚举', all.length >= 2, `count=${all.length}`);
    const target = all.find((f) => f.rule === 'dangerous-eval') || all[0];
    const fixed = await post(`/api/findings/${encodeURIComponent(target.id)}/status`, { status: 'fixed' });
    check('状态流转为 fixed', fixed.json?.finding?.status === 'fixed');

    const trend = await api('/api/history/trend?days=7');
    check('趋势区间天数正确', (trend.json?.byDay || []).length === 7, `days=${(trend.json?.byDay || []).length}`);
    check('累计跟踪问题计数', (trend.json?.totals?.tracked || 0) >= 2, `tracked=${trend.json?.totals?.tracked}`);
    check('当日新发现被统计', (trend.json?.totals?.created || 0) >= 2, `created=${trend.json?.totals?.created}`);
    check('修复被统计', (trend.json?.totals?.resolved || 0) >= 1, `resolved=${trend.json?.totals?.resolved}`);
    check(
      '严重级别分布含 blocker',
      Object.keys(trend.json?.bySeverity || {}).includes('blocker'),
      JSON.stringify(trend.json?.bySeverity),
    );
    check(
      '高频规则首位有值',
      (trend.json?.topRules || []).length > 0 && typeof trend.json.topRules[0].count === 'number',
      JSON.stringify(trend.json?.topRules?.[0]),
    );

    const report = await api('/api/history/report?days=7');
    const md = report.json?.markdown || '';
    check('趋势报告为 Markdown', md.startsWith('# ZongHen 审查趋势报告'));
    check('报告含每日趋势表', md.includes('| 日期 | 新发现 | 已修复 | 已忽略 |'));
    check('报告含结论段', md.includes('## 结论'));

    const saved = await post('/api/history/report?days=7', {});
    check('报告可落盘', Boolean(saved.json?.file) && fs.existsSync(saved.json.file), saved.json?.file);
    check(
      '落盘报告内容一致',
      saved.json?.file ? fs.readFileSync(saved.json.file, 'utf8').includes('ZongHen 审查趋势报告') : false,
    );

    // ---------------- [4] 回归 ----------------
    console.log('\n[4] 回归');
    const gate = await api('/api/gate');
    check('门禁仍可用', gate.json?.ok === true && typeof gate.json?.pass === 'boolean', `pass=${gate.json?.pass}`);
    check('LLM 层确有调用', mockCalls >= 1, `calls=${mockCalls}`);
    const budget = await api('/api/budget');
    check(
      '预算快照仍可用',
      budget.json?.ok === true && typeof budget.json?.maxConcurrent === 'number',
      `inflight=${budget.json?.inflight}`,
    );
  } finally {
    daemon.child.kill();
    await sleep(300);
    mock.close();
  }

  console.log(`\n验证结束 exitCode=${exitCode}`);
  process.exit(exitCode);
}

main().catch((err) => {
  console.error('验证异常：', err);
  process.exit(1);
});
