/**
 * 崩溃恢复扫描（对应升级清单 9.4，R20 补齐错误分类）。
 *
 * 原则：只诊断、不擅自改状态。
 * - 不自动重派：重复派发会让两个 agent 同时改一份代码，比丢一次执行更糟；
 * - 不自动删除过期领取记录：claim.json 是「谁在什么时候干过这条任务」的唯一证据；
 * - 只把「需要人看一眼」的清单摊开，交给界面与用户决定回收还是放弃。
 *
 * R20：租约「无法确认」必须单独成一类。之前只要 claim 存在且没被判过期就算 running，
 * 于是缺字段 / 空串 / 非法格式 / 非法日历日期的 claim 全被当成「正在执行」，
 * 既不进人工关注列表，也让健康统计看不见它们。
 *
 * R21：能读到文件却读不懂内容，与「根本没有文件」是两件事。
 * 之前 readJson() 把所有异常统一返回 null，于是 claim 文件损坏（JSON 坏掉）或读取失败
 * （权限 / I/O / 同名目录）都被算成 unclaimed —— 等于告诉人「这活没人领」，
 * 而真相是「记录在那儿，但存疑」。这里把三种结果显式区分：missing / invalid_json / read_failed。
 *
 * R22：ENOENT 也不等于「文件本来就没有」。悬空符号链接、父目录不存在、路径中某段不是目录，
 * 报的都是 ENOENT。所以判定 missing 之前必须回查路径本身：lstat 说不存在、且父目录是正常目录，
 * 才算真的没领；链接断了或路径结构坏了，一律算 read_failed。
 */
import fs from 'node:fs';
import path from 'node:path';
import { LEASE_STATE, leaseStateOf } from './providers.js';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** claim 文件的读取结果：状态含义必须单一，调用方不用猜 */
export const CLAIM_READ = Object.freeze({
  MISSING: 'missing',
  VALID: 'valid',
  INVALID_JSON: 'invalid_json',
  READ_FAILED: 'read_failed',
});

/**
 * 读取 claim 文件并区分三种「拿不到 claim」的情形（R21）。
 *
 * - missing：文件确实不存在（只有 ENOENT 算），对应「没人领」；
 * - invalid_json：文件在，但解析不出 claim 对象，对应「记录存疑」；
 * - read_failed：文件在，但读不出来（权限、I/O、同名目录等），同样「记录存疑」。
 *
 * 后两种一律不能冒充 missing，否则恢复诊断会把损坏的领取记录报成未领取。
 */
/** claim 路径状态：ENOENT 只说明「按这个路径取不到东西」，不说明「本来就没有」 */
export const CLAIM_PATH_STATE = Object.freeze({
  ABSENT: 'absent',
  PRESENT: 'present',
  DANGLING_LINK: 'dangling_symlink',
  PARENT_MISSING: 'parent_missing',
  UNKNOWN: 'unknown',
});

/**
 * 回查 claim 路径的真实状态（R22）。
 *
 * 用 lstatSync 而不是 statSync：要检查链接本身，不能顺着链接的目标判断。
 * 只有「lstat 报不存在 + 父目录是正常目录」才是 ABSENT（真的没有领取记录）；
 * 悬空链接、父目录缺失、路径结构异常都不能算 missing。
 * R23：判断悬空链接只认 ENOENT，权限 / I/O / 链接循环等异常统一归 UNKNOWN（看不了 ≠ 没有）。
 */
export function claimPathState(file) {
  let lst = null;
  try {
    lst = fs.lstatSync(file);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return CLAIM_PATH_STATE.UNKNOWN;
  }
  if (lst) {
    if (!lst.isSymbolicLink()) return CLAIM_PATH_STATE.PRESENT;
    // 链接本身存在：顺着目标看一眼。
    // R23：statSync 抛异常不等于「目标不在」——EACCES / EPERM / EIO / ELOOP / ENOTDIR
    // 报的是「看不了」，不是「没有」。只有 ENOENT 才是悬空链接，其余一律保守归 UNKNOWN。
    try {
      fs.statSync(file);
      return CLAIM_PATH_STATE.PRESENT;
    } catch (err) {
      if (err && err.code === 'ENOENT') return CLAIM_PATH_STATE.DANGLING_LINK;
      return CLAIM_PATH_STATE.UNKNOWN;
    }
  }
  // lstat 说 ENOENT：还要区分「文件不在」与「父目录不在」
  try {
    const parent = path.dirname(file);
    const st = fs.statSync(parent);
    return st.isDirectory() ? CLAIM_PATH_STATE.ABSENT : CLAIM_PATH_STATE.UNKNOWN;
  } catch (err) {
    if (err && err.code === 'ENOENT') return CLAIM_PATH_STATE.PARENT_MISSING;
    return CLAIM_PATH_STATE.UNKNOWN;
  }
}

export function readClaimFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      // R22：ENOENT 不必然是「没有文件」——悬空链接、父目录缺失报的是同一个码
      const pathState = claimPathState(file);
      if (pathState === CLAIM_PATH_STATE.ABSENT) {
        return { status: CLAIM_READ.MISSING, claim: null, error: null };
      }
      return { status: CLAIM_READ.READ_FAILED, claim: null, error: pathState };
    }
    return { status: CLAIM_READ.READ_FAILED, claim: null, error: (err && err.code) || 'read_failed' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { status: CLAIM_READ.INVALID_JSON, claim: null, error: (err && err.name) || 'syntax_error' };
  }
  // 「合法 JSON 但不是对象」（例如 null / 数字 / 字符串）同样不是可用 claim，按内容不可用处理
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: CLAIM_READ.INVALID_JSON, claim: null, error: 'not_an_object' };
  }
  return { status: CLAIM_READ.VALID, claim: parsed, error: null };
}

/** 把读取结果翻译成恢复状态：missing 才是 unclaimed，其余异常走 unverifiable */
function stateOfRead(read) {
  if (read.status === CLAIM_READ.MISSING) {
    return { state: 'unclaimed', leaseState: null, leaseReason: null };
  }
  if (read.status === CLAIM_READ.INVALID_JSON) {
    return { state: 'unverifiable', leaseState: LEASE_STATE.UNVERIFIABLE, leaseReason: 'invalid_json' };
  }
  if (read.status === CLAIM_READ.READ_FAILED) {
    return { state: 'unverifiable', leaseState: LEASE_STATE.UNVERIFIABLE, leaseReason: 'read_failed' };
  }
  return recoveryStateOf(read.claim);
}

/**
 * 不可验证原因的可读文案。
 * 与 providers.js 内部 LEASE_UNVERIFIABLE_HINT 同义，此处单独维护一份只读映射，
 * 避免为了展示而把 providers 的内部常量导出去动租约核心代码。
 */
const LEASE_REASON_LABEL = {
  no_claim: '没有领取记录',
  missing: '缺少 leaseExpiresAt',
  format_or_timezone: '时间格式非法或缺少时区',
  invalid_calendar: '日期在日历上不存在或时区偏移非法',
  out_of_range: '时间超出合理范围',
  // R21：文件层面的异常，与租约时间无关，不能混进「过期」或「未领取」
  invalid_json: 'claim 文件内容不是合法 JSON',
  read_failed: 'claim 文件读取失败',
};

export function leaseReasonLabel(reason) {
  if (!reason) return null;
  return LEASE_REASON_LABEL[reason] || '租约时间无法验证';
}

/**
 * 判定一条任务的恢复状态（R20）。
 *
 * 优先级：
 * 1. 没有 claim -> unclaimed
 * 2. claim.done -> completed（完成态优先于租约字段有效性：活干完了就是干完了）
 * 3. 之后严格跟随 leaseStateOf()：只有 VALID 才是 running，EXPIRED 才是 expired，
 *    其余（缺失 / 空 / 格式非法 / 日历非法 / 超范围）一律 unverifiable。
 *
 * unverifiable 既不能冒充 running，也不能被改写成 expired —— 后者是「确认已到期」，
 * 而这里只是「无法确认」，两者对人的决策含义完全不同。
 */
export function recoveryStateOf(claim) {
  if (!claim) return { state: 'unclaimed', leaseState: null, leaseReason: null };
  if (claim.done) return { state: 'completed', leaseState: LEASE_STATE.DONE, leaseReason: null };
  const lease = leaseStateOf(claim);
  const leaseReason = lease.reason || null;
  if (lease.state === LEASE_STATE.VALID) {
    return { state: 'running', leaseState: lease.state, leaseReason: null };
  }
  if (lease.state === LEASE_STATE.EXPIRED) {
    return { state: 'expired', leaseState: lease.state, leaseReason };
  }
  return { state: 'unverifiable', leaseState: lease.state || LEASE_STATE.UNVERIFIABLE, leaseReason };
}

/**
 * 扫描派单目录，给出重启后需要恢复的现状。
 * @returns {{at:string,total:number,counts:object,tasks:Array,needsAttention:Array}}
 */
export function scanDispatchRecovery(config) {
  const dir = path.join(config.dataDir, 'dispatch');
  const at = new Date().toISOString();
  // 每条任务只计入一个状态：unverifiable 独立计数，不摊到 running 也不摊到 expired
  const counts = { unclaimed: 0, running: 0, expired: 0, completed: 0, unverifiable: 0 };
  const tasks = [];
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.md'));
  } catch {
    // 还没派过任务：空报告而不是报错，daemon 启动路径不该因缺目录失败
    return { at, total: 0, counts, tasks, needsAttention: [] };
  }

  for (const name of names) {
    const id = name.replace(/\.md$/, '');
    // R21：先分清「没有文件」和「文件读不出来」，再谈租约
    const read = readClaimFile(path.join(dir, `${id}.claim.json`));
    const claim = read.claim;
    const wt = readJson(path.join(dir, `${id}.wt.json`));
    const { state, leaseState, leaseReason } = stateOfRead(read);
    counts[state] += 1;

    const item = {
      id,
      state,
      // claimStatus 记录读取结论，leaseState / leaseReason 解释「为什么进不了 running」
      claimStatus: read.status,
      leaseState,
      leaseReason,
      claimedBy: claim?.claimedBy || claim?.agent || null,
      claimedAt: claim?.claimedAt || null,
      leaseExpiresAt: claim?.leaseExpiresAt || null,
      attempt: claim?.attempt || 0,
      // 目录不在了也要报出来：绑定失效的执行方会回主工作区乱改
      worktreeDir: wt?.dir || null,
      worktreeMissing: Boolean(wt?.dir) && !fs.existsSync(wt.dir),
      worktreeError: wt?.error || null,
    };
    tasks.push(item);
  }

  const needsAttention = tasks.filter(
    (t) => t.state === 'expired' || t.state === 'unverifiable' || t.worktreeMissing || t.worktreeError,
  );
  return { at, total: tasks.length, counts, tasks, needsAttention };
}

/**
 * 把恢复报告写成一句人能读的摘要，给启动日志用。
 * 没有需要处理的事项时返回空串，避免日志噪声。
 * R20：不可验证必须与过期分开表述，不能写成「已过期」。
 */
export function summarizeRecovery(report) {
  if (!report || !report.total) return '';
  const { counts, needsAttention } = report;
  const base =
    `派单恢复扫描：共 ${report.total} 条（完成 ${counts.completed}、执行中 ${counts.running}、` +
    `待领取 ${counts.unclaimed}、租约过期 ${counts.expired}、租约不可验证 ${counts.unverifiable}）`;
  if (!needsAttention.length) return base;
  const detail = needsAttention
    .slice(0, 5)
    .map((t) => {
      let lease = '';
      if (t.state === 'expired') lease = ' 租约过期';
      else if (t.state === 'unverifiable') {
        const why = leaseReasonLabel(t.leaseReason);
        lease = why ? ` 租约不可验证（${why}）` : ' 租约不可验证';
      }
      const missing = t.worktreeMissing ? ' 工作目录丢失' : '';
      return `${t.id}${lease}${missing}`;
    })
    .join('；');
  const more = needsAttention.length > 5 ? ` 等 ${needsAttention.length} 条` : '';
  return `${base}；需处理：${detail}${more}`;
}
