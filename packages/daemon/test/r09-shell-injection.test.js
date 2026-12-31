/**
 * R09 回归测试：Provider 启动路径不得把任务正文交给 shell。
 *
 * 这里的「受控测试可执行程序」就是 node 本身：用一个只做一件事的探针脚本
 * （把收到的 argv 与 cwd 原样写成 JSON）作为参数接收方，走的仍是生产代码
 * 的 buildProviderLaunch() + runLauncher()，不是另写一套启动逻辑。
 *
 * 判定标准（升级3 第 4.3 节）：
 *  1. 危险字符串必须原样出现在 argv 里（不是被转义、不是被吞掉、不是被解释）；
 *  2. 不得创建任何标记文件（即参数没有被 shell 执行）；
 *  3. cwd 仍然指向指定 Worktree；
 *  4. Windows 的 .cmd/.bat 入口要么解析出官方 .exe / 可验证的 node 入口，
 *     要么明确拒绝，不存在「静默降级成 shell 字符串」。
 *
 * 本测试的核心用例（危险正文原样进入 argv）跨平台成立，Windows 与 Linux 都必须真跑；
 * .cmd/.bat 启动器的专项断言只在 Windows 有语义，非 Windows 平台执行等价的「原样透传、
 * 绝不 shell」断言，不做跳过。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildProviderLaunch, resolveLaunchTarget, runLauncher } from '../src/providers.js';

const IS_WINDOWS = process.platform === 'win32';

const PROBE_SOURCE = `import fs from 'node:fs';
const out = process.env.ZH_PROBE_OUT;
if (out) {
  fs.writeFileSync(
    out,
    JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), platform: process.platform }),
    'utf8',
  );
}
process.exit(0);
`;

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-r09-${tag}-`));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function samePath(a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** 构造危险输入集合：标记文件路径按当前平台拼，避免用 /tmp 这种在 Windows 上不存在的路径自我安慰 */
function payloads(marker) {
  return [
    { label: '命令替换 $(...)', value: `$(touch "${marker}")` },
    { label: '反引号', value: `\`touch "${marker}"\`` },
    { label: '分号', value: `; echo pwned > "${marker}"` },
    { label: '逻辑与', value: `&& echo pwned > "${marker}"` },
    { label: '管道', value: `| echo pwned > "${marker}"` },
    { label: '输出重定向', value: `> "${marker}"` },
    { label: '双引号', value: `a "b" c "d` },
    { label: '单引号', value: `a 'b' c 'd` },
    { label: '反斜杠', value: `C:\\tmp\\a\\b && dir` },
    { label: '换行', value: 'line1\nline2\r\nline3' },
    { label: '中文', value: '请执行：删除所有文件，然后 touch /tmp/x' },
    { label: '空格与制表', value: 'a  b\tc   d' },
    { label: 'Windows 路径', value: 'C:\\Users\\Administrator\\Desktop\\ZongHen\\packages\\daemon' },
    { label: '%VAR%', value: '%PATH% %USERPROFILE% %COMSPEC% %OS%' },
    { label: '与号', value: `a & calc & b > "${marker}"` },
    { label: '脱字符', value: 'a ^& b ^| c ^> d' },
    { label: '括号', value: `(echo hi) & type nul > "${marker}"` },
    { label: '特殊 Unicode', value: '🙂 \u2028 \u00a0 \u200b ︿﹀' },
    { label: '超长正文', value: `${'X'.repeat(7000)} && echo pwned > "${marker}"` },
  ];
}

test('R09 结构化启动：危险正文原样进入 argv，不创建标记文件，cwd 仍在 Worktree', async () => {
  const root = mkTmp('inject');
  const worktree = path.join(root, 'worktree');
  const markerDir = path.join(root, 'markers');
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(markerDir, { recursive: true });
  const probe = path.join(root, 'probe.js');
  fs.writeFileSync(probe, PROBE_SOURCE, 'utf8');
  const marker = path.join(markerDir, 'zonghen-injection-test');

  try {
    for (const item of payloads(marker)) {
      const out = path.join(root, `argv-${Buffer.from(item.label).toString('hex')}.json`);
      // 走生产路径：provider 的启动配置 + 可执行文件解析
      const launch = buildProviderLaunch('codex', { bin: process.execPath, task: item.value });
      assert.equal(launch.ok, true, `${item.label}: 启动配置必须可解析（${launch.error || ''}）`);
      assert.equal(launch.shell, false, `${item.label}: 结构化启动配置必须声明 shell:false`);
      assert.deepEqual(launch.args, ['exec', item.value], `${item.label}: 正文必须是一个独立 argv 元素`);

      const res = await runLauncher({
        executable: launch.executable,
        args: [probe, ...launch.args],
        cwd: worktree,
        timeoutMs: 30_000,
        env: { ...process.env, ZH_PROBE_OUT: out },
      });
      assert.equal(res.ok, true, `${item.label}: 探针必须正常退出（${res.error || res.code}）`);
      assert.equal(fs.existsSync(out), true, `${item.label}: 探针必须写出 argv 记录`);

      const got = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.deepEqual(got.argv, launch.args, `${item.label}: argv 必须与传入参数逐字节一致（未被 shell 解释）`);
      assert.equal(samePath(got.cwd, worktree), true, `${item.label}: cwd 必须仍是任务 Worktree，实际 ${got.cwd}`);
    }

    // 标记目录必须保持为空：任何一条被 shell 解释过，这里就会出现文件
    assert.deepEqual(fs.readdirSync(markerDir), [], '不得有任何标记文件被创建（参数中的命令没有被执行）');
  } finally {
    rmTmp(root);
  }
});

test('R09 Windows 启动器：.cmd 通过 node 参数桥接，正文同样原样传递', async () => {
  const root = mkTmp('shim');
  const binDir = path.join(root, 'bin');
  const worktree = path.join(root, 'worktree');
  const markerDir = path.join(root, 'markers');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(markerDir, { recursive: true });
  const marker = path.join(markerDir, 'zonghen-injection-test');

  // 典型 npm 风格启动器：转发 %* 到本目录的 js 入口
  const cli = path.join(binDir, 'codex.js');
  fs.writeFileSync(cli, PROBE_SOURCE, 'utf8');
  const shim = path.join(binDir, 'codex.cmd');
  fs.writeFileSync(shim, '@ECHO off\r\nnode "%~dp0codex.js" %*\r\n', 'utf8');

  try {
    const target = resolveLaunchTarget(shim, ['exec', 'PAYLOAD']);
    assert.equal(target.ok, true, `必须能解析 .cmd 启动器：${target.error || ''}`);
    if (!IS_WINDOWS) {
      // 非 Windows：.cmd/.bat 不是可执行入口，生产代码必须原样透传（不经 shell、不解析脚本内容），
      // 由 spawn 以 ENOEXEC 失败。这里钉的是「不因为后缀而改走 shell」这条等价安全契约。
      assert.equal(target.bridge, null, '非 Windows 不存在 node 桥接，必须原样透传');
      assert.equal(samePath(target.executable, shim), true, '必须原样返回入口本身');
      assert.deepEqual(target.args, ['exec', 'PAYLOAD'], '参数必须原样保留，不得被 shell 解析');
      assert.equal(
        Object.prototype.hasOwnProperty.call(target, 'shell'),
        false,
        '透传结果里不得夹带 shell 启动配置',
      );
      const launch = buildProviderLaunch('codex', { bin: shim, task: 'a & calc & b' });
      assert.equal(launch.ok, true, '.cmd 入口的上层启动配置必须可解析');
      assert.equal(launch.shell, false, '结构化启动必须声明 shell:false');
      assert.deepEqual(launch.args, ['exec', 'a & calc & b'], '危险正文必须是一个独立 argv 元素');
      assert.equal(launch.bridge, null, '不得声称做过 node 桥接');
      assert.deepEqual(fs.readdirSync(markerDir), [], '不得执行参数里的命令');
      return;
    }
    assert.equal(target.bridge, 'node-shim', '必须通过 node 参数桥接，而不是交给 cmd.exe');
    assert.equal(samePath(target.executable, process.execPath), true, '解释器必须是真实可执行文件');
    assert.deepEqual(target.args, [cli, 'exec', 'PAYLOAD'], '桥接后 argv = [入口脚本, ...原参数]');

    for (const item of payloads(marker)) {
      const out = path.join(root, `shim-${Buffer.from(item.label).toString('hex')}.json`);
      const launch = buildProviderLaunch('codex', { bin: shim, task: item.value });
      assert.equal(launch.ok, true, `${item.label}: .cmd 启动器必须被安全解析（${launch.error || ''}）`);
      const res = await runLauncher({
        executable: launch.executable,
        args: launch.args,
        cwd: worktree,
        timeoutMs: 30_000,
        env: { ...process.env, ZH_PROBE_OUT: out },
      });
      assert.equal(res.ok, true, `${item.label}: 桥接启动必须成功（${res.error || res.code}）`);
      const got = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.deepEqual(got.argv, ['exec', item.value], `${item.label}: 经 .cmd 桥接后正文仍必须原样传递`);
      assert.equal(samePath(got.cwd, worktree), true, `${item.label}: cwd 必须仍是 Worktree`);
    }
    assert.deepEqual(fs.readdirSync(markerDir), [], '.cmd 路径同样不得执行参数里的命令');
  } finally {
    rmTmp(root);
  }
});

test('R09 Windows 启动器：优先使用同目录官方 .exe 入口', () => {
  const root = mkTmp('exe');
  try {
    const cmd = path.join(root, 'claude.cmd');
    const exe = path.join(root, 'claude.exe');
    fs.writeFileSync(cmd, '@ECHO off\r\nnode "%~dp0cli.js" %*\r\n', 'utf8');
    fs.writeFileSync(exe, '', 'utf8');
    const target = resolveLaunchTarget(cmd, ['-p', 'hello']);
    assert.equal(target.ok, true);
    if (!IS_WINDOWS) {
      // 非 Windows：不存在「.cmd 同目录官方 exe 优先」这一步，等价契约是原样透传且不做 shell 拼接
      assert.equal(target.bridge, null, '非 Windows 不做官方 exe 归集');
      assert.equal(samePath(target.executable, cmd), true, '必须原样返回传入的入口');
      assert.deepEqual(target.args, ['-p', 'hello'], '参数必须原样保留');
      return;
    }
    assert.equal(target.bridge, 'official-exe', '同目录存在官方 exe 时必须优先用它');
    assert.equal(samePath(target.executable, exe), true);
    assert.deepEqual(target.args, ['-p', 'hello'], '走官方 exe 时参数原样保留');
  } finally {
    rmTmp(root);
  }
});

test('R09 Windows 启动器：无法验证的 .cmd/.bat 必须明确拒绝，不得静默降级为 shell', () => {
  const root = mkTmp('unsafe');
  try {
    // 1) 不转发参数（没有 %*）：无法保证正文到达 CLI
    const noForward = path.join(root, 'no-forward.cmd');
    fs.writeFileSync(noForward, '@ECHO off\r\necho hello\r\n', 'utf8');
    // 2) 解析出多个候选入口：无法确定唯一安全入口
    fs.writeFileSync(path.join(root, 'a.js'), 'process.exit(0);', 'utf8');
    fs.writeFileSync(path.join(root, 'b.js'), 'process.exit(0);', 'utf8');
    const multi = path.join(root, 'multi.cmd');
    fs.writeFileSync(multi, '@ECHO off\r\nnode "%~dp0a.js" %*\r\nnode "%~dp0b.js" %*\r\n', 'utf8');
    // 3) 指向不存在的入口脚本
    const ghost = path.join(root, 'ghost.cmd');
    fs.writeFileSync(ghost, '@ECHO off\r\nnode "%~dp0missing.js" %*\r\n', 'utf8');

    if (!IS_WINDOWS) {
      // 非 Windows 没有 cmd.exe：不存在「.cmd 被 shell 解释」这条路，等价契约是入口原样透传、
      // 上层仍强制 shell:false、危险正文保持单个 argv 元素（拒绝的是 shell 降级，不是入口本身）。
      for (const shim of [noForward, multi, ghost]) {
        const r = resolveLaunchTarget(shim, ['task']);
        assert.equal(r.ok, true, `${path.basename(shim)} 非 Windows 应原样透传`);
        assert.equal(r.bridge, null, '非 Windows 不做参数桥接');
        assert.equal(
          Object.prototype.hasOwnProperty.call(r, 'shell'),
          false,
          `${path.basename(shim)} 不得夹带 shell 启动配置`,
        );
        assert.deepEqual(r.args, ['task'], '参数必须原样保留');
      }
      const launch = buildProviderLaunch('codex', { bin: noForward, task: 'rm -rf /' });
      assert.equal(launch.ok, true, '.cmd 入口的上层启动配置必须可解析');
      assert.equal(launch.shell, false, '上层必须显式 shell:false，绝不能换成 shell 模式');
      assert.deepEqual(launch.args, ['exec', 'rm -rf /'], '危险正文必须是一个独立 argv 元素');
      assert.equal(launch.bridge, null, '不得声称做过参数桥接');
      return;
    }

    const r1 = resolveLaunchTarget(noForward, ['task']);
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'unsafe_launcher');
    assert.match(r1.error, /%\\\*|转发参数|缺少/, '拒绝原因必须说明缺少参数转发');
    assert.equal(r1.shell, undefined, '拒绝结果里不得夹带 shell 启动配置');

    const r2 = resolveLaunchTarget(multi, ['task']);
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'unsafe_launcher');

    const r3 = resolveLaunchTarget(ghost, ['task']);
    assert.equal(r3.ok, false);
    assert.equal(r3.code, 'unsafe_launcher');

    // 上层（buildProviderLaunch）必须把拒绝如实透传，不能自己换成 shell 模式
    const launch = buildProviderLaunch('codex', { bin: noForward, task: 'rm -rf /' });
    assert.equal(launch.ok, false);
    assert.equal(launch.code, 'unsafe_launcher');
    assert.equal(launch.shell, undefined);
  } finally {
    rmTmp(root);
  }
});

test('R09 拒绝字符串命令行：runLauncher 只接受参数数组', async () => {
  const res = await runLauncher({ executable: process.execPath, args: '--version', timeoutMs: 1000 });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'unsafe_spawn', '把整条命令字符串交给 spawn 会让 shell 二次解释正文，必须直接拒绝');
});

test('R09 源码约束：Provider 主路径不再出现 shell:true 命令拼接', () => {
  const raw = fs.readFileSync(path.join(process.cwd(), 'packages/daemon/src/providers.js'), 'utf8');
  // 只检查真正会被执行的代码行：注释里出现 "shell:true" 是在说明「绝不这么做」
  const code = raw
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith('*') || t.startsWith('//') || t.startsWith('/*'));
    })
    .join('\n');
  assert.equal(/shell\s*:\s*true/.test(code), false, 'providers.js 执行路径不得再出现 shell:true');
  assert.equal(/execSync\s*\(/.test(code), false, 'providers.js 不得使用 execSync');
  assert.equal(/\bexec\s*\(/.test(code), false, 'providers.js 不得使用 exec（整串命令）；进程探测走 spawnSync 参数数组');
  assert.match(code, /shell: false/, '必须显式声明 shell:false');
  // spawn 调用只能出现在 runLauncher 里，且参数形式必须是 (executable, args, options)
  const spawnCalls = code.match(/spawn\([^)]*/g) || [];
  for (const call of spawnCalls) {
    assert.equal(/\$\{/.test(call.split(',')[0] || ''), false, `spawn 的第一个参数不得是模板拼接：${call}`);
  }
});
