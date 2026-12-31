/* 职责：审查引擎表单的状态编排（草稿 / 脏标记 / 服务端配置映射），不含 DOM 与网络请求。 */
import { state } from './state.js';

/** 用服务端配置重置草稿（首次加载、保存成功、手动重新读取时使用） */
/** 服务端配置快照 → 表单草稿（apiKey 永远从空开始：明文不回填，留空即保持不变） */
function formFromConfig(cfg) {
  const c = cfg || {};
  return {
    assistant: Boolean(c.assistant?.enabled),
    llm: Boolean(c.llm?.enabled),
    baseUrl: String(c.llm?.baseUrl || ''),
    model: String(c.llm?.model || ''),
    apiKey: '',
  };
}

export function resetEngineForm(cfg) {
  state.engineForm = formFromConfig(cfg);
  state.engineFormSaved = { ...state.engineForm };
  return state.engineForm;
}

/** 静默刷新：已有草稿时只更新服务端快照，避免定时刷新冲掉用户正在输入的开关与参数 */
export function syncEngineForm(cfg) {
  if (!state.engineForm) return resetEngineForm(cfg);
  return state.engineForm;
}

/** 改单个字段（输入框用），只写草稿，不触发保存 */
export function setEngineField(field, value) {
  if (!state.engineForm) return;
  state.engineForm[field] = value;
}

/** 改开关（assistant / llm），只写草稿，保存后由后端落盘 */
export function setEngineSwitch(name, on) {
  if (!state.engineForm) return;
  if (name !== 'assistant' && name !== 'llm') return;
  state.engineForm[name] = Boolean(on);
}

/** 是否有未保存改动：apiKey 只有填了新值才算改动 */
export function engineDirty() {
  const a = state.engineForm;
  const b = state.engineFormSaved;
  if (!a || !b) return false;
  return (
    a.assistant !== b.assistant ||
    a.llm !== b.llm ||
    a.baseUrl.trim() !== b.baseUrl.trim() ||
    a.model.trim() !== b.model.trim() ||
    Boolean(a.apiKey.trim())
  );
}
