// 启发式规则降噪：字符串/注释里的词不应被当成真实代码命中
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { codeOnlyOf, parseEslintJson, runHeuristics } from '../src/checkers.js';

const review = (content, language = 'js') => runHeuristics({ file: 'a.js', content, language });
const rulesOf = (content, language) => review(content, language).map((f) => f.rule);

test('codeOnlyOf：剥离字符串与行注释，保留代码', () => {
  assert.equal(codeOnlyOf("const a = 'debugger';").includes('debugger'), false);
  assert.equal(codeOnlyOf('if (x) debugger;').includes('debugger'), true);
  assert.equal(codeOnlyOf("eval('1')").includes('eval'), true);
  assert.equal(codeOnlyOf('// eval(code)').includes('eval'), false);
  assert.equal(codeOnlyOf('const s = `a${b}c`;').includes('`'), false);
});

test('启发式：配置文件里的规则名字符串不再误报为阻塞', () => {
  const eslintConfigLine = "      'no-debugger': 'error',";
  assert.deepEqual(rulesOf(eslintConfigLine), []);
  const expressionLine = "  'no-eval': 'error',";
  assert.deepEqual(rulesOf(expressionLine), []);
  const messageLine = "  message: '使用 eval / new Function 存在注入风险',";
  assert.deepEqual(rulesOf(messageLine), []);
});

test('启发式：真实危险代码仍然命中阻塞', () => {
  assert.ok(rulesOf('debugger;').includes('no-debugger'));
  assert.ok(rulesOf('export function run(code) { return eval(code); }').includes('dangerous-eval'));
  assert.ok(rulesOf('const fn = new Function("a", "return a");').includes('dangerous-eval'));
});

test('启发式：密钥检测保留原文能力，注释里的 TODO 仍可识别', () => {
  assert.ok(rulesOf('const token = "abcdef0123456789abcdef";').includes('hardcoded-secret'));
  assert.ok(rulesOf('// TODO: 补齐回执重试').includes('todo-marker'));
  // 只是提到 token 字样但没有赋值式密钥，不应报阻塞
  assert.equal(rulesOf("  token: '值来自环境变量',").includes('hardcoded-secret'), false);
});

test('启发式：for 循环不再无条件告警，仅同行 await 才提示串行等待', () => {
  assert.deepEqual(
    rulesOf('for (const f of files) {').filter((r) => r === 'unbounded-loop-await'),
    [],
  );
  assert.ok(rulesOf('for (const f of files) { await send(f); }').includes('unbounded-loop-await'));
});

test('codeOnlyOf：跨行块注释整段不视为代码', () => {
  const state = { inBlock: false };
  assert.equal(codeOnlyOf('/**', state).includes('debugger'), false);
  assert.equal(codeOnlyOf(' * 说明：规则名里的 debugger 不该命中', state).includes('debugger'), false);
  assert.equal(state.inBlock, true);
  assert.equal(codeOnlyOf(' */', state).trim(), '');
  assert.equal(state.inBlock, false);
  assert.ok(codeOnlyOf('debugger;', state).includes('debugger'));
});

test('启发式：源码块注释里的 debugger 不命中，注释外真实 debugger 仍命中', () => {
  const content = [
    '/**',
    ' * 规则名、提示文案里的 debugger 不该被当成真实断点，',
    ' */',
    'function f() { debugger; }',
  ].join('\n');
  const hits = runHeuristics({ file: 'packages/daemon/src/checkers.js', language: 'js', content }).filter(
    (f) => f.rule === 'no-debugger',
  );
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 4);
});

test('启发式：markdown 文档只跑文本规则，说明文字里的 debugger 不阻塞', () => {
  const docs = [
    '- 内置规则只覆盖高危模式（密钥、debugger、eval、空 catch、宽松相等、any 等）。',
    '审查报告文本：本次提交了 debugger 断点，进程会被挂起。',
  ];
  for (const content of docs) {
    const findings = runHeuristics({ file: 'README.md', language: 'markdown', content });
    assert.deepEqual(
      findings.filter((f) => f.rule === 'no-debugger'),
      [],
    );
  }
  const ruleDoc = runHeuristics({
    file: '.trae/rules/assistant-review.md',
    language: 'markdown',
    content: '> [blocker] 提交了 debugger 断点，进程会被挂起',
  });
  assert.deepEqual(
    ruleDoc.filter((f) => f.rule === 'no-debugger'),
    [],
  );
});

test('启发式：测试与示例文件里的密钥样例降级为 nit，源码目录仍是阻塞', () => {
  const content = 'assert.ok(rulesOf(\'const token = "abcdef0123456789abcdef";\'));';
  const sample = runHeuristics({
    file: 'packages/daemon/test/heuristics-noise.test.js',
    language: 'js',
    content,
  }).find((f) => f.rule === 'hardcoded-secret');
  assert.ok(sample, '样例密钥仍应被记录');
  assert.equal(sample.severity, 'nit');

  const src = runHeuristics({
    file: 'packages/daemon/src/config.js',
    language: 'js',
    content,
  }).find((f) => f.rule === 'hardcoded-secret');
  assert.ok(src, '源码里的密钥应被记录');
  assert.equal(src.severity, 'blocker');
});

test('启发式：CLI 入口与钩子脚本的 console 输出不算调试残留', () => {
  const content = "console.log('daemon listening');";
  for (const file of [
    'packages/daemon/bin/daemon.js',
    'packages/daemon/src/hooks.js',
    'scripts/build.mjs',
  ]) {
    const hits = runHeuristics({ file, language: 'js', content }).filter((f) => f.rule === 'no-console');
    assert.deepEqual(hits, [], `${file} 不应报 no-console`);
  }
  // 业务代码里的 console 仍需提示
  const appHits = runHeuristics({
    file: 'packages/gui/src/app.js',
    language: 'js',
    content,
  }).filter((f) => f.rule === 'no-console');
  assert.equal(appHits.length, 1);
  assert.equal(appHits[0].severity, 'nit');
});

test('eslint 结果：被忽略文件的提示不进审查池，真实规则问题照常记录', () => {
  // 根目录按当前平台构造：eslint 实际输出的是绝对路径，相对化结果必须与平台无关。
  // 写死 C:/Users/... 会让 POSIX 侧把它当成相对路径，相对化后整条路径被原样返回。
  const workspace = path.join(os.tmpdir(), 'zonghen-eslint-root');
  const absPath = (rel) => path.join(workspace, ...rel.split('/'));
  const stdout = JSON.stringify([
    {
      filePath: absPath('.trae/rules/assistant-review.md'),
      messages: [
        {
          ruleId: null,
          severity: 1,
          message:
            'File ignored because of a matching ignore pattern. Use "--no-ignore" to disable file ignore settings or use "--no-warn-ignored" to suppress this warning.',
        },
      ],
    },
    {
      filePath: absPath('packages/daemon/src/app.js'),
      messages: [{ ruleId: 'no-unused-vars', severity: 2, line: 3, message: "'x' is assigned a value but never used." }],
    },
    {
      filePath: absPath('dist/bundle.js'),
      messages: [{ ruleId: null, severity: 1, message: 'File ignored by default. Use "--no-ignore" to lint it.' }],
    },
    {
      filePath: absPath('packages/daemon/src/scan.js'),
      messages: [{ ruleId: 'custom-file-check', severity: 2, line: 7, message: 'File ignored list is stale.' }],
    },
  ]);
  const findings = parseEslintJson(stdout, workspace);
  assert.equal(findings.length, 2);
  assert.deepEqual(
    findings.map((f) => f.rule),
    ['no-unused-vars', 'custom-file-check'],
  );
  assert.equal(findings[0].file, 'packages/daemon/src/app.js');
  assert.equal(findings[0].severity, 'major');
  // 被忽略文件（含规则目录里的 markdown）不得以绝对路径混进审查池
  for (const f of findings) {
    assert.equal(path.isAbsolute(f.file), false, `finding 的 file 必须是仓库相对路径，实际 ${f.file}`);
    assert.equal(f.file.includes('assistant-review.md'), false, '被忽略的规则文件不得进入审查池');
  }
});
