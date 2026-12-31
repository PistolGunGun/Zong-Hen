/* 职责：用户动作（意见处理、派单、工作区、验证、钩子、复制、导出），统一走接口后刷新数据。 */
import { $ } from './dom.js';
import { state } from './state.js';
import { api } from './api.js';
import { toast, setProgress } from './ui.js';
import { loadAll, loadEngines, loadWorkbench, loadGate, loadTrend, exportTrendReport } from './data.js';
import { render } from './renderer.js';
import { resetEngineForm, setEngineSwitch } from './engine-form.js';
import { sevLabel, categoryLabel, ruleLabel, sourceLabel } from './labels.js';

export async function actFinding(id, status) {
  try {
    await api(`/api/findings/${encodeURIComponent(id)}/status`, { method: 'POST', body: { status } });
    toast(status === 'fixed' ? '已标记为已修' : status === 'dismissed' ? '已忽略' : '状态已更新', 'ok');
    await loadAll(true);
  } catch (err) {
    toast(`更新失败：${err.message}`, 'err');
  }
}

// 标题截断：优先按字素簇（ZWJ emoji、肤色修饰、组合字符不被切开），不支持时降级为码点；含省略号总长不超过 80
function truncateTitle(text, limit = 80) {
  const codePoints = Array.from(text);
  if (codePoints.length <= limit) return text;
  const segmenter =
    typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      : null;
  const units = segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : codePoints;
  const kept = [];
  let used = 0;
  for (const unit of units) {
    const size = Array.from(unit).length;
    if (used + size > limit - 1) break;
    kept.push(unit);
    used += size;
  }
  return `${kept.join('')}…`;
}

export async function actDispatchSubmit() {
  // 表单只有一个「任务要求」输入框：首行精简为任务标题（清单与通知里显示用），全文进 body 落任务文件
  const requirement = $('#dReq').value.trim();
  if (!requirement) return toast('请填写任务要求', 'err');
  const firstLine = requirement.split('\n')[0].trim() || requirement;
  const title = truncateTitle(firstLine);
  try {
    const r = await api('/api/dispatch', {
      method: 'POST',
      body: {
        title,
        body: requirement,
        provider: $('#dProvider').value,
      },
    });
    toast(
      r.wakeReady === false
        ? `已派发：${r.id}（未探测到 ${r.label || r.provider}，需手动交接）`
        : `已派发：${r.id}（点任务行「唤醒」让 ${r.label || r.provider} 开工）`,
      'ok',
    );
    $('#dReq').value = '';
    await loadAll(true);
  } catch (err) {
    toast(`派发失败：${err.message}`, 'err');
  }
}

/** 唤醒：任务已落盘，这一步才真的把对应 agent 叫起来；同时把这条任务的领取指令复制到剪切板，点完直接粘到 Trae 里就能精准领取。 */
export async function actDispatchWake(id) {
  if (!id) return;
  const command = `领取派单 ${id}`;
  // 先复制再唤醒：唤醒要拉起外部进程，别让剪贴板等着那一步
  const copied = await writeClipboard(command);
  const hint = copied ? `，领取指令已复制：${command}` : '（领取指令复制失败，请手动输入「领取派单 ' + id + '」）';
  try {
    const r = await api(`/api/dispatch/${encodeURIComponent(id)}/wake`, { method: 'POST' });
    toast(`已唤醒 ${r.provider || ''}`.trim() + hint, 'ok');
    await loadAll(true);
  } catch (err) {
    // 唤醒失败也要让用户拿到指令：粘进 Trae 让 agent 自己领，比卡在这里强
    toast(`唤醒失败：${err.message}${hint}`, 'err');
    await loadAll(true);
  }
}

/** 删除派单：正文与领取/唤醒记录一起清掉，删之前先让用户确认一次。 */
export async function actDispatchDelete(id) {
  if (!id) return;
  // 删除不可恢复，点一下就走风险太高：这里用一次同步确认把决定权交回用户
  // eslint-disable-next-line no-alert
  if (!window.confirm(`删除派单 ${id}？\n任务正文、领取记录与唤醒记录都会一并移除，不可恢复。`)) return;
  try {
    const r = await api(`/api/dispatch/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast(`已删除 ${r.id || id}（清理 ${r.count || 0} 个文件）`, 'ok');
    await loadAll(true);
  } catch (err) {
    toast(`删除失败：${err.message}`, 'err');
  }
}

export async function actWorktreeCreate() {
  const taskId = $('#wTask').value.trim();
  if (!taskId) return toast('请填写任务标识', 'err');
  try {
    await api('/api/worktrees', { method: 'POST', body: { taskId, baseRef: $('#wBase').value.trim() || 'HEAD' } });
    toast('工作区已创建', 'ok');
    await loadAll(true);
  } catch (err) {
    toast(`创建失败：${err.message}`, 'err');
  }
}

export async function actWorktreeRemove(task) {
  if (!task) return;
  try {
    await api(`/api/worktrees/${encodeURIComponent(task)}`, { method: 'DELETE' });
    toast('工作区已移除', 'ok');
    await loadAll(true);
  } catch (err) {
    toast(`移除失败：${err.message}`, 'err');
  }
}

export async function actVerify(task) {
  try {
    const r = await api('/api/verify', { method: 'POST', body: { taskId: task || null } });
    toast(r.ok ? '验证通过' : '验证未通过，查看输出', r.ok ? 'ok' : 'err');
    if (!r.ok && r.output) console.warn(r.output);
  } catch (err) {
    toast(`验证失败：${err.message}`, 'err');
  }
}

export async function actHooks(install) {
  try {
    await api(install ? '/api/hooks/install' : '/api/hooks/uninstall', { method: 'POST', body: {} });
    toast(install ? '钩子已安装' : '钩子已卸载', 'ok');
    await loadAll(true);
  } catch (err) {
    toast(`操作失败：${err.message}`, 'err');
  }
}

/** 写剪贴板：优先 Clipboard API，失败再退回 execCommand（部分 context 下 navigator.clipboard 不可用）。 */
async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      // 部分环境 select() 后选区为空，显式兜住范围再复制
      ta.setSelectionRange(0, ta.value.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export async function copyText(text, okMsg) {
  const ok = await writeClipboard(text);
  if (ok) toast(okMsg || '已复制', 'ok');
  else toast('复制失败', 'err');
}

export async function copyRules() {
  try {
    const r = await api('/api/rules');
    await copyText(r.text || '', '回灌规则已复制');
  } catch (err) {
    toast(`读取规则失败：${err.message}`, 'err');
  }
}

/** 定位串：文件路径 + 行号，缺行号只给文件 */
function findingLocator(it) {
  const file = String(it?.file || '').trim();
  if (!file) return '';
  const line = Number(it?.line);
  return Number.isFinite(line) && line > 0 ? `${file}:${line}` : file;
}

/** 标注串：严重度 ｜ 分类 ｜ 规则 · 来源，空值不占位 */
function findingFacts(it) {
  if (!it) return '';
  const rule = [ruleLabel(it), sourceLabel(it?.source)].filter(Boolean).join(' · ');
  return [sevLabel(it?.severity), categoryLabel(it?.category), rule].filter(Boolean).join(' ｜ ');
}

/** 单条意见的要点行：位置、标注、问题、建议 */
function findingDetailLines(it) {
  const lines = [];
  const loc = findingLocator(it);
  if (loc) lines.push(`位置：${loc}`);
  const facts = findingFacts(it);
  if (facts) lines.push(`标注：${facts}`);
  const message = String(it?.message || '').trim();
  if (message) lines.push(`问题：${message}`);
  const suggestion = String(it?.suggestion || '').trim();
  if (suggestion) lines.push(`建议：${suggestion}`);
  if (!lines.length) lines.push('详情：按该 ID 查询意见内容后再动手');
  return lines;
}

/** 从已加载数据里按 id 取意见详情，取不到就只给 id 让 Agent 自查 */
function findingById(id) {
  const pools = [state.activeFindings || [], (state.data && state.data.openFindings) || []];
  for (const pool of pools) {
    const hit = pool.find((it) => String(it?.id) === id);
    if (hit) return hit;
  }
  return null;
}

/** 组装成一段可直接发给 Agent 的任务描述：动作 + 要点 + 验收标准 + 可选命令通道 */
function buildAgentTask(entries) {
  const single = entries.length === 1;
  const lines = [
    single
      ? '请修复「纵横」项目里的这条审查意见，直接改代码，不要只回建议。'
      : `请逐条修复「纵横」项目里的这 ${entries.length} 条审查意见，直接改代码，不要只回建议。`,
    '',
  ];
  entries.forEach((entry, i) => {
    if (single) {
      lines.push(`审查意见：${entry.id}`);
      lines.push(...findingDetailLines(entry.finding));
      lines.push('');
      return;
    }
    lines.push(`${i + 1}) 审查意见：${entry.id}`);
    lines.push(...findingDetailLines(entry.finding).map((line) => `   ${line}`));
    lines.push('');
  });
  lines.push('执行要求：');
  lines.push('1. 只改这些意见指向的代码，不顺带重构无关部分；');
  lines.push('2. 改完执行 npm test，全绿后再交付；');
  lines.push('3. 交付时按条给出改动位置、关键 diff 与测试结论。');
  lines.push('');
  lines.push(single ? '（可选）走内置修复通道，在项目根目录执行：' : '（可选）走内置修复通道，在项目根目录依次执行：');
  lines.push(...entries.map((entry) => `npm run fix -- ${entry.id} apply`));
  return lines.join('\n');
}

/**
 * 复制修复指令：剪贴板里放的是能直接粘给 Agent 执行的任务描述（定位、问题、建议、验收要求），
 * 末尾附 zonghen.js fix 子命令作为可选通道，md5 校验不过会拒绝落盘。
 */
export async function copyFixCommand(ids) {
  const list = (Array.isArray(ids) ? ids : String(ids || '').split(','))
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  if (!list.length) return toast('没有可复制的修复指令', 'err');
  const entries = list.map((id) => ({ id, finding: findingById(id) }));
  const text = buildAgentTask(entries);
  await copyText(
    text,
    list.length > 1 ? `已复制 ${list.length} 条修复指令，可直接发给 Agent` : '已复制修复指令，可直接发给 Agent',
  );
}

export async function openChange(id) {
  state.activeChangeId = id;
  setProgress(true);
  try {
    const detail = await api(`/api/changes/${encodeURIComponent(id)}`);
    state.activeChange = detail.change || null;
    state.activeFindings = detail.findings || [];
    render();
  } catch (err) {
    toast(`打开变更失败：${err.message}`, 'err');
  } finally {
    setProgress(false);
  }
}

// ---------------- 审查引擎（设置页） ----------------
// 开关只改本地草稿，点保存才落盘：避免误触直接把线上审查链路改掉
export function actEngineToggle(name, on) {
  if (!state.engineForm) return;
  setEngineSwitch(name, on);
  render();
}

export async function actEngineSave() {
  const form = state.engineForm;
  if (!form) return toast('引擎配置读取中，稍后再试', 'err');
  if (state.engineSaving) return;
  const btn = $('[data-act="engine-save"]');
  state.engineSaving = true;
  if (btn) btn.setAttribute('aria-busy', 'true');
  try {
    const llm = { enabled: form.llm, baseUrl: form.baseUrl.trim(), model: form.model.trim() };
    const apiKey = form.apiKey.trim();
    // 留空表示沿用已保存的 Key，绝不把脱敏串当明文回写
    if (apiKey) llm.apiKey = apiKey;
    const r = await api('/api/config', {
      method: 'POST',
      body: { assistant: { enabled: form.assistant }, llm },
    });
    state.engines = r.engines || state.engines;
    state.engineConfig = r;
    resetEngineForm(r);
    const keyInput = $('#llmApiKey');
    if (keyInput) keyInput.value = '';
    toast('审查引擎设置已保存', 'ok');
    render();
    await loadAll(true);
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    state.engineSaving = false;
    const btn2 = $('[data-act="engine-save"]');
    if (btn2) btn2.removeAttribute('aria-busy');
  }
}

export async function actEngineReload() {
  const btn = $('[data-act="engine-reload"]');
  if (btn) btn.setAttribute('aria-busy', 'true');
  try {
    await loadEngines({ resetForm: true });
    toast('已重新读取引擎状态', 'ok');
    render();
  } catch (err) {
    toast(`读取引擎状态失败：${err.message}`, 'err');
  } finally {
    if (btn) btn.removeAttribute('aria-busy');
  }
}

// ---------------- 审查趋势 ----------------
/** 切换统计区间：重新取趋势后按新快照重渲染 */
export async function actTrendDays(days) {
  const n = Number(days) || state.trendDays || 14;
  if (n === state.trendDays && state.trend) return;
  state.trendDays = n;
  setProgress(true);
  try {
    await loadTrend(n);
    render();
  } catch (err) {
    toast(`趋势读取失败：${err.message}`, 'err');
  } finally {
    setProgress(false);
  }
}

/** 导出趋势报告：服务端落盘 Markdown，路径回显给用户 */
export async function actTrendReport() {
  try {
    const r = await exportTrendReport(state.trendDays);
    toast(r.file ? `报告已导出：${r.file}` : '报告已生成', 'ok');
  } catch (err) {
    toast(`导出失败：${err.message}`, 'err');
  }
}

// ---------------- 协同区多仓库（仓库区块 / 列表仓库过滤 / 单仓库门禁） ----------------
/** 手动重扫协同区（POST /api/repos/scan），随后整体刷新，仓库与列表一起更新 */
export async function actRepoScan() {
  const btn = $('[data-act="repo-scan"]');
  if (btn) btn.setAttribute('aria-busy', 'true');
  try {
    const snap = await api('/api/repos/scan', { method: 'POST', body: {} });
    state.repos = snap;
    const count = Number(snap.count || 0);
    toast(snap.mode === 'empty' ? snap.hint || '协同区内未发现 git 仓库' : `已重扫：协同区 ${count} 个仓库`);
    render();
    await loadAll(true);
  } catch (err) {
    toast(`重扫失败：${err.message}`, 'err');
  } finally {
    const btn2 = $('[data-act="repo-scan"]');
    if (btn2) btn2.removeAttribute('aria-busy');
  }
}

/** 切换仓库过滤（all / 具体仓库名 / coop 协同区级）；view 非空时顺带跳到该视图 */
export async function actRepoFilter(val, view) {
  const next = String(val || '').trim();
  state.repoFilter = next === '' ? 'all' : next;
  if (view) state.view = view;
  render();
  setProgress(true);
  try {
    await loadWorkbench(true);
  } catch (err) {
    toast(`按仓库读取变更失败：${err.message}`, 'err');
  } finally {
    setProgress(false);
    render();
  }
}

/** 查看门禁：name 为 __all 时回到整体门禁，否则查该仓库的拦截项（GET /api/gate?repo=） */
export async function actGateRepo(name) {
  const repo = String(name || '').trim();
  setProgress(true);
  try {
    await loadGate(repo === '__all' ? '' : repo);
    render();
  } catch (err) {
    toast(`读取门禁失败：${err.message}`, 'err');
  } finally {
    setProgress(false);
  }
}
