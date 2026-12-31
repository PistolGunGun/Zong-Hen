#!/usr/bin/env node
import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ensureDataDir, ensureAuthToken } from '../src/config.js';
import { acquireDaemonLock } from '../src/daemon-lock.js';
import { Store } from '../src/store.js';
import { createReviewer } from '../src/reviewer.js';
import { createServer } from '../src/server.js';
import { probeLlmHealth } from '../src/health.js';
import { writeRulesFile } from '../src/rules.js';
import { createLogger, errorInfo } from '../src/logger.js';
import { scanDispatchRecovery, summarizeRecovery } from '../src/recovery.js';
import { endpointFilePath } from '../../core/paths.js';
import { DEFAULT_PORT } from '../../core/protocol.js';

function parseArgs(argv) {
  const out = { workspace: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--workspace' || a === '-w') out.workspace = argv[++i];
    else if (a === '--port' || a === '-p') out.port = Number(argv[++i]);
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`zonghen daemon
用法: node daemon.js --workspace <项目绝对路径> [--port 43117]

环境变量:
  ZONGHEN_BASE_URL   OpenAI 兼容端点，例如 https://api.deepseek.com/v1
  ZONGHEN_API_KEY    端点密钥
  ZONGHEN_MODEL      模型名
  ZONGHEN_TOKEN      可选，本机鉴权令牌
`);
  process.exit(0);
}

const workspace = path.resolve(args.workspace);
if (!fs.existsSync(workspace)) {
  console.error(`工作区不存在: ${workspace}`);
  process.exit(1);
}

const config = loadConfig(workspace);
if (args.port) config.port = args.port;
ensureDataDir(config);

/*
 * 单实例约束（R08）：任务所有权的互斥建立在「同一 dataDir 只有一个 daemon 进程」之上。
 * 这里用 O_EXCL 锁文件把前提变成硬约束——第二个实例直接拒绝启动，
 * 而不是以「两个进程各持一份内存队列写同一批 JSON」的形态悄悄破坏所有权语义。
 */
const daemonLock = acquireDaemonLock({
  dataDir: config.dataDir,
  workspace: config.workspace,
  port: config.port,
});
if (!daemonLock.ok) {
  console.error(`[fatal] ${daemonLock.message}`);
  console.error('       如需接管，请先停止正在运行的 daemon（或删除该锁文件）。');
  process.exit(1);
}
function releaseDaemonLock() {
  try {
    daemonLock.release();
  } catch {
    /* 退出路径上不再抛错 */
  }
}
// 默认 API 鉴权：没有显式令牌时生成并落盘，daemon 始终带令牌对外服务
const authToken = ensureAuthToken(config);
if (!process.env.ZONGHEN_TOKEN && authToken) {
  process.env.ZONGHEN_TOKEN = authToken;
}

// 崩溃日志统一落到 <workspace>/.zonghen/logs/：按日期分文件、单文件 5MB 轮转、保留 7 天
const logger = createLogger({ dataDir: config.dataDir, processType: 'daemon' });

const store = new Store(config.dataDir);
let broadcastRef = null;
const reviewer = createReviewer({
  config,
  store,
  onEvent: (e) => broadcastRef?.(e),
});

const { server, broadcast } = createServer({ config, store, reviewer, logger });
broadcastRef = broadcast;

/* ------------------------------------------------------------------ */
/* 进程级异常兜底                                                      */
/* ------------------------------------------------------------------ */

// uncaughtException：写日志后走可控退出，避免带着不确定状态继续对外服务
// unhandledRejection：写日志后继续服务，单个异步任务失败不应拖垮整个 daemon
let fatalExitStarted = false;

function shutdownAfterFatal() {
  if (fatalExitStarted) return;
  fatalExitStarted = true;
  releaseDaemonLock();
  try {
    server.close(() => process.exit(1));
  } catch {
    process.exit(1);
  }
  const timer = setTimeout(() => process.exit(1), 1500);
  if (typeof timer.unref === 'function') timer.unref();
}

process.on('uncaughtException', (err, origin) => {
  const file = logger.error('uncaughtException', err, { origin: origin || 'uncaughtException', pid: process.pid });
  console.error(`[fatal] uncaughtException: ${errorInfo(err).message}`);
  if (file) console.error(`[fatal] 崩溃日志: ${file}`);
  shutdownAfterFatal();
});

process.on('unhandledRejection', (reason) => {
  const file = logger.error('unhandledRejection', reason, { pid: process.pid });
  console.warn(`[warn] unhandledRejection（已记录日志，进程继续服务）: ${errorInfo(reason).message}`);
  if (file) console.warn(`[warn] 崩溃日志: ${file}`);
});

function writeEndpointFile() {
  if (!config.token) return null;
  // 端点文件代表「本机默认 daemon」，是 MCP 与门禁 runner 的兜底来源。
  // 只有监听默认端口的实例才有资格写：调试/隔离实例（--port 其他值）若也写，
  // 会把 MCP、pre-commit 门禁全部引到临时实例上，正式实例反被顶掉（表现为 unauthorized / 工作区错乱）。
  if (Number(config.port) !== DEFAULT_PORT) return null;
  const file = endpointFilePath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          baseUrl: `http://${config.host}:${config.port}`,
          token: config.token,
          workspace: config.workspace,
          pid: process.pid,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );
    return file;
  } catch (err) {
    console.warn(`[endpoint] 写入失败: ${err?.message || err}`);
    return null;
  }
}

function removeEndpointFile() {
  const file = endpointFilePath();
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cur.pid === process.pid) fs.unlinkSync(file);
  } catch {
    /* 不存在、已被新实例覆盖或内容损坏：都不需要处理 */
  }
}

// 启动时先把历史未处理意见回灌一次规则文件，保证新开的 Trae 会话能看到
try {
  const p = writeRulesFile(config, store);
  console.log(`[rules] 已同步审查规则: ${p}`);
} catch (err) {
  console.warn(`[rules] 写入失败: ${err?.message || err}`);
}

// 端口被占用等监听失败场景：落日志后明确退出，避免以未捕获异常的形态崩掉
server.once('error', (err) => {
  logger.error('server.listen', err, { port: config.port, host: config.host });
  console.error(`[fatal] daemon 监听失败: ${err?.message || err}`);
  releaseDaemonLock();
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const base = `http://${config.host}:${config.port}`;
  console.log('zonghen daemon 已启动');
  console.log(`  工作区: ${config.workspace}`);
  console.log(`  地址:   ${base}`);
  console.log(`  数据:   ${config.dataDir}`);
  console.log(
    `  深度审查(LLM D 通道): ${config.llm.enabled && config.llm.apiKey && config.llm.model ? `开启 (${config.llm.model})` : '未配置，仅内置规则 + 静态检查'}`,
  );
  console.log(`  注入式审查(Assistant B 通道): ${config.assistant?.enabled ? '开启（POST /api/findings）' : '关闭'}`);
  const ep = writeEndpointFile();
  if (ep) console.log(`  端点文件: ${ep}（供 Trae 侧 MCP 免鉴权直连）`);
  else if (Number(config.port) !== DEFAULT_PORT) {
    console.log(`  端点文件: 未写入（端口 ${config.port} 非默认 ${DEFAULT_PORT}，不覆盖本机默认 daemon）`);
  }
  // 崩溃恢复：重启后把上次没跑完的派单与失效的租约摊开，不自动重派（避免两个 agent 改同一份代码）
  try {
    const recovery = scanDispatchRecovery(config);
    const line = summarizeRecovery(recovery);
    if (line) {
      console.log(`  ${line}`);
      if (recovery.needsAttention.length) {
        logger.warn('dispatch-recovery', new Error(line), { at: recovery.at, counts: recovery.counts });
      }
    }
  } catch (err) {
    logger.error('dispatch-recovery', err);
  }
  // 启动即探活一次：让"填了 key 但已失效"立刻反映到 /health 与顶栏，而不是等第一次审查才暴露
  probeLlmHealth(config)
    .then((r) => {
      if (r?.skipped) return;
      const h = r.health || {};
      if (h.ok === false) console.log(`  [warn] LLM 探活失败: ${h.error || '未知原因'}（顶栏会显示「LLM 调用失败」）`);
      else if (h.ok === true) console.log('  LLM 探活: 通过');
    })
    .catch(() => {});
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('\n正在关闭 daemon...');
    removeEndpointFile();
    releaseDaemonLock();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500);
  });
}
