/* 职责：设置与接入视图（运行环境、门禁、provider、令牌）。 */
import { esc } from '../dom.js';
import { state } from '../state.js';
import { TOKEN } from '../api.js';
import { pageHead } from './page-head.js';
import { engineDirty } from '../engine-form.js';

export function renderSettings() {
  const d = state.data;
  const providers = (d.providers && d.providers.providers) || [];
  const budget = d.budget || {};
  const hooks = d.hooks || {};
  const engines = state.engines;
  const form = state.engineForm;
  const assistantEngine = (engines && engines.assistant) || null;
  const llmEngine = (engines && engines.llmApi) || null;
  // 已保存的 Key 只以脱敏形式出现在 placeholder，明文从不进 DOM
  const savedLlm = (state.engineConfig && state.engineConfig.llm) || null;
  const dirty = engineDirty();

  // 状态沿用现有标签样式：已启用/已就绪=绿，未启用/未就绪=灰，未就绪原因直接跟在后面
  const enabledTag = (on) => (on ? '<span class="state fixed">已启用</span>' : '<span class="state">未启用</span>');
  const readyTag = (ready, reason) =>
    ready
      ? '<span class="state fixed">已就绪</span>'
      : `<span class="state">未就绪${reason ? `：${esc(reason)}` : ''}</span>`;
  // 开关用页面已有的分段控件（.seg + aria-pressed），不新造视觉风格
  const engineSwitch = (name, on) => `
        <div class="seg" role="group" aria-label="${name === 'assistant' ? '注入式审查开关' : '深度审查开关'}">
          <button type="button" data-act="engine-toggle" data-engine="${name}" data-val="on" aria-pressed="${on}">启用</button>
          <button type="button" data-act="engine-toggle" data-engine="${name}" data-val="off" aria-pressed="${!on}">停用</button>
        </div>`;

  return `
    ${pageHead('设置与接入', null, `<button type="button" class="btn sm" data-act="refresh">刷新</button>`)}
    <div class="grid-2 settings-grid">
      <div class="card">
        <div class="card-head"><h2>运行环境</h2></div>
        <dl class="kv">
          <dt>协议版本</dt><dd>${esc(d.protocol || '—')}</dd>
          <dt>工作区</dt><dd class="mono wrap-any">${esc(d.workspace || '—')}</dd>
          <dt>LLM 深度审查</dt><dd>${llmStatusText(d)}</dd>
          <dt>规则回灌</dt><dd class="mono wrap-any">${esc(d.rulesPath || '—')}</dd>
          <dt>预算</dt><dd>${budget.calls || 0} 次调用 · ${budget.tokens || 0} tokens</dd>
        </dl>
      </div>
      <div class="card">
        <div class="card-head"><h2>提交门禁</h2></div>
        <dl class="kv">
          <dt>钩子状态</dt><dd>${hooks.installed ? '<span class="state fixed">已安装</span>' : '<span class="state">未安装</span>'}</dd>
          <dt>钩子路径</dt><dd class="mono wrap-any">${esc(hooks.file || '—')}</dd>
          <dt>逃生门</dt><dd class="mono">ZONGHEN_SKIP_GATE=1</dd>
        </dl>
        <div class="act-row mt-12">
          <button type="button" class="btn primary sm" data-act="hooks-install">安装钩子</button>
          <button type="button" class="btn sm ghost" data-act="hooks-uninstall">卸载</button>
        </div>
      </div>
      <div class="card span-2">
        <div class="card-head"><h2>审查引擎</h2><span class="hint" id="engineHint">${
          engines
            ? dirty
              ? '有未保存改动'
              : ''
            : state.engineError
              ? `读取引擎状态失败：${esc(state.engineError)}`
              : '正在读取引擎状态…'
        }</span></div>
        <div class="list">
          <div class="row">
            <div class="row-main">
              <div class="row-title">注入式审查</div>
              <div class="row-sub">${
                assistantEngine
                  ? `${enabledTag(assistantEngine.enabled)} ${readyTag(assistantEngine.ready, '')}`
                  : '<span class="state">读取中</span>'
              }</div>
            </div>
            <div class="row-meta">${form ? engineSwitch('assistant', form.assistant) : ''}</div>
          </div>
          <div class="row">
            <div class="row-main">
              <div class="row-title">深度审查</div>
              <div class="row-sub">${
                llmEngine
                  ? `${enabledTag(llmEngine.enabled)} ${readyTag(llmEngine.ready, llmEngine.reason)}${
                      llmEngine.model ? ` · 模型 ${esc(llmEngine.model)}` : ''
                    }`
                  : '<span class="state">读取中</span>'
              }</div>
            </div>
            <div class="row-meta">${form ? engineSwitch('llm', form.llm) : ''}</div>
          </div>
        </div>
        ${
          form && form.llm
            ? `<div class="form-cols mt-12">
          <div class="form-row"><label for="llmBaseUrl">Base URL</label><input id="llmBaseUrl" type="text" placeholder="https://api.openai.com/v1" value="${esc(form.baseUrl)}"></div>
          <div class="form-row"><label for="llmModel">模型</label><input id="llmModel" type="text" placeholder="gpt-4o-mini" value="${esc(form.model)}"></div>
          <div class="form-row span-all"><label for="llmApiKey">API Key</label><input id="llmApiKey" type="password" autocomplete="new-password" placeholder="${
            savedLlm && savedLlm.hasApiKey
              ? `已保存 …${esc(String(savedLlm.apiKeyMasked || '****').slice(-4))}，留空保持不变`
              : 'API Key'
          }"></div>
        </div>`
            : ''
        }
        <div class="act-row mt-12">
          <button type="button" class="btn primary sm" data-act="engine-save">保存引擎设置</button>
          <button type="button" class="btn sm ghost" data-act="engine-reload">重新读取</button>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Agent provider</h2></div>
        <div class="list">${
          providers
            .map(
              (p) => `
          <div class="row">
            <span class="agent-tag ${p.name === 'trae' ? 'trae' : 'assistant'}">${esc(p.name)}</span>
            <div class="row-main">
              <div class="row-title">${esc(p.label || p.name)}${p.isDefault ? ' · 默认' : ''}</div>
              <div class="row-sub mono wrap-any">${esc(p.command || p.bin || '未配置命令')}</div>
            </div>
            <div class="row-meta">${p.available ? '<span class="state fixed">可用</span>' : '<span class="state">未探测到</span>'}</div>
          </div>`,
            )
            .join('') || '<div class="empty">未返回 provider</div>'
        }</div>
      </div>
      <div class="card">
        <div class="card-head"><h2>访问令牌</h2></div>
        <div class="form-cols">
          <div class="form-row"><label for="tokenInput">访问令牌</label><input id="tokenInput" type="password" placeholder="x-zonghen-token" value="${esc(TOKEN)}"></div>
          <div class="form-row"><label aria-hidden="true">操作</label><button type="button" class="btn" data-act="save-token">保存到本机</button></div>
        </div>
      </div>
      <div class="card span-2">
        <div class="card-head"><h2>接入 Trae</h2></div>
        <pre class="code">1. 安装扩展：把 packages/trae-extension 复制到 %USERPROFILE%\\.trae-cn\\extensions\\zonghen-trae-0.1.0，重启 Trae
2. 注册 MCP：Trae 设置 → MCP → 添加 stdio 服务，命令 node
 参数：${esc(d.workspace || '<workspace>')}\\packages\\mcp-server\\bin\\server.js
3. 规则回灌：Assistant 生成的规则写入 .trae/rules/assistant-review.md，Trae 侧自动生效</pre>
      </div>
    </div>
`;
}

/** LLM 状态文案：配置了不等于可用，必须叠加真实健康态，避免设置页显示假绿 */
function llmStatusText(d) {
  if (!d.llmEnabled) return '未配置（仅规则审查）';
  const health = d.llmHealth || {};
  if (health.ok === false) return `已配置但调用失败：${health.error || '未知原因'}`;
  if (health.ok === true) return '已配置，调用正常';
  return '已配置（尚未真实调用）';
}
