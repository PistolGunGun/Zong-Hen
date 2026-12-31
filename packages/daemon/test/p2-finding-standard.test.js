// 6.2：Finding 必须满足标准结构，且旧数据（只有 message/suggestion）不能因此失效
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FINDING_STANDARD_FIELDS,
  Store,
  normalizeFindingShape,
} from '../src/store.js';
import { FINDING_STATUS, findingFingerprint, renderFindingForAgent } from '../../core/protocol.js';

function mkStore() {
  return new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-finding-')));
}

test('标准字段清单与文档 6.2 对齐（17 项）', () => {
  assert.equal(FINDING_STANDARD_FIELDS.length, 17);
  for (const key of [
    'findingId',
    'fingerprint',
    'title',
    'description',
    'severity',
    'category',
    'file',
    'lineStart',
    'lineEnd',
    'evidence',
    'reproduction',
    'impact',
    'recommendation',
    'sourceEngine',
    'firstSeenAt',
    'lastSeenAt',
    'status',
  ]) {
    assert.ok(FINDING_STANDARD_FIELDS.includes(key), `缺少标准字段 ${key}`);
  }
});

test('归一化：新引擎产出的区间字段被保留，旧字段自动派生', () => {
  const finding = normalizeFindingShape({
    file: 'src/a.js',
    lineStart: 10,
    lineEnd: 14,
    severity: 'major',
    category: 'correctness',
    rule: 'no-eval',
    title: '使用了 eval',
    description: 'eval 会让不可信代码执行',
    evidence: 'const v = eval(input);',
    reproduction: '传入任意字符串即可执行',
    impact: '可导致远程代码执行',
    recommendation: '改用 JSON.parse',
    sourceEngine: 'llmApi',
  });

  assert.ok(finding.findingId || finding.id, '必须有稳定标识');
  assert.equal(finding.lineStart, 10);
  assert.equal(finding.lineEnd, 14);
  assert.equal(finding.evidence, 'const v = eval(input);');
  assert.equal(finding.reproduction, '传入任意字符串即可执行');
  assert.equal(finding.impact, '可导致远程代码执行');
  assert.equal(finding.recommendation, '改用 JSON.parse');
  assert.equal(finding.sourceEngine, 'llmApi');
  assert.ok(finding.firstSeenAt > 0);
  assert.ok(finding.lastSeenAt > 0);
  assert.equal(finding.status, FINDING_STATUS.OPEN);
  // 旧字段继续存在：汉化出口、一键修复、规则回灌都还依赖它们
  assert.equal(typeof finding.message, 'string');
  assert.equal(typeof finding.suggestion, 'string');
});

test('归一化：只有旧字段的历史记录也能补齐标准结构', () => {
  const legacy = normalizeFindingShape({
    id: 'f_legacy',
    file: 'src/a.js',
    line: 7,
    severity: 'minor',
    category: 'style',
    rule: 'no-var',
    message: '应使用 const/let',
    suggestion: '把 var 替换为 const',
    status: 'acked',
    ts: 1700000000000,
  });

  assert.equal(legacy.lineStart, 7);
  assert.equal(legacy.lineEnd, 7);
  assert.equal(legacy.description, '应使用 const/let');
  assert.equal(legacy.title.length > 0, true);
  assert.equal(legacy.recommendation, '把 var 替换为 const');
  assert.equal(legacy.firstSeenAt, 1700000000000);
  assert.equal(legacy.sourceEngine, 'unknown');
  assert.equal(legacy.status, FINDING_STATUS.ACKED ?? 'ack');
  // 无法派生的字段必须为空数组/空串，不能编造
  assert.ok(legacy.evidence === '' || legacy.evidence == null);
  assert.ok(legacy.reproduction === '' || legacy.reproduction == null);
});

test('落盘：写入后再读出，标准字段完整且指纹不受新增字段影响', () => {
  const store = mkStore();
  const { created } = store.upsertFindings(
    [
      {
        file: 'src/a.js',
        lineStart: 3,
        lineEnd: 5,
        severity: 'major',
        category: 'correctness',
        rule: 'no-eval',
        message: '使用 eval',
        suggestion: '改用 JSON.parse',
        evidence: 'eval(x)',
        impact: '代码执行',
      },
    ],
    { repo: 'demo', engine: 'static', changeId: 'c1' },
  );
  assert.equal(created.length, 1);
  const saved = created[0];
  const fingerprint = saved.fingerprint;
  assert.ok(fingerprint, '必须写指纹');
  assert.equal(saved.lineStart, 3);
  assert.equal(saved.lineEnd, 5);
  assert.equal(saved.evidence, 'eval(x)');
  assert.equal(saved.impact, '代码执行');
  assert.equal(saved.sourceEngine, 'static');
  assert.equal(saved.lastSeenAt > 0, true);
  assert.ok(Array.isArray(saved.statusHistory));

  // 同一问题再次出现（只是补了证据文本）：不得因为字段变化被当成新问题
  const again = store.upsertFindings(
    [{ ...saved, evidence: 'eval(x) // 补充证据' }],
    { repo: 'demo', engine: 'static', changeId: 'c2' },
  );
  assert.equal(again.created.length, 0);
  assert.equal(again.updated.length, 1);
  assert.equal(again.updated[0].fingerprint, fingerprint);
});

test('重启回放：旧格式 findings.jsonl 读入后自动具备标准字段', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-finding-replay-'));
  fs.mkdirSync(dataDir, { recursive: true });
  const legacyRecord = {
    id: 'f_old',
    file: 'src/old.js',
    line: 12,
    severity: 'blocker',
    category: 'security',
    rule: 'no-secret',
    message: '硬编码密钥',
    suggestion: '改为环境变量',
    status: 'open',
    ts: 1690000000000,
  };
  fs.writeFileSync(path.join(dataDir, 'findings.jsonl'), `${JSON.stringify(legacyRecord)}\n`);

  const store = new Store(dataDir);
  const items = store.listFindings({ status: [FINDING_STATUS.OPEN] });
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.lineStart, 12);
  assert.equal(item.lineEnd, 12);
  assert.equal(item.description, '硬编码密钥');
  assert.equal(item.recommendation, '改为环境变量');
  assert.equal(item.firstSeenAt, 1690000000000);
  assert.ok(item.findingId || item.id);

  // 兼容底线：内存里补字段，但不能改写历史池，避免指纹与修复通道失效
  const raw = fs.readFileSync(path.join(dataDir, 'findings.jsonl'), 'utf8').trim();
  assert.equal(raw, JSON.stringify(legacyRecord));
});

test('一键修复指令：多行问题写成文件区间，且不破坏旧单行数据', () => {
  const multi = renderFindingForAgent(
    normalizeFindingShape({
      file: 'src/a.js',
      lineStart: 10,
      lineEnd: 12,
      severity: 'major',
      rule: 'no-eval',
      message: '使用 eval',
      impact: '可导致代码执行',
    }),
  );
  assert.match(multi, /src\/a\.js:10-12/);
  assert.match(multi, /影响/);

  const single = renderFindingForAgent(
    normalizeFindingShape({ file: 'src/b.js', line: 4, severity: 'minor', rule: 'no-var', message: '用 var' }),
  );
  assert.match(single, /src\/b\.js:4/);
  assert.ok(!single.includes('4-4'), '单行问题不应该写成区间');
});

test('指纹：行区间端点变化不改变同一问题的身份', () => {
  const base = normalizeFindingShape({ file: 'src/a.js', lineStart: 10, lineEnd: 12, rule: 'no-eval', message: '使用 eval' });
  const shifted = normalizeFindingShape({ file: 'src/a.js', lineStart: 10, lineEnd: 15, rule: 'no-eval', message: '使用 eval' });
  assert.equal(findingFingerprint(base), findingFingerprint(shifted));
});
