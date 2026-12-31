import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLanguage, runHeuristics } from '../src/checkers.js';

// 背景：调用方（MCP 工具、脚本、前端）常传 javascript / typescript / python 这类全名。
// 归一化缺失时 isCodeFile 为 false，代码语义规则会被整体静默跳过，只残留文本规则，
// 表现为「只报硬编码密钥，其它规则全漏」的严重漏报。

function mkDiff(plusLines) {
  return [
    'diff --git a/src/demo.js b/src/demo.js',
    '--- a/src/demo.js',
    '+++ b/src/demo.js',
    '@@ -1,1 +1,9 @@',
    ' export function pay(amount) {',
    ...plusLines,
    ' }',
  ].join('\n');
}

const BAD_LINES = [
  '+  const apiKey = "sk-live-9f8a7b6c5d4e3f2a1b";',
  '+  debugger;',
  '+  try {',
  '+    return 1;',
  '+  } catch (e) {}',
  '+  const data = eval(amount);',
];

test('normalizeLanguage 把全名映射到内部规范值', () => {
  assert.equal(normalizeLanguage('javascript'), 'js');
  assert.equal(normalizeLanguage('JavaScript'), 'js');
  assert.equal(normalizeLanguage('typescript'), 'ts');
  assert.equal(normalizeLanguage('python'), 'py');
  assert.equal(normalizeLanguage('node'), 'js');
  assert.equal(normalizeLanguage('c++'), 'cpp');
  assert.equal(normalizeLanguage('shell'), 'sh');
  // 规范值原样返回；未知值与空值不被改写
  assert.equal(normalizeLanguage('js'), 'js');
  assert.equal(normalizeLanguage(''), '');
  assert.equal(normalizeLanguage(undefined), '');
});

test('language=javascript 与 language=js 命中规则完全一致', () => {
  const longName = runHeuristics({
    file: 'src/demo.js',
    language: 'javascript',
    diff: mkDiff(BAD_LINES),
  }).map((f) => `${f.rule}@${f.line}`);
  const shortName = runHeuristics({
    file: 'src/demo.js',
    language: 'js',
    diff: mkDiff(BAD_LINES),
  }).map((f) => `${f.rule}@${f.line}`);

  assert.deepEqual(longName, shortName);
  // 四条内置规则都必须命中，不能只残留文本规则
  for (const rule of ['hardcoded-secret', 'no-debugger', 'empty-catch', 'dangerous-eval']) {
    assert.ok(
      longName.some((x) => x.startsWith(`${rule}@`)),
      `规则 ${rule} 未命中，实际命中：${longName.join(', ')}`,
    );
  }
});

test('python / typescript 等别名同样启用代码语义规则', () => {
  const py = runHeuristics({
    file: 'app/main.py',
    language: 'python',
    diff: mkDiff(['+debugger_note = "not a real breakpoint"', '+value = eval("1+1")']),
  });
  assert.ok(py.some((f) => f.rule === 'dangerous-eval'), 'python 别名下 eval 规则应生效');
});

test('文档类文件不套代码语义规则（避免 README 说明被误判）', () => {
  const md = runHeuristics({
    file: 'README.md',
    language: 'markdown',
    diff: mkDiff(['+内置规则只覆盖 debugger、eval 这类字面量']),
  });
  assert.deepEqual(md, []);
});