import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn, spawnSync } from 'node:child_process';
import { DEFAULT_RULES_PATH } from '../../core/protocol.js';
import { createReviewer } from '../src/reviewer.js';
import { loadConfig } from '../src/config.js';
import { hookStatus, installPreCommitHook } from '../src/hooks.js';

function mkTmp(tag = 'hooks') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-${tag}-`));
}

function mkConfig(workspace) {
  return {
    workspace,
    dataDir: path.join(workspace, '.zonghen'),
    rules: { injectPath: DEFAULT_RULES_PATH },
    gate: { blockOnSeverity: ['blocker'] },
    worktree: { enabled: false, dir: '.zonghen/wt' },
    verify: { commands: [], timeoutMs: 60000 },
    repos: { enabled: true, cacheTtlMs: 15000 },
    llm: { enabled: false },
  };
}

/** 建一个只有 .git 目录的最小仓库（本组用例只验证 runner 文件，不跑真实 git） */
function mkFakeRepo() {
  const dir = mkTmp();
  fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
  return dir;
}

test('installPreCommitHook：runner 是可执行的 CommonJS，且自带提交时自动送审', () => {
  const repo = mkFakeRepo();
  const config = mkConfig(repo);
  const result = installPreCommitHook(config, {});
  assert.equal(fs.existsSync(result.runner), true, '应返回 runner 路径');
  const runner = result.runner;
  assert.equal(fs.existsSync(runner), true, 'runner 应落盘为 .cjs，避免 type:module 仓库把它当 ESM');

  const body = fs.readFileSync(runner, 'utf8');
  // 「一个编一个审」：提交动作本身必须触发送审，不能只依赖某一方主动操作
  assert.match(body, /async function submitStaged\(\)/, 'runner 应内置提交时送审');
  assert.match(body, /\/api\/changes/, 'runner 应调用送审接口');
  assert.match(body, /trigger: 'commit'/, '送审应标注 trigger=commit');
  assert.match(body, /ZONGHEN_SKIP_REVIEW/, '应提供跳过送审的开关');

  // 生成物必须是合法 JS：模板串里的正则若被折叠成真实换行会直接语法错误
  assert.doesNotThrow(() => new vm.Script(body), 'runner 必须是可解析的脚本');
  const hook = fs.readFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), 'utf8');
  assert.match(hook, /gate\.cjs/, 'hook 应指向新 runner');
});

test('hookStatus：旧的 gate.js runner 判定为不健康并要求重装', () => {
  const repo = mkFakeRepo();
  const config = mkConfig(repo);
  installPreCommitHook(config, {});
  const hookFile = path.join(repo, '.git', 'hooks', 'pre-commit');
  const hook = fs.readFileSync(hookFile, 'utf8').replace(/gate\.cjs/g, 'gate.js');
  fs.writeFileSync(hookFile, hook, 'utf8');
  const status = hookStatus(config, {});
  assert.equal(status.healthy, false);
  assert.match(status.problems.join(' '), /gate\.js/, '应提示旧 runner 需重装');
});

test('gate：传仓库时协同区级意见同样参与阻塞判定', () => {
  const workspace = mkTmp('gate');
  const findings = [
    {
      id: 'f1',
      status: 'open',
      severity: 'blocker',
      repo: null,
      repoName: null,
      file: 'README.md',
      message: '协同区级问题',
    },
    {
      id: 'f2',
      status: 'open',
      severity: 'blocker',
      repo: 'repoA',
      repoName: 'repoA',
      file: 'src/a.js',
      message: 'A 仓库问题',
    },
    {
      id: 'f3',
      status: 'open',
      severity: 'blocker',
      repo: 'repoB',
      repoName: 'repoB',
      file: 'src/b.js',
      message: 'B 仓库问题',
    },
  ];
  const store = {
    // R31 起门禁按 ACTIVE_STATUSES（状态数组）查询，桩必须与 Store.listFindings 的数组过滤契约一致，
    // 否则桩会返回空集，把「门禁拦住了」测成「门禁放行了」。
    listFindings: (filter = {}) => {
      if (!filter.status) return findings.slice();
      const wanted = Array.isArray(filter.status) ? filter.status : [filter.status];
      return findings.filter((f) => wanted.includes(f.status));
    },
    getChange: () => null,
  };
  const reviewer = createReviewer({ config: mkConfig(workspace), store, projectRoot: process.cwd() });

  const repoA = reviewer.gate(null, { repoProvided: true, repo: 'repoA' });
  assert.equal(repoA.pass, false);
  assert.deepEqual(repoA.blocking.map((f) => f.id).sort(), ['f1', 'f2'], '本仓库意见 + 协同区级意见都要算，不能漏拦');

  const byName = reviewer.gate(null, { repoProvided: true, repo: 'repoB' });
  assert.deepEqual(byName.blocking.map((f) => f.id).sort(), ['f1', 'f3']);

  const all = reviewer.gate(null, {});
  assert.equal(all.totalOpen, 3);
});

test('pre-commit runner：真实调用时把 staged 改动送审，并按阻塞结论拦截', async () => {
  // 真实 git 仓库：runner 内部要跑 git diff --cached / git show，桩不掉
  const repo = mkTmp('hookrepo');
  const run = (args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`);
    return r.stdout;
  };
  run(['init']);
  run(['config', 'user.email', 'zonghen@test.local']);
  run(['config', 'user.name', 'zonghen-test']);
  run(['config', 'commit.gpgsign', 'false']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export function run(code) { return eval(code); }\n', 'utf8');
  run(['add', '-A']);

  const config = mkConfig(repo);
  const result = installPreCommitHook(config, {});
  const runner = result.runner;

  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      calls.push({ method: req.method, url: req.url, body });
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/api/changes')) {
        res.end(JSON.stringify({ ok: true, summary: { created: 1, blockers: 1 } }));
        return;
      }
      res.end(
        JSON.stringify({
          pass: false,
          totalOpen: 1,
          blocking: [{ severity: 'blocker', file: 'src/a.js', line: 2, message: '使用 eval' }],
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  // 必须异步 spawn：spawnSync 会阻塞事件循环，测试内的 HTTP 服务无法应答
  const res = await new Promise((resolve) => {
    const child = spawn(process.execPath, [runner, 'repoA'], {
      cwd: repo,
      env: {
        ...process.env,
        ZONGHEN_DAEMON: `http://127.0.0.1:${port}`,
        ZONGHEN_TOKEN: 't',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  await new Promise((resolve) => server.close(resolve));

  assert.equal(res.status, 1, `存在阻塞项时应拦截，实际输出: ${res.stdout}${res.stderr}`);
  const review = calls.find((c) => c.url.startsWith('/api/changes'));
  assert.ok(review, '提交时必须先送审');
  assert.equal(review.body.trigger, 'commit');
  assert.equal(review.body.file, 'src/a.js');
  assert.equal(review.body.repo, 'repoA');
  assert.match(String(review.body.content), /eval/, '送审内容应取 staged 版本');
  const gateCall = calls.find((c) => c.url.startsWith('/api/gate'));
  assert.ok(gateCall, '送审之后必须查门禁结论');
  assert.match(res.stderr, /提交被拦截/, '拦截原因要明确告知编方');
});

test('pre-commit runner：中文与含空格文件名同样能送审（不再被 quotepath 转义丢掉）', async () => {
  const repo = mkFakeRepo();
  const run = (args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`);
    return r.stdout;
  };
  run(['init']);
  run(['config', 'user.email', 'zonghen@test.local']);
  run(['config', 'user.name', 'zonghen-test']);
  run(['config', 'commit.gpgsign', 'false']);
  const docDir = path.join(repo, 'docs');
  fs.mkdirSync(docDir, { recursive: true });
  fs.writeFileSync(path.join(docDir, '接入 实施清单.md'), '# 清单\n', 'utf8');
  run(['add', '-A']);

  const config = mkConfig(repo);
  const result = installPreCommitHook(config, {});

  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      calls.push({ url: req.url, body });
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/api/changes')) {
        res.end(JSON.stringify({ ok: true, summary: { created: 0, blockers: 0 } }));
        return;
      }
      res.end(JSON.stringify({ pass: true, totalOpen: 0, blocking: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const res = await new Promise((resolve) => {
    const child = spawn(process.execPath, [result.runner, ''], {
      cwd: repo,
      env: { ...process.env, ZONGHEN_DAEMON: `http://127.0.0.1:${port}`, ZONGHEN_TOKEN: 't' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  await new Promise((resolve) => server.close(resolve));

  const review = calls.find((c) => c.url.startsWith('/api/changes'));
  assert.ok(review, `中文文件名必须被送审，实际输出: ${res.stdout}${res.stderr}`);
  assert.equal(review.body.file, 'docs/接入 实施清单.md', '送审文件名应为原始 UTF-8 路径');
  assert.match(String(review.body.content), /清单/, '应取到 staged 内容');
  assert.doesNotMatch(res.stdout + res.stderr, /送审失败/, '不应出现单个文件送审失败');
});

/**
 * 环境限制（第四层联调同批修复）：服务不可达从「静默放行」改为「默认拦截 + 显式声明」。
 *
 * 旧语义下删掉这两条就能回到 fail-open，等于允许「提交记录显示过了门禁、实际一行没审」，
 * 因此这里必须钉死新的三态：通过 / 拦截 / 未验证（未验证默认拦截，显式声明后才放行）。
 */
test('pre-commit runner：服务不可达时默认拦截，并说明这不是审查通过', () => {
  const repo = mkFakeRepo();
  const config = mkConfig(repo);
  installPreCommitHook(config, {});
  const runner = path.join(config.dataDir, 'hooks', 'gate.cjs');
  const res = spawnSync(process.execPath, [runner, ''], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ZONGHEN_DAEMON: 'http://127.0.0.1:1',
      ZONGHEN_TOKEN: 't',
      ZONGHEN_ALLOW_UNVERIFIED: '',
    },
  });
  assert.notEqual(res.status, 0, '服务不可达不能静默放行：没审成不等于审过了');
  assert.match(res.stdout + res.stderr, /审查未完成/, '应明确说明审查未完成');
  assert.match(res.stdout + res.stderr, /ZONGHEN_ALLOW_UNVERIFIED=1/, '应给出显式放行方式');
});

test('pre-commit runner：显式声明后未验证改动可放行，且输出标明未验证', () => {
  const repo = mkFakeRepo();
  const config = mkConfig(repo);
  installPreCommitHook(config, {});
  const runner = path.join(config.dataDir, 'hooks', 'gate.cjs');
  const res = spawnSync(process.execPath, [runner, ''], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ZONGHEN_DAEMON: 'http://127.0.0.1:1',
      ZONGHEN_TOKEN: 't',
      ZONGHEN_ALLOW_UNVERIFIED: '1',
    },
  });
  assert.equal(res.status, 0, '显式声明后应放行');
  const out = res.stdout + res.stderr;
  assert.match(out, /未验证/, '必须标明本次未验证');
  assert.match(out, /不能算作审查通过/, '不能把未验证说成通过');
});

/** 建一个带 staged 改动的真实仓库 */
function mkStagedRepo() {
  const repo = mkTmp('hookstrict');
  const run = (args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`);
    return r.stdout;
  };
  run(['init']);
  run(['config', 'user.email', 'zonghen@test.local']);
  run(['config', 'user.name', 'zonghen-test']);
  run(['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 1;\n', 'utf8');
  run(['add', '-A']);
  return repo;
}

/** 跑一次 runner，返回退出码与输出 */
async function runRunner(runner, cwd, extraEnv) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runner, ''], { cwd, env: { ...process.env, ...extraEnv } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('pre-commit runner：SKIP_GATE=1 时不再请求审查服务，提示与实现一致', async () => {
  const repo = mkStagedRepo();
  const config = mkConfig(repo);
  const result = installPreCommitHook(config, {});
  assert.match(
    fs.readFileSync(result.runner, 'utf8'),
    /ZONGHEN_SKIP_GATE/,
    'runner 自身也要识别逃生门，否则直接调用 runner 时提示与现实不符',
  );

  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, pass: true, totalOpen: 0, blocking: [], summary: { blockers: 0 } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const res = await runRunner(result.runner, repo, {
    ZONGHEN_DAEMON: `http://127.0.0.1:${port}`,
    ZONGHEN_TOKEN: 't',
    ZONGHEN_SKIP_GATE: '1',
  });
  await new Promise((resolve) => server.close(resolve));

  assert.equal(res.status, 0, '逃生门必须放行');
  assert.match(res.stdout + res.stderr, /已跳过审查门禁/, '提示文案要与实际行为一致');
  assert.equal(calls.length, 0, '跳过门禁时不应再打审查服务');
});

test('pre-commit runner：送审失败默认告警放行，STRICT_SEND=1 才拦截', async () => {
  const repo = mkStagedRepo();
  const config = mkConfig(repo);
  const result = installPreCommitHook(config, {});

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/api/changes')) {
        // 模拟 daemon 送审失败：文件改动实际没进审查池
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error: '审查池写入失败' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, pass: true, totalOpen: 0, blocking: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const env = { ZONGHEN_DAEMON: `http://127.0.0.1:${port}`, ZONGHEN_TOKEN: 't' };

  const loose = await runRunner(result.runner, repo, env);
  assert.equal(loose.status, 0, '默认不因送审失败拦提交');
  assert.match(loose.stdout + loose.stderr, /未完成审查/, '送审失败必须显式告警，不能静默放行');
  assert.match(loose.stdout + loose.stderr, /送审失败/, '告警里要点明失败的文件');

  const strict = await runRunner(result.runner, repo, { ...env, ZONGHEN_STRICT_SEND: '1' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(strict.status, 1, '严格模式下送审失败必须拦截');
  assert.match(strict.stdout + strict.stderr, /提交被拦截/, '拦截原因要说明是送审失败');
});

test('hookStatus：hook 里用 $ROOT 相对路径写 runner 时不误报「runner 不存在」', () => {
  const repo = mkFakeRepo();
  const config = mkConfig(repo);
  // 先正常安装拿到 runner，再把 hook 改写成运行态常见的 $ROOT 相对路径写法
  const result = installPreCommitHook(config, {});
  assert.equal(fs.realpathSync(result.runner) !== '', true);
  const hookFile = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(
    hookFile,
    [
      '#!/bin/sh',
      '# ZONGHEN pre-commit gate',
      'ROOT=$(git rev-parse --show-toplevel 2>/dev/null)',
      'REPO=$(basename "$ROOT")',
      'node "$ROOT/.zonghen/hooks/gate.cjs" "$REPO"',
      'exit $?',
      '',
    ].join('\n'),
    'utf8',
  );
  const status = hookStatus(config, {});
  assert.equal(status.healthy, true, `$ROOT 变量要按仓库根展开再判断，实际 problems: ${status.problems.join(' | ')}`);
  assert.match(status.resolvedRunner, /gate\.cjs$/);

  // runner 真被删掉时仍要报不健康，别把检查做废
  fs.unlinkSync(result.runner);
  const broken = hookStatus(config, {});
  assert.equal(broken.healthy, false);
  assert.match(broken.problems.join(' '), /runner 不存在/);
});

test('loadConfig：gate.blockOnSeverity 默认含 blocker+major，且可由 config.json 覆盖', () => {
  const workspace = mkTmp('cfg');
  const dataDir = path.join(workspace, '.zonghen');
  fs.mkdirSync(dataDir, { recursive: true });
  const cfgFile = path.join(dataDir, 'config.json');

  fs.writeFileSync(cfgFile, JSON.stringify({ assistant: { enabled: true } }), 'utf8');
  assert.deepEqual(loadConfig(workspace).gate.blockOnSeverity, ['blocker', 'major'], '默认要拦 major，否则明确缺陷被静默放行');

  fs.writeFileSync(cfgFile, JSON.stringify({ gate: { blockOnSeverity: ['blocker'] } }), 'utf8');
  assert.deepEqual(loadConfig(workspace).gate.blockOnSeverity, ['blocker'], '用户配置要生效');

  fs.writeFileSync(cfgFile, JSON.stringify({ gate: { blockOnSeverity: ['MAJOR', 'major', 'unknown'] } }), 'utf8');
  assert.deepEqual(loadConfig(workspace).gate.blockOnSeverity, ['major'], '非法级别要过滤、重复项要合并');

  fs.writeFileSync(cfgFile, JSON.stringify({ gate: { blockOnSeverity: [] } }), 'utf8');
  assert.deepEqual(loadConfig(workspace).gate.blockOnSeverity, ['blocker', 'major'], '空数组回落到默认值');
});
