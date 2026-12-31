// 审查抖动抑制：同一行只留一条 LLM 意见；门禁产物文件不再被审查
import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupeLlmFindings, isGateArtifact, llmSlotKey } from '../src/reviewer.js';

const f = (over = {}) => ({
  file: 'packages/daemon/src/checkers.js',
  line: 344,
  severity: 'minor',
  rule: 'overbroad-filter',
  source: 'llm',
  ...over,
});

const toMap = (list) => new Map(list.map((item, idx) => [`fp-${idx}`, item]));

test('dedupeLlmFindings：同一行两条互斥 LLM 意见只留先到的一条', () => {
  const merged = toMap([
    f({ rule: 'overbroad-filter', message: '过滤太宽' }),
    f({ rule: 'over-restrictive-ignore-filter', message: '过滤太窄' }),
  ]);
  const dropped = dedupeLlmFindings(merged, []);
  assert.equal(merged.size, 1);
  assert.equal(dropped.length, 1);
  assert.equal([...merged.values()][0].rule, 'overbroad-filter');
});

test('dedupeLlmFindings：池中已有同行 LLM 意见时，新意见直接丢弃', () => {
  const merged = toMap([f({ rule: 'over-restrictive-ignore-filter' })]);
  const dropped = dedupeLlmFindings(merged, [f({ rule: 'overbroad-filter' })]);
  assert.equal(merged.size, 0);
  assert.equal(dropped.length, 1);
});

test('dedupeLlmFindings：启发式/静态意见不受同行限制', () => {
  const merged = toMap([
    f({ source: 'heuristic', rule: 'no-debugger', line: 10 }),
    f({ source: 'static', rule: 'no-eval', line: 10 }),
    f({ source: 'llm', rule: 'overbroad-filter', line: 10 }),
  ]);
  const dropped = dedupeLlmFindings(merged, []);
  assert.equal(merged.size, 3);
  assert.equal(dropped.length, 0);
});

test('dedupeLlmFindings：不同行的 LLM 意见互不影响', () => {
  const merged = toMap([
    f({ line: 330, rule: 'over-restrictive-ignore-filter' }),
    f({ line: 344, rule: 'overbroad-filter' }),
  ]);
  const dropped = dedupeLlmFindings(merged, []);
  assert.equal(merged.size, 2);
  assert.equal(dropped.length, 0);
});

test('dedupeLlmFindings：不同仓库同路径同行的意见不互相顶掉', () => {
  const merged = toMap([f({ repo: 'repo-a' }), f({ repo: 'repo-b' })]);
  const dropped = dedupeLlmFindings(merged, []);
  assert.equal(merged.size, 2);
  assert.equal(dropped.length, 0);
});

test('llmSlotKey：路径大小写与分隔符归一，缺行号按 -1', () => {
  assert.equal(
    llmSlotKey({ repo: 'R', file: 'A\\B.js', line: 7 }),
    llmSlotKey({ repo: 'r', file: 'a/b.js', line: 7 }),
  );
  assert.ok(llmSlotKey({ file: 'a.js' }).endsWith('|-1'));
});

test('isGateArtifact：规则回灌文件命中，源码/其它规则文件不命中', () => {
  assert.equal(isGateArtifact('.trae/rules/assistant-review.md', {}), true);
  assert.equal(isGateArtifact('C:\\repo\\.trae\\rules\\assistant-review.md', {}), true);
  assert.equal(isGateArtifact('.trae/rules/other.md', {}), false);
  assert.equal(isGateArtifact('packages/daemon/src/reviewer.js', {}), false);
  assert.equal(isGateArtifact('', {}), false);
});

test('isGateArtifact：尊重自定义 injectPath', () => {
  const config = { rules: { injectPath: '.custom/rules.md' } };
  assert.equal(isGateArtifact('.custom/rules.md', config), true);
  assert.equal(isGateArtifact('.trae/rules/assistant-review.md', config), false);
});
