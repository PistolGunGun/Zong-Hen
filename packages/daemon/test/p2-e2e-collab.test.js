// 端到端协作（阶段十三）：编码 Agent 交付 → 审查 Agent 独立发现问题 → 派单回执不能关掉问题
// → 复检按「版本 + 检查范围 + 严重程度」判定 → 真修复后重大问题转待验证。
// 这里用可控本地适配器代替真实外部 Agent，验证的是协议与时序，不是模型能力。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_RULES_PATH, FINDING_STATUS } from '../../core/protocol.js';
import { createReviewer } from '../src/reviewer.js';
import { Store } from '../src/store.js';
import { dispatchTask, claimDispatchTask, completeDispatchTask } from '../src/providers.js';

function mkConfig(workspace, overrides = {}) {
  return {
    workspace,
    dataDir: path.join(workspace, '.zonghen'),
    context: { enabled: false, radius: 0, maxChars: 2000 },
    heuristics: { enabled: true },
    static: { enabled: false },
    llm: { enabled: false },
    assistant: { enabled: false },
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker', 'major'] },
    loop: { autoResolve: true },
    review: { debounceMs: 0, maxRepairRounds: 3 },
    worktree: { enabled: false, dir: '.zonghen/wt' },
    verify: { commands: [], timeoutMs: 60000 },
    repos: { enabled: false, cacheTtlMs: 15000 },
    budget: {
      maxConcurrentLlm: 2,
      maxLlmRequestsPerHour: 120,
      maxLlmTokensPerHour: 200000,
      maxQueueLength: 50,
    },
    ...overrides,
  };
}

const SECRET_LINE = "const API_KEY = 'sk_live_abcdef1234567890';";
const FIXED_LINE = 'const API_KEY = process.env.API_KEY;';

test('端到端：交付回执关不掉问题，只有真实修复才推进状态', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-e2e-'));
  const repo = path.join(workspace, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  // 协同区内的任务只能落在真实 git 仓库上，这里建一个空仓库模拟真实工作区
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  execFileSync(
    'git',
    ['-c', 'user.email=e2e@local', '-c', 'user.name=e2e', 'commit', '--allow-empty', '-q', '-m', 'init'],
    { cwd: repo, stdio: 'ignore' },
  );
  const config = mkConfig(workspace);
  const store = new Store(config.dataDir);
  const events = [];
  const reviewer = createReviewer({ config, store, onEvent: (e) => events.push(e) });

  // ① 协调系统派单，任务进入队列等待编码 Agent
  const task = dispatchTask(config, {
    title: '把硬编码密钥改为读环境变量',
    provider: 'trae',
    rootPath: repo,
    body: 'src/secret.js 里的 API_KEY 不能写死在代码里',
  });
  assert.ok(task.id, '派单应生成任务 id');
  assert.ok(fs.existsSync(task.file), '派单任务文件应落盘');

  // ② 编码 Agent 原子领取
  const claim = claimDispatchTask(config, {
    id: task.id,
    provider: 'trae',
    agent: 'coder-bot',
  });
  assert.equal(claim.agent, 'coder-bot');
  assert.ok(claim.claimToken, '领取应发放租约令牌');

  // ③ 编码 Agent 真的改了代码（写的是不合规实现）
  const abs = path.join(repo, 'src', 'secret.js');
  fs.writeFileSync(abs, `${SECRET_LINE}\n`, 'utf8');

  // ④ 保存触发独立审查：只读代码与 Diff，不读编码 Agent 的说明
  const r1 = await reviewer.enqueue({
    file: 'src/secret.js',
    language: 'javascript',
    content: `${SECRET_LINE}\n`,
    diff: `@@ -0,0 +1,1 @@\n+${SECRET_LINE}`,
    trigger: 'save',
    agent: 'trae',
    rootPath: repo,
  });
  assert.equal(r1.changeId != null, true);
  const seeded = store.listFindings().find((f) => f.rule === 'hardcoded-secret');
  assert.ok(seeded, '审查应独立发现硬编码密钥，而不是依赖编码 Agent 自述');
  assert.equal(seeded.severity, 'blocker');
  assert.equal(seeded.status, FINDING_STATUS.OPEN);
  assert.ok(seeded.message && seeded.suggestion, '意见必须有可执行的问题与建议');

  // ⑤ 编码 Agent 回执「已完成」——回执只能收口任务，不能替审查下结论
  const done = completeDispatchTask(config, {
    id: task.id,
    agent: 'coder-bot',
    claimToken: claim.claimToken,
    status: 'done',
    changedFiles: ['src/secret.js'],
    testResult: 'pass',
    completionSummary: '我已把所有问题都修好了',
  });
  assert.equal(done.done, true, '领取方回执应被接受');

  const afterDone = store.listFindings().find((f) => f.id === seeded.id);
  assert.equal(afterDone.status, FINDING_STATUS.OPEN, 'Agent 自称完成不能关掉审查意见');

  // ⑥ 同版本复检（代码没变）：哈希未变不得算已修复
  await reviewer.enqueue({
    file: 'src/secret.js',
    language: 'javascript',
    content: `${SECRET_LINE}\n`,
    diff: '',
    trigger: 'save',
    agent: 'trae',
    rootPath: repo,
  });
  assert.equal(
    store.listFindings().find((f) => f.id === seeded.id).status,
    FINDING_STATUS.OPEN,
    '同一版本重复审查不能把问题判成已修复',
  );

  // ⑦ 只改了无关行，密钥还在：本轮检查范围不覆盖原问题行，不得关闭
  const withNote = `${SECRET_LINE}\n// 顺手加个注释\n`;
  await reviewer.enqueue({
    file: 'src/secret.js',
    language: 'javascript',
    content: withNote,
    diff: '@@ -1,0 +2,1 @@\n+// 顺手加个注释',
    trigger: 'save',
    agent: 'trae',
    rootPath: repo,
  });
  assert.equal(
    store.listFindings().find((f) => f.id === seeded.id).status,
    FINDING_STATUS.OPEN,
    '不在本轮检查范围的问题行不得被自动关闭',
  );

  // ⑧ 真正修复后复检：blocker 只升级为待验证，不允许直接算修好
  fs.writeFileSync(abs, `${FIXED_LINE}\n`, 'utf8');
  await reviewer.enqueue({
    file: 'src/secret.js',
    language: 'javascript',
    content: `${FIXED_LINE}\n`,
    diff: `@@ -1,1 +1,1 @@\n-${SECRET_LINE}\n+${FIXED_LINE}`,
    trigger: 'save',
    agent: 'trae',
    rootPath: repo,
  });
  const resolved = store.listFindings().find((f) => f.id === seeded.id);
  assert.equal(
    resolved.status,
    FINDING_STATUS.PENDING_VERIFICATION,
    'blocker 真实修复后应转入待验证，由验证或人工收口',
  );
  assert.ok(
    (resolved.statusHistory || []).length >= 2,
    '状态变更必须留下历史记录',
  );
  assert.ok(
    events.some((e) => String(e?.type || e?.event || '').includes('finding')),
    '审查过程应发出 finding 相关事件，便于可观测',
  );
});
