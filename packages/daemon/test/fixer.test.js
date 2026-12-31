import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEdits, findFinding, parseFixEdits, readTarget } from '../src/fixer.js';

const fakeStore = (items) => ({ listFindings: () => items });

test('applyEdits：单行精确替换成功', () => {
  const src = ['function a() {', '  return 1;', '}'].join('\n');
  const out = applyEdits(src, [{ line: 2, oldText: '  return 1;', newText: '  return 2;' }]);
  assert.equal(out.text, ['function a() {', '  return 2;', '}'].join('\n'));
  assert.equal(out.applied.length, 1);
});

test('applyEdits：多行块替换保留其余内容', () => {
  const src = 'if (x) {\n  a();\n  b();\n}\n';
  const out = applyEdits(src, [{ oldText: '  a();\n  b();', newText: '  a();' }]);
  assert.equal(out.text, 'if (x) {\n  a();\n}\n');
});

test('applyEdits：原文不存在时整批放弃', () => {
  const src = 'const a = 1;\n';
  const out = applyEdits(src, [{ line: 1, oldText: 'const b = 1;', newText: 'const b = 2;' }]);
  assert.equal(out.text, null);
  assert.match(out.rejected[0].reason, /^原文不存在/);
});

test('applyEdits：多处命中无法唯一定位时放弃', () => {
  const src = 'foo();\nfoo();\n';
  const out = applyEdits(src, [{ oldText: 'foo();', newText: 'bar();' }]);
  assert.equal(out.text, null);
  assert.match(out.rejected[0].reason, /命中 2 处/);
});

test('applyEdits：空 newText 删除整行并去掉空行', () => {
  const out = applyEdits('a();\nb();\nc();\n', [{ line: 2, oldText: 'b();', newText: '' }]);
  assert.equal(out.text, 'a();\nc();\n');
});

test('applyEdits：补丁会清空整个文件时拒绝', () => {
  const out = applyEdits('only();\n', [{ line: 1, oldText: 'only();', newText: '' }]);
  assert.equal(out.text, null);
  assert.match(out.rejected[0].reason, /清空整个文件/);
});

test('applyEdits：oldText 抄了行号前缀也能定位', () => {
  const src = 'export function run(x) {\n  console.log(x);\n}\n';
  const out = applyEdits(src, [{ line: 2, oldText: '2:   console.log(x);', newText: '  logger.info(x);' }]);
  assert.equal(out.text, 'export function run(x) {\n  logger.info(x);\n}\n');
});

test('applyEdits：缩进不一致时按行容错并沿用原缩进', () => {
  const src = 'function f() {\n    console.log(x);\n}\n';
  const out = applyEdits(src, [{ oldText: "console.log(x);", newText: 'logger.info(x);' }]);
  assert.equal(out.text, 'function f() {\n    logger.info(x);\n}\n');
});

test('applyEdits：CRLF 文件可被 LF 片段命中且保持 CRLF', () => {
  const src = 'const a = 1;\r\nconst b = 2;\r\n';
  const out = applyEdits(src, [{ oldText: 'const b = 2;', newText: 'const b = 3;' }]);
  assert.equal(out.text, 'const a = 1;\r\nconst b = 3;\r\n');
});

test('parseFixEdits：支持围栏与裸 JSON，非法内容返回 null', () => {
  const fenced = parseFixEdits('```json\n{"edits":[{"line":3,"oldText":"a","newText":"b"}],"note":"改名"}\n```');
  assert.equal(fenced.edits[0].line, 3);
  assert.equal(fenced.note, '改名');
  const bare = parseFixEdits('{"edits":[],"note":"误报"}');
  assert.deepEqual(bare.edits, []);
  assert.equal(parseFixEdits('我觉得改一下比较好'), null);
  assert.equal(parseFixEdits(''), null);
});

test('findFinding：支持完整 id 与唯一前缀，重名与缺失都报错', () => {
  const store = fakeStore([
    { id: 'abcdef0123', file: 'a.js' },
    { id: 'abcd999999', file: 'b.js' },
  ]);
  assert.equal(findFinding(store, 'abcdef0123').file, 'a.js');
  assert.equal(findFinding(store, 'abcdef').file, 'a.js');
  assert.throws(() => findFinding(store, 'abcd'), /命中 2 条/);
  assert.throws(() => findFinding(store, 'zzz'), /找不到审查意见/);
  assert.throws(() => findFinding(store, ''), /id 必填/);
});

test('readTarget：按意见行号给出窗口，缺行号时退化为全文', () => {
  const content = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
  const withLine = readTarget(content, 50);
  assert.match(withLine.snippet, /^10: line 10/);
  assert.match(withLine.snippet, /90: line 90$/);
  const noLine = readTarget(content, null);
  assert.equal(noLine.snippet, null);
  assert.ok(noLine.text.includes('line 100'));
});
