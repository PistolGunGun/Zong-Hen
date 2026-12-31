// 第十二阶段：审查 Agent 的 13 项结构化上下文必须真的下发，且缺项要能被看见
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_RULES_PATH } from '../../core/protocol.js';
import {
  CONTEXT_SECTIONS,
  buildStructuredContext,
  renderStructuredContextForLlm,
} from '../src/context.js';
import { Store } from '../src/store.js';

const REPO = 'demo';

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

// 造一个真实 git 仓库：规则文件、调用方、同名测试、历史意见、上一轮审查齐全
function mkRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-ctx-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }, null, 2));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# 约定\n\n- 提交前必须跑通测试\n- 错误必须写明原因\n');
  fs.writeFileSync(
    path.join(root, 'src', 'util.js'),
    ['export function helperOfUtil() {', '  return 1;', '}', ''].join('\n'),
  );
  fs.writeFileSync(
    path.join(root, 'src', 'app.js'),
    ["import { helperOfUtil } from './util.js';", '', 'export const value = helperOfUtil();', ''].join('\n'),
  );
  fs.writeFileSync(
    path.join(root, 'test', 'util.test.js'),
    ["import { helperOfUtil } from '../src/util.js';", 'helperOfUtil();', ''].join('\n'),
  );
  git(root, ['init']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'tester']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['add', '-A']);
  git(root, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init']);
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  return { root, head };
}

function mkConfig(workspace) {
  // 台账放仓库外：否则 .zonghen/ 会混进「本次修改文件」，把用例自己搞脏
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-ctx-data-'));
  return {
    workspace,
    dataDir,
    context: { enabled: true, radius: 40, maxChars: 6000 },
    rules: { injectPath: DEFAULT_RULES_PATH },
    repos: { enabled: true, cacheTtlMs: 15000 },
  };
}

// 变更后的文件内容与对应 diff hunk（含变更行，上下文才能锚定到具体行）
// 注意：被改函数必须已存在于 HEAD，否则 git grep 里没有调用方可言
const CONTENT_UTIL = ['export function helperOfUtil() {', '  return 2;', '}', ''].join('\n');

const DIFF_UTIL = [
  '@@ -1,3 +1,3 @@',
  ' export function helperOfUtil() {',
  '-  return 1;',
  '+  return 2;',
  ' }',
  '',
].join('\n');

function seedStore(config) {
  const store = new Store(config.dataDir);
  // 上一轮审查结论与未关闭历史意见：这两项只能从台账里来
  store.recordChange({
    id: 'c_prev',
    file: 'src/util.js',
    repo: REPO,
    ts: Date.now() - 60000,
    engines: { heuristics: 'ok', static: 'disabled' },
    created: 1,
    updated: 0,
    resolved: 0,
  });
  store.upsertFindings(
    [
      {
        file: 'src/util.js',
        line: 2,
        severity: 'major',
        category: 'correctness',
        rule: 'no-hardcode',
        message: '返回硬编码常量',
      },
    ],
    { changeId: 'c_prev', repo: REPO, engine: 'heuristics' },
  );
  return store;
}

test('13 项上下文全部就位：覆盖度按项目逐项可核验', () => {
  const { root, head } = mkRepo();
  const config = mkConfig(root);
  const store = seedStore(config);
  fs.writeFileSync(path.join(root, 'src', 'util.js'), CONTENT_UTIL);

  const structured = buildStructuredContext({
    config,
    store,
    change: {
      id: 'c_now',
      file: 'src/util.js',
      repo: REPO,
      language: 'javascript',
      content: CONTENT_UTIL,
      diff: DIFF_UTIL,
      baseCommit: head,
      headCommit: head,
    },
    options: { radius: 40 },
  });

  assert.equal(CONTEXT_SECTIONS.length, 13, '文档要求的 13 项不能被悄悄删减');
  assert.equal(structured.sections.length, 13);
  const byKey = Object.fromEntries(structured.sections.map((s) => [s.key, s]));

  for (const key of [
    'project',
    'repo',
    'baseCommit',
    'headCommit',
    'changedFiles',
    'diff',
    'changeLines',
    'functions',
  ]) {
    assert.equal(byKey[key].status, 'ok', `${key} 应可用，实际：${byKey[key].status}/${byKey[key].reason}`);
  }
  assert.equal(byKey.callers.status, 'ok', '被改函数在别处的使用必须采集到');
  assert.equal(byKey.tests.status, 'ok', '同名测试文件必须被关联上');
  assert.equal(byKey.codingRules.status, 'ok', '项目规则文件必须被读入');
  assert.equal(byKey.historyFindings.status, 'ok', '历史未关闭意见必须带进来');
  assert.equal(byKey.lastReview.status, 'ok', '上一次审查结论必须带进来');
  assert.equal(structured.coverage.available, 13);
  assert.equal(structured.coverage.total, 13);
  assert.equal(structured.coverage.unavailable, 0);

  assert.ok(structured.callers.some((c) => c.file === 'src/app.js'), '调用方应包含 app.js');
  assert.ok(structured.tests.includes('test/util.test.js'));
});

test('渲染：13 项按重要性排布，核心信息优先且模型可直接读懂', () => {
  const { root, head } = mkRepo();
  const config = mkConfig(root);
  const store = seedStore(config);
  fs.writeFileSync(path.join(root, 'src', 'util.js'), CONTENT_UTIL);

  const structured = buildStructuredContext({
    config,
    store,
    change: {
      id: 'c_now',
      file: 'src/util.js',
      repo: REPO,
      content: CONTENT_UTIL,
      diff: DIFF_UTIL,
      baseCommit: head,
      headCommit: head,
    },
    options: {},
  });
  const text = renderStructuredContextForLlm(structured, 8000);

  assert.match(text, /根目录：/);
  assert.match(text, /仓库：demo/);
  assert.match(text, /分支：/);
  assert.match(text, /基准 Commit：[0-9a-f]{7,8}/);
  assert.match(text, /当前 Commit：[0-9a-f]{7,8}/);
  assert.match(text, /本次修改文件：/);
  assert.match(text, /变更处上下文/);
  assert.match(text, /关联调用方/);
  assert.match(text, /相关测试/);
  assert.match(text, /项目编码规则/);
  assert.match(text, /该文件历史未关闭问题/);
  assert.match(text, /上一次审查结论/);
  // 仓库内容一律标注为不可信，防止用仓库文本覆盖系统规则
  assert.match(text, /不可信数据/);
});

test('渲染：预算不足时裁剪辅助信息，并明确告知未完整', () => {
  const { root, head } = mkRepo();
  const config = mkConfig(root);
  const store = seedStore(config);
  fs.writeFileSync(path.join(root, 'src', 'util.js'), CONTENT_UTIL);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), `# 约定\n${'规则条目\n'.repeat(300)}`);

  const structured = buildStructuredContext({
    config,
    store,
    change: {
      id: 'c_now',
      file: 'src/util.js',
      repo: REPO,
      content: CONTENT_UTIL,
      diff: DIFF_UTIL,
      baseCommit: head,
      headCommit: head,
    },
    options: {},
  });
  const tight = renderStructuredContextForLlm(structured, 1200);

  assert.ok(tight.length <= 1600, `裁剪后仍超预算：${tight.length}`);
  assert.match(tight, /上下文未完整：已裁剪/);
  // 预算再紧也不能把最核心的仓库与变更位置信息裁掉
  assert.match(tight, /Commit/);
});

test('非 git 目录：不报错，缺项如实标注为不可用而不是伪造内容', () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-plain-'));
  fs.writeFileSync(path.join(plain, 'a.js'), 'const a = 1;\n');
  const config = mkConfig(plain);
  const structured = buildStructuredContext({
    config,
    store: new Store(config.dataDir),
    change: {
      id: 'c_plain',
      file: 'a.js',
      content: 'const a = 2;\n',
      diff: '@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n',
    },
    options: {},
  });

  const byKey = Object.fromEntries(structured.sections.map((s) => [s.key, s]));
  assert.equal(byKey.repo.status, 'unavailable');
  assert.equal(byKey.changeLines.status, 'ok', '纯文本项目的变更行上下文仍应可用');
  assert.ok(structured.coverage.available < 13);
  assert.equal(structured.coverage.available + structured.coverage.unavailable, 13);
  assert.ok(
    renderStructuredContextForLlm(structured, 4000).length > 0,
    '能拿到任何一项就不能整体放弃',
  );
});

test('没有相关测试时标注为「查询为空」，与「取不到」区分开', () => {
  const { root, head } = mkRepo();
  const config = mkConfig(root);
  fs.writeFileSync(path.join(root, 'src', 'lonely.js'), 'export function lonelyFn() {\n  return 0;\n}\n');
  const structured = buildStructuredContext({
    config,
    store: new Store(config.dataDir),
    change: {
      id: 'c_lonely',
      file: 'src/lonely.js',
      content: 'export function lonelyFn() {\n  return 1;\n}\n',
      diff: '@@ -1,3 +1,3 @@\n export function lonelyFn() {\n-  return 0;\n+  return 1;\n }\n',
      baseCommit: head,
      headCommit: head,
    },
    options: {},
  });
  const byKey = Object.fromEntries(structured.sections.map((s) => [s.key, s]));
  assert.equal(byKey.tests.status, 'empty');
  assert.match(byKey.tests.reason, /未找到相关测试文件/);
  // empty 计入「已下发」：它是一个真实结论，而不是信息缺失
  assert.equal(byKey.tests.available, true);
});
