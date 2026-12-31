/**
 * 桌面包自检：以真实 Electron 进程启动 ZongHen 桌面应用，
 * 验证窗口、内嵌服务、桌面桥接、工作区入口、API 鉴权与界面截图。
 *
 * 用法：node scripts/verify-desktop.js [--out <目录>] [--workspace <目录>]
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
const desktopDir = path.join(projectRoot, 'packages', 'desktop');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const outDir = path.resolve(arg('out', path.join(os.tmpdir(), 'zonghen-desktop-selftest')));
const workspace = path.resolve(arg('workspace', projectRoot));

const ELECTRON_CANDIDATES = [
  path.join(projectRoot, 'node_modules', 'electron', 'dist', 'electron.exe'),
  'C:\\Users\\Administrator\\Desktop\\TraeToolkit\\node_modules\\electron\\dist\\electron.exe',
];

const electronExe = ELECTRON_CANDIDATES.find((p) => fs.existsSync(p));
if (!electronExe) {
  console.error('未找到 Electron 运行时，请先安装 electron 依赖');
  process.exit(2);
}

fs.mkdirSync(outDir, { recursive: true });
const reportFile = path.join(outDir, 'desktop-selftest.json');
const shotFile = path.join(outDir, 'desktop-window.png');
const userDataDir = path.join(outDir, 'userdata');

const args = [
  desktopDir,
  '--selftest',
  '--workspace',
  workspace,
  '--selftest-out',
  reportFile,
  '--screenshot',
  shotFile,
  '--user-data',
  userDataDir,
];

console.log(`[verify-desktop] electron=${electronExe}`);
console.log(`[verify-desktop] workspace=${workspace}`);

const child = spawn(electronExe, args, {
  cwd: projectRoot,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, ELECTRON_ENABLE_LOGGING: '' },
});

let stdout = '';
let stderr = '';
child.stdout.setEncoding('utf8');
child.stderr.setEncoding('utf8');
child.stdout.on('data', (d) => {
  stdout += d;
});
child.stderr.on('data', (d) => {
  stderr += d;
});

const timeout = setTimeout(() => {
  console.error('[verify-desktop] 超时，强制结束');
  child.kill();
}, 90000);

child.on('exit', (code) => {
  clearTimeout(timeout);

  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  } catch {
    console.error('[verify-desktop] 未生成自检报告');
    if (stdout.trim()) console.error('--- stdout ---\n' + stdout.trim());
    if (stderr.trim()) console.error('--- stderr ---\n' + stderr.trim().slice(0, 4000));
    process.exit(1);
    return;
  }

  const checks = Array.isArray(report.checks) ? report.checks : [];
  let pass = 0;
  for (const c of checks) {
    const head = `${c.pass ? 'PASS' : 'FAIL'}  ${c.name}`;
    console.log(c.pass ? head : `${head}  → ${JSON.stringify(c.detail)}`);
    if (c.pass) pass += 1;
  }

  console.log('');
  console.log(`[verify-desktop] ${pass}/${checks.length} 项通过，退出码 ${code === null ? 'null' : code}`);
  if (report.error) console.log('[verify-desktop] 错误：' + report.error.split('\n')[0]);
  if (fs.existsSync(shotFile)) console.log(`[verify-desktop] 截图：${shotFile}`);
  console.log(`[verify-desktop] 报告：${reportFile}`);

  process.exit(report.ok ? 0 : 1);
});
