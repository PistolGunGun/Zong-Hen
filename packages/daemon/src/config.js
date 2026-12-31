import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_PORT, DEFAULT_RULES_PATH } from '../../core/protocol.js';

function dataDirOf(workspace) {
  return path.join(workspace, '.zonghen');
}

/**
 * 布尔型环境变量解析：0/1、true/false、on/off、yes/no 都认。
 * 未设置或无法识别时返回 undefined，交给下层的默认值链。
 */
function envFlag(value) {
  if (value === undefined || value === null) return undefined;
  const v = String(value).trim().toLowerCase();
  if (!v) return undefined;
  if (['1', 'true', 'on', 'yes'].includes(v)) return true;
  if (['0', 'false', 'off', 'no'].includes(v)) return false;
  return undefined;
}

/**
 * 读取 JSON 配置文件：不存在、解析失败、BOM 前缀都当成空对象。
 * 兼容 Windows 编辑器/PowerShell 写出的 UTF-8 BOM，避免保存时把整份配置当成空文件而丢字段。
 */
function readJsonFile(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return {};
  } catch {
    return {};
  }
}

/**
 * 门禁阻塞级别归一化：允许 config.json 用 gate.blockOnSeverity 自定义，
 * 但只接受合法级别并去重；非法/空配置回落到默认的 blocker + major。
 */
const SEVERITIES = ['blocker', 'major', 'minor', 'nit'];
const DEFAULT_BLOCK_ON = ['blocker', 'major'];

function normalizeSeverities(value) {
  if (!Array.isArray(value) || !value.length) return DEFAULT_BLOCK_ON.slice();
  const out = [];
  for (const item of value) {
    const sev = String(item || '').trim().toLowerCase();
    if (SEVERITIES.includes(sev) && !out.includes(sev)) out.push(sev);
  }
  return out.length ? out : DEFAULT_BLOCK_ON.slice();
}

/**
 * 配置优先级：环境变量 > <workspace>/.zonghen/config.json > 默认值
 * 不写死任何模型厂商，baseUrl / model 全部可配置。
 */
export function loadConfig(workspace) {
  const dataDir = dataDirOf(workspace);
  const configFile = path.join(dataDir, 'config.json');
  const user = readJsonFile(configFile);

  const env = process.env;

  return {
    workspace,
    dataDir,
    configFile,
    host: '127.0.0.1',
    port: Number(env.ZONGHEN_PORT || user.port || DEFAULT_PORT),
    token: env.ZONGHEN_TOKEN || user.token || '',
    // 接口安全：默认本机 + 强制鉴权。token 为空时由 ensureAuthToken 自动生成并落盘，
    // 需要完全放开（老式本机调试）可在 config.json 写 security.requireAuth=false。
    security: {
      requireAuth: envFlag(env.ZONGHEN_REQUIRE_AUTH) ?? user.security?.requireAuth ?? true,
      // SSE 与页面首开无法附加自定义 header，允许 query 传 token（token 本身是随机串）
      allowQueryToken: envFlag(env.ZONGHEN_ALLOW_QUERY_TOKEN) ?? user.security?.allowQueryToken ?? true,
      // 允许非本机 Host/Origin（默认关闭，防 DNS rebinding 与局域网直连）
      allowRemote: envFlag(env.ZONGHEN_ALLOW_REMOTE) ?? user.security?.allowRemote ?? false,
    },
    heuristics: {
      enabled: user.heuristics?.enabled ?? true,
    },
    static: {
      enabled: user.static?.enabled ?? true,
      timeoutMs: user.static?.timeoutMs ?? 60000,
      // 没配 commands 时自动用仓库内已安装的 eslint/tsc 兜底，避免静态层长期空转
      autoDetect: user.static?.autoDetect ?? true,
      // 形如 { name, command, args: [...], parser: 'eslint-json' | 'tsc' | 'generic' }
      commands: Array.isArray(user.static?.commands) ? user.static.commands : [],
    },
    // B 通道：Assistant 注入式语义审查（由 Assistant 侧调用 POST /api/findings 提交结论，不需要 API Key）
    assistant: {
      enabled: envFlag(env.ZONGHEN_ASSISTANT_ENGINE) ?? user.assistant?.enabled ?? true,
    },
    // D 通道：云端 LLM API 深审（需要 apiKey + model），与 B 通道各自独立开关
    llm: {
      enabled: user.llm?.enabled ?? Boolean(env.ZONGHEN_API_KEY || user.llm?.apiKey),
      baseUrl: env.ZONGHEN_BASE_URL || user.llm?.baseUrl || 'https://api.openai.com/v1',
      apiKey: env.ZONGHEN_API_KEY || user.llm?.apiKey || '',
      model: env.ZONGHEN_MODEL || user.llm?.model || '',
      maxDiffChars: user.llm?.maxDiffChars ?? 24000,
      timeoutMs: user.llm?.timeoutMs ?? 90000,
      temperature: user.llm?.temperature ?? 0.1,
    },
    rules: {
      injectPath: user.rules?.injectPath || DEFAULT_RULES_PATH,
    },
    gate: {
      // 默认 blocker + major：只拦 blocker 时 major（明确缺陷）会被静默放行，
      // 门禁形同虚设。需要放宽可在 config.json 写 gate.blockOnSeverity。
      blockOnSeverity: normalizeSeverities(user.gate?.blockOnSeverity),
    },
    budget: {
      maxConcurrentLlm: user.budget?.maxConcurrentLlm ?? 2,
      maxLlmRequestsPerHour: user.budget?.maxLlmRequestsPerHour ?? 120,
      maxLlmTokensPerHour: user.budget?.maxLlmTokensPerHour ?? 200000,
      // 单次审查最多消耗多少 token：防止一个大文件把小时预算一次吃光
      maxTokensPerTask:
        Number(user.budget?.maxTokensPerTask) > 0 ? Number(user.budget.maxTokensPerTask) : 40000,
      // 排队上限：超出后新请求显式降级为「跳过并留痕」，不允许队列无限增长
      maxQueueLength: Number(user.budget?.maxQueueLength) > 0 ? Number(user.budget.maxQueueLength) : 50,
      // 单次模型调用超时：避免慢响应长时间占用并发槽位
      requestTimeoutMs:
        Number(user.budget?.requestTimeoutMs) > 0 ? Number(user.budget.requestTimeoutMs) : 120000,
      // 任务级并发上限（8.3）：同时在跑的审查任务数。与 maxConcurrentLlm 是两道不同的闸门，
      // 前者管「几个文件同时在审」，后者管「同时几次模型调用」，只限后者时静态检查仍会集体铺开。
      maxConcurrentTasks: Math.max(
        1,
        Number(env.ZONGHEN_MAX_CONCURRENT_TASKS || user.budget?.maxConcurrentTasks) || 4,
      ),
      // 任务等待上限：并发已满时排队等槽位，等不到就显式降级留痕，不静默放行也不无限挂起
      // 显式配 0 表示「不排队」，必须保留 0 而不是回落到默认值
      taskWaitTimeoutMs: (() => {
        const raw = env.ZONGHEN_TASK_WAIT_TIMEOUT_MS ?? user.budget?.taskWaitTimeoutMs;
        const num = Number(raw);
        return Number.isFinite(num) && num >= 0 && raw !== null && raw !== undefined && raw !== ''
          ? num
          : 30000;
      })(),
    },
    // 模型调用单价（可选）：只有配置了单价才输出真实金额，否则 cost 保持 null 不做猜测
    cost: {
      pricePerInputToken: Number(user.cost?.pricePerInputToken) > 0 ? Number(user.cost.pricePerInputToken) : null,
      pricePerOutputToken: Number(user.cost?.pricePerOutputToken) > 0 ? Number(user.cost.pricePerOutputToken) : null,
      currency: user.cost?.currency || 'USD',
    },
    loop: {
      // 复检时发现问题消失则自动标记已修复，避免人工点确认
      autoResolve: user.loop?.autoResolve ?? true,
    },
    // 审查调度（阶段六）：同文件高频保存的合并窗口 + 修复轮次上限
    review: {
      // 同一文件连续保存的静默窗口：窗口内又来新版本就重新计时，用户停下来才真正开审。
      // 配 0 表示只保留「排队中旧版本被新版本取代」的合并逻辑，不做时间窗等待。
      debounceMs:
        Number.isFinite(Number(user.review?.debounceMs)) && Number(user.review.debounceMs) >= 0
          ? Math.min(Number(user.review.debounceMs), 10000)
          : 2000,
      // 同一意见的最大自动修复轮次：超过后不再自动改代码，转人工处理（force 可强推一轮）
      maxRepairRounds:
        Number(user.review?.maxRepairRounds) > 0 ? Number(user.review.maxRepairRounds) : 3,
    },
    worktree: {
      enabled: user.worktree?.enabled ?? true,
      dir: user.worktree?.dir || '.zonghen/wt',
    },
    dispatch: {
      // 领取租约：超过该时长没有心跳就视为执行侧失联，任务可被回收重派
      leaseMs: Number(user.dispatch?.leaseMs) > 0 ? Number(user.dispatch.leaseMs) : 30 * 60 * 1000,
      // 是否强制「完成任务必须绑定验证记录」；默认关闭以兼容既有流程，开启后无验证不允许收口
      requireVerification: user.dispatch?.requireVerification ?? false,
    },
    // 协同区多仓库：workspace 可以是下辖多个 git 仓库的根目录（如 E:\）
    repos: {
      enabled: user.repos?.enabled ?? true,
      // 仓库列表缓存时长（毫秒），避免每次请求都跑 git
      cacheTtlMs: user.repos?.cacheTtlMs ?? 15000,
    },
    verify: {
      timeoutMs: user.verify?.timeoutMs ?? 300000,
      commands: Array.isArray(user.verify?.commands) ? user.verify.commands : [],
    },
    providers: {
      // 审查结论落地给谁执行：trae / claude-code / codex / manual
      default: user.providers?.default || 'trae',
    },
    context: {
      // 变更级上下文补全：把变更行 ±radius 的代码一起喂给 LLM 深审
      enabled: user.context?.enabled ?? true,
      radius: user.context?.radius ?? 8,
      maxChars: user.context?.maxChars ?? 6000,
    },
  };
}

/** 配置文件原文（不存在或解析失败都当空对象），用于保存时保留文件里的其他字段 */
export function readUserConfig(workspace) {
  return readJsonFile(path.join(dataDirOf(workspace), 'config.json'));
}

/** 深合并：对象逐层合并，数组与标量整体覆盖 */
function mergeDeep(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const cur = out[key];
    const bothPlain =
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      cur &&
      typeof cur === 'object' &&
      !Array.isArray(cur);
    out[key] = bothPlain ? mergeDeep(cur, value) : value;
  }
  return out;
}

/**
 * 把局部改动写回 <workspace>/.zonghen/config.json：
 * 先读原文再深合并，未传的字段（含未知字段）原样保留；
 * 写临时文件再改名，避免中途失败留下半截配置。
 */
export function saveUserConfig(workspace, patch) {
  const dataDir = dataDirOf(workspace);
  const file = path.join(dataDir, 'config.json');
  const merged = mergeDeep(readUserConfig(workspace), patch || {});
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return merged;
}

export function ensureDataDir(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  return config.dataDir;
}

/**
 * 保证 daemon 一定持有访问令牌（P0：默认 API 鉴权）。
 * 优先级：环境变量/配置里的 token > dataDir/token 文件里的历史令牌 > 新生成的随机令牌。
 * 令牌落盘后 daemon 重启不变，桌面端/hooks/MCP 从同一份来源取，避免每次启动都换。
 */
export function ensureAuthToken(config) {
  if (config.token) return config.token;
  const file = path.join(config.dataDir, 'token');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved) {
      config.token = saved;
      return saved;
    }
  } catch {
    // 首次启动：文件不存在，继续生成
  }
  const token = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  config.token = token;
  return token;
}
