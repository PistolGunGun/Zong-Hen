/* 职责：工作台右侧 Trae / Assistant 双助手通道、门禁与事件流。 */
import { esc } from '../dom.js';
import { relTime } from '../format.js';
import { state } from '../state.js';

export function renderAgentPane() {
  const d = state.data || {};
  const gate = d.gate || {};
  // dashboard.providers 是 { default, providers[] } 结构
  const providers = Array.isArray(d.providers?.providers) ? d.providers.providers : [];
  const trae = providers.find((p) => p.id === 'trae') || {
    id: 'trae',
    available: true,
    detail: 'Trae 侧通过扩展保存钩子投递变更',
  };
  const assistant = {
    id: 'assistant',
    available: true,
    detail: !d.llmEnabled
      ? '规则 + 静态检查（LLM 未配置）'
      : d.llmHealth && d.llmHealth.ok === false
        ? `LLM 已配置但调用失败：${d.llmHealth.error || '未知原因'}`
        : 'LLM 深度审查已接入',
  };
  const events = (state.timeline || []).slice(0, 12);
  const blockingCount = Array.isArray(gate.blocking) ? gate.blocking.length : 0;
  const gateOk = gate.pass !== false && blockingCount === 0;

  const agentCard = (title, ok, detail, tone) => `<div class="wb-agent ${tone}">
      <div class="wb-agent-head">
        <span class="wb-agent-name">${esc(title)}</span>
        <span class="wb-agent-state ${ok ? 'ok' : 'bad'}">${ok ? '在线' : '离线'}</span>
      </div>
      <div class="wb-agent-detail">${esc(detail)}</div>
    </div>`;

  return `<div class="wb-agents-head">双助手通道</div>
    <div class="wb-agents-body">
      ${agentCard('Trae', trae.available !== false, trae.detail || '保存即投递变更', 'trae')}
      ${agentCard('Assistant', assistant.available, assistant.detail, 'assistant')}
      <div class="wb-gate ${gateOk ? 'ok' : 'bad'}">
        <span>提交门禁</span>
        <strong>${gateOk ? '通过' : `阻塞 ${blockingCount} 条`}</strong>
      </div>
      <div class="wb-agents-head sm">协作事件流</div>
      <div class="wb-flow">
        ${
          events.length
            ? events
                .map(
                  (ev) => `<div class="wb-flow-item">
            <span class="wb-flow-dot ${esc(ev.kind || '')}" aria-hidden="true"></span>
            <div class="wb-flow-body">
              <div class="wb-flow-title">${esc(ev.title || '')}</div>
              <div class="wb-flow-sub">${esc(ev.detail || '')} · ${esc(relTime(ev.ts))}</div>
            </div>
          </div>`,
                )
                .join('')
            : `<div class="wb-empty sm">暂无协作事件。</div>`
        }
      </div>
      <div class="wb-actions">
        <button type="button" class="btn sm" data-act="goto" data-view="dispatch">给 Trae 派单</button>
        <button type="button" class="btn sm ghost" data-act="goto" data-view="review">全部审查意见</button>
      </div>
    </div>`;
}
