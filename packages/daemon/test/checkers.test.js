/**
 * checkers.js 单元测试。
 *
 * 覆盖：内置启发式规则的正例/反例、严重级别判定、diff 行号解析、
 * 静态检查器（eslint-json / tsc）解析与失败降级、LLM 深审降级，
 * 以及 findings 指纹去重链路（protocol.findingFingerprint + store.upsertFindings）。
 *
 * 全部使用 node:test + node:assert，零第三方依赖。
 * LLM 请求只打本地 mock server 或必然拒绝连接的回环端口，不触外网、不依赖已运行服务。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { addedLinesOf, runHeuristics, runLlmReview, runStatic } from '../src/checkers.js';
import { STORE_READ_STATE, Store, StoreUnavailableError } from '../src/store.js';
import { FINDING_STATUS, findingFingerprint, severityRank } from '../../core/protocol.js';

/** Windows 上 shell 拼接命令，含空格的可执行路径必须自带引号 */
const NODE_EXE = process.platform === 'win32' ? `"${process.execPath}"` : process.execPath;

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言结果 */
  }
}

function mkConfig(workspace, over = {}) {
  return {
    workspace,
    dataDir: path.join(workspace, '.zonghen'),
    static: { enabled: true, timeoutMs: 20000, commands: [], ...(over.static || {}) },
    llm: {
      enabled: false,
      apiKey: '',
      model: '',
      baseUrl: 'http://127.0.0.1:1',
      maxDiffChars: 4000,
      timeoutMs: 3000,
      temperature: 0.1,
      ...(over.llm || {}),
    },
  };
}

function writeScript(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

async function withMockServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/* ------------------------------------------------------------------ */
/* addedLinesOf：diff 行号解析                                          */
/* ------------------------------------------------------------------ */

test('addedLinesOf：只取新增行，行号按新文件连续编号', () => {
  const diff = [
    'diff --git a/x.js b/x.js',
    '--- a/x.js',
    '+++ b/x.js',
    '@@ -1,3 +1,4 @@',
    ' const a = 1;',
    '-const removed = 1;',
    '+const added1 = 2;',
    '+const added2 = 3;',
    ' const b = 2;',
  ].join('\n');

  assert.deepEqual(addedLinesOf(diff), [
    { line: 2, text: 'const added1 = 2;' },
    { line: 3, text: 'const added2 = 3;' },
  ]);
});

test('addedLinesOf：多 hunk 重置行号；空 diff 与纯文件头返回空数组', () => {
  const diff = ['@@ -1,1 +1,1 @@', '+first', '@@ -10,1 +20,2 @@', '+second', '+third'].join('\n');
  assert.deepEqual(addedLinesOf(diff), [
    { line: 1, text: 'first' },
    { line: 20, text: 'second' },
    { line: 21, text: 'third' },
  ]);

  assert.deepEqual(addedLinesOf(''), []);
  assert.deepEqual(addedLinesOf(null), []);
  assert.deepEqual(addedLinesOf('--- a/x\n+++ b/x'), []);
});

/* ------------------------------------------------------------------ */
/* runHeuristics：规则正例与严重级别                                     */
/* ------------------------------------------------------------------ */

const HIT_CASES = [
  { rule: 'no-debugger', severity: 'blocker', category: 'logic', js: true, text: 'debugger;' },
  {
    rule: 'no-console',
    severity: 'nit',
    category: 'style',
    js: true,
    text: "console.log('debug');",
  },
  {
    rule: 'hardcoded-secret',
    severity: 'blocker',
    category: 'security',
    js: true,
    text: "const apiKey = 'abcdef1234567890';",
  },
  {
    rule: 'dangerous-eval',
    severity: 'blocker',
    category: 'security',
    js: true,
    text: "eval('1 + 1');",
  },
  {
    rule: 'empty-catch',
    severity: 'major',
    category: 'logic',
    js: true,
    text: 'try { doWork(); } catch (e) {}',
  },
  {
    rule: 'loose-equality',
    severity: 'minor',
    category: 'logic',
    js: true,
    text: 'if (a == b) { return 1; }',
  },
  { rule: 'ts-any', severity: 'minor', category: 'type', js: true, text: 'const v: any = 1;' },
  {
    rule: 'todo-marker',
    severity: 'nit',
    category: 'style',
    js: true,
    text: '// TODO: 补单元测试',
  },
  {
    rule: 'async-without-await',
    severity: 'major',
    category: 'logic',
    js: true,
    text: 'async function load() { return fetch(u).then((r) => r.json()); }',
  },
  {
    rule: 'unbounded-loop-await',
    severity: 'major',
    category: 'perf',
    js: true,
    text: 'for (const f of files) { await send(f); }',
  },
];

test('runHeuristics：10 条内置规则正例命中，且严重级别与类别正确', () => {
  for (const item of HIT_CASES) {
    const findings = runHeuristics({
      file: 'src/a.js',
      language: item.js ? 'js' : 'py',
      content: item.text,
    });
    const hit = findings.find((f) => f.rule === item.rule);
    assert.ok(hit, `规则 ${item.rule} 未命中：${item.text}`);
    assert.equal(hit.severity, item.severity, `规则 ${item.rule} 严重级别不符`);
    assert.equal(hit.category, item.category, `规则 ${item.rule} 类别不符`);
    assert.equal(hit.line, 1, `规则 ${item.rule} 行号不符`);
    assert.equal(hit.file, 'src/a.js');
    assert.equal(hit.source, 'heuristic');
    assert.ok(typeof hit.message === 'string' && hit.message.length > 0);
    assert.ok(typeof hit.suggestion === 'string' && hit.suggestion.length > 0);
  }
});

test('runHeuristics：相近写法不误报', () => {
  const negatives = [
    { rule: 'no-debugger', js: true, text: 'const debuggerMode = true;' },
    { rule: 'no-console', js: true, text: "console.warn('注意');" },
    { rule: 'hardcoded-secret', js: true, text: "const apiKey = 'short';" },
    { rule: 'dangerous-eval', js: true, text: 'const r = evaluate(1);' },
    { rule: 'empty-catch', js: true, text: 'try { a(); } catch (e) { logger.error(e); }' },
    { rule: 'loose-equality', js: true, text: 'if (a === b) { return 1; }' },
    { rule: 'loose-equality', js: true, text: 'if (a == null) { return 1; }' },
    { rule: 'ts-any', js: true, text: 'const v: unknown = 1;' },
    { rule: 'todo-marker', js: true, text: '// TODOLIST 维护记录' },
    { rule: 'async-without-await', js: true, text: 'async function load() { return await g(); }' },
    { rule: 'unbounded-loop-await', js: true, text: 'for (let i = 0; i < n; i++) { run(i); }' },
  ];
  for (const item of negatives) {
    const findings = runHeuristics({ file: 'src/a.js', language: 'js', content: item.text });
    assert.equal(
      findings.find((f) => f.rule === item.rule),
      undefined,
      `规则 ${item.rule} 误报：${item.text}`,
    );
  }
});

test('runHeuristics：非 JS 语言跳过 JS 专属规则，JS 语言照常命中', () => {
  const content = ['if (a == b) {}', 'const v: any = 1;', 'async function f() { x.then(y); }'].join('\n');
  const jsRules = ['loose-equality', 'ts-any', 'async-without-await'];

  const pyFindings = runHeuristics({ file: 'a.py', language: 'py', content });
  for (const rule of jsRules) {
    assert.equal(
      pyFindings.find((f) => f.rule === rule),
      undefined,
      `${rule} 不应作用于 py`,
    );
  }

  const jsFindings = runHeuristics({ file: 'a.js', language: 'js', content });
  for (const rule of jsRules) {
    assert.ok(
      jsFindings.find((f) => f.rule === rule),
      `${rule} 应在 js 命中`,
    );
  }
});

test('runHeuristics：有 diff 时只检查新增行，忽略未变更的 content', () => {
  const diff = ['@@ -1,2 +1,2 @@', '-old', '+var added = 1;'].join('\n');
  const findings = runHeuristics({
    file: 'a.js',
    language: 'js',
    diff,
    content: 'debugger;\nvar untouched = 2;',
  });
  assert.equal(findings.length, 0);

  const consoleFindings = runHeuristics({
    file: 'a.js',
    language: 'js',
    diff: ['@@ -1,2 +1,2 @@', '-old', "+console.log('x');"].join('\n'),
    content: 'debugger;',
  });
  assert.deepEqual(
    consoleFindings.map((f) => [f.rule, f.line]),
    [['no-console', 1]],
  );
});

test('runHeuristics：空行与纯空白行不产生 finding', () => {
  const findings = runHeuristics({ file: 'a.js', language: 'js', content: '\n   \ndebugger;\n\t\n' });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'no-debugger');
  assert.equal(findings[0].line, 3);
});

test('severityRank：blocker < major < minor < nit，未知级别排最后', () => {
  assert.equal(severityRank('blocker'), 0);
  assert.equal(severityRank('major'), 1);
  assert.equal(severityRank('minor'), 2);
  assert.equal(severityRank('nit'), 3);
  assert.equal(severityRank('unknown'), 99);
  assert.equal(severityRank(undefined), 99);
});

/* ------------------------------------------------------------------ */
/* runStatic：静态检查命令、解析与降级                                   */
/* ------------------------------------------------------------------ */

test('runStatic：未启用或未配置命令时跳过', async () => {
  const dir = mkTmp('zonghen-static-');
  try {
    const skipped = await runStatic(mkConfig(dir), { file: 'a.js' });
    assert.equal(skipped.findings.length, 0);
    assert.match(skipped.notes[0], /未配置检查命令/);

    const disabled = await runStatic(
      mkConfig(dir, {
        static: { enabled: false, commands: [{ name: 'eslint', command: NODE_EXE }] },
      }),
      { file: 'a.js' },
    );
    assert.equal(disabled.findings.length, 0);
    assert.match(disabled.notes[0], /未配置检查命令/);
  } finally {
    rmTmp(dir);
  }
});

test('runStatic：eslint-json 解析 severity 2→major、1→minor，并替换 {{file}}', async () => {
  const dir = mkTmp('zonghen-eslint-');
  try {
    const script = writeScript(
      dir,
      'fake-eslint.mjs',
      `process.stdout.write(JSON.stringify([{ filePath: 'src/a.js', messages: [
        { line: 3, severity: 2, ruleId: 'no-x', message: 'm1' },
        { severity: 1, ruleId: 'no-y', message: 'm2' },
      ] }]));\n`,
    );
    const res = await runStatic(
      mkConfig(dir, {
        static: {
          commands: [{ name: 'eslint', command: NODE_EXE, args: [script, '{{file}}'], parser: 'eslint-json' }],
        },
      }),
      { file: 'src/a.js' },
    );
    assert.equal(res.notes.length, 0);
    assert.equal(res.findings.length, 2);
    assert.deepEqual(
      {
        file: res.findings[0].file,
        line: res.findings[0].line,
        severity: res.findings[0].severity,
        rule: res.findings[0].rule,
        source: res.findings[0].source,
      },
      { file: 'src/a.js', line: 3, severity: 'major', rule: 'no-x', source: 'eslint' },
    );
    assert.equal(res.findings[1].line, null);
    assert.equal(res.findings[1].severity, 'minor');
    assert.equal(res.findings[1].category, 'logic');
  } finally {
    rmTmp(dir);
  }
});

test('runStatic：tsc 行解析为 blocker 级别类型问题', async () => {
  const dir = mkTmp('zonghen-tsc-');
  try {
    const script = writeScript(
      dir,
      'fake-tsc.mjs',
      `process.stdout.write("src/a.ts(4,7): error TS2322: Type 'string' is not assignable.\\nnot a diagnostics line\\n");\n`,
    );
    const res = await runStatic(
      mkConfig(dir, {
        static: { commands: [{ name: 'tsc', command: NODE_EXE, args: [script], parser: 'tsc' }] },
      }),
      { file: 'src/a.ts' },
    );
    assert.equal(res.findings.length, 1);
    assert.deepEqual(
      {
        file: res.findings[0].file,
        line: res.findings[0].line,
        severity: res.findings[0].severity,
        category: res.findings[0].category,
        rule: res.findings[0].rule,
        source: res.findings[0].source,
      },
      {
        file: 'src/a.ts',
        line: 4,
        severity: 'blocker',
        category: 'type',
        rule: 'TS2322',
        source: 'tsc',
      },
    );
  } finally {
    rmTmp(dir);
  }
});

test('runStatic：命令非零退出且无结构化输出时记录 notes', async () => {
  const dir = mkTmp('zonghen-exit-');
  try {
    const script = writeScript(dir, 'exit2.mjs', 'process.exit(2);\n');
    const res = await runStatic(
      mkConfig(dir, {
        static: { commands: [{ name: 'lint', command: NODE_EXE, args: [script] }] },
      }),
      { file: 'a.js' },
    );
    assert.equal(res.findings.length, 0);
    assert.equal(res.notes.length, 1);
    assert.match(res.notes[0], /退出码 2，无结构化输出/);
  } finally {
    rmTmp(dir);
  }
});

test('runStatic：超时中止并降级为 notes', async () => {
  const dir = mkTmp('zonghen-timeout-');
  try {
    const script = writeScript(dir, 'slow.mjs', 'setTimeout(() => {}, 5000);\n');
    const res = await runStatic(
      mkConfig(dir, {
        static: {
          timeoutMs: 400,
          commands: [{ name: 'slow', command: NODE_EXE, args: [script] }],
        },
      }),
      { file: 'a.js' },
    );
    assert.equal(res.findings.length, 0);
    assert.equal(res.notes.length, 1);
    assert.match(res.notes[0], /timeout/);
  } finally {
    rmTmp(dir);
  }
});

/* ------------------------------------------------------------------ */
/* runLlmReview：配置缺失与各类失败降级                                  */
/* ------------------------------------------------------------------ */

test('runLlmReview：未启用或无 API Key 时跳过', async () => {
  const dir = mkTmp('zonghen-llm-');
  try {
    const res = await runLlmReview(mkConfig(dir), { file: 'a.js', content: 'x' });
    assert.equal(res.findings.length, 0);
    assert.match(res.notes[0], /未配置 API Key/);
  } finally {
    rmTmp(dir);
  }
});

test('runLlmReview：缺少 model 时跳过', async () => {
  const dir = mkTmp('zonghen-llm-');
  try {
    const res = await runLlmReview(mkConfig(dir, { llm: { enabled: true, apiKey: 'k' } }), {
      file: 'a.js',
      content: 'x',
    });
    assert.equal(res.findings.length, 0);
    assert.match(res.notes[0], /未配置 model/);
  } finally {
    rmTmp(dir);
  }
});

test('runLlmReview：解析代码块包裹的 JSON 数组并按协议规整字段', async () => {
  const dir = mkTmp('zonghen-llm-');
  const content = [
    '```json',
    '[',
    '{"line":7,"severity":"blocker","category":"security","rule":"r1","message":"m1","suggestion":"s1"},',
    '{"line":"x","severity":"weird","rule":"","message":"m2"}',
    ']',
    '```',
  ].join('\n');
  try {
    const body = { choices: [{ message: { content } }] };
    const res = await withMockServer(
      (req, rsp) => {
        req.resume();
        req.on('end', () => {
          rsp.writeHead(200, { 'content-type': 'application/json' });
          rsp.end(JSON.stringify(body));
        });
      },
      (baseUrl) =>
        runLlmReview(
          mkConfig(dir, {
            llm: { enabled: true, apiKey: 'k', model: 'mock-model', baseUrl: `${baseUrl}/v1` },
          }),
          { file: 'src/a.js', language: 'js', content: 'x', context: '上下文' },
        ),
    );

    assert.equal(res.notes.length, 0);
    assert.equal(res.findings.length, 2);
    assert.deepEqual(
      {
        file: res.findings[0].file,
        line: res.findings[0].line,
        severity: res.findings[0].severity,
        category: res.findings[0].category,
        rule: res.findings[0].rule,
        message: res.findings[0].message,
        suggestion: res.findings[0].suggestion,
        source: res.findings[0].source,
      },
      {
        file: 'src/a.js',
        line: 7,
        severity: 'blocker',
        category: 'security',
        rule: 'r1',
        message: 'm1',
        suggestion: 's1',
        source: 'llm',
      },
    );
    // 非法级别回落 minor、非法行号回落 null、空 rule 回落 llm-review
    assert.equal(res.findings[1].line, null);
    assert.equal(res.findings[1].severity, 'minor');
    assert.equal(res.findings[1].category, 'logic');
    assert.equal(res.findings[1].rule, 'llm-review');
    assert.equal(res.findings[1].suggestion, '');
  } finally {
    rmTmp(dir);
  }
});

test('runLlmReview：HTTP 非 2xx、非 JSON 内容、连接失败均降级为 notes', async () => {
  const dir = mkTmp('zonghen-llm-');
  try {
    const llm = (baseUrl) => ({ llm: { enabled: true, apiKey: 'k', model: 'm', baseUrl } });
    const change = { file: 'a.js', content: 'x' };

    const http500 = await withMockServer(
      (req, rsp) => {
        req.resume();
        req.on('end', () => {
          rsp.writeHead(500, { 'content-type': 'application/json' });
          rsp.end('{"error":"boom"}');
        });
      },
      (baseUrl) => runLlmReview(mkConfig(dir, llm(`${baseUrl}/v1`)), change),
    );
    assert.equal(http500.findings.length, 0);
    assert.match(http500.notes[0], /HTTP 500/);

    const notJson = await withMockServer(
      (req, rsp) => {
        req.resume();
        req.on('end', () => {
          rsp.writeHead(200, { 'content-type': 'application/json' });
          rsp.end(JSON.stringify({ choices: [{ message: { content: '我无法给出结论' } }] }));
        });
      },
      (baseUrl) => runLlmReview(mkConfig(dir, llm(`${baseUrl}/v1`)), change),
    );
    assert.equal(notJson.findings.length, 0);
    assert.match(notJson.notes[0], /无法解析为 JSON 数组/);

    const refused = await runLlmReview(mkConfig(dir, llm('http://127.0.0.1:1/v1')), change);
    assert.equal(refused.findings.length, 0);
    assert.equal(refused.notes.length, 1);
    assert.match(refused.notes[0], /^llm: /);
  } finally {
    rmTmp(dir);
  }
});

test('runLlmReview：请求超时降级为 notes', async () => {
  const dir = mkTmp('zonghen-llm-');
  try {
    const res = await withMockServer(
      (req) => {
        // 故意不响应，触发 AbortController 超时
        req.resume();
      },
      (baseUrl) =>
        runLlmReview(
          mkConfig(dir, {
            llm: {
              enabled: true,
              apiKey: 'k',
              model: 'm',
              baseUrl: `${baseUrl}/v1`,
              timeoutMs: 300,
            },
          }),
          { file: 'a.js', content: 'x' },
        ),
    );
    assert.equal(res.findings.length, 0);
    assert.match(res.notes[0], /超时/);
  } finally {
    rmTmp(dir);
  }
});

/* ------------------------------------------------------------------ */
/* finding 指纹与去重                                                   */
/* ------------------------------------------------------------------ */

test('findingFingerprint：路径、规则、消息归一，行号按 5 行聚簇', () => {
  const base = { file: 'src/A.js', rule: 'No-X', message: '发现  问题 A', line: 1 };
  const sameCluster = { ...base, file: 'src\\a.js', rule: 'no-x', message: '  发现 问题 a  ', line: 4 };
  const nextCluster = { ...base, line: 5 };
  const noLine = { ...base, line: null };

  assert.equal(findingFingerprint(base), findingFingerprint(sameCluster));
  assert.notEqual(findingFingerprint(base), findingFingerprint(nextCluster));
  assert.notEqual(findingFingerprint(base), findingFingerprint(noLine));
  assert.match(findingFingerprint(noLine), /\|-1$/);

  // 消息超 120 字符截断后同前缀视为同一条
  const long1 = { ...base, message: 'x'.repeat(120) + 'AAA' };
  const long2 = { ...base, message: 'x'.repeat(120) + 'BBB' };
  assert.equal(findingFingerprint(long1), findingFingerprint(long2));
});

test('Store.upsertFindings：同指纹合并、跨行簇新建、用户已处理的不复活', () => {
  const dir = mkTmp('zonghen-store-');
  try {
    const store = new Store(dir);
    const raw = {
      file: 'src/a.js',
      line: 3,
      severity: 'major',
      category: 'logic',
      rule: 'no-x',
      message: '问题 A',
      suggestion: '',
    };

    const first = store.upsertFindings([raw, { ...raw }], { changeId: 'c1' });
    assert.equal(first.created.length, 1);
    assert.equal(first.updated.length, 1);
    assert.equal(first.skipped, 0);
    assert.equal(first.created[0].status, FINDING_STATUS.OPEN);
    assert.equal(first.created[0].changeId, 'c1');
    assert.equal(first.created[0].fingerprint, findingFingerprint(first.created[0]));

    const second = store.upsertFindings([raw]);
    assert.equal(second.created.length, 0);
    assert.equal(second.updated.length, 1);
    assert.equal(second.updated[0].id, first.created[0].id, '同指纹应复用已有 id');

    // 行号 8 落在下一聚簇，视为新问题
    const third = store.upsertFindings([{ ...raw, line: 8 }]);
    assert.equal(third.created.length, 1);
    assert.equal(store.listFindings().length, 2);

    // 判为已修复后，同一指纹再次上报属于回归：必须重新打开，不能静默放过
    const updated = store.setStatus(first.created[0].id, FINDING_STATUS.FIXED);
    assert.ok(updated);
    const fourth = store.upsertFindings([raw]);
    assert.equal(fourth.reopened.length, 1);
    assert.equal(fourth.created.length, 0);
    assert.equal(fourth.skipped, 0);
    assert.equal(fourth.reopened[0].status, FINDING_STATUS.OPEN);
    assert.equal(fourth.reopened[0].id, first.created[0].id);
    assert.equal(store.listFindings({ status: FINDING_STATUS.OPEN }).length, 2);

    // 用户主动忽略（dismissed）的不再复活，避免反复打扰
    const second2 = store.listFindings().find((f) => f.line === 8);
    store.setStatus(second2.id, FINDING_STATUS.DISMISSED);
    const fifth = store.upsertFindings([{ ...raw, line: 8 }]);
    assert.equal(fifth.skipped, 1);
    assert.equal(fifth.reopened.length, 0);
    assert.equal(store.listFindings({ status: FINDING_STATUS.DISMISSED }).length, 1);

    // 严重级别过滤按 rank 生效
    const blockers = store.upsertFindings([{ ...raw, line: 20, severity: 'blocker' }]);
    assert.equal(blockers.created.length, 1);
    assert.equal(store.listFindings({ minSeverity: 'blocker' }).length, 1);
    // 重开的 A + blocker C 为待处理，dismissed 的 B 不计入
    assert.equal(store.stats().open, 2);
  } finally {
    rmTmp(dir);
  }
});

test('Store：重放 JSONL 时按指纹续接，损坏行标记为数据不完整而非静默丢弃', () => {
  const dir = mkTmp('zonghen-store-');
  try {
    const finding = {
      id: 'f_1',
      file: 'src/a.js',
      line: 2,
      severity: 'minor',
      category: 'logic',
      rule: 'no-x',
      message: '问题 A',
      status: FINDING_STATUS.OPEN,
    };
    fs.writeFileSync(path.join(dir, 'findings.jsonl'), `${JSON.stringify(finding)}\n{ 坏行不是 JSON\n`, 'utf8');

    // R33：损坏行不得阻断启动，但也不能被当成「这条记录不存在」悄悄跳过
    const store = new Store(dir);
    const diag = store.readDiagnostics();
    assert.equal(diag.findings, STORE_READ_STATE.INVALID_DATA, '损坏行必须显式标记数据不完整');
    assert.equal(diag.errors.length, 1);
    assert.equal(diag.errors[0].line, 2, '必须记录损坏行位置');
    assert.equal(diag.indexed.findings, 1, '合法记录仍保留在内存索引中供诊断');
    assert.throws(() => store.listFindings(), StoreUnavailableError, '数据不完整时查询必须失败关闭，不能返回 []');

    // R33-NEW-1：数据不完整时写入同样必须失败关闭。
    // 「按指纹续接」依赖完整索引，索引缺了什么并不知道，此时续接判断本身不可信。
    assert.throws(() => store.upsertFindings([{ ...finding }]), StoreUnavailableError, '数据不完整时写入必须拒绝');

    // 修复数据（去掉损坏行）后重新初始化：指纹续接的原有行为必须保持不变
    fs.writeFileSync(path.join(dir, 'findings.jsonl'), `${JSON.stringify(finding)}\n`, 'utf8');
    const repaired = new Store(dir);
    assert.equal(repaired.readDiagnostics().findings, STORE_READ_STATE.READABLE);
    const res = repaired.upsertFindings([{ ...finding }]);
    assert.equal(res.created.length, 0);
    assert.equal(res.updated.length, 1);
    assert.equal(res.updated[0].id, 'f_1');
  } finally {
    rmTmp(dir);
  }
});

/* ------------------------------------------------------------------ */
/* runStatic：Windows shell 引号、autoDetect 自动探测、路径相对化       */
/* ------------------------------------------------------------------ */

/** 写一个假的仓库内 node_modules/eslint/bin/eslint.js，只输出一条 eslint-json 结果 */
function writeFakeEslint(repo) {
  const binDir = path.join(repo, 'node_modules', 'eslint', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'eslint.config.js'), 'export default [];\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'bad.js'), 'export function bad(x) { return eval(x); }\n', 'utf8');
  return writeScript(
    binDir,
    'eslint.js',
    [
      "const cwd = process.cwd().replace(/\\\\/g, '/');",
      'const out = [{',
      "  filePath: cwd + '/src/bad.js',",
      "  messages: [{ line: 1, column: 33, ruleId: 'no-eval', severity: 2, message: 'eval can be harmful.' }],",
      '}];',
      'process.stdout.write(JSON.stringify(out));',
      '',
    ].join('\n'),
  );
}

test('runStatic：Windows 下含空格的 command 由 checkers 自行加引号，调用方不必手动包裹', async () => {
  const dir = mkTmp('zonghen-static-quote-');
  try {
    const script = writeScript(
      dir,
      'fake-eslint.js',
      "process.stdout.write(JSON.stringify([{ filePath: process.cwd() + '/src/a.js', messages: [{ line: 2, column: 1, ruleId: 'no-eval', severity: 2, message: 'x' }] }]));\n",
    );
    // 关键：command 直接给原始进程路径（Windows 上通常形如 C:\\Program Files\\nodejs\\node.exe）
    const res = await runStatic(
      mkConfig(dir, {
        static: { commands: [{ name: 'lint', command: process.execPath, args: [script], parser: 'eslint-json' }] },
      }),
      { file: 'src/a.js' },
    );
    assert.equal(res.findings.length, 1, '含空格的 command 不应被 cmd 拆断');
    assert.equal(res.findings[0].rule, 'no-eval');
  } finally {
    rmTmp(dir);
  }
});

test('runStatic：autoDetect 命中仓库内已安装的 eslint 时自动执行，并把 file 归一为仓库相对路径', async () => {
  const dir = mkTmp('zonghen-static-auto-');
  try {
    writeFakeEslint(dir);
    const res = await runStatic(mkConfig(dir), { file: 'src/bad.js', rootPath: dir });
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].file, 'src/bad.js');
    assert.equal(res.findings[0].source, 'eslint');
    assert.ok(
      res.notes.some((n) => n.includes('自动探测')),
      '应记录自动探测来源',
    );
  } finally {
    rmTmp(dir);
  }
});

test('runStatic：autoDetect === false 时不自动探测', async () => {
  const dir = mkTmp('zonghen-static-noauto-');
  try {
    writeFakeEslint(dir);
    const res = await runStatic(mkConfig(dir, { static: { autoDetect: false } }), {
      file: 'src/bad.js',
      rootPath: dir,
    });
    assert.equal(res.findings.length, 0);
    assert.ok(res.notes.some((n) => n.includes('跳过')));
  } finally {
    rmTmp(dir);
  }
});

test('runStatic：显式 commands 优先于 autoDetect，且不再记录自动探测', async () => {
  const dir = mkTmp('zonghen-static-priority-');
  try {
    writeFakeEslint(dir);
    const fake2 = writeScript(
      dir,
      'fake-eslint-2.js',
      "process.stdout.write(JSON.stringify([{ filePath: process.cwd() + '/src/bad.js', messages: [{ line: 9, column: 1, ruleId: 'from-configured', severity: 1, message: 'from configured' }] }]));\n",
    );
    const res = await runStatic(
      mkConfig(dir, {
        static: { commands: [{ name: 'cfg', command: process.execPath, args: [fake2], parser: 'eslint-json' }] },
      }),
      { file: 'src/bad.js', rootPath: dir },
    );
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].rule, 'from-configured');
    assert.ok(!res.notes.some((n) => n.includes('自动探测')), '显式配置时不应再自动探测');
  } finally {
    rmTmp(dir);
  }
});
