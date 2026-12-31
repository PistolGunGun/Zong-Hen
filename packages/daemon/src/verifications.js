/**
 * 统一验证台账（对应升级清单第八阶段「验证结果必须可追踪」）。
 *
 * 设计取舍：
 * - 追加写 JSONL，不引入数据库。验证记录只增不改，天然适合 append；
 * - 记录必须带 commit：没有 commit 的「测试通过」说明不了通过的是哪一版代码；
 * - 状态枚举固定，超时和取消必须与失败区分，否则「跑崩了」会被当成「测试不通过」误导修复方向。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gitRun, verifyIn, worktreePathOf } from './worktree.js';

export const VERIFY_STATUS = {
  PASSED: 'passed',
  FAILED: 'failed',
  SKIPPED: 'skipped',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
};

export const VERIFY_STATUSES = Object.values(VERIFY_STATUS);

function ledgerPath(config) {
  return path.join(config.dataDir, 'verifications.jsonl');
}

/** 取当前 HEAD 作为验证绑定提交；非 git 仓库如实返回 null，不编造提交号 */
export async function headCommitOf(cwd) {
  if (!cwd) return null;
  try {
    const res = await gitRun(cwd, ['rev-parse', 'HEAD']);
    if (!res || res.code !== 0) return null;
    return String(res.stdout || '').trim() || null;
  } catch {
    return null;
  }
}

/**
 * 把一次 verifyIn 结果归一到台账状态。
 * 退出码 124 是 runSpawn 约定的超时，必须单列，否则会被算成普通失败。
 */
export function statusOf(result) {
  if (!result) return VERIFY_STATUS.FAILED;
  if (result.skipped) return VERIFY_STATUS.SKIPPED;
  const results = Array.isArray(result.results) ? result.results : [];
  if (results.some((r) => r.code === 124)) return VERIFY_STATUS.TIMEOUT;
  return result.ok ? VERIFY_STATUS.PASSED : VERIFY_STATUS.FAILED;
}

/** 追加一条验证记录，返回落盘后的记录（含 verificationId） */
export function recordVerification(config, record = {}) {
  const entry = {
    verificationId: record.verificationId || crypto.randomUUID(),
    taskId: record.taskId || null,
    commit: record.commit || null,
    cwd: record.cwd || null,
    commands: (record.commands || []).map((c) => (typeof c === 'string' ? c : c.name || c.command)).filter(Boolean),
    exitCodes: record.exitCodes || [],
    stdout: String(record.stdout || '').slice(0, 8000),
    stderr: String(record.stderr || '').slice(0, 8000),
    startedAt: record.startedAt || null,
    completedAt: record.completedAt || new Date().toISOString(),
    durationMs: Number(record.durationMs) || 0,
    status: VERIFY_STATUSES.includes(record.status) ? record.status : VERIFY_STATUS.FAILED,
    note: record.note || null,
  };
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.appendFileSync(ledgerPath(config), `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

/** 按 taskId / commit 查验证记录，最新的在前 */
export function listVerifications(config, options = {}) {
  const limit = Math.min(Number(options.limit) || 20, 200);
  let raw = '';
  try {
    raw = fs.readFileSync(ledgerPath(config), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // 半行（进程被杀时可能写坏最后一行）直接跳过，不让一条脏数据拖垮查询
    }
    if (options.taskId && row.taskId !== options.taskId) continue;
    if (options.commit && row.commit !== options.commit) continue;
    out.push(row);
  }
  return out.slice(-limit).reverse();
}

export function getVerification(config, verificationId) {
  if (!verificationId) return null;
  const rows = listVerifications(config, { limit: 200 });
  return rows.find((r) => r.verificationId === verificationId) || null;
}

/**
 * 跑一次验证并落台账：任务完成前由协调系统调用，作为「不是 Agent 自己说通过」的证据。
 */
export async function verifyAndRecord(config, options = {}) {
  const taskId = options.taskId ? String(options.taskId) : null;
  const cwd = taskId
    ? worktreePathOf(config, taskId, options.repo || null)
    : options.repoRoot
      ? path.resolve(options.repoRoot)
      : config.workspace;
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const result = await verifyIn(config, taskId, options);
  const commands = config.verify.commands || [];
  const commit = options.commit || (await headCommitOf(result.cwd || cwd));
  return recordVerification(config, {
    taskId,
    commit,
    cwd: result.cwd || cwd,
    commands,
    exitCodes: (result.results || []).map((r) => r.code),
    stdout: (result.results || []).map((r) => `# ${r.name}\n${r.output}`).join('\n'),
    stderr: '',
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    status: statusOf(result),
    note: result.skipped ? result.note : null,
  });
}