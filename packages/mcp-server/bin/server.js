#!/usr/bin/env node
/**
 * ZongHen MCP Server（stdio）
 * 把审查能力以 MCP 工具形式暴露出去：
 *  - 注册进 Trae：让 Trae 的 agent 主动问「我这段代码有什么问题」
 *  - 也供 Assistant 侧的 MCP 客户端调用
 *
 * 零依赖，手写 JSON-RPC 2.0，避免 npm 安装失败导致整体不可用。
 */
import process from 'node:process';
import fs from 'node:fs';
import { endpointFilePath } from '../../core/paths.js';

function readEndpointFile() {
  try {
    const text = fs.readFileSync(endpointFilePath(), 'utf8');
    if (text.charCodeAt(0) === 0xfeff) return JSON.parse(text.slice(1));
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function resolveEndpoint() {
  const file = readEndpointFile();
  const baseUrl = process.env.ZONGHEN_DAEMON || file?.baseUrl || 'http://127.0.0.1:43117';
  const token = process.env.ZONGHEN_TOKEN || file?.token || '';
  return { baseUrl, token };
}

async function callDaemon(pathname, { method = 'GET', body } = {}) {
  const { baseUrl, token } = resolveEndpoint();
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-zonghen-token'] = token;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: text.slice(0, 400) };
  }
}

function formatFindings(findings) {
  if (!findings?.length) return '未发现问题。';
  return findings
    .map((f) => {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      const repoTag = f.repo ? `[${f.repo}]` : '';
      return `[${String(f.severity).toUpperCase()}][${f.category}] ${repoTag}${loc} ${f.message}${f.suggestion ? ` | 建议：${f.suggestion}` : ''} (id=${f.id})`;
    })
    .join('\n');
}

/** 统一的工具级错误返回：dispatch 会据此把 tools/call 的 isError 置为 true */
function toolError(text) {
  return { isError: true, text: String(text) };
}

/** MCP 客户端可能把 findings 传成 JSON 字符串，这里统一成数组；无法解析返回 null */
function normalizeFindingsArg(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function formatChangeList(changes, counts) {
  if (!changes.length) return '暂无变更记录。';
  return changes
    .map((c) => {
      const when = c.ts ? new Date(c.ts).toISOString().replace('T', ' ').slice(0, 19) : '时间未知';
      const n = counts.get(c.id) || 0;
      const review = n ? `已有 ${n} 条结论` : '尚无审查结论';
      return `- ${c.id} | ${c.file} | +${c.added ?? 0}/-${c.removed ?? 0} | ${when} | ${review}`;
    })
    .join('\n');
}

const TOOLS = [
  {
    name: 'review_code',
    description:
      '提交一段代码变更给并行审查服务，返回结构化问题列表（文件、行号、严重级别、修复建议）。Trae 在完成一次改动后应调用本工具做自检。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '文件绝对路径或工作区相对路径' },
        diff: { type: 'string', description: 'unified diff 文本，优先传 diff' },
        content: { type: 'string', description: '无 diff 时可传文件全文' },
        language: { type: 'string', description: '语言标识，如 ts / python，可省略' },
        trigger: { type: 'string', description: 'save | commit | agent | manual' },
        repo: { type: 'string', description: '仓库名，多仓库协同区必传，避免同名文件审错仓库' },
      },
      required: ['file'],
    },
  },
  {
    name: 'list_repos',
    description:
      '列出协同区内的仓库及实时状态（分支、未提交改动、未处理意见数）。派单或切换目标仓库前先确认有哪些仓库。',
    inputSchema: {
      type: 'object',
      properties: {
        rescan: { type: 'boolean', description: '传 true 强制重新扫描协同区目录，不用缓存快照' },
      },
      required: [],
    },
  },
  {
    name: 'list_findings',
    description: '查询当前未处理的审查意见，可按文件与最低严重级别过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        status: { type: 'string', description: 'open | acked | fixed | dismissed，默认 open' },
        minSeverity: { type: 'string', description: 'blocker | major | minor | nit' },
        limit: { type: 'number' },
        repo: { type: 'string', description: '仓库名，多仓库协同区用来过滤' },
      },
    },
  },
  {
    name: 'mark_finding',
    description: '标记某条审查意见的处理状态，避免重复提醒。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', description: 'acked | fixed | dismissed' },
      },
      required: ['id'],
    },
  },
  {
    name: 'commit_gate',
    description: '提交门禁：返回当前是否存在阻塞级问题，pass=false 时不应提交。',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '仓库名，多仓库协同区建议传，只按该仓库判定' },
      },
    },
  },
  {
    name: 'get_review_rules',
    description: '获取可直接写入 .trae/rules 的审查规则文本。',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '仓库名，多仓库协同区建议传，只取该仓库规则' },
      },
    },
  },
  {
    name: 'dispatch_to_trae',
    description: '把一条任务派发给指定 agent provider（trae / claude-code / codex / manual）执行。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        body: { type: 'string' },
        provider: { type: 'string', description: 'trae | claude-code | codex | manual，省略用默认 provider' },
        repo: { type: 'string', description: '可选：多仓库工作区里的仓库名，用于创建对应仓库的任务分支与 Worktree' },
        worktree: {
          type: 'boolean',
          description: '可选：false 表示本次不创建隔离 Worktree（默认按配置开启）',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'claim_dispatch_task',
    description:
      '领取一条派给自己的待办任务，返回任务正文与任务文件；已领取未回执的任务会被续领。执行完必须调用 complete_dispatch_task 回执。',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: '任务已被他人领取时，仍强制重新领取' },
      },
      required: [],
    },
  },
  {
    name: 'complete_dispatch_task',
    description: '回执派单结果（完成或失败），否则该任务会一直算作未完成。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '派单 id，来自 claim_dispatch_task 或派发结果' },
        status: { type: 'string', description: '执行结果：completed | failed' },
        note: { type: 'string', description: '可选说明，失败原因或交付要点' },
        claimToken: {
          type: 'string',
          description: '可选：领取时返回的 claimToken，用于证明回执归属于本次领取',
        },
        finalCommit: { type: 'string', description: '可选：本次交付对应的 commit（没有就留空）' },
        changedFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：本次实际改动的文件清单',
        },
        testResult: { type: 'string', description: '可选：测试结论，例如 143/143 通过' },
        reviewResult: { type: 'string', description: '可选：审查结论或门禁结果' },
        completionSummary: { type: 'string', description: '可选：一句话交付摘要' },
        verificationId: {
          type: 'string',
          description:
            '强烈建议：先调用 run_verification 取得 verificationId 再收口；未绑定时完成结论没有可追溯的测试证据',
        },
        force: {
          type: 'boolean',
          description: '可选：人工兜底，跳过所有权校验（仅在你确认由你代收口时使用）',
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'heartbeat_dispatch_task',
    description: '给正在执行的任务续租，防止租约过期被判失效而回收重派。长任务执行期间应定期调用。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '派单 id' },
        claimToken: { type: 'string', description: '可选：领取时返回的 claimToken' },
        extendMs: { type: 'number', description: '可选：本次续租时长（毫秒），默认沿用配置' },
      },
      required: ['id'],
    },
  },
  {
    name: 'bind_dispatch_worktree',
    description: '为已派发的任务创建并绑定专属分支与 Worktree（隔离目录），任务被意外删除目录或创建时未绑定时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '派单 id' },
        repo: { type: 'string', description: '可选：多仓库工作区里的仓库名' },
        baseRef: { type: 'string', description: '可选：基准引用，默认 HEAD' },
      },
      required: ['id'],
    },
  },
  {
    name: 'get_dispatch_recovery',
    description: '诊断重启后的派单现状：哪些任务没跑完、哪些租约过期、哪些隔离目录丢失。只诊断不改状态。',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'run_verification',
    description:
      '在任务工作目录内跑一遍验证命令并记账，返回 verificationId。收口前调用，让「已完成」绑定真实测试证据。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '可选：派单 id，传入则在其隔离工作目录内执行' },
        repo: { type: 'string', description: '可选：多仓库协同区内的仓库名' },
        rootPath: { type: 'string', description: '可选：多仓库协同区内的仓库绝对路径' },
        commit: { type: 'string', description: '可选：期望绑定的 commit，不传则取当前 HEAD' },
      },
      required: [],
    },
  },
  {
    name: 'list_verifications',
    description: '查询验证台账：每条记录含 status、commit、退出码与耗时，可按 taskId 或 commit 过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '可选：按派单 id 过滤' },
        commit: { type: 'string', description: '可选：按 commit 过滤' },
        limit: { type: 'number', description: '可选：返回条数，默认 20' },
      },
      required: [],
    },
  },
  {
    name: 'list_tasks',
    description:
      '查询统一任务台账：按状态统计与过滤（created/queued/claimed/running/review_pending/reviewing/changes_requested/verifying/completed/failed/cancelled/expired）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '可选：按状态过滤' },
        agent: { type: 'string', description: '可选：按执行方过滤' },
        repositoryId: { type: 'string', description: '可选：按仓库过滤' },
        limit: { type: 'number', description: '可选：返回条数，默认 100' },
      },
      required: [],
    },
  },
  {
    name: 'get_task',
    description: '查询单个任务台账详情：当前状态、状态转换历史与原因、commit 与验证结论。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '任务 id（即派单 id）' } },
      required: ['id'],
    },
  },
  {
    name: 'transition_task',
    description: '推进任务状态（只允许白名单内转换，越界会被拒绝并返回当前状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id' },
        status: { type: 'string', description: '目标状态' },
        reason: { type: 'string', description: '可选：转换原因，写入历史' },
      },
      required: ['id', 'status'],
    },
  },
  {
    name: 'get_review_trend',
    description:
      '获取最近一段时间的审查趋势（每日新发现/已修复、严重级别分布、高频规则、当前未处理清单）。save=true 时同时落盘一份 Markdown 报告并返回路径。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '统计天数，默认 14' },
        save: { type: 'boolean', description: '是否落盘报告文件' },
      },
    },
  },
  {
    name: 'list_agent_providers',
    description: '列出可用的 agent provider 及其可用性探测结果（命令是否在 PATH 中）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_change_context',
    description: '给定文件与 diff，返回变更行周边代码、文件导入与变更所在符号，用于补齐增量 diff 缺失的上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        diff: { type: 'string' },
        radius: { type: 'number', description: '上下文半径（行），默认 8' },
        repo: { type: 'string', description: '仓库名，多仓库协同区建议传，避免取错仓库的同名文件' },
      },
      required: ['file'],
    },
  },
  {
    name: 'list_changes',
    description: '列出最近的变更记录，可按是否已审查过滤，用于浏览改动清单。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回条数上限，1-200，默认 20' },
        status: { type: 'string', description: 'all | pending | reviewed，默认 all' },
        repo: { type: 'string', description: '仓库名，多仓库协同区用来过滤' },
      },
      required: [],
    },
  },
  {
    name: 'submit_findings',
    description: '把外部 agent 自己审出的结论提交给审查服务（外部助手注入通道），用于结果回灌与去重。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '结论所属文件的绝对路径或相对路径' },
        findings: { type: 'array', items: { type: 'object' }, description: '结论数组，或可解析为数组的 JSON 字符串' },
        changeId: { type: 'string', description: '关联的变更 id，可省略' },
        repo: { type: 'string', description: '仓库名，可省略' },
      },
      required: ['file', 'findings'],
    },
  },
];

async function handleToolCall(name, args) {
  switch (name) {
    case 'review_code': {
      const res = await callDaemon('/api/changes', { method: 'POST', body: args });
      if (!res.ok) return `审查失败：${res.error || '未知错误'}`;
      const notes = res.notes?.length ? `\n备注：${res.notes.join('; ')}` : '';
      const where = res.repo ? `（仓库 ${res.repo}）` : '';
      return `变更 ${res.changeId}${where} 审查完成，新增 ${res.created} 条、更新 ${res.updated} 条。\n${formatFindings(res.findings)}${notes}`;
    }
    case 'list_repos': {
      const res = args.rescan
        ? await callDaemon('/api/repos/scan', { method: 'POST', body: {} })
        : await callDaemon('/api/repos');
      if (!res.ok) return toolError(`查询仓库失败：${res.error || '未知错误'}`);
      if (!res.repos?.length) return res.hint || '协同区内未发现 git 仓库';
      const head = `协同区 ${res.workspace}（${res.mode === 'single' ? '单仓库模式' : `多仓库 ${res.repos.length} 个`}）${
        res.hint ? `｜${res.hint}` : ''
      }`;
      const lines = res.repos.map(
        (r) =>
          `- ${r.name} | 分支 ${r.branch || '-'} | 未提交 ${r.dirtyCount ?? 0} | 未处理意见 ${r.findingsOpen ?? 0} | ${r.rootPath}`,
      );
      return `${head}\n${lines.join('\n')}`;
    }
    case 'list_findings': {
      const q = new URLSearchParams();
      if (args.file) q.set('file', args.file);
      q.set('status', args.status || 'open');
      if (args.minSeverity) q.set('minSeverity', args.minSeverity);
      // repo 显式给出（含空字符串=只看协同区级）才透传，避免改变旧调用的语义
      if (args.repo !== undefined && args.repo !== null) q.set('repo', String(args.repo));
      if (args.limit) q.set('limit', String(args.limit));
      const res = await callDaemon(`/api/findings?${q.toString()}`);
      if (!res.ok) return `查询失败：${res.error || '未知错误'}`;
      if (res.hint && !res.findings?.length) return res.hint;
      return formatFindings(res.findings);
    }
    case 'mark_finding': {
      const res = await callDaemon(`/api/findings/${encodeURIComponent(args.id)}/status`, {
        method: 'POST',
        body: { status: args.status || 'acked' },
      });
      return res.ok ? `已标记 ${args.id} 为 ${res.finding.status}` : `失败：${res.error}`;
    }
    case 'commit_gate': {
      const repoQuery =
        args.repo !== undefined && args.repo !== null ? `?repo=${encodeURIComponent(String(args.repo))}` : '';
      const res = await callDaemon(`/api/gate${repoQuery}`);
      if (!res.ok) return `门禁查询失败：${res.error || '未知错误'}`;
      const scopeText = res.scope === 'repo' ? `（仓库 ${res.repo || '-'}）` : '（协同区全部仓库）';
      if (res.hint && res.scope !== 'repo') {
        return res.pass
          ? `${res.hint}；门禁按通过处理，未处理意见 ${res.totalOpen ?? 0} 条。`
          : `${res.hint}；仍存在 ${res.blocking.length} 条阻塞问题：\n${formatFindings(res.blocking)}`;
      }
      return res.pass
        ? `门禁通过${scopeText}，未处理意见 ${res.totalOpen} 条（无阻塞项）。`
        : `门禁未通过${scopeText}，存在 ${res.blocking.length} 条阻塞问题：\n${formatFindings(res.blocking)}`;
    }
    case 'get_review_rules': {
      const repoQuery =
        args.repo !== undefined && args.repo !== null ? `?repo=${encodeURIComponent(String(args.repo))}` : '';
      const res = await callDaemon(`/api/rules${repoQuery}`);
      return res.ok ? `目标文件：${res.path}\n\n${res.text}` : `获取失败：${res.error}`;
    }
    case 'dispatch_to_trae': {
      const res = await callDaemon('/api/dispatch', { method: 'POST', body: args });
      if (!res.ok) return `派发失败：${res.error}`;
      const wake = res.wake ? `\n唤醒命令：${res.wake}` : '\n该 provider 无唤醒命令（人工处理）';
      const flag = res.providerAvailable === false ? `（${res.label} 当前未探测到，命令仅作参考）` : '';
      const wt = res.worktree?.dir
        ? `\n隔离工作目录：${res.worktree.dir}（分支 ${res.worktree.branch || `assistant/${res.id}`}，基准 ${res.worktree.baseCommit || '未记录'}）`
        : res.worktreeError
          ? `\n注意：本次未创建隔离工作目录（${res.worktreeError}），执行将落在主工作区`
          : '';
      return `已派发任务 ${res.id} 给 ${res.label}${flag}，待办文件：${res.file}${wake}${wt}`;
    }
    case 'claim_dispatch_task': {
      const res = await callDaemon('/api/dispatch/claim', { method: 'POST', body: args });
      if (!res.ok) {
        if (res.code === 'no_pending_task' || res.code === 'no_task') {
          const detail = String(res.error || '').includes('（') ? `\n详情：${res.error}` : '';
          return `当前没有新的待领取派单（也不存在你领取后尚未回执完成的任务）。等 Assistant（纵横）派发新任务后再领即可。${detail}`;
        }
        if (res.code === 'already_claimed') {
          const c = res.claimState || {};
          return `该任务已被领取（${c.agent || '未知领取方'}，${c.claimedAt || '时间未知'}）。确需重新执行请带 force=true。`;
        }
        if (res.code === 'worktree_missing') {
          const wt = res.worktree || {};
          return toolError(
            `任务 ${args.id} 绑定的隔离工作目录已不存在（${wt.dir || '路径未记录'}）。不要回主工作区改代码：请让 Assistant（纵横）重新绑定工作目录（POST /api/dispatch/worktree，id=${args.id}）后再领取。`,
          );
        }
        return toolError(`领取失败：${res.error || '未知错误'}`);
      }
      const lines = [
        res.resumed
          ? `续领未回执任务 ${res.id}（provider ${res.provider || '未知'}，首次领取时间 ${res.claimedAt || '未知'}，此前未标记完成）`
          : `已领取任务 ${res.id}（provider ${res.provider || '未知'}，派发时间 ${res.createdAt || '未知'}）`,
        `任务文件：${res.file}`,
      ];
      const body = String(res.body || '').trim();
      lines.push(
        '',
        `# ${res.title}`,
        '',
        body || '（该任务只有标题、没有正文，可能是早期派发记录；请让 Assistant 重新派发一条带正文的任务。）',
      );
      lines.push(
        '',
        '请直接按上面的任务正文开始执行，执行完成后向用户汇报结果；不要只复述任务内容。',
        `执行结束（完成或失败）后调用 complete_dispatch_task 回执，id=${res.id}，claimToken=${res.claimToken || '-'}（回执时带上它，证明这条任务由你领取），否则这条任务会一直算作未完成。`,
      );
      if (res.worktree?.dir) {
        lines.push(
          `工作目录（必须在此执行）：${res.worktree.dir}`,
          `任务分支：${res.worktree.branch || `assistant/${res.id}`}，基准 Commit：${res.worktree.baseCommit || '未记录'}`,
          '所有读写都在该目录内进行，禁止直接改主工作区，禁止向主分支提交；主分支合并由用户或明确授权的策略决定。',
        );
      } else {
        lines.push('本次任务未绑定隔离工作目录（worktree 隔离未开启或创建失败），如需隔离请联系 Assistant 重新绑定后再执行。');
      }
      return lines.join('\n');
    }
    case 'complete_dispatch_task': {
      const res = await callDaemon('/api/dispatch/complete', { method: 'POST', body: args });
      if (!res.ok) {
        if (res.code === 'not_owner') {
          const c = res.claimState || {};
          return toolError(
            `回执失败：任务 ${args.id} 由 ${c.agent || '其他 agent'} 领取，你无权收口；确需代收口请带 force=true。`,
          );
        }
        if (res.code === 'claim_mismatch') {
          return toolError(
            `回执失败：任务 ${args.id} 的 claimToken 不匹配，说明这次领取已被回收或作废，你的结果属于过期结果，不能收口；请重新 claim 确认最新状态。`,
          );
        }
        if (res.code === 'not_claimed') {
          return toolError(`回执失败：任务 ${args.id} 尚未被领取，请先 claim_dispatch_task 再回执。`);
        }
        if (res.code === 'verification_required') {
          return toolError(
            '回执失败：当前配置要求完成任务必须绑定验证结果。请先 run_verification 在本任务工作目录内跑验证，再把返回的 verificationId 一并提交。',
          );
        }
        if (res.code === 'verification_failed') {
          const v = res.verification || {};
          return toolError(
            `回执失败：验证状态为 ${v.status || 'failed'}，不能把任务标记为完成。请修复后重新验证；确实无法修复时用 status=failed 回执并写明原因。`,
          );
        }
        if (res.code === 'verification_commit_mismatch') {
          const v = res.verification || {};
          return toolError(
            `回执失败：回执提交与验证记录提交（${String(v.commit || '').slice(0, 12)}）不一致，说明验证的不是最终版本。请在最终提交后重新 run_verification。`,
          );
        }
        if (res.code === 'verification_not_found') {
          return toolError('回执失败：找不到该 verificationId 的验证记录，请重新 run_verification 获取。');
        }
        return toolError(`回执失败：${res.error || '未知错误'}`);
      }
      if (res.idempotent) {
        return `任务 ${res.id} 此前已回执（${res.status === 'failed' ? '执行失败' : '已完成'}，${res.completedAt}），本次重复回执已忽略，结果保持不变。`;
      }
      const note = res.note ? `，说明：${res.note}` : '';
      const evidence = [
        res.finalCommit ? `commit ${res.finalCommit}` : '',
        Array.isArray(res.changedFiles) && res.changedFiles.length ? `改动 ${res.changedFiles.length} 个文件` : '',
        res.testResult ? `测试 ${typeof res.testResult === 'string' ? res.testResult : '已记录'}` : '',
      ].filter(Boolean);
      const tail = evidence.length ? `（${evidence.join('，')}）` : '';
      return `已回执任务 ${res.id}：${res.status === 'failed' ? '执行失败' : '已完成'}${note}${tail}（${res.completedAt}）。`;
    }
    case 'heartbeat_dispatch_task': {
      const res = await callDaemon('/api/dispatch/heartbeat', { method: 'POST', body: args });
      if (!res.ok) {
        if (res.code === 'claim_mismatch') return toolError(`续租失败：任务 ${args.id} 已被回收重派，你的领取已失效。`);
        if (res.code === 'already_done') return toolError(`任务 ${args.id} 已回执完成，无需续租。`);
        return toolError(`续租失败：${res.error || '未知错误'}`);
      }
      return `已为任务 ${res.id} 续租，租约到 ${res.leaseExpiresAt}（心跳 ${res.heartbeatAt}）。`;
    }
    case 'bind_dispatch_worktree': {
      const res = await callDaemon('/api/dispatch/worktree', { method: 'POST', body: args });
      if (!res.ok) return toolError(`绑定隔离工作目录失败：${res.error || '未知错误'}`);
      const reused = res.reused ? '\n该任务此前已绑定且目录仍在，沿用原目录。' : '';
      return `已为任务 ${res.id} 绑定隔离工作目录：${res.dir}（分支 ${res.branch}，基准 Commit ${res.baseCommit || '未记录'}）。${reused}`;
    }
    case 'get_dispatch_recovery': {
      const res = await callDaemon('/api/dispatch/recovery');
      if (!res.ok) return toolError(`恢复扫描失败：${res.error || '未知错误'}`);
      const lines = [res.summary || '没有派单记录，无需恢复'];
      const items = res.needsAttention || [];
      if (items.length) {
        lines.push('', '需要处理：');
        for (const t of items.slice(0, 20)) {
          const flags = [t.state === 'expired' ? '租约过期' : '', t.worktreeMissing ? '工作目录丢失' : '']
            .filter(Boolean)
            .join('、');
          lines.push(`- ${t.id}：${flags}（领取方 ${t.claimedBy || '无'}）`);
        }
        lines.push('', '处理方式：租约过期的任务可让其他 agent 直接 claim（会自动回收）；工作目录丢失的先 bind_dispatch_worktree 重新绑定。');
      }
      return lines.join('\n');
    }
    case 'run_verification': {
      // 验证由协调系统跑、由协调系统记账：Agent 自述「测试通过」不构成证据
      const body = { taskId: args.taskId || null };
      if (args.repo) body.repo = args.repo;
      if (args.rootPath) body.rootPath = args.rootPath;
      if (args.commit) body.commit = args.commit;
      const res = await callDaemon('/api/verify', { method: 'POST', body });
      if (!res.ok) return toolError(`验证失败：${res.error || '未知错误'}`);
      const v = res.verification || {};
      const lines = [];
      if (res.skipped) {
        lines.push(`验证已跳过：${res.note || '未配置 verify.commands'}（目录 ${res.cwd || '-'}）`);
      } else {
        lines.push(`验证${res.ok ? '通过' : '未通过'}（目录 ${res.cwd || '-'}）：`);
        for (const r of res.results || []) {
          lines.push(`- ${r.name}：退出码 ${r.code}，${r.durationMs}ms`);
        }
      }
      lines.push('');
      lines.push(`verificationId：${v.verificationId || '未记录'}`);
      lines.push(`commit：${v.commit || '未记录（非 git 仓库或未提交）'}`);
      lines.push(`状态：${v.status || '未知'}`);
      lines.push('');
      lines.push('收口时请把 verificationId 一起传给 complete_dispatch_task，完成结论才会绑定到这次验证证据。');
      return lines.join('\n');
    }
    case 'list_verifications': {
      const params = new URLSearchParams();
      if (args.taskId) params.set('taskId', args.taskId);
      if (args.commit) params.set('commit', args.commit);
      if (args.limit) params.set('limit', String(args.limit));
      const res = await callDaemon(`/api/verifications?${params.toString()}`);
      if (!res.ok) return toolError(`查询验证记录失败：${res.error || '未知错误'}`);
      const rows = res.verifications || [];
      if (!rows.length) return '没有匹配的验证记录。';
      const lines = [`共 ${rows.length} 条验证记录（按时间倒序）：`];
      for (const r of rows) {
        lines.push(
          `- ${r.completedAt}｜${r.status}｜${String(r.commit || '无 commit').slice(0, 12)}｜${r.taskId || '非派单验证'}｜${r.verificationId}`,
        );
      }
      return lines.join('\n');
    }
    case 'list_tasks': {
      const params = new URLSearchParams();
      if (args.status) params.set('status', args.status);
      if (args.agent) params.set('agent', args.agent);
      if (args.repositoryId) params.set('repositoryId', args.repositoryId);
      if (args.limit) params.set('limit', String(args.limit));
      const res = await callDaemon(`/api/tasks?${params.toString()}`);
      if (!res.ok) return toolError(`查询任务台账失败：${res.error || '未知错误'}`);
      const stats = res.stats || {};
      const active = Object.entries(stats)
        .filter(([, v]) => v > 0)
        .map(([k, v]) => `${k}=${v}`)
        .join('、');
      const rows = res.tasks || [];
      if (!rows.length) return `没有匹配的任务。当前状态统计：${active || '暂无任务'}`;
      const lines = [`共 ${rows.length} 条任务（按更新时间倒序），状态统计：${active}`];
      for (const t of rows) {
        lines.push(
          `- ${t.updatedAt}｜${t.status}｜${t.title || t.taskId}｜执行方 ${t.assignedAgent || '未分配'}｜${t.taskId}`,
        );
      }
      return lines.join('\n');
    }
    case 'get_task': {
      const res = await callDaemon(`/api/tasks/${encodeURIComponent(String(args.id || ''))}`);
      if (!res.ok) return toolError(`查询任务失败：${res.error || '未知错误'}`);
      const t = res.task;
      const lines = [
        `任务 ${t.taskId}（${t.status}）`,
        `- 标题：${t.title || '未记录'}`,
        `- 执行方：${t.assignedAgent || '未分配'}｜仓库：${t.repositoryId || '未记录'}`,
        `- 基准 Commit：${t.baseCommit || '未记录'}｜最新 Commit：${t.headCommit || '未记录'}`,
        `- 工作目录：${t.worktreePath || '未绑定'}｜分支：${t.branchName || '未记录'}`,
        `- 时间：创建 ${t.createdAt}｜更新 ${t.updatedAt}｜开始 ${t.startedAt || '未开始'}｜结束 ${t.completedAt || '未结束'}`,
      ];
      if (t.verificationResult) {
        lines.push(`- 验证：${t.verificationResult.status}（${t.verificationResult.verificationId}）`);
      }
      if (t.error) lines.push(`- 失败原因：${t.error}`);
      lines.push('- 状态历史：');
      for (const h of t.history || []) lines.push(`  · ${h.at} → ${h.status}${h.reason ? `（${h.reason}）` : ''}`);
      return lines.join('\n');
    }
    case 'transition_task': {
      const res = await callDaemon('/api/tasks/transition', {
        method: 'POST',
        body: { id: args.id, status: args.status, reason: args.reason || 'mcp' },
      });
      if (!res.ok) {
        const cur = res.task ? `当前状态：${res.task.status}` : '';
        return toolError(
          `状态推进被拒绝：${res.error || '未知错误'}${cur ? `（${cur}）` : ''}。只允许白名单内的转换，请按 created→queued→claimed→running→verifying→completed 的顺序推进。`,
        );
      }
      return `任务 ${res.task.taskId} 已推进到 ${res.task.status}（${res.task.updatedAt}）。`;
    }
    case 'get_review_trend': {
      const days = args.days || 14;
      if (args.save) {
        const res = await callDaemon(`/api/history/report?days=${days}`, { method: 'POST', body: {} });
        if (!res.ok) return `报告生成失败：${res.error || '未知错误'}`;
        return `趋势报告已落盘：${res.file}\n\n${res.markdown}`;
      }
      const res = await callDaemon(`/api/history/report?days=${days}`);
      return res.ok ? res.markdown : `趋势查询失败：${res.error || '未知错误'}`;
    }
    case 'list_agent_providers': {
      const res = await callDaemon('/api/providers');
      if (!res.ok) return `查询失败：${res.error || '未知错误'}`;
      const lines = res.providers.map(
        (p) =>
          `- ${p.name}（${p.label}）${p.available ? '可用' : '不可用'}${p.isDefault ? ' [默认]' : ''} — ${p.reason}`,
      );
      return `默认 provider：${res.default}\n${lines.join('\n')}`;
    }
    case 'get_change_context': {
      const res = await callDaemon('/api/context', { method: 'POST', body: args });
      if (!res.ok) return `上下文补全失败：${res.error || '未知错误'}`;
      if (!res.available) return `无法补全上下文：${res.reason}`;
      const head = `文件 ${res.file}，变更行 ${res.changedLines.join(', ')}（共 ${res.spans.length} 段）`;
      const imports = res.imports.length ? `\n相关导入：\n${res.imports.join('\n')}` : '';
      const symbols = res.symbols.length
        ? `\n变更所在符号：${res.symbols.map((s) => `${s.name}(L${s.line})`).join('、')}`
        : '';
      const body = res.excerpts.map((e) => e.text).join('\n...\n');
      return `${head}${imports}${symbols}\n\n${body}`;
    }
    case 'list_changes': {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 200);
      const status = String(args.status || 'all')
        .trim()
        .toLowerCase();
      if (!['all', 'pending', 'reviewed'].includes(status)) {
        return toolError(`status 仅支持 all / pending / reviewed，收到：${args.status}`);
      }
      // 变更列表与结论统计一起取，避免逐个 change 再查一次
      const repoQuery =
        args.repo !== undefined && args.repo !== null ? `&repo=${encodeURIComponent(String(args.repo))}` : '';
      const [changesRes, findingsRes] = await Promise.all([
        callDaemon(`/api/changes?limit=${limit}${repoQuery}`),
        callDaemon(`/api/findings?limit=500${repoQuery}`),
      ]);
      if (!changesRes.ok) return toolError(`查询变更失败：${changesRes.error || '未知错误'}`);
      const counts = new Map();
      if (findingsRes.ok) {
        for (const f of findingsRes.findings || []) {
          if (!f.changeId) continue;
          counts.set(f.changeId, (counts.get(f.changeId) || 0) + 1);
        }
      }
      const all = changesRes.changes || [];
      const rows = all.filter((c) => {
        if (status === 'reviewed') return counts.has(c.id);
        if (status === 'pending') return !counts.has(c.id);
        return true;
      });
      const hint = findingsRes.ok ? '' : '\n（结论统计不可用：findings 查询失败，状态列仅供参考）';
      return `${formatChangeList(rows, counts)}${hint}`;
    }
    case 'submit_findings': {
      const findings = normalizeFindingsArg(args.findings);
      if (!findings) return toolError('提交失败：findings 需为数组，或可解析为数组的 JSON 字符串。');
      if (!findings.length) return toolError('提交失败：findings 为空，没有可提交的结论。');
      if (!args.file) return toolError('提交失败：file 必填。');
      const body = { file: args.file, findings };
      if (args.changeId) body.changeId = String(args.changeId);
      if (args.repo !== undefined && args.repo !== null) body.repo = String(args.repo);
      const res = await callDaemon('/api/findings', { method: 'POST', body });
      if (!res.ok) {
        if (res.code === 'assistant_disabled') {
          return toolError(
            '提交失败：外部助手注入通道未开启（assistant.enabled=false）。请在 .zonghen/config.json 中设置 {"assistant":{"enabled":true}}，或设置环境变量 ZONGHEN_ASSISTANT_ENGINE=1 后重启 daemon。',
          );
        }
        return toolError(`提交失败：${res.error || '未知错误'}`);
      }
      const resolved = res.resolved ? `、自动闭环 ${res.resolved} 条` : '';
      return `已注入 ${res.file}：新增 ${res.created} 条、更新 ${res.updated} 条、跳过 ${res.skipped} 条${resolved}。\n${formatFindings(res.findings)}\n规则文件已回灌：${res.rulesPath}`;
    }
    default:
      return toolError(`未知工具：${name}`);
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) dispatch(line);
  }
});

async function dispatch(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'zonghen-review', version: '0.1.0' },
        },
      });
    }
    if (method === 'notifications/initialized' || method?.startsWith('notifications/')) {
      return;
    }
    if (method === 'tools/list') {
      return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      const out = await handleToolCall(name, args);
      const isError = Boolean(out && typeof out === 'object' && out.isError);
      const text = out && typeof out === 'object' ? out.text : out;
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(text) }], isError },
      });
    }
    if (method === 'ping') {
      return send({ jsonrpc: '2.0', id, result: {} });
    }
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported method: ${method}` } });
  } catch (err) {
    return send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: String(err?.message || err) },
    });
  }
}
