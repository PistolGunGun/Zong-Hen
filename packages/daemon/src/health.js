/**
 * 引擎健康探针（进程级）。
 *
 * 背景：llmApi 的 ready 只看「开关 + apiKey + model 是否填了」，填了但 key 已失效时，
 * ready 仍是 true，界面上看不出审查层其实一条结论都产不出来。这里记录最近一次
 * 真实调用的结果，让 /api/engines 与协同台能如实显示「智能审查当前不可用」。
 */
const llmHealth = {
  // 最近一次真实调用结果：true 成功、false 失败、null 尚未调用
  ok: null,
  error: '',
  at: null,
  // 连续失败次数，成功即清零
  failures: 0,
};

function stamp() {
  return new Date().toISOString();
}

export function noteLlmSuccess(at = stamp()) {
  llmHealth.ok = true;
  llmHealth.error = '';
  llmHealth.at = at;
  llmHealth.failures = 0;
}

export function noteLlmFailure(message, at = stamp()) {
  llmHealth.ok = false;
  llmHealth.error = String(message || '未知错误').slice(0, 200);
  llmHealth.at = at;
  llmHealth.failures += 1;
}

export function noteLlmSkip(message, at = stamp()) {
  llmHealth.ok = false;
  llmHealth.error = String(message || '已跳过').slice(0, 200);
  llmHealth.at = at;
}

export function getLlmHealth() {
  return { ...llmHealth };
}

/** 测试用：清空探针状态 */
export function resetLlmHealth() {
  llmHealth.ok = null;
  llmHealth.error = '';
  llmHealth.at = null;
  llmHealth.failures = 0;
}

/**
 * 启动探活：只发一次 GET /models，验证 baseUrl + apiKey 是否真的能用。
 * 目的是让「填了配置但 key 已失效」在打开协同台的第一眼就暴露，而不是等第一次审查。
 * 任何异常都只落到健康探针里，绝不抛出——探活失败不能影响 daemon 启动。
 */
export async function probeLlmHealth(config = {}) {
  const enabled = Boolean(config.llm?.enabled);
  const apiKey = String(config.llm?.apiKey || '');
  const baseUrl = String(config.llm?.baseUrl || '').replace(/\/+$/, '');
  const model = String(config.llm?.model || '');
  if (!enabled || !apiKey || !baseUrl || !model) return { skipped: true, health: getLlmHealth() };

  const timeoutMs = Math.min(Number(config.llm?.timeoutMs) || 8000, 10000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (res.ok) noteLlmSuccess();
    else noteLlmFailure(`HTTP ${res.status}`);
  } catch (err) {
    noteLlmFailure(err?.name === 'AbortError' ? '探活超时' : String(err?.message || err));
  } finally {
    clearTimeout(timer);
  }
  return { skipped: false, health: getLlmHealth() };
}
