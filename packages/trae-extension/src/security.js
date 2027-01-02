/**
 * R36：Token 目的地信任边界。
 *
 * 背景：扩展原先直接读 `vscode.workspace.getConfiguration('zonghen')`，工作区级
 * `.vscode/settings.json` 可以把 `zonghen.daemonUrl` 指向任意主机，而 `zonghen.token`
 * 会无条件附加到该地址的请求头里——打开一个恶意工作区就等于把本地 daemon 令牌外发。
 *
 * 这里把两件事分开：
 *   1. 配置来源：daemonUrl / token 只认用户级（globalValue）与默认值，工作区注入的值
 *      在运行时被忽略（不依赖 UI 是否隐藏该项，`scope` 只是第二道保险）。
 *   2. 发送目的地：所有携带令牌的请求必须先过目的地身份判定。回环地址默认可信；
 *      非回环地址必须是 https 且由用户显式信任过（信任记录存用户级 globalState，
 *      绑定 scheme + host + port，不写进工作区目录）。
 *
 * 本模块不做 I/O 以外的决策记录，也不记录任何令牌内容。
 */
const vscode = require('vscode');

const TRUST_KEY = 'zonghen.trustedDestinations';
const DEFAULT_DAEMON_URL = 'http://127.0.0.1:43117';
const DEFAULT_PORTS = { 'http:': 80, 'https:': 443 };
const MAX_TEXT = 300;

let trustStore = null;

/** 注入用户级持久化存储（activate 时传 context.globalState） */
function configureTrustStore(store) {
  const usable =
    store && typeof store.get === 'function' && typeof store.update === 'function';
  trustStore = usable ? store : null;
  return trustStore !== null;
}

function stripBrackets(host) {
  const h = String(host || '');
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

/** 回环判定：localhost / 127.0.0.0/8 / IPv6 ::1 */
function isLoopbackHost(hostname) {
  const host = stripBrackets(String(hostname || '').toLowerCase()).replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return host
      .split('.')
      .every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  return false;
}

/**
 * 目的地身份 = 协议 + 主机名 + 端口（路径与查询参数不参与身份）。
 * 主机名小写、去 IPv6 方括号、去尾部点；端口缺省按协议补默认值。
 */
function normalizeDestination(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl || ''));
  } catch {
    return { ok: false, reason: 'invalid_url', destination: null };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'url_has_credentials', destination: null };
  }
  const scheme = url.protocol;
  if (scheme !== 'http:' && scheme !== 'https:') {
    return { ok: false, reason: 'unsupported_scheme', destination: null };
  }
  const hostname = stripBrackets(url.hostname).toLowerCase().replace(/\.$/, '');
  if (!hostname) {
    return { ok: false, reason: 'missing_host', destination: null };
  }
  const explicitPort = url.port;
  const port = explicitPort ? Number(explicitPort) : DEFAULT_PORTS[scheme];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, reason: 'invalid_port', destination: null };
  }
  const destination = {
    scheme,
    hostname,
    port,
    // 身份串固定包含 scheme 与 port，避免「仅 host 相同」被当成同一目的地
    key: `${scheme}//${hostname}:${port}`,
  };
  return { ok: true, destination };
}

/** 可安全外显的目的地文本（不含路径、查询与凭据） */
function describeDestination(destination) {
  if (!destination) return '';
  const host = destination.hostname.includes(':')
    ? `[${destination.hostname}]`
    : destination.hostname;
  return `${destination.scheme}//${host}:${destination.port}`;
}

/** 抹掉 userinfo 与可能的令牌痕迹，并截断长度 */
function sanitizeText(value) {
  let text = String(value == null ? '' : value);
  text = text.replace(/\/\/[^/@\s]*:[^/@\s]*@/g, '//***@');
  text = text.replace(/\/\/[^/@\s]*@/g, '//***@');
  text = text.replace(/(x-zonghen-token|authorization)\s*[:=]\s*(?:bearer\s+)?\S+/gi, '$1: ***');
  text = text.replace(/bearer\s+\S+/gi, 'bearer ***');
  return text.slice(0, MAX_TEXT);
}

function sanitizeError(err) {
  const message = err && err.message ? err.message : String(err || 'unknown_error');
  return sanitizeText(message);
}

function readTrustedKeys() {
  if (!trustStore) return [];
  let stored;
  try {
    stored = trustStore.get(TRUST_KEY, []);
  } catch {
    return [];
  }
  return Array.isArray(stored) ? stored.filter((it) => typeof it === 'string') : [];
}

function isAuthorizedDestination(destination) {
  if (!destination) return false;
  if (isLoopbackHost(destination.hostname)) return true;
  return readTrustedKeys().includes(destination.key);
}

async function rememberDestination(destination) {
  if (!trustStore) return false;
  const keys = readTrustedKeys();
  if (keys.includes(destination.key)) return true;
  keys.push(destination.key);
  try {
    await trustStore.update(TRUST_KEY, keys);
    return true;
  } catch {
    return false;
  }
}

/** 清空信任记录（仅用于测试与用户重置） */
async function clearTrustedDestinations() {
  if (!trustStore) return false;
  try {
    await trustStore.update(TRUST_KEY, []);
    return true;
  } catch {
    return false;
  }
}

/**
 * 目的地信任判定（纯判定，不问用户）：
 *   - 回环 → 可信（本地 daemon 默认场景）
 *   - 非回环且非 https → 直接拒绝（明文外发令牌不进入授权流程）
 *   - 非回环 https 且已在用户级信任列表 → 可信
 *   - 其余 → 需要用户授权
 */
function evaluateDestination(rawUrl) {
  const parsed = normalizeDestination(rawUrl);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason, destination: null };
  }
  const destination = parsed.destination;
  if (isLoopbackHost(destination.hostname)) {
    return { ok: true, trusted: true, source: 'loopback', destination };
  }
  if (destination.scheme !== 'https:') {
    return {
      ok: false,
      reason: 'insecure_remote_destination',
      trusted: false,
      destination,
    };
  }
  if (isAuthorizedDestination(destination)) {
    return { ok: true, trusted: true, source: 'user_authorized', destination };
  }
  return {
    ok: false,
    reason: 'destination_not_authorized',
    trusted: false,
    needsAuthorization: true,
    destination,
  };
}

async function askUserTrust(destination) {
  const label = describeDestination(destination);
  try {
    const answer = await vscode.window.showInformationMessage(
      `纵横扩展即将连接未经授权的服务地址 ${label}。只有你明确信任该地址，才会把鉴权令牌发送过去。`,
      { modal: true },
      '信任该地址',
      '取消',
    );
    return answer === '信任该地址';
  } catch {
    // 无法询问（宿主异常或测试环境）一律按未授权处理
    return false;
  }
}

/**
 * 发送前统一守卫：先判定，需要授权时再询问用户。
 * 只有用户明确点「信任该地址」才写入用户级信任记录；取消/未回答/询问失败都不授权。
 */
async function ensureDestinationTrusted(rawUrl) {
  const base = evaluateDestination(rawUrl);
  if (base.ok) return base;
  if (!base.needsAuthorization) return base;
  const approved = await askUserTrust(base.destination);
  if (!approved) {
    return {
      ok: false,
      reason: 'destination_not_authorized',
      trusted: false,
      destination: base.destination,
    };
  }
  const saved = await rememberDestination(base.destination);
  if (!saved) {
    return {
      ok: false,
      reason: 'trust_store_unavailable',
      trusted: false,
      destination: base.destination,
    };
  }
  return {
    ok: true,
    trusted: true,
    source: 'user_authorized',
    destination: base.destination,
  };
}

/**
 * 读取一项安全相关配置，工作区级注入一律不采用。
 * 返回 { value, workspaceInjected }，workspaceInjected 供上层提示使用。
 */
function readTrustedSetting(config, key, fallback) {
  const inspected =
    config && typeof config.inspect === 'function' ? config.inspect(key) : undefined;
  if (inspected && typeof inspected === 'object') {
    const workspaceInjected =
      inspected.workspaceValue !== undefined || inspected.workspaceFolderValue !== undefined;
    if (inspected.globalValue !== undefined && inspected.globalValue !== null) {
      return { value: inspected.globalValue, workspaceInjected };
    }
    if (inspected.defaultValue !== undefined && inspected.defaultValue !== null) {
      return { value: inspected.defaultValue, workspaceInjected };
    }
    return { value: fallback, workspaceInjected };
  }
  // 宿主不支持 inspect 时不能证明来源可信：除默认值外不采用
  return { value: fallback, workspaceInjected: false };
}

/** 连接相关配置（daemonUrl / token），工作区注入被忽略 */
function readConnectionSettings(config) {
  const c = config || vscode.workspace.getConfiguration('zonghen');
  const url = readTrustedSetting(c, 'daemonUrl', DEFAULT_DAEMON_URL);
  const token = readTrustedSetting(c, 'token', '');
  const rawUrl = String(url.value || DEFAULT_DAEMON_URL).trim();
  return {
    daemonUrl: (rawUrl || DEFAULT_DAEMON_URL).replace(/\/+$/, ''),
    token: String(token.value || ''),
    workspaceInjected: {
      daemonUrl: url.workspaceInjected,
      token: token.workspaceInjected,
    },
  };
}

module.exports = {
  DEFAULT_DAEMON_URL,
  TRUST_KEY,
  configureTrustStore,
  isLoopbackHost,
  normalizeDestination,
  describeDestination,
  sanitizeText,
  sanitizeError,
  evaluateDestination,
  ensureDestinationTrusted,
  readTrustedSetting,
  readConnectionSettings,
  isAuthorizedDestination,
  rememberDestination,
  clearTrustedDestinations,
};