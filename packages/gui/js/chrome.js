/* 职责：顶栏、侧栏等固定外壳的数据水合（只改文本与 class）。 */
import { $ } from './dom.js';
import { state } from './state.js';
import { setPill } from './ui.js';

export function hydrateChrome() {
  const d = state.data || {};
  // 版本号以 daemon 返回的 dashboard.version 为准，避免顶栏写死旧版本
  const ver = $('#appVer');
  if (ver && d.version) ver.textContent = `v${d.version}`;

  const pillDaemon = $('#pillDaemon');
  setPill(pillDaemon, 'ok', 'daemon 在线');

  // LLM 三态：只看 llmEnabled 会把"配了但调不通"显示成绿灯，必须叠加真实健康态
  const llm = $('#pillLlm');
  const llmHealth = d.llmHealth || {};
  const llmConfigured = Boolean(d.llmEnabled);
  const llmBroken = llmConfigured && llmHealth.ok === false;
  llm.className = `pill ${llmBroken ? 'bad' : llmConfigured ? 'ok' : ''}`;
  llm.textContent = !llmConfigured
    ? 'LLM 未配置'
    : llmBroken
      ? 'LLM 调用失败'
      : llmHealth.ok === true
        ? 'LLM 调用正常'
        : 'LLM 已接入';
  llm.title = llmBroken
    ? `最近一次调用失败${llmHealth.failures ? `（连续 ${llmHealth.failures} 次）` : ''}：${llmHealth.error || llmHealth.note || '未知原因'}`
    : llmConfigured
      ? `模型 ${(state.engines && state.engines.llmApi && state.engines.llmApi.model) || '已配置'}`
      : '在「设置」里填写 LLM 的 baseUrl / model / apiKey';

  const gate = d.gate || {};
  const pillGate = $('#pillGate');
  // reviewer.gate() 的字段是 pass / blocking[]，不是 ok / blockers
  const blockingPill = Array.isArray(gate.blocking) ? gate.blocking.length : 0;
  const blocked = gate.pass === false || blockingPill > 0;
  // 钩子没装好时，"门禁通过"只是假象：runner 丢失或没传仓库名都会静默放行
  const hooks = d.hooks || {};
  const hookKnown = typeof hooks.installed === 'boolean';
  const hookMissing = hookKnown && hooks.installed !== true;
  const hookBroken = hookKnown && hooks.installed === true && hooks.healthy === false;
  pillGate.className = `pill ${blocked || hookMissing || hookBroken ? 'bad' : 'ok'}`;
  pillGate.textContent = blocked
    ? `门禁阻塞 ${blockingPill}`
    : hookMissing
      ? '门禁未挂载'
      : hookBroken
        ? '门禁失效'
        : '门禁通过';
  pillGate.title = (hooks.problems || []).join('；') || (hookMissing ? '提交钩子未安装，提交不会被拦截' : '');

  const open = (d.openFindings || []).length;
  const badge = $('#badgeOpen');
  badge.textContent = String(open);
  badge.classList.toggle('hidden', open === 0);

  const ws = $('#sideWorkspace');
  ws.textContent = d.workspace || '—';
  ws.title = d.workspace || '';
}
