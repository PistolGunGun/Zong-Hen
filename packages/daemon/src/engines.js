import { CATEGORY, SEVERITY } from '../../core/protocol.js';
import { getLlmHealth } from './health.js';

/** 允许出现在 finding 里的严重级别 / 类别（与 protocol.js 常量单一来源） */
export const SEVERITY_VALUES = new Set(Object.values(SEVERITY));
export const CATEGORY_VALUES = new Set(Object.values(CATEGORY));

/**
 * 审查引擎现状：enabled 表示开关打开，ready 表示此刻真的能产出结论。
 * - heuristics / static：打开即就绪（零外部依赖）
 * - assistant（B 通道）：打开即就绪，由 Assistant 侧主动提交结论
 * - llmApi（D 通道）：必须同时有开关 + apiKey + model 才就绪
 */
export function engineStatus(config = {}) {
  const heuristics = Boolean(config.heuristics?.enabled);
  const staticEnabled = Boolean(config.static?.enabled);

  const assistantEnabled = config.assistant?.enabled ?? true;

  const llmEnabled = Boolean(config.llm?.enabled);
  const apiKey = String(config.llm?.apiKey || '');
  const model = String(config.llm?.model || '');
  const baseUrl = String(config.llm?.baseUrl || '');
  const llmConfigured = llmEnabled && Boolean(apiKey) && Boolean(model);
  // 填了不等于能用：最近一次真实调用失败时必须判未就绪，否则面板会把失效 key 显示成绿灯
  const llmHealth = getLlmHealth();
  const llmReady = llmConfigured && llmHealth.ok !== false;

  let reason = '';
  if (!llmEnabled) reason = '未启用（llm.enabled=false）';
  else if (!apiKey) reason = '已启用但缺少 apiKey';
  else if (!model) reason = '已启用但缺少 model';
  else if (llmHealth.ok === false) {
    reason = `最近一次调用失败${llmHealth.failures > 1 ? `（连续 ${llmHealth.failures} 次）` : ''}：${llmHealth.error || '未知原因'}`;
  }

  return {
    heuristics,
    static: staticEnabled,
    assistant: { enabled: Boolean(assistantEnabled), ready: Boolean(assistantEnabled) },
    llmApi: {
      enabled: llmEnabled,
      ready: llmReady,
      model,
      baseUrl,
      reason,
      // 最近一次真实调用结果：ready=true 但 health.ok=false 表示「配了但调不通」
      health: getLlmHealth(),
    },
  };
}

/** apiKey 脱敏：只露末 4 位，用于设置页回显，明文永不离开本进程 */
function maskApiKey(key) {
  const value = String(key || '');
  if (!value) return '';
  const tail = value.length <= 4 ? value.slice(-1) : value.slice(-4);
  return `****${tail}`;
}

/** 对外的引擎配置快照：apiKey 只给掩码与是否已填，避免明文进 DOM */
export function publicEngineConfig(config = {}) {
  const apiKey = String(config.llm?.apiKey || '');
  return {
    assistant: { enabled: Boolean(config.assistant?.enabled ?? true) },
    llm: {
      enabled: Boolean(config.llm?.enabled),
      baseUrl: String(config.llm?.baseUrl || ''),
      model: String(config.llm?.model || ''),
      hasApiKey: Boolean(apiKey),
      apiKeyMasked: maskApiKey(apiKey),
    },
  };
}

/**
 * 保存后让运行中的进程立刻按新配置工作。
 * config 对象被路由与 reviewer 共享，就地改字段即可，不必重启 daemon。
 */
export function applyEnginePatch(config, patch = {}) {
  if (patch.assistant && typeof patch.assistant.enabled === 'boolean') {
    config.assistant = { ...(config.assistant || {}), enabled: patch.assistant.enabled };
  }
  if (patch.llm && typeof patch.llm === 'object') {
    config.llm = { ...(config.llm || {}), ...patch.llm };
  }
  return config;
}

/** 注入结论的严重级别校验：只接受 protocol.SEVERITY 里的值 */
export function isValidSeverity(value) {
  return SEVERITY_VALUES.has(
    String(value || '')
      .trim()
      .toLowerCase(),
  );
}

/** 注入结论的类别校验：只接受 protocol.CATEGORY 里的值 */
export function isValidCategory(value) {
  return CATEGORY_VALUES.has(
    String(value || '')
      .trim()
      .toLowerCase(),
  );
}
