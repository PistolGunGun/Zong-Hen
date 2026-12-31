import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveLauncher } from './win-launch.js';

/**
 * 补丁自检：LLM 生成的编辑落盘后，用机器手段确认「代码没被改坏」。
 * 与复检（reviewChange）互补——复检看语义是否还成立，自检看语法、结构、冲突残留、静态检查。
 * 任一 fail 都会让 fixFinding 不把意见置为 fixed，避免坏补丁被静默当成已修复。
 */

/** 能用 node --check 校验的语言（TS/JSX 交给 eslint，本层跳过） */
const SCRIPT_EXT = new Set(['.js', '.mjs', '.cjs']);
const JSON_EXT = new Set(['.json']);

/** 单次子进程上限：node --check 与 eslint 都可能卡住，超时按 warn 处理而不是拖死请求 */
const SYNTAX_TIMEOUT = 20000;
const LINT_TIMEOUT = 60000;

/** git 冲突标记：只看 `<<<<<<<` 与 `>>>>>>>`，`=====` 单独出现可能只是文档标题下划线，不误判 */
const CONFLICT_RE = /^(?:<{7}|>{7})(?: |$)/m;

function pass(name, detail) {
  return { name, status: 'pass', detail };
}

function warn(name, detail) {
  return { name, status: 'warn', detail };
}

function fail(name, detail) {
  return { name, status: 'fail', detail };
}

function skip(name, detail) {
  return { name, status: 'skip', detail };
}

/** 空文件或只剩空白：补丁把内容删光的兜底闸门 */
export function checkNotEmpty(content) {
  const size = String(content ?? '').trim().length;
  if (!size) return fail('not-empty', '补丁应用后文件为空');
  return pass('not-empty', `${size} 字符`);
}

/** 冲突标记残留检查 */
export function checkConflictMarkers(content) {
  const m = CONFLICT_RE.exec(String(content ?? ''));
  if (m) {
    const line = String(content).slice(0, m.index).split('\n').length;
    return fail('conflict-markers', `第 ${line} 行残留冲突标记 ${m[1]}`);
  }
  return pass('conflict-markers', '无冲突标记');
}

/** 备份完整性：备份必须存在，且内容等于写盘前的内容 */
export function checkBackup(backupPath, before) {
  if (!backupPath) return skip('backup', '未提供备份路径');
  let saved = null;
  try {
    saved = fs.readFileSync(backupPath, 'utf8');
  } catch {
    return fail('backup', `备份不可读：${backupPath}`);
  }
  if (typeof before === 'string' && saved !== before) {
    return fail('backup', '备份内容与被改文件不一致');
  }
  return pass('backup', path.basename(backupPath));
}

/** 语法检查：node --check（脚本）/ JSON.parse（json），语言不支持时跳过 */
export function checkSyntax(relFile, content) {
  const ext = path.extname(String(relFile || '')).toLowerCase();
  if (JSON_EXT.has(ext)) {
    try {
      JSON.parse(String(content));
      return pass('syntax', 'JSON 解析通过');
    } catch (err) {
      return fail('syntax', `JSON 解析失败：${err?.message || err}`);
    }
  }
  if (!SCRIPT_EXT.has(ext)) return skip('syntax', `跳过 ${ext || '未知'} 文件的语法检查`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-selfcheck-'));
  const tmp = path.join(dir, `probe${ext}`);
  try {
    fs.writeFileSync(tmp, String(content), 'utf8');
    const res = spawnSync(process.execPath, ['--check', tmp], {
      encoding: 'utf8',
      timeout: SYNTAX_TIMEOUT,
      windowsHide: true,
    });
    if (res.error) return warn('syntax', `语法检查未完成：${res.error.message}`);
    if (res.status === 0) return pass('syntax', '语法通过');
    const first = String(res.stderr || res.stdout || '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('at '))
      .slice(0, 3)
      .join(' ');
    return fail('syntax', first.replace(new RegExp(tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), relFile) || '语法错误');
  } finally {
    // Windows 上子进程句柄释放有延迟，清理偶发 ENOTEMPTY；重试后仍失败则忽略，不因清理失败反过来判定语法检查失败
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* 临时目录交由系统回收，检查结论已在上方返回 */
    }
  }
}

/**
 * 找仓库本地 eslint：优先用 node 直接跑 eslint.js（Windows 下 .cmd 无法被 spawnSync 直调，会 EINVAL）。
 * R09：退路不再开 shell，而是交给 win-launch 把 .cmd 桥接成 [node, cli.js] 的结构化启动；
 * 桥接不成立就返回带 error 的配置，由 checkLint 降级为 warn（明确告知无法执行，而不是拼字符串硬跑）。
 * 全程不触发 npx 联网安装。
 */
export function resolveEslint(rootPath) {
  if (!rootPath) return null;
  const script = path.join(rootPath, 'node_modules', 'eslint', 'bin', 'eslint.js');
  if (fs.existsSync(script)) return { command: process.execPath, prefix: [script], shell: false };
  const names = process.platform === 'win32' ? ['eslint.cmd', 'eslint'] : ['eslint'];
  for (const name of names) {
    const bin = path.join(rootPath, 'node_modules', '.bin', name);
    if (!fs.existsSync(bin)) continue;
    const target = resolveLauncher(bin, []);
    if (!target.ok) return { command: null, prefix: [], shell: false, error: `${target.code}: ${target.error}` };
    return { command: target.executable, prefix: target.args, shell: false };
  }
  return null;
}

/** 静态检查：只统计 error，warning 降级为 warn，eslint 缺失或超时按 skip 处理 */
export function checkLint(rootPath, relFile, { timeout = LINT_TIMEOUT } = {}) {
  const bin = resolveEslint(rootPath);
  if (!bin) return skip('lint', '未找到本地 eslint');
  if (!bin.command) return warn('lint', `静态检查未执行（启动方式无法保证参数安全）：${bin.error || ''}`.trim());
  const res = spawnSync(bin.command, [...bin.prefix, relFile, '-f', 'json'], {
    shell: bin.shell,
    cwd: rootPath,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
  if (res.error) return warn('lint', `静态检查未完成：${res.error.message}`);
  const raw = String(res.stdout || '').trim();
  if (!raw) return warn('lint', `eslint 无输出（退出码 ${res.status}）`);
  let report = null;
  try {
    report = JSON.parse(raw);
  } catch {
    return warn('lint', 'eslint 输出无法解析');
  }
  const errors = report.reduce((sum, item) => sum + (item.errorCount || 0), 0);
  const warnings = report.reduce((sum, item) => sum + (item.warningCount || 0), 0);
  if (errors) return fail('lint', `${errors} 处静态检查错误`);
  if (warnings) return warn('lint', `${warnings} 处警告`);
  return pass('lint', '0 error / 0 warning');
}

/**
 * 汇总自检：返回 { ok, checks, failed, warned }。
 * ok 为 false 表示存在 fail 级问题，调用方不应把该意见视为已修复。
 */
export function runSelfCheck(input = {}) {
  const { rootPath = '', relFile = '', content = '', backupPath = '', before = '', lint = true } = input;
  const checks = [checkNotEmpty(content), checkConflictMarkers(content), checkSyntax(relFile, content)];
  if (backupPath) checks.push(checkBackup(backupPath, before));
  if (lint) checks.push(checkLint(rootPath, relFile));
  return summarize(checks);
}

/** 统一汇总结构，便于 CLI 与 API 共用 */
export function summarize(checks) {
  const list = Array.isArray(checks) ? checks : [];
  const failed = list.filter((c) => c.status === 'fail');
  const warned = list.filter((c) => c.status === 'warn');
  return { ok: failed.length === 0, checks: list, failed, warned };
}

/** 环境自检单项：探测函数自行返回 {status, detail}，异常统一降级为 fail */
async function probe(name, fn) {
  try {
    const out = await fn();
    return { name, status: out?.status || 'pass', detail: out?.detail || '' };
  } catch (err) {
    return fail(name, String(err?.message || err));
  }
}

/**
 * 环境自检：确认「审查 → 修复 → 自检」这条链路本身是通的。
 * request(method, path) 由调用方注入（CLI 用 HTTP，测试用桩），避免这里耦合连接细节。
 */
export async function runEnvSelfCheck(input = {}) {
  const { workspace = '', request = null } = input;
  const checks = [];
  const ws = workspace || process.cwd();

  checks.push(
    await probe('node', () => {
      const major = Number(String(process.versions.node).split('.')[0]);
      return major >= 18
        ? { status: 'pass', detail: `v${process.versions.node}` }
        : { status: 'fail', detail: `v${process.versions.node} 低于 engines 要求的 18` };
    }),
  );

  checks.push(
    await probe('workspace', () => {
      if (!fs.existsSync(ws)) return { status: 'fail', detail: `不存在：${ws}` };
      if (!fs.existsSync(path.join(ws, '.git'))) return { status: 'warn', detail: `${ws} 不是 git 仓库` };
      return { status: 'pass', detail: ws };
    }),
  );

  checks.push(
    await probe('hook', () => {
      const file = path.join(ws, '.git', 'hooks', 'pre-commit');
      if (!fs.existsSync(file)) return { status: 'warn', detail: '未安装 pre-commit 钩子' };
      const text = fs.readFileSync(file, 'utf8');
      if (/ZONGHEN_SKIP_GATE/.test(text) && /gate\.cjs/.test(text)) {
        return { status: 'pass', detail: 'pre-commit 指向 gate.cjs' };
      }
      return { status: 'warn', detail: 'pre-commit 未指向门禁脚本' };
    }),
  );

  checks.push(
    await probe('datadir', () => {
      const dir = path.join(ws, '.zonghen');
      if (!fs.existsSync(dir)) return { status: 'warn', detail: '数据目录尚未生成（daemon 首次运行会创建）' };
      const probeFile = path.join(dir, '.selfcheck-probe');
      try {
        fs.writeFileSync(probeFile, 'ok');
        fs.rmSync(probeFile, { force: true });
      } catch {
        return { status: 'fail', detail: `${dir} 不可写` };
      }
      const backupDir = path.join(dir, 'backup');
      return {
        status: 'pass',
        detail: fs.existsSync(backupDir) ? '数据目录可写，已有备份目录' : '数据目录可写',
      };
    }),
  );

  if (typeof request !== 'function') {
    checks.push(skip('daemon', '未提供连接信息'));
    return summarize(checks);
  }

  checks.push(
    await probe('daemon', async () => {
      const data = await request('GET', '/api/findings?status=open');
      const count = (data?.findings || []).length;
      return { status: 'pass', detail: `可达，待修复意见 ${count} 条` };
    }),
  );

  checks.push(
    await probe('providers', async () => {
      const data = await request('GET', '/api/providers');
      const list = data?.providers || data?.list || [];
      const enabled = list.filter((item) => item && item.enabled !== false).length;
      if (!list.length) return { status: 'warn', detail: '未配置 LLM 提供者，修复只能人工进行' };
      return {
        status: enabled ? 'pass' : 'warn',
        detail: `${enabled}/${list.length} 个提供者启用`,
      };
    }),
  );

  checks.push(
    await probe('rules', async () => {
      const data = await request('GET', '/api/rules');
      const target = data?.repoPath || data?.path || '';
      if (!target) return { status: 'warn', detail: '接口未返回规则文件路径' };
      if (!fs.existsSync(target)) return { status: 'warn', detail: `规则文件尚未生成：${target}` };
      const text = fs.readFileSync(target, 'utf8');
      const hasBlock = /无未处理的审查意见/.test(text) || /^\s*[-*]\s/m.test(text);
      return {
        status: hasBlock ? 'pass' : 'warn',
        detail: hasBlock ? '规则文件可解析' : '规则文件缺少意见区块',
      };
    }),
  );

  return summarize(checks);
}

/** 一行摘要：给 CLI 与日志用 */
export function describeSelfCheck(result) {
  if (!result) return '未执行';
  if (result.ok) {
    const warned = result.warned?.length ? `，${result.warned.map((c) => `${c.name}:${c.detail}`).join('；')}` : '';
    return `通过${warned}`;
  }
  return `未通过：${(result.failed || []).map((c) => `${c.name}(${c.detail})`).join('；')}`;
}
