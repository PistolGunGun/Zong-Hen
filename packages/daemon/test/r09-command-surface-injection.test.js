/**
 * R09 补充安全测试：命令执行面（静态检查 / 验证命令 / 本地 eslint）不得经过 shell。
 *
 * 为什么单独测这三个面：升级3 第八节 8.1 明确要求「不能只检查 Provider 主入口」。
 * providers.js 已改成 spawn(executable, args, {shell:false})，但仓库里还有三条
 * 同样可能把外部输入拼进命令行的路径：
 *   - checkers.runStatic：config.static.commands 的命令/参数 + 被审查文件路径（{{file}}）；
 *   - worktree.runSpawn：config.verify.commands 的命令/参数；
 *   - selfcheck.checkLint：node_modules/.bin 里的 eslint 入口（Windows 上是 .cmd）。
 *
 * 本测试用受控探针脚本记录真实收到的 argv 与 cwd，逐项验证危险字符原样进入参数数组、
 * 不产生标记文件、cwd 仍然指向被审查目录；并验证无法安全桥接的 .cmd 会被明确拒绝。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runStatic } from '../src/checkers.js';
import { checkLint } from '../src/selfcheck.js';
import { verifyIn } from '../src/worktree.js';

const IS_WIN = process.platform === 'win32';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

/** 受控探针：把收到的 argv/cwd 写进 ZONGHEN_PROBE_OUT 指向的文件，不做任何解释 */
function writeProbe(dir, name = 'probe.mjs') {
  const probe = path.join(dir, name);
  fs.writeFileSync(
    probe,
    [
      "import fs from 'node:fs';",
      'const out = process.env.ZONGHEN_PROBE_OUT;',
      'fs.writeFileSync(out, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }), "utf8");',
      'process.stdout.write("[]");',
      '',
    ].join('\n'),
    'utf8',
  );
  return probe;
}

function readProbe(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const MARKER = path.join(os.tmpdir(), 'zonghen-injection-marker.txt');

function markerCount() {
  return fs.existsSync(MARKER) ? 1 : 0;
}

/** 升级3 第 4.3 节要求的注入样本 + 额外字符类型 */
const PAYLOADS = [
  '$(touch /tmp/zonghen-injection-test)',
  '`touch /tmp/zonghen-injection-test`',
  '; touch /tmp/zonghen-injection-test',
  '&& touch /tmp/zonghen-injection-test',
  '| touch /tmp/zonghen-injection-test',
  '> /tmp/zonghen-injection-test',
  'echo "double quoted"',
  "echo 'single quoted'",
  'C:\\temp\\back\\slash.js',
  'line1\nline2',
  '中文任务正文含空格',
  'a'.repeat(4000),
  'space in name.js',
  'C:\\Windows\\System32\\drivers\\etc\\hosts',
  '%PATH%',
  'a & b',
  'a ^ b',
  '(paren)',
  '🚀 𝌆 special unicode',
];

function withProbeEnv(out, fn) {
  const prev = process.env.ZONGHEN_PROBE_OUT;
  process.env.ZONGHEN_PROBE_OUT = out;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.ZONGHEN_PROBE_OUT;
      else process.env.ZONGHEN_PROBE_OUT = prev;
    });
}

test('runStatic：危险文件路径原样进入参数数组，不经 shell 解释', async () => {
  const dir = mkTmp('zonghen-surface-static-');
  try {
    const probe = writeProbe(dir);
    const config = {
      workspace: dir,
      static: {
        enabled: true,
        timeoutMs: 20000,
        commands: [{ name: 'probe', command: process.execPath, args: [probe, '{{file}}'] }],
      },
    };
    for (const [index, payload] of PAYLOADS.entries()) {
      const out = path.join(dir, `static-${index}.json`);
      fs.rmSync(out, { force: true });
      await withProbeEnv(out, () => runStatic(config, { file: payload }));
      assert.equal(fs.existsSync(out), true, `第 ${index} 项探针未被启动`);
      const seen = readProbe(out);
      assert.equal(seen.argv.length, 1, `第 ${index} 项参数个数应为 1`);
      assert.equal(seen.argv[0], payload, `第 ${index} 项参数必须逐字节原样传入`);
      assert.equal(path.resolve(seen.cwd), path.resolve(dir), `第 ${index} 项 cwd 必须仍是被审查目录`);
    }
    assert.equal(markerCount(), 0, '不得创建标记文件');
  } finally {
    rmTmp(dir);
  }
});

test('runStatic：配置里写 npm 风格 .cmd 时走 node 参数桥接，危险参数仍然原样', async (t) => {
  if (!IS_WIN) {
    t.skip('仅 Windows 需要 .cmd 桥接');
    return;
  }
  const dir = mkTmp('zonghen-surface-cmd-');
  try {
    writeProbe(dir);
    const shim = path.join(dir, 'probe.cmd');
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "%~dp0probe.mjs" %*\r\n`, 'utf8');
    const config = {
      workspace: dir,
      static: {
        enabled: true,
        timeoutMs: 20000,
        commands: [{ name: 'shim', command: shim, args: ['{{file}}'] }],
      },
    };
    for (const [index, payload] of PAYLOADS.entries()) {
      const out = path.join(dir, `cmd-${index}.json`);
      fs.rmSync(out, { force: true });
      const res = await withProbeEnv(out, () => runStatic(config, { file: payload }));
      assert.equal(fs.existsSync(out), true, `第 ${index} 项：.cmd 应被桥接为 node 启动而不是拒绝`);
      assert.equal(res.status, 'complete', `第 ${index} 项：桥接执行应正常完成`);
      const seen = readProbe(out);
      assert.equal(seen.argv[0], payload, `第 ${index} 项：桥接后参数必须原样`);
      assert.equal(path.resolve(seen.cwd), path.resolve(dir));
    }
    assert.equal(markerCount(), 0, '不得创建标记文件');
  } finally {
    rmTmp(dir);
  }
});

test('runStatic：无法安全桥接的 .cmd 被明确拒绝，且不执行任何内容', async (t) => {
  if (!IS_WIN) {
    t.skip('仅 Windows 有 .cmd 启动器');
    return;
  }
  const dir = mkTmp('zonghen-surface-unsafe-');
  try {
    const out = path.join(dir, 'should-not-exist.json');
    const shim = path.join(dir, 'no-forward.cmd');
    // 不转发参数：无法确认参数会原样交给 CLI，必须拒绝而不是退回 cmd.exe
    fs.writeFileSync(shim, '@echo off\r\necho started > "%ZONGHEN_PROBE_OUT%"\r\n', 'utf8');
    const config = {
      workspace: dir,
      static: {
        enabled: true,
        timeoutMs: 5000,
        commands: [{ name: 'unsafe', command: shim, args: ['$(touch /tmp/x)'] }],
      },
    };
    const res = await withProbeEnv(out, () => runStatic(config, { file: 'src/a.js' }));
    assert.equal(fs.existsSync(out), false, '拒绝执行时不得运行该启动脚本');
    assert.equal(markerCount(), 0, '不得创建标记文件');
    assert.equal(res.status, 'failed', '无法安全启动时应判为未完成而不是完成');
    const text = `${(res.notes || []).join('\n')}\n${res.error?.message || ''}`;
    assert.match(text, /unsafe_launcher/, `应给出明确拒绝原因，实际：${text}`);
  } finally {
    rmTmp(dir);
  }
});

test('verifyIn：配置的验证命令参数同样原样传入，不经 shell', async () => {
  const dir = mkTmp('zonghen-surface-verify-');
  try {
    const probe = writeProbe(dir);
    for (const [index, payload] of PAYLOADS.entries()) {
      const out = path.join(dir, `verify-${index}.json`);
      fs.rmSync(out, { force: true });
      const config = {
        workspace: dir,
        worktree: { enabled: false },
        verify: {
          timeoutMs: 20000,
          commands: [{ name: 'probe', command: process.execPath, args: [probe, payload] }],
        },
      };
      const res = await withProbeEnv(out, () => verifyIn(config, null));
      assert.equal(res.ok, true, `第 ${index} 项验证命令应成功：${res.results?.[0]?.output || ''}`);
      const seen = readProbe(out);
      assert.equal(seen.argv[0], payload, `第 ${index} 项验证参数必须原样`);
      assert.equal(path.resolve(seen.cwd), path.resolve(dir));
    }
    assert.equal(markerCount(), 0, '不得创建标记文件');
  } finally {
    rmTmp(dir);
  }
});

test('checkLint：.bin 里的 eslint 启动器不经过 shell，危险文件名原样传入', async (t) => {
  if (!IS_WIN) {
    t.skip('仅 Windows 的 .bin/eslint.cmd 需要桥接');
    return;
  }
  const dir = mkTmp('zonghen-surface-lint-');
  try {
    const out = path.join(dir, 'lint-probe.json');
    const binDir = path.join(dir, 'node_modules', '.bin');
    const cliDir = path.join(dir, 'node_modules', 'eslint', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });
    // 故意不提供 eslint/bin/eslint.js，强制 resolveEslint 走 .bin/eslint.cmd 桥接分支
    writeProbe(cliDir, 'eslint-cli.js');
    fs.writeFileSync(
      path.join(binDir, 'eslint.cmd'),
      `@echo off\r\n"${process.execPath}" "%~dp0..\\eslint\\bin\\eslint-cli.js" %*\r\n`,
      'utf8',
    );

    const payload = 'a & b $(touch /tmp/x).js';
    const res = await withProbeEnv(out, () => checkLint(dir, payload));
    assert.notEqual(res.status, 'fail', `不应失败：${JSON.stringify(res)}`);
    const seen = readProbe(out);
    assert.deepEqual(seen.argv, [payload, '-f', 'json'], '文件路径与固定参数必须原样且顺序不变');
    assert.equal(markerCount(), 0, '不得创建标记文件');
  } finally {
    rmTmp(dir);
  }
});
