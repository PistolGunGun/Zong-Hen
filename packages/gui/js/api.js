/* 职责：daemon 接口调用与 token/超时处理。 */

const qs = new URLSearchParams(location.search);
if (qs.get('token')) localStorage.setItem('mo_token', qs.get('token'));
// daemon 每次启动都会重新生成 token，这里必须是可变绑定：重连/401 后能就地换成新值
export let TOKEN = qs.get('token') || localStorage.getItem('mo_token') || '';
const API_TIMEOUT_MS = 15000;

/**
 * 同步 daemon 最新 token（桌面端经 IPC 取 daemon 状态）。
 * 页面若一直沿用加载那一刻的 token，daemon 重启后 SSE 重连与轮询会持续 401。
 */
export async function refreshToken() {
  const bridge = window.assistantDesktop;
  if (!bridge || typeof bridge.getDaemonState !== 'function') return TOKEN;
  try {
    const st = await bridge.getDaemonState();
    const next = st && st.token ? String(st.token) : '';
    if (next && next !== TOKEN) {
      TOKEN = next;
      localStorage.setItem('mo_token', TOKEN);
    }
  } catch {
    /* 取不到就沿用旧值，下一次失败再试 */
  }
  return TOKEN;
}

export async function api(path, options) {
  try {
    return await send(path, options);
  } catch (err) {
    // 鉴权失败多为 daemon 已重启换 token：同步新 token 后重试一次
    if (err && err.status === 401 && !(options && options.retried)) {
      await refreshToken();
      return send(path, Object.assign({}, options, { retried: true }));
    }
    throw err;
  }
}

async function send(path, options) {
  const opt = Object.assign({ method: 'GET' }, options || {});
  opt.headers = Object.assign({ 'content-type': 'application/json' }, opt.headers || {});
  if (TOKEN) opt.headers['x-zonghen-token'] = TOKEN;
  if (opt.body && typeof opt.body !== 'string') opt.body = JSON.stringify(opt.body);
  // 请求超时：daemon 无响应时尽快失败，避免页面长时间停在同步中
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  opt.signal = controller.signal;
  let res;
  try {
    res = await fetch(path, opt);
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`请求超时（${API_TIMEOUT_MS / 1000}s）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { ok: false, error: `HTTP ${res.status}` };
  }
  if (!res.ok || data.ok === false) {
    const err = new Error((data && data.error) || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}
