#!/usr/bin/env node
// 一键修复命令行：列出审查意见并逐条生成补丁。
// 用法：
//   npm run fix                    列出待修复意见（含每条的一键命令）
//   npm run fix -- 3f2a9c1         预览补丁（不落盘）
//   npm run fix -- 3f2a9c1 apply   应用补丁并复检（--apply 亦可，但部分 npm 版本会吞掉双横线参数）
//   npm run fix -- all apply       批量修复全部待修复意见
// 连接参数可用 --base-url / --token，或环境变量 ZONGHEN_BASE_URL / ZONGHEN_TOKEN。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeSelfCheck, runEnvSelfCheck } from '../src/selfcheck.js';

const DEFAULT_PORT = 43117;

function readDaemonConf() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const file = path.join(appData, 'zonghen', 'daemon.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

function resolveConn(flags) {
  const conf = readDaemonConf();
  const baseUrl =
    flagValue(flags, '--base-url') ||
    process.env.ZONGHEN_BASE_URL ||
    conf.baseUrl ||
    `http://127.0.0.1:${conf.port || DEFAULT_PORT}`;
  const token = flagValue(flags, '--token') || process.env.ZONGHEN_TOKEN || conf.token || '';
  return { baseUrl: String(baseUrl).replace(/\/$/, ''), token };
}

function flagValue(argv, name) {
  const idx = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (idx === -1) return '';
  const item = argv[idx];
  if (item.includes('=')) return item.slice(item.indexOf('=') + 1);
  return argv[idx + 1] && !argv[idx + 1].startsWith('--') ? argv[idx + 1] : '';
}

async function api(conn, method, apiPath, body) {
  let res;
  try {
    res = await fetch(`${conn.baseUrl}${apiPath}`, {
      method,
      headers: {
        'content-type': 'application/json',
        // daemon 只认 x-zonghen-token（server.js authorized()），用 Bearer 会一律 401
        ...(conn.token ? { 'x-zonghen-token': conn.token } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(`连不上审查守护进程 ${conn.baseUrl}：${err?.message || err}\n请先启动：npm run daemon`);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) {
    throw new Error(json?.error || `HTTP ${res.status}`);
  }
  return json;
}

function shortId(id) {
  return String(id || '').slice(0, 8);
}

function printFinding(item, index) {
  const loc = item.line ? `${item.file}:${item.line}` : item.file;
  const sid = shortId(item.id);
  process.stdout.write(`${index}. [${String(item.severity || 'minor').toUpperCase()}] ${loc}\n`);
  process.stdout.write(`   问题：${item.message}\n`);
  if (item.suggestion) process.stdout.write(`   建议：${item.suggestion}\n`);
  process.stdout.write(`   预览：npm run fix -- ${sid}\n`);
  process.stdout.write(`   修复：npm run fix -- ${sid} apply\n`);
}

function printPreview(result) {
  const loc = result.finding?.line ? `${result.finding.file}:${result.finding.line}` : result.finding?.file;
  process.stdout.write(`\n目标：${loc}\n`);
  for (const edit of result.edits || []) {
    process.stdout.write(`  行 ${edit.line ?? '?'}\n`);
    process.stdout.write(`  - ${String(edit.from).replace(/\n/g, '\n    ')}\n`);
    process.stdout.write(`  + ${String(edit.to).replace(/\n/g, '\n    ')}\n`);
  }
  if (result.note) process.stdout.write(`说明：${result.note}\n`);
}

async function main() {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  // 部分 npm 版本会把 `--apply` / `--all` 当成自身配置吞掉，故同时支持不带双横线的位置关键字
  const KEYWORD_APPLY = ['apply', '-a'];
  const KEYWORD_ALL = ['all'];
  const apply = flags.has('--apply') || argv.some((a) => KEYWORD_APPLY.includes(a));
  const asJson = flags.has('--json');
  const rest = argv.filter((a) => !a.startsWith('--') && !KEYWORD_APPLY.includes(a) && !KEYWORD_ALL.includes(a));
  const known = ['list', 'fix', 'selfcheck', 'help'];
  const command = known.includes(rest[0]) ? rest.shift() : rest.length || apply ? 'fix' : 'list';
  const conn = resolveConn(argv);

  if (command === 'help' || flags.has('--help')) {
    process.stdout.write(
      [
        '用法：',
        '  npm run fix                     列出待修复意见',
        '  npm run fix -- <id>             预览补丁（id 可用前缀）',
        '  npm run fix -- <id> apply       应用补丁并复检',
        '  npm run fix -- all apply        批量修复',
        '  npm run selfcheck               自检审查链路（daemon/规则/钩子/数据目录）',
        '  可选：--json 输出 JSON；--base-url/--token 覆盖连接参数',
        '',
      ].join('\n'),
    );
    return 0;
  }

  if (command === 'selfcheck') {
    const conf = readDaemonConf();
    const result = await runEnvSelfCheck({
      workspace: conf.workspace || process.cwd(),
      request: (method, apiPath) => api(conn, method, apiPath),
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok ? 0 : 1;
    }
    process.stdout.write(`自检结果（${conn.baseUrl}）\n`);
    for (const item of result.checks) {
      const tag = { pass: '通过', warn: '注意', fail: '失败', skip: '跳过' }[item.status] || item.status;
      process.stdout.write(`  [${tag}] ${item.name}：${item.detail}\n`);
    }
    process.stdout.write(result.ok ? '结论：链路可用\n' : '结论：存在阻断项，按上面失败项排查\n');
    return result.ok ? 0 : 1;
  }

  if (command === 'list') {
    const data = await api(conn, 'GET', '/api/findings?status=open');
    if (asJson) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return 0;
    }
    const items = data.findings || [];
    if (!items.length) {
      process.stdout.write('当前无未处理的审查意见。\n');
      return 0;
    }
    process.stdout.write(`共 ${items.length} 条待修复审查意见\n\n`);
    items.forEach((item, idx) => printFinding(item, idx + 1));
    return 0;
  }

  const all = flags.has('--all') || argv.some((a) => KEYWORD_ALL.includes(a));
  const targets = all ? null : rest;
  let ids = targets;
  if (!ids) {
    const data = await api(conn, 'GET', '/api/findings?status=open');
    ids = (data.findings || []).map((f) => f.id);
    if (!ids.length) {
      process.stdout.write('当前无未处理的审查意见。\n');
      return 0;
    }
  }
  if (!ids.length) {
    process.stdout.write('用法：npm run fix -- <id> [apply]，或 npm run fix 查看列表。\n');
    return 1;
  }

  let failed = 0;
  for (const id of ids) {
    try {
      const result = await api(conn, 'POST', `/api/findings/${encodeURIComponent(id)}/fix`, { apply });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
        continue;
      }
      printPreview(result);
      if (result.applied) {
        process.stdout.write(`已写入文件（备份：${result.backup}）\n`);
        if (result.selfCheck) process.stdout.write(`自检：${describeSelfCheck(result.selfCheck)}\n`);
        if (result.review) {
          const review = result.review;
          process.stdout.write(
            `复检：新增 ${review.created ?? 0} / 更新 ${review.updated ?? 0} / 自动关闭 ${review.resolved ?? 0}\n`,
          );
          process.stdout.write(result.closed ? '结论：该意见已关闭\n' : '结论：复检后该意见仍存在，需人工确认\n');
        } else {
          process.stdout.write('复检：已跳过（自检未通过，先按备份回退再重试）\n');
        }
      } else if (result.edits?.length) {
        if (result.selfCheck) process.stdout.write(`自检（预览）：${describeSelfCheck(result.selfCheck)}\n`);
        process.stdout.write('尚未写入，确认无误后加 apply 落地（npm run fix -- <id> apply）。\n');
      } else {
        process.stdout.write('模型判断无需改动。\n');
      }
    } catch (err) {
      failed += 1;
      process.stderr.write(`[失败] ${id}：${err?.message || err}\n`);
    }
  }
  return failed ? 1 : 0;
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((err) => {
    process.stderr.write(`${err?.message || err}\n`);
    process.exit(1);
  });
