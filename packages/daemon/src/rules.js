import fs from 'node:fs';
import path from 'node:path';
import {
  FINDING_STATUS,
  RULES_MARKER_BEGIN,
  RULES_MARKER_END,
  renderFindingForAgent,
  severityRank,
} from '../../core/protocol.js';
import { samePath } from './repos.js';

const MAX_ITEMS_IN_RULES = 12;

/**
 * 把当前未处理的审查意见写成 Trae 可自动加载的项目规则。
 * 这是「Assistant 的意见 → Trae 的 agent」最稳定的单向通道：
 * .trae/rules/*.md 会在 Trae 的每个会话里被自动读取。
 *
 * 幂等：只替换标记区块，用户自己写的内容原样保留。
 */
export function renderRulesBlock(findings) {
  const open = findings
    .filter((f) => f.status === FINDING_STATUS.OPEN)
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || Number(b.ts) - Number(a.ts));

  const lines = [
    RULES_MARKER_BEGIN,
    '# 外部助手并行审查意见（自动生成，请勿手改本区块）',
    '',
    '你在写代码时，另一位审查者正在同步检查。以下问题**尚未修复**，请在后续改动中优先处理：',
    '',
  ];

  if (open.length === 0) {
    lines.push('当前无未处理的审查意见。');
  } else {
    for (const f of open.slice(0, MAX_ITEMS_IN_RULES)) {
      lines.push(renderFindingForAgent(f));
    }
    if (open.length > MAX_ITEMS_IN_RULES) {
      lines.push(`- ...另有 ${open.length - MAX_ITEMS_IN_RULES} 条，见审查面板`);
    }
  }

  lines.push(
    '',
    '硬性要求：',
    '1. 标记为 BLOCKER 的问题未修复前，不要提交 commit。',
    '2. 修复时只动相关行，不要顺带重构无关代码。',
    '3. 修复完成后在回复里逐条说明「问题 - 改法」。',
    '',
    '派单协作（纵横）：',
    '1. 用户说「领取派单」「有派单吗」「领个任务来做」时，先调用 MCP 工具 claim_dispatch_task 领取任务，拿到任务正文后直接开始执行，不要只复述任务内容。',
    '2. 同一任务已被领取（already_claimed）时不要重复执行；确实要重做才带 force=true。',
    '3. 执行完成后按任务要求汇报结果，必要时用 commit_gate 自查是否还有阻塞意见。',
    '',
    RULES_MARKER_END,
  );
  return lines.join('\n');
}

function writeBlock(target, findings) {
  const block = renderRulesBlock(findings);
  let existing = '';
  try {
    existing = fs.readFileSync(target, 'utf8');
  } catch {
    existing = '';
  }

  const beginIdx = existing.indexOf(RULES_MARKER_BEGIN);
  const endIdx = existing.indexOf(RULES_MARKER_END);
  let next;
  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    next = existing.slice(0, beginIdx) + block + existing.slice(endIdx + RULES_MARKER_END.length);
  } else {
    next = existing.trim().length > 0 ? `${existing.trimEnd()}\n\n${block}\n` : `${block}\n`;
  }

  const normalize = (s) => s.replace(/\r\n/g, '\n');
  // 内容等价时不落盘：否则每次 daemon 启动都会把受版本控制的规则文件重写成 LF，
  // 工作区长期显示为已修改，且会被下一次提交无意带进 commit
  if (existing && normalize(next) === normalize(existing)) return target;
  // 沿用已有文件的行尾风格（仓库检出通常是 CRLF），保证与 .git 记录一致
  // Windows 仓库 core.autocrlf=true，签出是 CRLF；若这里写 LF，git 会一直把规则文件判成脏
  const useCrlf = process.platform === 'win32' || existing.includes('\r\n');
  const finalText = useCrlf ? next.replace(/\r?\n/g, '\r\n') : next;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, finalText, 'utf8');
  return target;
}

/**
 * 规则回灌。
 * - 单仓库模式 / 未指定仓库：只写 <workspace>/<injectPath>（既有行为不变）；
 * - 协同区多仓库指定仓库：双写——仓库内 <repoRoot>/<injectPath>（只含该仓库意见，项目级生效）
 *   + 协同区汇总 <workspace>/<injectPath>（全量意见，供跨仓库协作参考）。
 * 返回主目标路径（字符串），保持旧调用方兼容；完整写入列表见 writeRulesFiles。
 */
export function writeRulesFile(config, store, options = {}) {
  const { written } = writeRulesFiles(config, store, options);
  return written[0];
}

/** 返回 { primary, written, repo, repoRoot }；written[0] 为主目标 */
export function writeRulesFiles(config, store, options = {}) {
  const repo = String(options.repo || '').trim() || null;
  const repoRoot = options.repoRoot ? path.resolve(String(options.repoRoot)) : null;
  const workspaceTarget = path.join(config.workspace, config.rules.injectPath);
  const sameAsWorkspace = repoRoot ? samePath(repoRoot, config.workspace) : true;

  if (repoRoot && !sameAsWorkspace) {
    const repoTarget = path.join(repoRoot, config.rules.injectPath);
    const repoFindings = store.listFindings(repo ? { repo } : { repo: null });
    writeBlock(repoTarget, repoFindings);
    writeBlock(workspaceTarget, store.listFindings({}));
    return {
      primary: repoTarget,
      written: [repoTarget, workspaceTarget],
      repo,
      repoRoot,
    };
  }

  writeBlock(workspaceTarget, store.listFindings({}));
  return { primary: workspaceTarget, written: [workspaceTarget], repo, repoRoot };
}
