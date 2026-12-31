import fs from 'node:fs';
import path from 'node:path';

/**
 * 提交门禁：把审查结论变成 git pre-commit 硬约束。
 *
 * 三个刻意的设计：
 * 1) fail-open —— daemon 没启动时放行。否则用户忘记起服务就永远提交不了，
 *    这会让人第一时间卸载本工具。
 * 2) 逃生门 —— ZONGHEN_SKIP_GATE=1 直接放行，并打印提示，避免死锁。
 *    pre-commit 与 gate.cjs 两处都判定，保证从任一入口调用时的提示与实现一致。
 * 3) 送审失败不静默 —— 默认打警告放行，设 ZONGHEN_STRICT_SEND=1 才升级为拦截。
 */

const GATE_MARKER = 'ZONGHEN';

/**
 * pre-commit 内容。runner 用绝对路径注入：
 * 多仓库模式下 hook 的 $ROOT 是仓库根（如 E:\repo），而 gate.js 落在协同区数据目录
 * （config.dataDir，如 E:\.zonghen\hooks），二者不是同一层，写死 $ROOT/.zonghen 会找不到脚本。
 */
function buildHookBody(runnerPath, { chained = false } = {}) {
  // sh 里反斜杠是转义符，Windows 路径统一换成正斜杠
  const runner = String(runnerPath).replace(/\\/g, '/');
  const tail = chained
    ? `  node "${runner}" "$REPO"
GATE_STATUS=$?
if [ "$GATE_STATUS" != "0" ]; then
  exit $GATE_STATUS
fi
if [ -f "$ROOT/.git/hooks/pre-commit.zonghen.bak" ]; then
  sh "$ROOT/.git/hooks/pre-commit.zonghen.bak"
  exit $?
fi
exit 0`
    : `  node "${runner}" "$REPO"
exit $?`;
  return `#!/bin/sh
# ${GATE_MARKER} pre-commit gate（自动生成；删除本文件即移除门禁）
if [ "$ZONGHEN_SKIP_GATE" = "1" ]; then
  echo "[zonghen] 已跳过审查门禁（ZONGHEN_SKIP_GATE=1）"
  exit 0
fi
ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -z "$ROOT" ]; then
  exit 0
fi
if command -v node >/dev/null 2>&1; then
  # 协同区多仓库：把所在仓库名传给门禁，按仓库归属判定
  REPO=$(basename "$ROOT")
${tail}
fi
exit 0
`;
}

const GATE_RUNNER = `#!/usr/bin/env node
// ${GATE_MARKER} pre-commit gate runner（自动生成，请勿手改）
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** 环境变量缺失时从 daemon 端点文件兜底取 baseUrl/token（与 MCP 侧同一份来源） */
function readEndpoint() {
  try {
    const dir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'zonghen', 'daemon.json'), 'utf8'));
    return { baseUrl: json.baseUrl || '', token: json.token || '' };
  } catch {
    return {};
  }
}

const endpoint = readEndpoint();
const base = (process.env.ZONGHEN_DAEMON || endpoint.baseUrl || 'http://127.0.0.1:43117').replace(/\\/$/, '');
const token = process.env.ZONGHEN_TOKEN || endpoint.token || '';
const repo = process.argv[2] || '';
const headers = token ? { 'x-zonghen-token': token } : {};
/**
 * 一次性 HTTP 请求（不用全局 fetch）：undici 的 keep-alive 连接会和进程退出竞争，
 * 在 Windows 上触发 libuv 断言崩溃，使门禁在「判定通过」时也返回非零退出码，
 * 表现为修好之后依旧提交不上。这里用 node:http + agent:false + Connection: close，
 * 请求结束即释放句柄，进程可自然退出。
 */
function requestJson(urlStr, options) {
  return new Promise(function (resolve) {
    const opts = options || {};
    let target;
    try {
      target = new URL(urlStr);
    } catch (err) {
      resolve({ ok: false, status: 0, json: {}, error: 'URL 非法：' + String((err && err.message) || err) });
      return;
    }
    const mod = target.protocol === 'https:' ? require('node:https') : require('node:http');
    const payload = opts.body ? Buffer.from(opts.body, 'utf8') : null;
    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method: opts.method || 'GET',
        headers: Object.assign(
          { connection: 'close' },
          opts.headers || {},
          payload ? { 'content-length': payload.length } : {},
        ),
        agent: false,
      },
      function (res) {
        const chunks = [];
        res.on('data', function (c) {
          chunks.push(c);
        });
        res.on('end', function () {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = {};
          try {
            json = JSON.parse(text);
          } catch {
            json = {};
          }
          const status = res.statusCode || 0;
          resolve({ ok: status >= 200 && status < 300, status: status, json: json });
        });
      },
    );
    req.setTimeout(opts.timeout || 5000, function () {
      req.destroy(new Error('timeout'));
    });
    req.on('error', function (err) {
      resolve({ ok: false, status: 0, json: {}, error: String((err && err.message) || err) });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function askGate(withRepo) {
  const url = base + '/api/gate' + (withRepo ? '?repo=' + encodeURIComponent(repo) : '');
  return requestJson(url, { headers: headers, timeout: 5000 });
}

/**
 * 未验证（服务异常 / 不可达）的统一出口。
 *
 * 旧实现打一行 warn 就 exit 0 放行，等于把「根本没审成」伪装成「审过了」：
 * 提交记录上看是过了门禁，实际一行代码都没被审查，越是环境出问题的时候越危险。
 *
 * 现在默认拦截，并把话说明白：这不是审查通过。确实要带着未验证的改动提交时，
 * 必须显式声明 ZONGHEN_ALLOW_UNVERIFIED=1，让「我知道这次没审」留下痕迹。
 */
function unverified(reason) {
  const allowed = String(process.env.ZONGHEN_ALLOW_UNVERIFIED || '') === '1';
  if (allowed) {
    console.warn('[zonghen] 未验证：' + reason + '，按 ZONGHEN_ALLOW_UNVERIFIED=1 放行本次提交');
    console.warn('  注意：本次提交的改动没有经过审查，不能算作审查通过');
    process.exitCode = 0;
    return;
  }
  console.error('[zonghen] 提交被拦截：审查未完成（' + reason + '）');
  console.error('  这不是审查通过，而是根本没审成；可先跑 npm run selfcheck 确认 daemon 是否正常，再重试');
  console.error('  确需带着未验证改动提交：ZONGHEN_ALLOW_UNVERIFIED=1 git commit ...');
  process.exitCode = 1;
}

/**
 * 把本次要提交的内容直接送审：编方一按提交，审方就拿到结论，不依赖任何一方额外动作。
 * 送审失败不阻断提交（只在无法判断时放行并提示），避免门禁变成拦路石。
 */
const REVIEW_SKIP_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.pdf', '.zip', '.7z', '.rar', '.mp4', '.mov', '.mp3', '.wav', '.woff', '.woff2', '.ttf', '.dll', '.exe', '.lock'];
function gitOut(args) {
  // quotepath=false：中文/空格文件名按原样输出；否则 git 会把路径转义成八进制序列，
  // 拿它去 git show / git diff 会直接失败，导致这些文件被静默跳过审查。
  return execFileSync('git', ['-c', 'core.quotepath=false'].concat(args), { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}
async function submitStaged() {
  if (process.env.ZONGHEN_SKIP_REVIEW === '1') return { skipped: 'ZONGHEN_SKIP_REVIEW=1' };
  let listed = '';
  try {
    listed = gitOut(['diff', '--cached', '--name-only', '--diff-filter=ACMRT']);
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
  const maxFiles = Math.max(1, Number(process.env.ZONGHEN_MAX_REVIEW_FILES || 50));
  const candidates = String(listed)
    .split(/\\r?\\n/)
    .map(function (s) { return s.trim(); })
    .filter(Boolean)
    .filter(function (f) {
      const low = f.toLowerCase();
      return !REVIEW_SKIP_EXT.some(function (ext) { return low.endsWith(ext); });
    });
  const files = candidates.slice(0, maxFiles);
  const notReviewed = candidates.length - files.length;
  if (!files.length) return { files: 0, results: [], notReviewed: 0 };
  const timeout = Number(process.env.ZONGHEN_GATE_REVIEW_TIMEOUT || 20000);
  const results = [];
  // 并发送审：每个文件都要跑一次静态检查，串行时大提交会卡住编方几十秒
  const concurrency = Math.max(1, Math.min(files.length, Number(process.env.ZONGHEN_REVIEW_CONCURRENCY || 4)));
  let cursor = 0;
  async function reviewOne(file) {
    try {
      const diff = gitOut(['diff', '--cached', '--', file]);
      const content = gitOut(['show', ':' + file]);
      const res = await requestJson(base + '/api/changes', {
        method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json' }, headers),
        body: JSON.stringify({ repo: repo || undefined, file: file, diff: diff, content: content, trigger: 'commit', agent: 'gate', reviewSource: 'index' }),
        timeout: timeout,
      });
      const json = res.json || {};
      const summary = json.summary || {};
      results.push({ file: file, ok: res.ok, status: res.status, blockers: summary.blockers || 0, created: summary.created, resolved: summary.resolved, error: json.error, stale: summary.stale === true, fileState: summary.fileState || null, fileStateReason: summary.fileStateReason || null });
    } catch (err) {
      // 单个文件送审超时/失败只记录，不影响其它文件
      results.push({ file: file, error: String((err && err.message) || err) });
    }
  }
  async function worker() {
    while (cursor < files.length) {
      const file = files[cursor];
      cursor += 1;
      await reviewOne(file);
    }
  }
  const workers = [];
  for (let i = 0; i < concurrency; i += 1) workers.push(worker());
  await Promise.all(workers);
  return { files: files.length, results: results, notReviewed: notReviewed };
}
(async () => {
  try {
    // 逃生门：与 pre-commit 里的判定保持一致，直接调用 runner 时同样生效，
    // 避免「提示说能跳过、实际只有 hook 层能跳过」的责任错位。
    if (process.env.ZONGHEN_SKIP_GATE === '1') {
      console.warn('[zonghen] 已跳过审查门禁（ZONGHEN_SKIP_GATE=1）');
      process.exitCode = 0;
      return;
    }
    const strictSend = process.env.ZONGHEN_STRICT_SEND === '1';
    // 先送审再判定：这样「一个编一个审」不需要编方或审方记得额外操作
    const submitted = await submitStaged();
    const failed = (submitted.results || []).filter(function (r) { return r.error; });
    // R30：审查对象是暂存区。结论与暂存内容对不上（审查期间暂存区被改写、暂存内容读不到），
    // 说明本次提交没有任何与内容对应的有效审查结论，必须拦下，不能只打警告放行。
    const staleReviewed = (submitted.results || []).filter(function (r) {
      if (r.error) return false;
      return r.stale === true || r.fileState === 'stale' || r.fileState === 'unverifiable';
    });
    const unreviewed = failed.length + (submitted.notReviewed || 0);
    if (submitted.skipped) {
      console.warn('[zonghen] 跳过送审（' + submitted.skipped + '），仅按已有结论判定门禁');
    } else if (submitted.error) {
      // 连待送审文件都收集不到：不能当作「已审查」静默放行
      console.warn('[zonghen] 警告：待送审文件收集失败（' + String(submitted.error).slice(0, 120) + '），本次提交未送审');
    } else if (submitted.files) {
      const newBlockers = (submitted.results || []).filter(function (r) { return (r.blockers || 0) > 0; });
      console.log('[zonghen] 已送审 ' + submitted.files + ' 个文件' +
        (submitted.notReviewed ? '（另有 ' + submitted.notReviewed + ' 个超过单次上限未送审）' : '') +
        (newBlockers.length ? '，命中阻塞 ' + newBlockers.length + ' 个' : '') +
        (failed.length ? '，' + failed.length + ' 个送审失败' : ''));
    }
    // 送审失败/未送审必须显式告警：这些文件的改动没有经过审查，
    // 静默放行会让人误以为「提交过门禁 = 审过了」。
    if (unreviewed > 0) {
      console.warn('[zonghen] 警告：本次提交有 ' + unreviewed + ' 个文件未完成审查');
      for (const r of failed.slice(0, 5)) {
        console.warn('  - 送审失败：' + r.file + '（' + String(r.error || '').slice(0, 100) + '）');
      }
      if ((submitted.notReviewed || 0) > 0) {
        console.warn('  - 超过单次上限未送审 ' + submitted.notReviewed + ' 个，可用 ZONGHEN_MAX_REVIEW_FILES 调整上限');
      }
      if (strictSend) {
        console.error('[zonghen] 提交被拦截：' + unreviewed + ' 个文件送审失败（ZONGHEN_STRICT_SEND=1 要求全量送审）');
        console.error('  排查 daemon 是否正常（npm run selfcheck）；确需放行：不设 ZONGHEN_STRICT_SEND 或设为 0');
        process.exitCode = 1;
        return;
      }
      console.warn('  严格模式可改为拦截：ZONGHEN_STRICT_SEND=1 git commit ...');
    }
    if (staleReviewed.length > 0) {
      const detail = staleReviewed.slice(0, 5).map(function (r) { return r.file; }).join('、');
      unverified(
        staleReviewed.length + ' 个文件的审查结论与暂存内容不一致（' + detail + '），' +
        '通常是暂存后又被改动，或暂存内容读不出来；请重新 git add 后重试'
      );
      return;
    }
    if (submitted.error && strictSend) {
      console.error('[zonghen] 提交被拦截：待送审文件收集失败（ZONGHEN_STRICT_SEND=1 要求全量送审）');
      process.exitCode = 1;
      return;
    }
    let got = await askGate(Boolean(repo));
    // 单仓库协同区（仓库名未登记）时回退到不带 repo 的门禁，保持老行为
    if (!got.ok && repo) got = await askGate(false);
    const json = got.json;
    // 服务异常不能当成「没有阻塞项」：没拿到 pass 就等于没审成
    if (typeof json.pass !== 'boolean') {
      unverified('审查服务返回异常，HTTP ' + got.status);
      return;
    }
    if (json.pass) {
      console.log('[zonghen] 审查门禁通过（未处理 ' + (json.totalOpen ?? 0) + ' 条，无阻塞项）');
      process.exitCode = 0;
      return;
    }
    console.error('[zonghen] 提交被拦截：存在阻塞级审查问题' +
      (Array.isArray(json.blockOnSeverity) && json.blockOnSeverity.length ? '（阻塞级别：' + json.blockOnSeverity.join(' / ') + '）' : ''));
    for (const f of json.blocking || []) {
      console.error('  - [' + f.severity + '] ' + f.file + (f.line ? ':' + f.line : '') + ' ' + f.message);
    }
    console.error('  修复后重试；确需跳过：ZONGHEN_SKIP_GATE=1 git commit ...');
    process.exitCode = 1;
  } catch (err) {
    unverified('审查服务不可达：' + String((err && err.message) || err));
  }
})();
`;

/** 挂门禁的目标根目录：协同区多仓库时传仓库根，单仓库模式仍是 workspace */
function rootOf(config, options = {}) {
  const raw = options.rootPath ? String(options.rootPath) : '';
  return raw ? path.resolve(raw) : path.resolve(config.workspace);
}

/**
 * 确保磁盘上的 gate.cjs 与当前源码模板一致。
 *
 * 桌面程序升级后，已安装到 <dataDir>/hooks 的 runner 不会自动更新，
 * 于是出现"源码已修、实际运行还是旧逻辑"（例如旧版用全局 fetch + process.exit，
 * 在 Windows 上触发 UV_HANDLE_CLOSING 断言，提交全部失败）。
 * 因此安装时与 daemon 启动时都必须做一次内容比对，不一致就以模板重写。
 *
 * @returns {{runner: string, updated: boolean, size: number, previousSize: number|null}}
 */
export function ensureGateRunner(config, options = {}) {
  const runnerDir = path.join(config.dataDir, 'hooks');
  fs.mkdirSync(runnerDir, { recursive: true });
  // 必须用 .cjs：仓库（或其上层目录）若有 package.json 的 "type":"module"，
  // 同名 .js 会被 Node 当成 ESM 执行，require 直接抛错，门禁等于失效。
  const runner = path.join(runnerDir, 'gate.cjs');
  const expected = GATE_RUNNER.replace(/\r\n/g, '\n');
  let updated = false;
  let previousSize = null;
  try {
    const current = fs.existsSync(runner) ? fs.readFileSync(runner, 'utf8') : null;
    if (current !== null) previousSize = Buffer.byteLength(current, 'utf8');
    // 行尾归一化后比较，避免 CRLF/LF 差异导致每次启动都误判为过期
    if (current === null || current.replace(/\r\n/g, '\n') !== expected) {
      fs.writeFileSync(runner, GATE_RUNNER, 'utf8');
      updated = true;
    }
  } catch (err) {
    throw new Error(`写入门禁 runner 失败：${err.message}`);
  }
  try {
    fs.chmodSync(runner, 0o755);
  } catch {
    /* Windows 无实际意义 */
  }
  // 清理历史版本（旧版写的是 gate.js，会被 type:module 仓库误判为 ESM）
  const legacyRunner = path.join(runnerDir, 'gate.js');
  try {
    if (fs.existsSync(legacyRunner)) fs.unlinkSync(legacyRunner);
  } catch {
    /* 删不掉不阻塞，新 hook 已指向 .cjs */
  }
  const result = {
    runner,
    updated,
    size: Buffer.byteLength(GATE_RUNNER, 'utf8'),
    previousSize,
  };
  if (updated && typeof options.onUpdate === 'function') {
    try {
      options.onUpdate(result);
    } catch {
      /* 回调异常不影响门禁 */
    }
  }
  return result;
}

export function installPreCommitHook(config, options = {}) {
  const root = rootOf(config, options);
  const gitDir = path.join(root, '.git');
  if (!fs.existsSync(gitDir)) {
    throw new Error(
      options.repo
        ? `仓库 ${options.repo} 不是 git 仓库（找不到 .git），无法安装提交门禁`
        : '工作区不是 git 仓库（找不到 .git），无法安装提交门禁',
    );
  }
  const hookDir = path.join(gitDir, 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  const hookFile = path.join(hookDir, 'pre-commit');

  let backedUp = null;
  let previousPreserved = false;
  if (fs.existsSync(hookFile)) {
    const current = fs.readFileSync(hookFile, 'utf8');
    if (!current.includes(GATE_MARKER)) {
      const backup = `${hookFile}.zonghen.bak`;
      if (!fs.existsSync(backup)) {
        fs.copyFileSync(hookFile, backup);
        backedUp = backup;
      }
      // 原 hook 内容包裹后串联执行，不静默丢弃用户已有逻辑
      previousPreserved = true;
    }
  }

  // runner 统一由 ensureGateRunner 落盘：内容与当前源码模板不一致时会自动重写
  const { runner } = ensureGateRunner(config);

  fs.writeFileSync(hookFile, buildHookBody(runner, { chained: previousPreserved }), 'utf8');
  try {
    fs.chmodSync(hookFile, 0o755);
  } catch {
    /* Windows 无实际意义 */
  }

  const result = { hookFile, runner, backedUp, chained: previousPreserved };
  if (options.repo) {
    result.repo = String(options.repo);
    result.rootPath = root;
  }
  return result;
}

/** 从 hook 正文里取出 runner 路径（兼容旧版 gate.js 与新 gate.cjs、单双引号混用） */
const RUNNER_RE = /node\s+["']?([^"'\r\n]*?gate\.c?js)["']?/;

export function hookStatus(config, options = {}) {
  const root = rootOf(config, options);
  const hookFile = path.join(root, '.git', 'hooks', 'pre-commit');
  try {
    const content = fs.readFileSync(hookFile, 'utf8');
    const installed = content.includes(GATE_MARKER);
    const status = { installed, hookFile, size: content.length, healthy: false, problems: [] };
    if (installed) {
      // 只看到标记不够：runner 丢了或没传仓库名时，门禁会静默放行，必须当成不健康
      const match = RUNNER_RE.exec(content);
      const runner = match ? match[1].replace(/\\\\/g, '\\').trim() : '';
      status.runner = runner || null;
      if (!runner) status.problems.push('hook 内找不到 gate runner 调用');
      else {
        // hook 里写的是 $ROOT/... 形式的相对路径，直接 existsSync 必然误报
        // 「runner 不存在」。先按当前仓库根展开变量，再判在不在。
        const resolved = runner.replace(/\$\{?ROOT\}?/gi, root).replace(/\$\{?REPO\}?/gi, '');
        status.resolvedRunner = resolved;
        if (!fs.existsSync(resolved)) status.problems.push(`runner 不存在：${resolved}`);
        // 旧版 runner 是 gate.js：仓库带 "type":"module" 时会被当 ESM 执行而崩溃，重装才能修好
        else if (/\.js$/i.test(resolved))
          status.problems.push('runner 为旧版 gate.js（type:module 仓库会执行失败），请重装门禁');
      }
      if (!/\$REPO/.test(content)) status.problems.push('未传 $REPO，多仓库门禁无法定位仓库');
      status.healthy = status.problems.length === 0;
    }
    if (options.repo) {
      status.repo = String(options.repo);
      status.rootPath = root;
    }
    return status;
  } catch {
    const status = { installed: false, hookFile: null, size: 0, healthy: false, problems: [] };
    if (options.repo) {
      status.repo = String(options.repo);
      status.rootPath = root;
    }
    return status;
  }
}

export function uninstallPreCommitHook(config, options = {}) {
  const root = rootOf(config, options);
  const hookFile = path.join(root, '.git', 'hooks', 'pre-commit');
  if (!fs.existsSync(hookFile)) return { removed: false, reason: 'pre-commit 不存在' };
  const content = fs.readFileSync(hookFile, 'utf8');
  if (!content.includes(GATE_MARKER)) return { removed: false, reason: '非本工具安装的 hook，不做处理' };
  const backup = `${hookFile}.zonghen.bak`;
  if (fs.existsSync(backup)) {
    fs.copyFileSync(backup, hookFile);
    fs.unlinkSync(backup);
    return { removed: true, restored: hookFile };
  }
  fs.unlinkSync(hookFile);
  return { removed: true, restored: null };
}
