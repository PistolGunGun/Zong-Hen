/* 职责：verify-* 脚本共用的小工具（断言、HTTP 请求、daemon 启停），避免每个脚本各写一份。 */
import { spawn } from 'node:child_process';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 断言器：不通过时回调 markFailed，让脚本自己维护 exitCode */
export function makeCheck(markFailed) {
  return (label, cond, extra = '') => {
    console.log(` ${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
    if (!cond) markFailed();
  };
}

/** 以 base 为前缀的 GET/POST 请求器，统一返回 { status, json, text } */
export function makeApi(base) {
  return async function api(pathname, init) {
    const res = await fetch(base + pathname, init);
    const text = await res.text();
    try {
      return { status: res.status, json: JSON.parse(text), text };
    } catch {
      return { status: res.status, text };
    }
  };
}

/** JSON 提交器，复用同一个 api */
export function makePost(api) {
  return (pathname, body, method = 'POST') =>
    api(pathname, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
}

/**
 * 起一个 daemon 子进程并等它打印就绪标记。
 * extraArgs 追加在 --workspace 之后（如 ['--port', '4399']），env 覆盖默认清空的 LLM 变量。
 */
export async function startDaemon({
  entry,
  workspace,
  port,
  extraArgs = [],
  env = {},
  readyText = 'daemon 已启动',
} = {}) {
  const args = [entry, '--workspace', workspace];
  if (port) args.push('--port', String(port));
  args.push(...extraArgs);
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ZONGHEN_API_KEY: '',
      ZONGHEN_MODEL: '',
      ZONGHEN_BASE_URL: '',
      // 验证脚本跑在临时工作区 + 本机端口，默认关闭鉴权，避免各脚本重复拼 token；
      // 需要验证鉴权行为时由脚本显式传 ZONGHEN_REQUIRE_AUTH='1' 覆盖（见 verify-v04 第 7 节）。
      ZONGHEN_REQUIRE_AUTH: '0',
      ...env,
    },
  });
  let log = '';
  let ready = false;
  child.stdout.on('data', (d) => {
    log += d.toString();
    if (log.includes(readyText)) ready = true;
  });
  child.stderr.on('data', (d) => (log += d.toString()));
  for (let i = 0; i < 60 && !ready; i += 1) await sleep(150);
  if (!ready) throw new Error(`daemon 启动失败: ${log}`);
  return { child, log: () => log };
}

/** 结束 daemon 并留出端口释放时间 */

export async function stopDaemon(d) {
  if (!d) return;
  d.child.kill();
  await sleep(400);
}
