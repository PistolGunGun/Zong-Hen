import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { resolveLaunchTarget } from './win-launch.js';
import { pidAlive } from './daemon-lock.js';

export { resolveLaunchTarget };
import { makeId } from '../../core/protocol.js';
import { createWorktree, gitRun } from './worktree.js';
import { getVerification } from './verifications.js';
import { createTask, ensureTaskStatus, getTask, patchTask, TASK_STATUS } from './tasks.js';

/**
 * 多 agent provider 抽象。
 *
 * 现状：审查结论要落地成「下一步动作」，执行者可能是 Trae、Claude Code、Codex，
 * 也可能是人。差异只在两处——能不能被探测到、用什么命令唤醒。
 * 因此这里只抽象这两件事，任务文件的读写与落盘规则保持统一，
 * 新增 provider 只需在 PROVIDERS 里加一项，不动 daemon 其它代码。
 */

function whichSync(bin) {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const res = spawnSync(cmd, [bin], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    if (res.status === 0) {
      const first = String(res.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (first) return first;
    }
  } catch {
    /* 探测失败按不可用处理 */
  }
  return null;
}

/**
 * PATH 之外再找一遍常见安装位置。
 *
 * 现实问题：Trae CN 的 `trae-cn.cmd` 只落在 `%LOCALAPPDATA%\Programs\Trae CN\bin`，
 * 装完不写进用户 PATH，导致 `where trae-cn` 扑空、provider 被判成「未探测到」、
 * 唤醒命令没人执行——派单就成了写完文件之后彻底静默。
 * 这里按已知目录形态补探测，命中后连绝对路径一起返回，唤醒时直接用。
 */
function probeInstallRoots(bin) {
  const roots = [];
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  for (const base of [path.join(localAppData, 'Programs'), programFiles, programFilesX86]) {
    if (!base || !fs.existsSync(base)) continue;
    let names = [];
    try {
      // 只取名字、再逐个校验文件：安装器常把 Programs\\<产品名> 造成 junction，
      // Dirent.isDirectory() 对软链会返回 false，按类型过滤会漏掉这类安装。
      names = fs.readdirSync(base);
    } catch {
      continue;
    }
    const clue = bin.toLowerCase().slice(0, 4);
    for (const name of names) {
      // 只看名字里带 bin 名字线索的目录，避免把整个驱动器扫一遍
      if (!name.toLowerCase().includes(clue)) continue;
      roots.push(path.join(base, name, 'bin'), path.join(base, name));
    }
  }
  // R09：优先解析官方 .exe 入口；.cmd/.bat 交给 resolveLaunchTarget 做参数桥接或明确拒绝
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const root of roots) {
    for (const ext of exts) {
      const candidate = path.join(root, bin + ext);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function resolveBin(bin) {
  return whichSync(bin) || probeInstallRoots(bin);
}

/**
 * 命令预览用的单行文本处理（R09）。
 *
 * 注意：这个函数**只服务于界面展示与审计留痕**，产出的字符串永远不会被交给 shell 执行。
 * 执行路径一律走 buildProviderLaunch() 的结构化 { executable, args }，见 runLauncher。
 */
function quote(text, maxLen = 300) {
  return String(text || '')
    .replace(/"/g, '\\"')
    .replace(/\s+/g, ' ')
    .slice(0, maxLen);
}

/** 等价命令行的展示形态（仅展示）：参数按需要加引号，便于人读，不参与执行 */
function previewCommand(executable, args) {
  const parts = [executable, ...(args || [])].map((value) => {
    const text = String(value ?? '');
    return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
  });
  return parts.join(' ');
}

/**
 * 唤醒提示词（R07）：必须带任务 ID、任务正文、Worktree 路径和硬约束。
 * 只给标题等于让 Agent 自己找活干，它就会回主仓库改代码——隔离只剩协议层。
 */
function renderWakePrompt(task) {
  const lines = [
    `任务 ID：${task.id}`,
    `任务标题：${task.title || task.id}`,
    `工作目录（必须在此执行）：${task.worktree?.dir || '未绑定'}`,
  ];
  if (task.worktree?.branch) lines.push(`任务分支：${task.worktree.branch}`);
  if (task.worktree?.baseCommit) lines.push(`基准 Commit：${task.worktree.baseCommit}`);
  if (task.file) lines.push(`任务文件：${task.file}`);
  if (task.body) lines.push('', '任务正文：', task.body);
  lines.push(
    '',
    `约束：只允许在 ${task.worktree?.dir || '指定工作目录'} 内修改文件；禁止切换回主工作区或向主分支提交；完成后按协议回执。`,
  );
  return lines.join('\n');
}

const PROVIDERS = {
  trae: {
    label: 'Trae',
    bins: ['trae-cn', 'trae'],
    // R09：结构化启动配置。可执行文件与参数分离，任务文件路径只作为普通 argv 元素，
    // 不再拼成 `"bin" "file"` 这样的命令行字符串交给 shell 二次解释。
    launch: ({ file }) => ({ args: [String(file || '')] }),
    // 仅供界面展示与审计的等价命令行，任何执行路径都不得使用
    preview: ({ file }) => previewCommand('trae-cn', [String(file || '')]),
  },
  'claude-code': {
    label: 'Claude Code',
    bins: ['claude'],
    // 提示词整体作为一个 argv 元素传入：正文里的 $() / 反引号 / ; / && 都只是普通字符
    launch: ({ task }) => ({ args: ['-p', String(task || '')] }),
    preview: ({ task }) => previewCommand('claude', ['-p', quote(task, 4000)]),
  },
  codex: {
    label: 'Codex CLI',
    bins: ['codex'],
    launch: ({ task }) => ({ args: ['exec', String(task || '')] }),
    preview: ({ task }) => previewCommand('codex', ['exec', quote(task, 4000)]),
  },
  manual: {
    label: '人工处理',
    bins: [],
    preview: () => null,
    // 人工处理没有可执行入口：不定义 launch，wakeTask 直接回 no_wake_command
    launch: null,
  },
};

function providerNames() {
  return Object.keys(PROVIDERS);
}

function resolveProviderName(config, name) {
  const requested = name || config?.providers?.default || 'trae';
  return PROVIDERS[requested] ? requested : null;
}

function describeProvider(name) {
  const def = PROVIDERS[name];
  if (!def) return null;
  let resolved = null;
  let bin = null;
  for (const candidate of def.bins) {
    resolved = resolveBin(candidate);
    if (resolved) {
      bin = candidate;
      break;
    }
  }
  return {
    name,
    label: def.label,
    // manual 恒可用：它不依赖外部命令
    available: def.bins.length === 0 ? true : Boolean(resolved),
    bin,
    path: resolved,
    reason:
      def.bins.length === 0 ? '无需外部命令' : resolved ? `已找到 ${bin}` : `未在 PATH 中找到 ${def.bins.join(' / ')}`,
  };
}

export function listProviders(config) {
  const current = resolveProviderName(config, null) || 'manual';
  return {
    default: current,
    providers: providerNames().map((name) => ({
      ...describeProvider(name),
      isDefault: name === current,
    })),
  };
}

/** 归一化目标文件：接口既可传 file（单值/数组），也可传 files（数组） */
function targetFilesOf(task) {
  const raw = [];
  const push = (v) => {
    if (!v) return;
    if (Array.isArray(v)) v.forEach(push);
    else raw.push(String(v).trim());
  };
  push(task?.file);
  push(task?.files);
  return raw.filter(Boolean).filter((v, i) => raw.indexOf(v) === i);
}

function renderTaskDoc(task) {
  const files = targetFilesOf(task);
  const lines = [`# ${task.title}`, '', task.body || ''];
  // 目标文件必须进任务文件：编方（Trae 等）靠它定位改动范围，缺了就等于没有验收边界
  if (files.length) {
    lines.push('', '## 目标文件', '');
    for (const f of files) lines.push(`- ${f}`);
  }
  lines.push('');
  if (task.repo) lines.push(`- 仓库：${task.repo}`);
  // Worktree 绑定必须写进任务正文：只建目录而让执行方在主工作区改代码，隔离等于没做
  if (task.worktree?.dir) {
    lines.push(
      `- 工作目录（必须在此执行）：${task.worktree.dir}`,
      `- 任务分支：${task.worktree.branch || `assistant/${task.id || ''}`}`,
      `- 基准 Commit：${task.worktree.baseCommit || '未记录'}`,
      '- 只允许在该工作目录内修改文件，禁止直接改主工作区或向主分支提交',
    );
  }
  if (files.length) lines.push(`- 目标文件：${files.join('、')}`);
  if (task.severity) lines.push(`- 严重级别：${task.severity}`);
  if (task.changeId) lines.push(`- 关联变更：${task.changeId}`);
  // 任务级验证要求（R05）：全局 requireVerification=false 也不得覆盖任务自身声明的强制验证
  if (task.requireVerification === true) {
    lines.push(
      '- 必须验证：是',
      '- 完成回执必须绑定 passed 状态的 verificationId，且 verificationId 记录的 commit 必须等于 finalCommit',
    );
  }
  lines.push(
    `- provider：${task.providerName || task.provider || '默认'}`,
    `- 来源：${task.from || 'assistant'}`,
    `- 创建时间：${new Date().toISOString()}`,
    '',
  );
  return lines.join('\n');
}

/**
 * 落一个任务文件，并给出「如何唤醒对应 agent」的建议命令。
 * 注意：本函数不执行外部命令，只做可见的准备动作——是否真的拉起 agent 由调用方决定。
 */
export function dispatchTask(config, task) {
  if (!task?.title) throw new Error('title 必填');
  const name = resolveProviderName(config, task.provider);
  if (!name) {
    throw new Error(`未知 provider：${task.provider}（可选：${providerNames().join(' / ')}）`);
  }
  const dir = path.join(config.dataDir, 'dispatch');
  fs.mkdirSync(dir, { recursive: true });
  const id = makeId('t');
  const file = path.join(dir, `${id}.md`);
  fs.writeFileSync(file, renderTaskDoc({ ...task, id, providerName: name }), 'utf8');

  const def = PROVIDERS[name];
  const info = describeProvider(name);
  // 派单时给出的「建议唤醒命令」也必须带完整上下文（R07）：
  // 只给标题，人工复制执行时 Agent 就不知道要在哪个 Worktree 干活。
  const suggestPrompt = renderWakePrompt({ id, title: task.title, body: task.body, file, worktree: task.worktree });
  // 任务台账同步：派单成功即进入 queued，方便按状态统计「有多少活还没人干」
  const ledgerError = syncTaskLedger(config, () => {
    if (!getTask(config, id)) {
      createTask(config, {
        taskId: id,
        taskType: 'dispatch',
        title: task.title,
        repositoryId: task.repo || null,
        repoPath: task.rootPath || null,
        assignedAgent: name,
        baseCommit: task.baseCommit || null,
      });
    }
    ensureTaskStatus(config, id, TASK_STATUS.QUEUED, { reason: 'dispatch' });
  });
  return {
    id,
    file,
    provider: name,
    label: def.label,
    providerAvailable: info.available,
    providerPath: info.path,
    wake: def.preview({ file, task: suggestPrompt }),
    wakeReady: Boolean(info.path) && Boolean(def.launch),
    ...(ledgerError ? { ledgerError } : {}),
  };
}

/**
 * 台账同步统一兜底：台账写失败不能让派单主链路崩掉，但也不能装作没发生。
 * 返回错误字符串并由调用方透出，界面上能看到「任务记了，台账没记上」。
 */
function syncTaskLedger(config, fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return String(err?.message || err);
  }
}

/** 唤醒结果落在任务旁边，界面据此显示「已唤醒 / 未唤醒」。 */
function wakeStatePath(dir, id) {
  return path.join(dir, `${id}.wake.json`);
}

function readWakeState(dir, id) {
  try {
    return JSON.parse(fs.readFileSync(wakeStatePath(dir, id), 'utf8'));
  } catch {
    return null;
  }
}

/** 领取记录落在任务旁边：谁在什么时候把任务取走，避免同一任务被两个 agent 各执行一遍。 */
function claimStatePath(dir, id) {
  return path.join(dir, `${id}.claim.json`);
}

/**
 * Worktree 绑定落在任务旁边（<id>.wt.json）。
 * 只建目录不绑定，执行方就会回主工作区改代码，隔离等于没做——所以绑定是任务的一部分，不是可选装饰。
 */
function worktreeStatePath(dir, id) {
  return path.join(dir, `${id}.wt.json`);
}

export function readWorktreeState(config, id) {
  const safeId = String(id || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(worktreeStatePath(path.join(config.dataDir, 'dispatch'), safeId), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

/** 绑定 + 实时存在性校验：任务超时/取消/目录被手删，都要能在这里看出来 */
export function worktreeStateOf(config, id) {
  const state = readWorktreeState(config, id);
  if (!state) return null;
  const exists = Boolean(state.dir) && fs.existsSync(state.dir);
  return { ...state, exists, missing: !exists };
}

/**
 * 为任务创建专属分支与 Worktree，并把路径绑定到任务。
 * 失败不做静默降级：抛错并在侧车文件里留下失败记录，界面与日志能看到「这个任务没有隔离成功」。
 */
export async function bindWorktreeToTask(config, { id, repo, baseRef = 'HEAD', repoRoot } = {}) {
  const safeId = String(id || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) throw new Error('id 必填');
  const dir = path.join(config.dataDir, 'dispatch');
  fs.mkdirSync(dir, { recursive: true });
  const file = worktreeStatePath(dir, safeId);
  const existing = readWorktreeState(config, safeId);
  if (existing?.dir && fs.existsSync(existing.dir)) {
    return { ...existing, exists: true, reused: true };
  }
  let created;
  try {
    created = await createWorktree(config, safeId, baseRef, { repo, repoRoot });
  } catch (err) {
    // 失败要留痕：否则界面只看到「任务已派发」，不知道隔离没生效
    const failed = {
      id: safeId,
      repo: repo || null,
      dir: null,
      branch: null,
      baseRef,
      baseCommit: null,
      createdAt: new Date().toISOString(),
      error: String(err?.message || err),
    };
    fs.writeFileSync(file, JSON.stringify(failed, null, 2), 'utf8');
    throw err;
  }
  // 基准 commit 用实际 HEAD 落盘：分支后续会动，只有 commit 能作为「从哪儿开始改」的证据
  let baseCommit = null;
  try {
    const rev = await gitRun(created.dir, ['rev-parse', 'HEAD']);
    if (rev.code === 0) baseCommit = rev.stdout.trim();
  } catch {
    /* 取不到 HEAD 不影响绑定，baseCommit 保持 null 而不是编一个 */
  }
  const state = {
    id: safeId,
    repo: created.repo || null,
    rootPath: created.rootPath || null,
    dir: created.dir,
    branch: created.branch,
    baseRef: created.baseRef,
    baseCommit,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
  writeWorktreeIntoTaskDoc(config, safeId, state);
  return { ...state, exists: true, reused: false };
}

/**
 * 把工作目录写进已生成的任务文档。
 * 任务文档是先于 worktree 生成的，只在侧车里绑定等于没告诉执行方——它读的是 md。
 */
function writeWorktreeIntoTaskDoc(config, id, wt) {
  const taskFile = path.join(config.dataDir, 'dispatch', `${id}.md`);
  let text = '';
  try {
    text = fs.readFileSync(taskFile, 'utf8');
  } catch {
    return false;
  }
  const block = [
    `- 工作目录（必须在此执行）：${wt.dir}`,
    `- 任务分支：${wt.branch || `assistant/${id}`}`,
    `- 基准 Commit：${wt.baseCommit || '未记录'}`,
    '- 只允许在该工作目录内修改文件，禁止直接改主工作区或向主分支提交',
  ];
  // 重新绑定时先摘掉旧的隔离说明，避免文档里同时出现两个工作目录
  const kept = text
    .split('\n')
    .filter(
      (line) =>
        !/^- (工作目录（必须在此执行）|任务分支：|基准 Commit：|只允许在该工作目录内修改文件)/.test(line.trim()),
    );
  const idx = kept.findIndex((line) => line.startsWith('- provider：'));
  if (idx >= 0) kept.splice(idx, 0, ...block);
  else kept.push(...block);
  try {
    fs.writeFileSync(taskFile, kept.join('\n'), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function readClaimState(dir, id) {
  try {
    return JSON.parse(fs.readFileSync(claimStatePath(dir, id), 'utf8'));
  } catch {
    return null;
  }
}

/** 领取令牌：回执必须带同一个令牌，防止「别人领了这条任务，我替他收口」。 */
function newClaimToken() {
  return crypto.randomBytes(8).toString('hex');
}

/** 默认租约：30 分钟。超时未续租视为执行侧失联，可被安全回收。 */
const DEFAULT_LEASE_MS = 30 * 60 * 1000;

function leaseMsOf(config) {
  const raw = Number(config?.dispatch?.leaseMs);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_LEASE_MS;
}

/**
 * 租约状态三态（R18）。
 *
 * 旧实现 isLeaseExpired() 把「leaseExpiresAt 缺失 / 空 / 非法」一律当成「未过期」返回 false，
 * 于是无法确认有效性的 claim 反而拿到了与有效租约相同的权限：可以继续续租、可以提交回执，
 * 回收机制等于对它失效。这里把「无法确认」单独拎出来，禁止它冒充有效租约。
 *
 *  - valid：租约时间合法且未到期，按正常规则处理；
 *  - expired：租约时间合法但已到期（含「到期时刻 == 当前时刻」），旧持有者不得再操作；
 *  - unverifiable：缺失 / 空 / 非字符串 / 格式非法 / 超出合理时间范围，
 *    既不算有效，也不算「确认过期」，一律禁止依赖租约有效性的所有权操作。
 */
export const LEASE_STATE = Object.freeze({
  VALID: 'valid',
  EXPIRED: 'expired',
  UNVERIFIABLE: 'unverifiable',
  DONE: 'done',
});

/** 合理时间范围：早于 2000 年或晚于当前时间 10 年，都视为不可验证的时间戳 */
const LEASE_MIN_MS = Date.parse('2000-01-01T00:00:00.000Z');
const LEASE_MAX_AHEAD_MS = 10 * 365 * 24 * 60 * 60 * 1000;
/** 必须带时区（Z 或 ±hh:mm），且各字段都进捕获组，便于逐项做日历语义校验 */
const LEASE_ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year, month) {
  const table = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month === 2 && isLeapYear(year)) return 29;
  return table[month - 1];
}

/**
 * 严格解析租约时间戳（R18 补充修复）。
 *
 * 不能只用正则 + `Date.parse()`：JS 会把日历上不存在的日期静默归一化，
 * `2027-02-30T00:00:00.000Z` 会变成 3 月 2 日、`2027-02-29` 变成 3 月 1 日，
 * 归一化后的时刻仍在合理范围内，非法租约就会被判成 valid 并拿到所有权权限。
 *
 * 这里逐字段校验（闰年、月天数、时分秒、UTC 偏移），再用反向字段比对兜底，
 * 任何一项对不上都返回 null，由调用方统一判为 unverifiable。
 *
 * @returns {number|null} UTC 毫秒时间戳；无法严格验证时返回 null
 */
function parseLeaseTimestamp(text) {
  const m = text.match(LEASE_ISO_PATTERN);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fraction = m[7];
  const zone = m[8];

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const ms = fraction ? Number(fraction.padEnd(3, '0')) : 0;

  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const sign = zone[0] === '-' ? -1 : 1;
    const offHour = Number(zone.slice(1, 3));
    const offMinute = Number(zone.slice(4, 6));
    // ISO 8601 允许的最大偏移是 ±14:00，且 14 小时只能是整点
    if (offHour > 14 || offMinute > 59) return null;
    if (offHour === 14 && offMinute !== 0) return null;
    offsetMinutes = sign * (offHour * 60 + offMinute);
  }

  const base = new Date(0);
  base.setUTCFullYear(year, month - 1, day);
  base.setUTCHours(hour, minute, second, ms);
  const localMs = base.getTime();
  const utcMs = localMs - offsetMinutes * 60_000;

  // 反向校验：换算回原时区后各字段必须与输入完全一致，防止任何形式的溢出
  const back = new Date(utcMs + offsetMinutes * 60_000);
  if (
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month - 1 ||
    back.getUTCDate() !== day ||
    back.getUTCHours() !== hour ||
    back.getUTCMinutes() !== minute ||
    back.getUTCSeconds() !== second ||
    back.getUTCMilliseconds() !== ms
  ) {
    return null;
  }
  return utcMs;
}

/**
 * 统一的租约判定入口。所有调用方必须走这里，禁止各自实现过期逻辑（R18-D）。
 * @returns {{state: string, expiresAt: number|null, reason: string|null, raw: unknown}}
 */
export function leaseStateOf(claim, now = Date.now()) {
  const raw = claim && typeof claim === 'object' ? claim.leaseExpiresAt : undefined;
  if (!claim || typeof claim !== 'object') {
    return { state: LEASE_STATE.UNVERIFIABLE, expiresAt: null, reason: 'no_claim', raw };
  }
  // 已完成的任务不再需要租约，也不再因为时间字段被判成「过期」而卡住回执幂等路径
  if (claim.done) return { state: LEASE_STATE.DONE, expiresAt: null, reason: null, raw };
  if (typeof raw !== 'string' || !raw.trim()) {
    return { state: LEASE_STATE.UNVERIFIABLE, expiresAt: null, reason: 'missing', raw };
  }
  const text = raw.trim();
  if (!LEASE_ISO_PATTERN.test(text)) {
    return { state: LEASE_STATE.UNVERIFIABLE, expiresAt: null, reason: 'format_or_timezone', raw };
  }
  const ms = parseLeaseTimestamp(text);
  if (ms === null) {
    /**
     * 结构合法但日历语义不成立（2027-02-30 / 2027-04-31 / 非闰年 2027-02-29 / 非法偏移）：
     * 这类值 Date.parse 会归一化成另一个时刻，绝不能拿来当有效租约。
     */
    return { state: LEASE_STATE.UNVERIFIABLE, expiresAt: null, reason: 'invalid_calendar', raw };
  }
  if (ms < LEASE_MIN_MS || ms > now + LEASE_MAX_AHEAD_MS) {
    return { state: LEASE_STATE.UNVERIFIABLE, expiresAt: null, reason: 'out_of_range', raw };
  }
  // 边界：到期时刻等于当前时刻即视为已到期（到期即失效），避免两个进程在等号上各判一次
  if (now >= ms) return { state: LEASE_STATE.EXPIRED, expiresAt: ms, reason: 'expired', raw };
  return { state: LEASE_STATE.VALID, expiresAt: ms, reason: null, raw };
}

/** 只有「确认已到期」才算过期；unverifiable 不算过期，但也不能当有效租约用 */
function isLeaseExpired(claim) {
  return leaseStateOf(claim).state === LEASE_STATE.EXPIRED;
}

/**
 * 原子写 JSON：先写同目录临时文件再 rename 覆盖。
 *
 * 领取记录必须整文件替换——半截 JSON 会被下一次读取当成「没人领」，
 * 等于放开重复执行；直接覆盖写也有同样的窗口。
 */
const CONTENTION_ERRNOS = new Set(['EPERM', 'EACCES', 'EBUSY']);

function writeJsonAtomic(file, payload) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  try {
    /**
     * Windows 上 rename 覆盖目标时若目标正被其他进程打开会返回 EPERM/EBUSY，
     * 这是「正好撞上」的瞬时冲突，不是数据错误：短重试即可，重试仍失败才向上抛。
     */
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (err) {
        if (attempt >= 4 || !CONTENTION_ERRNOS.has(err?.code)) throw err;
        awaitSmallSyncSleep(8);
      }
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 临时文件清理失败不影响主流程 */
    }
    throw err;
  }
}

/**
 * 把「文件正被其他进程占用」这类瞬时错误转成可识别的竞争错误码。
 * 并发场景下 Windows 会返回 EPERM/EBUSY/EACCES，直接冒泡会让调用方只看到一个
 * 平台错误码，既分不清是谁的问题，也没有可重试语义（R17 要求的「明确错误状态」）。
 */
function asContentionError(err, id, code = 'claim_locked') {
  if (err && CONTENTION_ERRNOS.has(err.code) && !err.claimState) {
    return claimConflict(code, `任务 ${id} 正在被其他进程修改（文件被占用），请稍后重试`, null);
  }
  return err;
}

function claimConflict(code, message, claimState) {
  const err = new Error(message);
  err.code = code;
  if (claimState) err.claimState = claimState;
  return err;
}

/** 任务 id 白名单归一：非法字符一律剔除，空值直接拒绝（同时防路径穿越） */
function normalizeClaimId(id) {
  const safeId = String(id || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) throw claimConflict('task_not_found', 'id 必填');
  return safeId;
}

const OWNERSHIP_OPERATION_LABEL = {
  claim: '领取',
  heartbeat: '续租',
  complete: '提交回执',
};

/**
 * 统一任务所有权校验（R08）。
 *
 * 领取（acquireClaim）、续租（heartbeat）、回执（complete / failed）以及后续任何
 * 会改 claim / lease / 执行状态的入口，都必须走这一套判定，避免「某个入口少查一项」
 * 就成为绕过路径。非 force 场景下每一项都是硬性条件，缺字段不等于免检。
 */
function assertTaskOwnership({
  id,
  operation,
  current,
  agent,
  claimToken,
  force = false,
  allowDone = false,
  requireLiveLease = false,
  wording = {},
}) {
  if (force) return current || null;
  const verb = wording.verb || OWNERSHIP_OPERATION_LABEL[operation] || '操作';
  if (!current?.id) {
    throw claimConflict(
      'not_claimed',
      wording.notClaimed || `任务 ${id} 尚未被领取，不能直接${verb}；请先 claim 再 ${operation}`,
      current,
    );
  }
  if (!agent) throw claimConflict('missing_agent', `任务 ${id} 的${verb}缺少 agent，无法校验任务所有权`, current);
  if (!claimToken) throw claimConflict('missing_claim_token', `任务 ${id} 的${verb}缺少 claimToken，无法校验任务所有权`, current);
  const holder = current.agent || current.claimedBy || '';
  if (holder !== agent) {
    throw claimConflict('not_owner', `任务 ${id} 由 ${holder || '未知'} 领取，${agent} 无权${verb}`, current);
  }
  if (current.claimToken !== claimToken) {
    throw claimConflict(
      'claim_mismatch',
      `任务 ${id} 的领取令牌不匹配，可能已被回收重派；旧执行方的结果不能覆盖新一次领取`,
      current,
    );
  }
  if (current.done && !allowDone) {
    throw claimConflict('already_done', `任务 ${id} 已回执完成，无需${verb}`, current);
  }
  /**
   * R13：续租与回执必须建立在「租约此刻仍然有效」之上。
   *
   * 只校验「是谁」不校验「租约还作不作数」，会出现两条真实绕过路径：
   *   1. 执行方失联（掉线、进程被挂起）后，只要还能发出请求，就能自己把过期租约续上，
   *      回收机制等于不存在，任务被一个实际没在干活的持有方长期占住；
   *   2. 租约过期后别人已经回收重派，原持有方仍能用旧令牌回执收口，过期结果覆盖新一次领取。
   * 这两条都由真实联调实证（租约过期后续租与回执都曾返回成功）。
   *
   * 只对依赖「持有权有效」的操作启用；删除任务这类管理动作不因为租约过期而卡住。
   */
  if (requireLiveLease) {
    const lease = leaseStateOf(current);
    if (lease.state === LEASE_STATE.EXPIRED) {
      throw claimConflict(
        'claim_expired',
        `任务 ${id} 的租约已于 ${current.leaseExpiresAt || '未知时间'} 过期，${verb}被拒绝；请重新 claim 确认当前持有方`,
        current,
      );
    }
    /**
     * R18：租约时间缺失 / 非法 / 超范围时不能当成「未过期」放行。
     * 这类 claim 可能来自历史数据或外部手改，无法证明持有方仍在租期内，
     * 因此一律拒绝续租与回执；恢复方式只有 force 接管，或按「不可验证」回收后重新领取。
     */
    if (lease.state === LEASE_STATE.UNVERIFIABLE) {
      throw claimConflict(
        'claim_unverifiable',
        `任务 ${id} 的租约时间无法确认（${LEASE_UNVERIFIABLE_HINT[lease.reason] || lease.reason || '未知原因'}），${verb}被拒绝；请重新 claim 或由管理员 force 接管`,
        current,
      );
    }
  }
  return current;
}

/** 不可验证租约的可读原因，避免把原始 reason 直接抛给用户 */
const LEASE_UNVERIFIABLE_HINT = {
  no_claim: '没有领取记录',
  missing: '缺少 leaseExpiresAt',
  format_or_timezone: '时间格式非法或缺少时区',
  invalid_calendar: '日期在日历上不存在（如 2 月 30 日、非闰年 2 月 29 日）或时区偏移非法',
  out_of_range: '时间超出合理范围',
};

/** 强制管理操作留痕上限（R08 第 10 条）：只保留最近若干次，避免记录无限增长 */
const ADMIN_TRACE_LIMIT = 20;

/**
 * 强制管理操作留痕：force 是人工兜底路径，必须能和普通 Agent 操作区分开，
 * 并留下「谁、在什么时候、对哪个动作、覆盖掉了谁」的可追踪记录。
 */
function withAdminTrace(claim, { operation, agent, previous }) {
  const trace = {
    at: new Date().toISOString(),
    operation: operation || 'admin',
    agent: agent || null,
    previous: previous
      ? {
          agent: previous.agent || previous.claimedBy || null,
          claimToken: previous.claimToken || null,
          done: Boolean(previous.done),
          status: previous.status || null,
        }
      : null,
  };
  const log = Array.isArray(claim?.adminLog) ? claim.adminLog.slice(-(ADMIN_TRACE_LIMIT - 1)) : [];
  return { ...claim, adminLog: [...log, trace], adminOperation: true };
}

/**
 * 管理操作审计（R08 第 10 条 + R15）：删除这类「抹掉状态」的动作无法把留痕写回被删的文件，
 * 因此单独追加到 dispatch/admin-operations.jsonl，只增不改，便于事后追溯。
 *
 * R15：写不进去就不许删。旧实现在 catch 里吞掉异常，磁盘满、权限不足、审计文件损坏时
 * 删除照常执行，事后一条痕迹都没有。现在默认仍返回结果对象（其他调用点把留痕写在 claim 内
 * adminLog 里，不依赖该文件），删除路径必须传 strict：失败抛 admin_audit_failed 并中止删除。
 */
function appendAdminAudit(config, entry, { strict = false } = {}) {
  const file = path.join(config.dataDir, 'dispatch', 'admin-operations.jsonl');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`, 'utf8');
    return { ok: true, file };
  } catch (err) {
    if (strict) {
      const e = new Error(`管理操作审计写入失败，已中止本次操作：${String(err?.message || err)}`);
      e.code = 'admin_audit_failed';
      throw e;
    }
    return { ok: false, file, error: String(err?.message || err) };
  }
}

let ownershipInterleaveHook = null;
/**
 * R17 测试钩子：在「已进入任务级互斥区、尚未创建 claim」的瞬间回调，
 * 用于让子进程停在该阶段做真实并发交错，不影响生产路径（默认 null）。
 */
let claimAcquireHook = null;
export function __setClaimAcquireHook(fn) {
  claimAcquireHook = typeof fn === 'function' ? fn : null;
}

/**
 * 测试专用交错钩子：在「所有权校验已通过、尚未写入」的瞬间回调一次。
 * 生产路径不注册钩子，行为与无钩子完全一致；用来验证临界区确实把这段窗口封住了
 * （钩子里发起的抢占只能看到已被占用的守卫，不可能插进校验与写入之间）。
 */
export function __setOwnershipInterleaveHook(fn) {
  ownershipInterleaveHook = typeof fn === 'function' ? fn : null;
}

/**
 * 统一的任务所有权修改入口（R08）。
 *
 * 「写完之后再读一次」并不能解决竞争：旧实现在临界区外读 claim、校验，再整文件覆盖写，
 * 中间窗口足够让另一个进程完成回收重派，于是旧 Agent 用旧状态把新领取方的记录覆盖回去
 * （旧令牌复活、新租约丢失、新 Agent 的任务被改回旧状态）。
 *
 * 这里把「重读 → 校验 → 变更 → 原子写 → 回读」整段放进跨进程临界区
 * （withReclaimGuard：文件系统 'wx' 排他创建，不是内存 Map），顺序执行不可分割，
 * 交错只剩两种结果：旧方先写入（随后被重派并换令牌），或新方先写入（旧方被拒）。
 *
 * 运行模型（升级3 第 3.2 节）：
 *   - daemon 用 <dataDir>/daemon.lock 保证同一数据目录只有一个常驻实例，
 *     第二实例启动即被拒绝（src/daemon-lock.js，bin/daemon.js 启动时获取）；
 *   - 但 claim 的写入不依赖「单实例」这个前提：多进程（CLI、脚本、测试子进程）
 *     同时操作同一 dataDir 时，仍由上述临界区 + 原子替换保证互斥与条件更新语义。
 */
function mutateTaskOwnership(
  config,
  {
    id,
    operation,
    agent = '',
    claimToken = '',
    force = false,
    allowDone = false,
    requireLiveLease = false,
    requireTaskDoc = false,
    manageWithoutCredential = false,
    wording = {},
    mutate,
  } = {},
) {
  const dir = path.join(config.dataDir, 'dispatch');
  fs.mkdirSync(dir, { recursive: true });
  const safeId = normalizeClaimId(id);
  const callerAgent = String(agent || '').trim();
  const token = String(claimToken || '').trim();
  let committed;
  try {
    committed = mutateUnderGuard();
  } catch (err) {
    throw asContentionError(err, safeId);
  }
  if (!committed) {
    throw claimConflict('claim_locked', `任务 ${safeId} 正在被其他进程修改，请稍后重试`, readClaimState(dir, safeId));
  }
  return { ...committed, dir, id: safeId };

  function mutateUnderGuard() {
  return withReclaimGuard(dir, safeId, () => {
    /**
     * R17：正文是任务的唯一存在依据。续租/回执这类会写回 claim 的操作，
     * 必须在互斥区内再确认正文还在——在临界区外检查过的结果，进区之后可能已经失效。
     */
    if (requireTaskDoc && !fs.existsSync(path.join(dir, `${safeId}.md`))) {
      throw claimConflict(
        'task_not_found',
        `任务 ${safeId} 的正文已不存在（可能已被删除），${wording.verb || '操作'}被拒绝`,
        null,
      );
    }
    const current = readClaimState(dir, safeId);
    /**
     * R14：删除属于管理面动作——没带凭证时按「管理操作」放行，未领取的任务也没有所有权可校验，
     * 但一旦任务已被领取且调用方带了凭证，就必须严格校验，不能用 manageWithoutCredential 绕开。
     */
    const skipOwnership = manageWithoutCredential && !force && (!current || (!callerAgent && !token));
    const claim = skipOwnership
      ? current || null
      : assertTaskOwnership({
          id: safeId,
          operation,
          current,
          agent: callerAgent,
          claimToken: token,
          force,
          allowDone,
          requireLiveLease,
          wording,
        });
    if (ownershipInterleaveHook) ownershipInterleaveHook({ id: safeId, operation, claim: claim || null, dir });
    const next = mutate(claim || null);
    /**
     * R14：删除路径已经在临界区里把文件抹掉了，不能再走「写回 claim + 回读校验」——
     * 那样会把刚删掉的领取记录重新创建出来。mutate 用 __removed 显式声明，
     * 这里只回传结果，不做任何写入。
     */
    if (next && next.__removed) {
      return {
        claim: claim || null,
        written: false,
        removed: true,
        removedFiles: Array.isArray(next.removedFiles) ? next.removedFiles : [],
        warnings: Array.isArray(next.warnings) ? next.warnings : [],
      };
    }
    // 返回 null 表示「无需写入」（幂等回执等场景），此时按最新状态原样返回
    if (!next) return { claim: claim || null, written: false };
    /**
     * R16-D：写回之前再确认一次领取记录没有被别人改写。
     * 旧持有者可能在挂起期间被回收重派，恢复后仍拿着旧令牌继续往 claim 里写；
     * 这里用「进入临界区时读到的令牌」做比较，发现已被改写就作废本次写入，
     * 而不是用它把新持有者的记录覆盖掉。
     */
    const latestBeforeWrite = readClaimState(dir, safeId);
    const tokenBefore = claim && claim.claimToken ? claim.claimToken : null;
    const tokenNow = latestBeforeWrite && latestBeforeWrite.claimToken ? latestBeforeWrite.claimToken : null;
    if (tokenBefore !== tokenNow) {
      throw claimConflict(
        'claim_mismatch',
        `任务 ${safeId} 在${wording.verb || '操作'}期间已被其他进程改写，本次操作作废`,
        latestBeforeWrite || claim || null,
      );
    }
    const payload = force ? withAdminTrace(next, { operation, agent: callerAgent, previous: claim }) : next;
    writeJsonAtomic(claimStatePath(dir, safeId), payload);
    const after = readClaimState(dir, safeId);
    const sameOwner =
      after &&
      after.claimToken === payload.claimToken &&
      (after.agent || after.claimedBy) === (payload.agent || payload.claimedBy);
    if (!sameOwner) {
      throw claimConflict(
        'claim_mismatch',
        `任务 ${safeId} 在${wording.verb || '操作'}过程中被其他进程改写，本次操作作废`,
        after || claim || null,
      );
    }
    return { claim: after, written: true };
  });
  }
}

/**
 * 回收/强制重领的临界区（覆盖已有 claim 的写入）。
 *
 * 新建 claim 可以靠 'wx' 排他创建解决，但「覆盖已存在的 claim」没有原子原语：
 * 两个进程同时判定租约过期，就会各写一次并都认为自己领到手。这里用 'wx' 守卫把
 * 读-判定-写-回读整段串起来，保证同一时刻只有一个进程能替换 claim。
 *
 * 生命周期（R16）：
 *  1. 获取：'wx' 排他创建，写入 {pid, token, startedAt, at}；创建成功后立刻回读校验 token，
 *     确认自己仍是持有者（创建与校验之间可能被他人判定失效后接管）。
 *  2. 等待：守卫处于「有效」状态（持有者 pid 存活）时**只等待、不回收**。
 *     旧实现按 mtime > 10 秒就判定陈旧，进程被系统挂起/磁盘阻塞超过 10 秒就会被别人
 *     抢走守卫，恢复运行后两个进程同时在临界区里改 claim。
 *  3. 回收：只有能确认持有者失效（进程不存在）才立即回收；内容损坏 / 缺字段 /
 *     pid 无法确认这类「无法验证」的守卫，要求「超过阈值 + 二次观测仍无变化」才回收，
 *     既不无限期阻塞系统，也不误删别人刚写入的有效守卫。
 *  4. 释放：不再「读 token 后 unlink」，而是把守卫 rename 到唯一 tomb 名（原子取走），
 *     再校验取走的那一份 token 是否仍是自己；不是自己的一律原样放回（linkSync，目标存在即失败，
 *     绝不覆盖他人新守卫）。这样并发回收同一把失效锁时，rename 只有一个胜出者。
 *
 * 已知限制（如实记录，不假装原子）：
 *  - 底层没有 flock，rename 取走与放回之间存在极窄窗口。极端交错下若放回失败，
 *    宁可把取走的那一份留在 tomb 里也不删除，避免删掉别人的有效守卫；
 *  - Windows 上删除被占用文件可能失败，失败不重试、由「同进程残留自愈」兜底；
 *  - 他人进程的启动时刻无法跨平台读取，因此 PID 重用只能提示、不能确认：
 *    守卫记录 startedAt，pid 存活即视为有效（活锁优先），不因超时回收。
 */
const GUARD_STALE_MS = 10_000;
const GUARD_WAIT_MS = 2000;
/** 「无法验证」类守卫的二次观测间隔：确认 mtime 与状态都没变化才敢回收 */
const GUARD_CONFIRM_MS = 60;
/** 本进程当前持有的守卫（dir+id）：用于区分「嵌套重入」与「上次清理失败残留」 */
const heldGuards = new Set();

/** 守卫状态分类（R16-C）：正常 / 已失效 / 损坏 / 可解析缺字段 / 无法确认 */
const GUARD_STATE = Object.freeze({
  MISSING: 'missing',
  SELF: 'self',
  VALID: 'valid',
  DEAD: 'dead',
  CORRUPT: 'corrupt',
  INCOMPLETE: 'incomplete',
  UNVERIFIABLE: 'unverifiable',
});

/** 本进程启动时刻（毫秒，近似）：写进守卫，便于判断「同一 pid 是否换了进程」 */
function processStartMs() {
  const up = typeof process.uptime === 'function' ? process.uptime() : 0;
  return Math.round(Date.now() - up * 1000);
}

/** 读守卫归属：内容损坏时返回 null，交给状态分类判定，不盲信 */
function readGuardOwner(guard) {
  try {
    const owner = JSON.parse(fs.readFileSync(guard, 'utf8'));
    return owner && typeof owner === 'object' ? owner : null;
  } catch {
    return null;
  }
}

/** 守卫状态快照：把「坏 JSON」「可解析缺字段」「pid 无法确认」分开，回收策略不同 */
function guardSnapshot(guard) {
  let stat = null;
  try {
    stat = fs.statSync(guard);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { state: GUARD_STATE.MISSING, owner: null, stat: null, reason: 'missing' };
    }
    return { state: GUARD_STATE.UNVERIFIABLE, owner: null, stat: null, reason: 'stat_failed' };
  }
  let raw = '';
  try {
    raw = fs.readFileSync(guard, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { state: GUARD_STATE.MISSING, owner: null, stat, reason: 'vanished' };
    return { state: GUARD_STATE.UNVERIFIABLE, owner: null, stat, reason: 'read_failed' };
  }
  let owner = null;
  try {
    owner = JSON.parse(raw);
  } catch {
    return { state: GUARD_STATE.CORRUPT, owner: null, stat, reason: 'invalid_json' };
  }
  if (!owner || typeof owner !== 'object') {
    return { state: GUARD_STATE.CORRUPT, owner: null, stat, reason: 'not_object' };
  }
  const ownerToken = typeof owner.token === 'string' ? owner.token.trim() : '';
  if (!ownerToken) return { state: GUARD_STATE.INCOMPLETE, owner, stat, reason: 'missing_token' };
  const ownerPid = Number(owner.pid);
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) {
    return { state: GUARD_STATE.INCOMPLETE, owner, stat, reason: 'missing_pid' };
  }
  if (ownerPid === process.pid) {
    return { state: GUARD_STATE.SELF, owner, stat, reason: 'self_pid' };
  }
  let alive = false;
  try {
    alive = pidAlive(ownerPid);
  } catch {
    return { state: GUARD_STATE.UNVERIFIABLE, owner, stat, reason: 'pid_probe_failed' };
  }
  if (!alive) return { state: GUARD_STATE.DEAD, owner, stat, reason: 'holder_gone' };
  return { state: GUARD_STATE.VALID, owner, stat, reason: 'holder_alive' };
}

/** 守卫归属令牌：解析成功但字段缺失时返回空串，作为「无可信归属」处理 */
function guardTokenOf(owner) {
  return owner && typeof owner.token === 'string' ? owner.token.trim() : '';
}

/** tomb 名唯一：同一进程同一守卫的不同轮次也不会互相覆盖 */
function guardTombPath(guard) {
  return `${guard}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tomb`;
}

/** 把取走的守卫原样放回：linkSync 在目标已存在时失败，绝不会覆盖他人的新守卫 */
function restoreGuardTomb(tomb, guard) {
  try {
    fs.linkSync(tomb, guard);
  } catch {
    return false;
  }
  // 原位守卫已复原，这里只负责不留垃圾；清理同样按文件/目录区分（R19）
  disposeTomb(tomb);
  return true;
}

/** 守卫归属指纹：token 与 pid 一起比对，避免「缺 pid 的守卫」被反复取走又放回 */
function guardFingerprint(owner) {
  return {
    token: guardTokenOf(owner),
    pid: owner && owner.pid !== undefined && owner.pid !== null ? String(owner.pid) : '',
  };
}

/** 残余 tomb 的登记上限：只保留最近若干条，避免长期运行后本身无界增长 */
const GUARD_TOMB_LOG_LIMIT = 50;
/** 清扫 tomb 时只碰「已经放了一会儿」的残留，避免抢走其他进程正在校验的副本 */
const GUARD_TOMB_GRACE_MS = 30_000;
/**
 * 「创建者还活着」的豁免上限：pid 会被系统复用，若只按存活就永久跳过，
 * 一旦 pid 被复用给别的进程，这个 tomb 就再也没有清扫机会。超过这个时长的 tomb
 * 不再享受豁免（远大于任何一次「取走 → 校验 → 复原」的正常耗时）。
 */
const GUARD_TOMB_LIVE_ESCAPE_MS = 6 * 60 * 60 * 1000;
const guardTombResidue = new Map();
let guardTombDropped = 0;

function rememberTombResidue(tomb, info) {
  guardTombResidue.set(tomb, { at: new Date().toISOString(), ...info });
  while (guardTombResidue.size > GUARD_TOMB_LOG_LIMIT) {
    const oldest = guardTombResidue.keys().next().value;
    guardTombResidue.delete(oldest);
    // 有界登记会淘汰最旧项：淘汰数单独累计，避免「滚出窗口」后连发生过多少次都无从追溯
    guardTombDropped += 1;
  }
}

/** 登记窗口的规模与淘汰量，供巡检判断是否有记录已滚出窗口（独立复核 B 项） */
export function __guardTombResidueStats() {
  return { size: guardTombResidue.size, limit: GUARD_TOMB_LOG_LIMIT, dropped: guardTombDropped };
}

/** 供巡检与测试读取当前登记的残余 tomb（R19：残留必须有记录，不能悄悄堆积） */
export function __guardTombResidue() {
  return [...guardTombResidue.entries()].map(([tomb, info]) => ({ tomb, ...info }));
}

export function __resetGuardTombResidue() {
  guardTombResidue.clear();
  guardTombDropped = 0;
}

/**
 * 清理单个 tomb（R19）。
 *
 * 守卫位置可能是普通文件，也可能是目录（异常改造 / 用户误建）。
 * - 普通文件：unlink
 * - 空目录：rmdir，不递归
 * - 非空目录或文件被占用：保留原样并登记，绝不为了「清理干净」而递归删未知内容
 * @returns {'removed'|'gone'|'left'}
 */
function disposeTomb(tomb) {
  let stat;
  try {
    stat = fs.lstatSync(tomb);
  } catch (err) {
    if (err?.code === 'ENOENT') return 'gone';
    rememberTombResidue(tomb, { status: 'stat_failed', code: err?.code || null });
    return 'left';
  }
  if (stat.isDirectory()) {
    try {
      fs.rmdirSync(tomb);
      // 清理成功即从残留登记里撤下，巡检清单不能把已清掉的 tomb 继续算作残留
      guardTombResidue.delete(tomb);
      return 'removed';
    } catch (err) {
      // 并发已被他人清掉的目录不是残留：记成 dir_not_empty 会让巡检清单虚报幽灵路径
      if (err?.code === 'ENOENT') {
        guardTombResidue.delete(tomb);
        return 'gone';
      }
      rememberTombResidue(tomb, { status: 'dir_not_empty', kind: 'directory', code: err?.code || null });
      return 'left';
    }
  }
  try {
    fs.unlinkSync(tomb);
    guardTombResidue.delete(tomb);
    return 'removed';
  } catch (err) {
    rememberTombResidue(tomb, { status: 'unlink_failed', kind: 'file', code: err?.code || null });
    return 'left';
  }
}

/**
 * 从 tomb 名解析创建它的进程 pid（格式 `<guard>.<pid>-<hex>.tomb`）。
 * 用于清扫时避开「其他进程还活着」的 tomb。
 */
function tombOwnerPid(name) {
  const m = name.match(/\.(\d+)-[0-9a-f]+\.tomb$/i);
  return m ? Number(m[1]) : null;
}

/**
 * 清扫 dispatch 目录里的历史 tomb。只处理放够 GUARD_TOMB_GRACE_MS 的残留，
 * 不递归、不碰守卫本体与 claim，因此不会影响正在进行的回收竞争。
 *
 * 关键约束（独立复核 A 项）：tomb 是 rename 产物，会继承原守卫的 mtime，
 * 所以「旧守卫转成 tomb」天然看着就超龄。若创建它的进程还活着，它可能正处于
 * 「取走 → 校验归属 → linkSync 复原」之间，此刻删掉它会让对方的复原失败，
 * 等于销毁一个活持有者的守卫。因此只清本进程或创建者已退出的 tomb。
 */
export function sweepGuardTombs(dir, { limit = 20 } = {}) {
  const summary = { scanned: 0, removed: 0, left: 0, skipped_live: 0, deferred: 0 };
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return summary;
  }
  const now = Date.now();
  const cutoff = now - GUARD_TOMB_GRACE_MS;
  const liveCutoff = now - GUARD_TOMB_LIVE_ESCAPE_MS;
  // 先收集、按 mtime 从旧到新排序，最后才截断到 limit：
  // 若先 slice 再筛，排在前面的 20 个恰好都清不掉（活进程 / 非空目录），
  // 后面本来可清的 tomb 就永远轮不到，清扫等于失效。
  const entries = [];
  for (const name of names) {
    if (!name.includes('.reclaim.guard.') || !name.endsWith('.tomb')) continue;
    const tomb = path.join(dir, name);
    let stat;
    try {
      stat = fs.lstatSync(tomb);
    } catch {
      continue;
    }
    if (stat.mtimeMs > cutoff) {
      summary.deferred += 1;
      continue;
    }
    const ownerPid = tombOwnerPid(name);
    if (
      ownerPid !== null &&
      ownerPid !== process.pid &&
      stat.mtimeMs > liveCutoff &&
      pidAlive(ownerPid)
    ) {
      summary.skipped_live += 1;
      continue;
    }
    entries.push({ tomb, mtimeMs: stat.mtimeMs });
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const item of entries.slice(0, limit)) {
    summary.scanned += 1;
    const status = disposeTomb(item.tomb);
    if (status === 'removed' || status === 'gone') {
      summary.removed += 1;
      guardTombResidue.delete(item.tomb);
    } else {
      summary.left += 1;
    }
  }
  return summary;
}

/**
 * 回收守卫：rename 到唯一 tomb（原子取走，并发回收只有一个胜出者），
 * 再校验「取走的那一份」是否仍是判定时看到的那一份。
 * @param {{token: string, pid: string}|null} expected 期望的归属指纹；null 表示「期望它仍然无法解析」
 * @returns {'reclaimed'|'reclaimed_left_tomb'|'gone'|'restored'|'conflict'|'failed'}
 */
function reclaimGuard(guard, expected) {
  const tomb = guardTombPath(guard);
  try {
    fs.renameSync(guard, tomb);
  } catch (err) {
    if (err?.code === 'ENOENT') return 'gone';
    return 'failed';
  }
  const took = readGuardOwner(tomb);
  let sameOne;
  if (!expected) {
    sameOne = !took;
  } else {
    const finger = guardFingerprint(took);
    sameOne = Boolean(took) && finger.token === expected.token && finger.pid === expected.pid;
  }
  if (!sameOne) {
    // 判定与取走之间守卫被替换：说明拿到的可能是别人的有效守卫，必须放回，不能删
    if (restoreGuardTomb(tomb, guard)) return 'restored';
    // 放回也失败：保留这个 tomb 并登记，不能让它变成无人知晓的残留（独立复核 C 项）
    rememberTombResidue(tomb, { status: 'restore_conflict' });
    return 'conflict';
  }
  // R19：tomb 可能是普通文件，也可能是异常目录。空目录用 rmdir 清掉（不递归删内容），
  // 非空目录或文件被占用时保留原样并登记残留，绝不为了「清理干净」而递归删除未知内容。
  const disposed = disposeTomb(tomb);
  if (disposed === 'removed' || disposed === 'gone') return 'reclaimed';
  return 'reclaimed_left_tomb';
}

/** 只释放属于自己的守卫：读到的 token 不是自己就一律不动 */
function releaseGuardIfOwned(guard, token) {
  if (!token) return false;
  const current = readGuardOwner(guard);
  const finger = guardFingerprint(current);
  if (finger.token !== token) return false;
  return reclaimGuard(guard, finger) === 'reclaimed';
}

/** 守卫内容无法解析时的清理：取走后重读仍无法解析才删，避免误删刚写好的新守卫 */
function releaseGuardIfUnreadable(guard) {
  const snap = guardSnapshot(guard);
  if (snap.state !== GUARD_STATE.CORRUPT) return false;
  return reclaimGuard(guard, null) === 'reclaimed';
}

/**
 * 竞争中的守卫该怎么处理。
 * @returns {'retry'|'wait'|'reclaim'}
 */
function decideGuardAction(guard, snap, token) {
  switch (snap.state) {
    case GUARD_STATE.MISSING:
      return 'retry';
    case GUARD_STATE.DEAD:
      // 持有者进程已不存在：崩溃残留，立即回收，不靠 mtime 干等
      return 'reclaim';
    case GUARD_STATE.SELF:
      // 本进程写的守卫、但本进程此刻并不在临界区里：上次释放失败的残留，可自愈
      return snap.owner && snap.owner.token === token ? 'wait' : 'reclaim';
    case GUARD_STATE.VALID:
      // R16-A：能确认持有者存活，就只等待。绝不因为 mtime 超阈值就回收活锁
      return 'wait';
    case GUARD_STATE.CORRUPT:
    case GUARD_STATE.INCOMPLETE:
    case GUARD_STATE.UNVERIFIABLE:
    default: {
      // 无法确认持有者：要求「超过阈值 + 二次观测仍未变化」才回收
      const mtime = snap.stat?.mtimeMs ?? 0;
      if (Date.now() - mtime <= GUARD_STALE_MS) return 'wait';
      awaitSmallSyncSleep(GUARD_CONFIRM_MS);
      const again = guardSnapshot(guard);
      const stableState = again.state === snap.state;
      const stableMtime = (again.stat?.mtimeMs ?? -1) === mtime;
      return stableState && stableMtime ? 'reclaim' : 'wait';
    }
  }
}

function withReclaimGuard(dir, id, fn) {
  const guard = path.join(dir, `${id}.reclaim.guard`);
  const key = `${dir}\u0000${id}`;
  // 可重入：本模块临界区全是同步代码，单线程下「同进程再次进入同一守卫」只可能是嵌套调用，
  // 不存在真并发；把自己挡在门外只会让回执中途改台账时莫名 claim_locked。
  if (heldGuards.has(key)) return fn();
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + GUARD_WAIT_MS;
  let acquired = false;
  let attempts = 0;

  while (!acquired) {
    attempts += 1;
    // 兜底：任何意外分支都不允许把这里变成死循环
    if (attempts > 400) return null;
    let created = false;
    try {
      fs.writeFileSync(
        guard,
        JSON.stringify({ pid: process.pid, token, startedAt: processStartMs(), at: new Date().toISOString() }),
        { encoding: 'utf8', flag: 'wx' },
      );
      created = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    if (created) {
      // 创建与这一步之间，守卫可能已被他人判定失效后清理重建；此时本进程不是持有者，不能进临界区
      const mine = guardSnapshot(guard);
      if (mine.state === GUARD_STATE.SELF && mine.owner?.token === token) {
        acquired = true;
        // 已确认自己是持有者、原位已空出：顺手清扫放够时间的历史 tomb（R19）
        try {
          sweepGuardTombs(dir);
        } catch {
          /* 清扫失败不影响互斥 */
        }
        break;
      }
      continue;
    }
    const snap = guardSnapshot(guard);
    const action = decideGuardAction(guard, snap, token);
    if (action === 'retry') {
      if (Date.now() > deadline) return null;
      continue;
    }
    if (action === 'reclaim') {
      if (snap.state === GUARD_STATE.CORRUPT) {
        // 坏 JSON：没有可信归属可比对，交给「取走后重读仍不可解析才删」的清理路径
        releaseGuardIfUnreadable(guard);
      } else {
        // 缺字段 / pid 无法确认 / 持有者已死：按判定时的归属指纹比对后再删
        reclaimGuard(guard, snap.owner ? guardFingerprint(snap.owner) : null);
      }
      continue;
    }
    if (Date.now() > deadline) return null;
    awaitSmallSyncSleep();
  }

  heldGuards.add(key);
  try {
    return fn();
  } finally {
    heldGuards.delete(key);
    // R16-B：只释放属于自己的守卫。本进程若已被他人接管，这一刀不能落在别人的守卫上；
    // 清理失败仍由「同进程残留自愈」「持有者进程已退出」兜底。
    releaseGuardIfOwned(guard, token);
  }
}

/** 同步小睡：本模块对外是同步 API，不能 await */
function awaitSmallSyncSleep(ms = 10) {
  const until = Date.now() + (Number.isFinite(ms) && ms > 0 ? ms : 10);
  while (Date.now() < until) {
    /* 自旋 10ms */
  }
}

/**
 * 原子领取（P0 + 租约），无额外锁文件：
 * - 无 claim：用 'wx' 创建（文件系统层面的排他创建，谁先建成谁赢，输家重新判定）；
 * - 同 agent 且未完成且未过期：续领，沿用原 claimToken；
 * - 租约过期（无论谁领）：回收重领，换新 claimToken，旧 agent 的回执会因令牌不匹配被拒；
 * - 未过期且是别人：already_claimed。
 *
 * 历史实现用 <id>.claim.lock 文件自旋加锁，一旦 unlink 被外部占用挡下（Windows 上杀软扫描、
 * 并发删除很常见）锁文件就残留，后续同一条任务的领取全部变成 claim_locked，任务永久卡死。
 * 现在把互斥下沉到文件系统原语：创建用 'wx'，更新用 rename 原子替换，不再有需要清理的锁。
 */
function acquireClaim(dir, id, { agentName = 'trae', force = false, leaseMs = DEFAULT_LEASE_MS } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = claimStatePath(dir, id);
  const taskDoc = path.join(dir, `${id}.md`);
  // R17 测试钩子：调用方已扫描完任务、尚未进入任务级互斥区的瞬间
  if (claimAcquireHook) claimAcquireHook({ dir, id, phase: 'before_guard', taskDoc });

  const build = ({ resumed = false, previous = null } = {}) => {
    const claim = {
      id,
      claimedBy: agentName,
      agent: agentName,
      claimedAt: resumed ? previous?.claimedAt || new Date().toISOString() : new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      leaseExpiresAt: new Date(Date.now() + leaseMs).toISOString(),
      done: false,
      attempt: Number(previous?.attempt || 0) + (resumed ? 0 : 1),
      claimToken: resumed ? previous?.claimToken || newClaimToken() : newClaimToken(),
    };
    if (previous && !resumed) {
      claim.reclaimedFrom = { agent: previous.agent, claimToken: previous.claimToken, claimedAt: previous.claimedAt };
    }
    return claim;
  };

  /**
   * R17：任务正文是 claim 的存在前提。
   * 任务被删除后不得再生成 claim，否则留下「正文没了、claim 还在」的孤立任务。
   * 这个检查必须在任务级互斥区内做——放在临界区外，检查与创建之间仍然可能被删除打断。
   */
  const assertTaskDoc = () => {
    let exists = false;
    try {
      exists = fs.existsSync(taskDoc);
    } catch {
      exists = false;
    }
    if (!exists) {
      throw claimConflict('task_not_found', `任务 ${id} 的正文已不存在（可能已被删除），不能领取`);
    }
  };

  const unverifiableHint = (claim) => {
    const lease = leaseStateOf(claim);
    return LEASE_UNVERIFIABLE_HINT[lease.reason] || lease.reason || '未知原因';
  };

  /** 首次领取：R17 收口到任务级互斥区，区内重读 claim 状态并用 'wx' 创建 */
  const createFreshClaim = () =>
    withReclaimGuard(dir, id, () => {
      assertTaskDoc();
      if (claimAcquireHook) claimAcquireHook({ dir, id, phase: 'before_create', taskDoc });
      const current = readClaimState(dir, id);
      if (current) return { raced: true };
      const claim = build();
      try {
        fs.writeFileSync(file, JSON.stringify(claim, null, 2), { encoding: 'utf8', flag: 'wx' });
      } catch (err) {
        // 输给并发领取方：按已有记录重新判定，绝不覆盖别人的新记录
        if (err?.code === 'EEXIST') return { raced: true };
        throw err;
      }
      const after = readClaimState(dir, id);
      if (!after || after.claimToken !== claim.claimToken) return { raced: true };
      return { claim: after };
    });

  try {
    return acquireClaimRounds();
  } catch (err) {
    throw asContentionError(err, id);
  }

  function acquireClaimRounds() {
  for (let round = 0; round < 5; round += 1) {
    const existing = readClaimState(dir, id);

    if (!existing) {
      const created = createFreshClaim();
      if (!created) {
        throw claimConflict('claim_locked', `任务 ${id} 正在被其他进程修改，请稍后重试`, readClaimState(dir, id));
      }
      if (created.claim) return created.claim;
      continue;
    }

    if (force) {
      // force 是人工管理路径，但也不能和自动回收并发写出两份 claim；
      // 并且必须留痕：谁在什么时候强制接管了谁的领取记录（R08 第 10 条）。
      const forced = withReclaimGuard(dir, id, () => {
        assertTaskDoc();
        const current = readClaimState(dir, id) || existing;
        const claim = build({ previous: current });
        writeJsonAtomic(file, withAdminTrace(claim, { operation: 'claim-force', agent: agentName, previous: current }));
        return claim;
      });
      if (!forced) {
        throw claimConflict('already_claimed', `任务 ${id} 正在被其他进程回收，请稍后重试`, existing);
      }
      return forced;
    }

    if (existing.done) {
      throw claimConflict('already_done', `任务 ${id} 已由 ${existing.agent || '未知'} 回执完成`, existing);
    }

    const holder = existing.claimedBy || existing.agent;
    const mine = holder === agentName;
    const leaseState = leaseStateOf(existing).state;

    if (mine && leaseState === LEASE_STATE.UNVERIFIABLE) {
      /**
       * R18：租约时间缺失/非法的 claim 不能续租。
       * 它可能来自历史数据或外部改写，无法证明持有方仍在租期内；
       * 若在这里沿用旧令牌，等于用「不可验证」换到了「有效持有权」。
       */
      throw claimConflict(
        'claim_unverifiable',
        `任务 ${id} 的租约时间无法确认（${unverifiableHint(existing)}），不能继续领取；请由管理员 force 接管，或清理该领取记录后重新领取`,
        existing,
      );
    }

    if (mine && leaseState === LEASE_STATE.VALID) {
      // R08：续领同样要进临界区重读。读 existing 到这里之间可能已经被别的进程回收重派，
      // 直接写回旧令牌等于让旧 Token 复活（第 5 条不变量）。
      const resumedClaim = withReclaimGuard(dir, id, () => {
        assertTaskDoc();
        const current = readClaimState(dir, id);
        if (!current) {
          const fresh = build();
          writeJsonAtomic(file, fresh);
          return fresh;
        }
        if ((current.claimedBy || current.agent) !== agentName) {
          throw claimConflict(
            'already_claimed',
            `任务 ${id} 已被领取（${current.claimedBy || current.agent || '未知领取方'}）`,
            current,
          );
        }
        if (current.done) {
          throw claimConflict('already_done', `任务 ${id} 已由 ${current.agent || '未知'} 回执完成`, current);
        }
        const nowState = leaseStateOf(current).state;
        if (nowState === LEASE_STATE.EXPIRED || nowState === LEASE_STATE.UNVERIFIABLE) {
          // 临界区内发现租约已不可用：按回收处理，换新令牌，不让过期记录被当成有效租约续领
          const reclaimedNow = build({ previous: current });
          writeJsonAtomic(file, reclaimedNow);
          return reclaimedNow;
        }
        const resumed = build({ resumed: true, previous: current });
        writeJsonAtomic(file, resumed);
        return resumed;
      });
      if (!resumedClaim) {
        throw claimConflict(
          'already_claimed',
          `任务 ${id} 正在被其他进程回收，请稍后重试`,
          readClaimState(dir, id) || existing,
        );
      }
      return resumedClaim;
    }

    if (leaseState === LEASE_STATE.VALID) {
      throw claimConflict(
        'already_claimed',
        `任务 ${id} 已被领取（${holder || '未知领取方'}，${existing.claimedAt || '时间未知'}）`,
        existing,
      );
    }

    // 过期回收 / 不可验证回收：整段「重读 → 判定 → 写入 → 回读」在临界区内完成，
    // 否则两个进程会同时判定过期、各写一份，都以为自己领到手。
    const decided = withReclaimGuard(dir, id, () => {
      assertTaskDoc();
      const current = readClaimState(dir, id);
      if (!current) {
        const fresh = build();
        writeJsonAtomic(file, fresh);
        return fresh;
      }
      const currentHolder = current.claimedBy || current.agent;
      const currentLease = leaseStateOf(current).state;
      if (currentHolder === agentName && currentLease === LEASE_STATE.VALID) {
        const resumed = build({ resumed: true, previous: current });
        writeJsonAtomic(file, resumed);
        return resumed;
      }
      if (currentLease === LEASE_STATE.VALID) {
        throw claimConflict(
          'already_claimed',
          `任务 ${id} 已被领取（${currentHolder || '未知领取方'}，${current.claimedAt || '时间未知'}）`,
          current,
        );
      }
      const reclaimed = build({ previous: current });
      writeJsonAtomic(file, reclaimed);
      const after = readClaimState(dir, id);
      if (after?.claimToken !== reclaimed.claimToken) {
        throw claimConflict(
          'claim_mismatch',
          `任务 ${id} 在回收过程中被其他进程重派，本次领取作废`,
          after || current,
        );
      }
      return reclaimed;
    });
    if (!decided) {
      // 拿不到临界区：不放行也不无限阻塞，交回调用方重试
      throw claimConflict(
        'already_claimed',
        `任务 ${id} 正在被其他进程回收，请稍后重试`,
        readClaimState(dir, id) || existing,
      );
    }
    return decided;
  }

  // 连续 5 轮都输给并发方：不静默吞掉，交回明确错误
  throw claimConflict(
    'claim_locked',
    `任务 ${id} 正在被其他进程修改，请稍后重试`,
    readClaimState(dir, id),
  );
  }
}

const EXEC_CWD_PROVIDERS = new Set(['claude-code', 'codex']);

/**
 * 各 provider 能否强制把子进程 cwd 设成任务 Worktree（R07）。
 * GUI/接口据此显示「已强制隔离」还是「仅协议层声明」，避免把受限 provider 说成强隔离。
 */
export function providerExecutionContext(name) {
  const def = PROVIDERS[name];
  if (!def) return null;
  const cwdEnforced = EXEC_CWD_PROVIDERS.has(name);
  return {
    provider: name,
    label: def.label,
    cwdEnforced,
    note: cwdEnforced
      ? `${def.label} 以子进程方式启动，cwd 被强制设为任务 Worktree`
      : `${def.label} 通过打开任务文件启动，无法强制设置子进程 cwd；Worktree 约束由任务正文声明，需人工确认实际改动落在该目录`,
  };
}

/** provider 的结构化启动配置：{ executable, args, shell: false }（R09） */
export function buildProviderLaunch(name, { bin, file, task } = {}) {
  const def = PROVIDERS[name];
  if (!def?.launch) return { ok: false, code: 'no_launch', error: '该 provider 不提供可执行启动配置（人工处理）' };
  const raw = def.launch({ file, task });
  const args = (raw?.args || []).map((a) => String(a));
  const target = resolveLaunchTarget(bin, args);
  if (!target.ok) return { ...target, provider: name, launcher: bin || null };
  return {
    ok: true,
    provider: name,
    executable: target.executable,
    args: target.args,
    shell: false,
    bridge: target.bridge || null,
    launcher: bin || null,
    resolvedFrom: target.resolvedFrom || null,
    preview: previewCommand(target.executable, target.args),
  };
}

/**
 * 真正启动子进程（R09）。
 *
 * 只接受「可执行文件 + 参数数组」，并固定 shell:false：任务正文是外部输入，
 * 一旦拼进命令行字符串就会被 shell 二次解释。传字符串命令行在这里直接拒绝，
 * 防止后续维护悄悄回到不安全的调用方式。
 */
export function runLauncher({ executable, args = [], cwd, timeoutMs = 1500, env } = {}) {
  return new Promise((resolve) => {
    if (!executable || typeof executable !== 'string') {
      resolve({ ok: false, code: 'spawn_failed', error: '可执行文件路径为空' });
      return;
    }
    if (!Array.isArray(args)) {
      resolve({
        ok: false,
        code: 'unsafe_spawn',
        error: '拒绝执行：args 必须是参数数组；把整条命令字符串交给 spawn 会让 shell 二次解释任务正文',
      });
      return;
    }
    let settled = false;
    const done = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    let child;
    try {
      child = spawn(executable, args, {
        // R09 核心：可执行文件与参数分离，不经过任何 shell
        shell: false,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        // R07：子进程 cwd 必须是任务自己的 Worktree，否则 Agent 会在主仓库里改代码
        ...(cwd ? { cwd } : {}),
        ...(env ? { env } : {}),
      });
    } catch (err) {
      done({ ok: false, code: 'spawn_failed', error: String(err?.message || err) });
      return;
    }
    child.on('error', (err) => done({ ok: false, code: 'spawn_failed', error: String(err?.message || err) }));
    child.on('exit', (code, signal) => {
      if (code === 0) done({ ok: true, code: 'woken', exitCode: 0 });
      else done({ ok: false, code: 'wake_exit_nonzero', error: `唤醒命令退出码 ${code ?? signal}` });
    });
    // IDE 启动器通常常驻不退出：1.5s 内没报错就按「已启动」返回，不阻塞界面
    setTimeout(() => {
      try {
        child.unref();
      } catch {
        /* 忽略 */
      }
      done({ ok: true, code: 'woken', note: '命令已启动，未等待退出' });
    }, timeoutMs);
  });
}

/**
 * 真的把对应 agent 叫起来。
 *
 * 与 dispatchTask 的分工：dispatchTask 只准备任务与命令（可审计、无副作用），
 * 唤醒是用户明确点击后才发生的动作，结果写回 wake.json 供界面展示。
 */
export async function wakeTask(config, id) {
  const dir = path.join(config.dataDir, 'dispatch');
  const safeId = String(id || '').replace(/[^A-Za-z0-9_-]/g, '');
  const file = path.join(dir, `${safeId}.md`);
  if (!safeId || !fs.existsSync(file)) {
    const err = new Error('任务不存在');
    err.code = 'task_not_found';
    throw err;
  }
  const text = fs.readFileSync(file, 'utf8');
  const providerRaw = (text.match(/^- provider：(.+)$/m) || [])[1]?.trim() || 'trae';
  const title = (text.match(/^# (.+)$/m) || [])[1]?.trim() || safeId;
  const body = text
    .split('\n')
    .slice(1)
    .join('\n')
    .split(/^- (?:目标文件|provider)：/m)[0]
    .trim();
  const record = (payload) => {
    const full = { id: safeId, provider: providerRaw, at: new Date().toISOString(), ...payload };
    try {
      fs.writeFileSync(wakeStatePath(dir, safeId), JSON.stringify(full, null, 2), 'utf8');
    } catch {
      /* 状态写不进去不影响唤醒结果本身 */
    }
    return full;
  };

  const name = resolveProviderName(config, providerRaw);
  const def = name ? PROVIDERS[name] : null;
  if (!def) return record({ ok: false, code: 'unknown_provider', error: `未知 provider：${providerRaw}` });
  if (!def.launch) return record({ ok: false, code: 'no_wake_command', error: '该 provider 不提供唤醒命令（人工处理）' });

  // R07：执行上下文必须是任务自己的 Worktree，缺失就拒绝启动，绝不回退主仓库
  const worktree = worktreeStateOf(config, safeId);
  const ctx = providerExecutionContext(name) || { cwdEnforced: false, note: null };
  const { cwdEnforced, note: cwdNote } = ctx;
  if (!worktree?.dir) {
    return record({
      ok: false,
      code: 'worktree_missing',
      cwdEnforced,
      cwdNote,
      error: `任务 ${safeId} 未绑定 Worktree，拒绝唤醒：必须先在专属 Worktree 中执行，禁止回主仓库改代码`,
    });
  }
  if (!worktree.exists) {
    return record({
      ok: false,
      code: 'worktree_missing',
      worktreeDir: worktree.dir,
      cwdEnforced,
      cwdNote,
      error: `任务 ${safeId} 的 Worktree 目录不存在（${worktree.dir}），拒绝唤醒`,
    });
  }
  const conflict = findWorktreeConflict(dir, safeId, worktree.dir);
  if (conflict) {
    return record({
      ok: false,
      code: 'worktree_conflict',
      worktreeDir: worktree.dir,
      conflictWith: conflict,
      cwdEnforced,
      cwdNote,
      error: `Worktree ${worktree.dir} 已被任务 ${conflict} 占用，不同任务不得共用同一 Worktree`,
    });
  }

  const info = describeProvider(name);
  const taskDoc = { id: safeId, title, body, file, worktree };
  const prompt = renderWakePrompt(taskDoc);
  if (!info?.path) {
    return record({
      ok: false,
      code: 'provider_unavailable',
      worktreeDir: worktree.dir,
      cwdEnforced,
      cwdNote,
      prompt,
      command: def.preview({ file, task: prompt }),
      error: `未找到 ${def.bins.join(' / ')}，请先安装，或复制命令手动执行`,
    });
  }

  // R09：结构化启动。可执行文件与参数彻底分离，任务正文只作为 argv 传递；
  // Windows 的 .cmd/.bat 入口要么解析出官方 .exe / node 入口，要么明确拒绝，
  // 不存在「静默降级成 shell 字符串」这条路径。
  const launch = buildProviderLaunch(name, { bin: info.path, file, task: prompt });
  if (!launch.ok) {
    return record({
      ok: false,
      code: launch.code || 'unsafe_launcher',
      worktreeDir: worktree.dir,
      cwdEnforced,
      cwdNote,
      launcher: launch.launcher || info.path,
      prompt,
      error: launch.error,
    });
  }
  const runOptions = cwdEnforced ? { cwd: worktree.dir } : {};
  let result;
  try {
    result = await runLauncher({ executable: launch.executable, args: launch.args, ...runOptions });
  } catch (err) {
    result = { ok: false, code: 'spawn_failed', error: String(err?.message || err) };
  }
  return record({
    ...result,
    command: launch.preview,
    bin: launch.executable,
    launcher: launch.launcher,
    bridge: launch.bridge,
    // 落盘一份结构化启动证据：可据此证明没有 shell 介入
    launch: { executable: launch.executable, args: launch.args, shell: false },
    worktreeDir: worktree.dir,
    cwd: runOptions.cwd || null,
    cwdEnforced,
    cwdNote,
    prompt,
  });
}

/**
 * 同一 Worktree 只能属于一个「正在执行」的任务：两个任务共用目录等于没有隔离，
 * 后唤醒的那个会覆盖前一个的改动。
 *
 * 占用判定按实际执行状态，而不是「是否登记过 Worktree」：
 * 已领取未回执、或已成功唤醒且未回执，才算占用；只是登记过路径的排队任务不算冲突，
 * 否则两个排队任务会互相把对方判成冲突，谁也启动不了。
 */
function findWorktreeConflict(dir, selfId, targetDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const target = norm(targetDir);
  for (const entry of entries) {
    if (!entry.endsWith('.wt.json')) continue;
    const otherId = entry.replace(/\.wt\.json$/, '');
    if (otherId === selfId) continue;
    const state = readWorktreeState({ dataDir: path.dirname(dir) }, otherId);
    if (!state?.dir) continue;
    if (norm(state.dir) !== target) continue;
    const claim = readClaimState(dir, otherId);
    if (claim?.done) continue;
    const woken = readWakeState(dir, otherId);
    const occupied = Boolean(claim && !claim.done) || Boolean(woken?.ok);
    if (!occupied) continue;
    return otherId;
  }
  return null;
}

/**
 * 领取一条派单任务：由执行侧（Trae 的 agent）通过 MCP 主动把任务取走并开始执行。
 *
 * 与 wakeTask 的分工：wakeTask 是 Assistant/GUI 侧「把 agent 叫起来」，依赖外部进程与焦点；
 * 本函数反过来由执行侧主动拉取，不依赖桌面 UI 注入，是可靠度最高的一条链路。
 * 领取结果写 <id>.claim.json；默认只领取未被领取过的任务，防止重复执行。
 * 不指定 id 时按派发时间倒序取最新一条：用户在 Trae 里说「领取派单」，期待拿到的是刚派的那条。
 */
export function claimDispatchTask(config, { id, provider, agent, force = false } = {}) {
  const dir = path.join(config.dataDir, 'dispatch');
  if (!fs.existsSync(dir)) {
    const err = new Error('还没有任何任务被派发');
    err.code = 'no_task';
    throw err;
  }
  const wantProvider = String(provider || '')
    .trim()
    .toLowerCase();

  const readTask = (name) => {
    const file = path.join(dir, name);
    let text = '';
    let mtime = 0;
    try {
      text = fs.readFileSync(file, 'utf8');
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
    const taskId = name.replace(/\.md$/, '');
    const pick = (label) => {
      const m = text.match(new RegExp(`^- ${label}：(.+)$`, 'm'));
      return m ? m[1].trim() : null;
    };
    return {
      id: taskId,
      file,
      mtime,
      title: (text.match(/^# (.+)$/m) || [])[1]?.trim() || taskId,
      body: text
        .split('\n')
        .slice(1)
        .join('\n')
        .split(/^- (?:目标文件|provider)：/m)[0]
        .trim(),
      provider: pick('provider'),
      from: pick('来源'),
      createdAt: pick('创建时间'),
      claimState: readClaimState(dir, taskId),
      worktree: worktreeStateOf(config, taskId),
    };
  };

  const all = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .map(readTask)
    .filter(Boolean);

  const agentName = String(agent || '').trim() || 'trae';
  const inScope = (t) => !wantProvider || (t.provider || '').toLowerCase() === wantProvider;

  let task;
  if (id) {
    const safeId = String(id)
      .trim()
      .replace(/[^A-Za-z0-9_-]/g, '');
    task = all.find((t) => t.id === safeId);
    if (!task) {
      const err = new Error(`任务不存在：${id}`);
      err.code = 'task_not_found';
      throw err;
    }
  } else {
    // 默认按派发时间倒序取最新一条可领取任务：
    // 无人领取的，或租约已过期 / 无法验证可回收的（后者在 acquireClaim 内换新令牌）
    // 注意：unverifiable 不是「过期」，但也不能当有效持有——它同样进入可回收集合，
    // 代价是历史数据里缺时间字段的旧 claim 可能被重派，需按 CHANGELOG 的迁移说明处理。
    task = all
      .filter(inScope)
      .filter(
        (t) =>
          !t.claimState ||
          (!t.claimState.done && leaseStateOf(t.claimState).state !== LEASE_STATE.VALID),
      )
      .sort((a, b) => b.mtime - a.mtime)[0];
    if (!task && !force) {
      // 已经没有新的待领取任务：若本 agent 之前领过但没标记完成，则把这条未完成任务再交回去，
      // 避免「领了却没干」「再领一次被告知没有待领取」这类卡死。
      task = all
        .filter(inScope)
        .filter((t) => t.claimState && t.claimState.agent === agentName && !t.claimState.done)
        .sort((a, b) => b.mtime - a.mtime)[0];
    }
    if (!task) {
      const latest = all.filter(inScope).sort((a, b) => b.mtime - a.mtime)[0];
      const hint = latest?.claimState
        ? `（最近一条 ${latest.id} 已于 ${latest.claimState.claimedAt || '时间未知'} 被 ${latest.claimState.agent || '未知领取方'} 领取，已完成：${latest.claimState.done ? '是' : '否'}）`
        : '';
      const err = new Error(
        (wantProvider ? `没有待领取的派单（provider=${wantProvider}）` : '没有待领取的派单') + hint,
      );
      err.code = 'no_pending_task';
      throw err;
    }
  }

  // 绑定了 Worktree 却没目录：说明目录被删/被清理，此时放行会让执行方回到主工作区乱改，必须拦住。
  // 校验放在领取之前：否则会先占用租约再抛错，任务被锁死却没人能执行。
  if (task.worktree && task.worktree.missing) {
    const err = new Error(
      `任务 ${task.id} 绑定的 Worktree 已不存在（${task.worktree.dir || '路径未记录'}），请先重新绑定工作目录再执行`,
    );
    err.code = 'worktree_missing';
    err.worktree = task.worktree;
    throw err;
  }

  // 真正的互斥在这里：同一任务同一时刻只有一个调用能拿到 claim（锁 + 租约判定都在内层完成）
  const finalClaim = acquireClaim(dir, task.id, {
    agentName,
    force,
    leaseMs: leaseMsOf(config),
  });
  const resumed = Boolean(
    finalClaim.attempt === task.claimState?.attempt && finalClaim.claimedAt === task.claimState?.claimedAt,
  );

  // 领取成功即 claimed：状态机不允许 queued 直接跳 running，执行方需自行推进到 running
  const ledger = syncTaskLedger(config, () => {
    if (!getTask(config, task.id)) {
      createTask(config, {
        taskId: task.id,
        taskType: 'dispatch',
        title: task.title,
        repositoryId: task.provider || null,
        assignedAgent: agentName,
      });
      ensureTaskStatus(config, task.id, TASK_STATUS.QUEUED, { reason: 'ledger-backfill' });
    }
    ensureTaskStatus(config, task.id, TASK_STATUS.CLAIMED, { reason: `claim:${finalClaim.claimToken || ''}` });
    patchTask(config, task.id, {
      assignedAgent: agentName,
      leaseExpiresAt: finalClaim.leaseExpiresAt || null,
      attemptCount: finalClaim.attempt || 0,
      worktreePath: task.worktree?.dir || null,
      branchName: task.worktree?.branch || null,
      baseCommit: task.worktree?.baseCommit || null,
    });
  });

  return {
    ...finalClaim,
    provider: task.provider,
    resumed,
    reclaimed: Boolean(finalClaim.reclaimedFrom),
    file: task.file,
    title: task.title,
    body: task.body,
    from: task.from,
    createdAt: task.createdAt,
    // 执行方必须按这个目录干活，回执时也按它校验
    worktree: task.worktree || null,
    // 台账当前态（状态 + 转换历史），供调用方展示真实进度
    ledger: getTask(config, task.id),
    ...(ledger ? { ledgerError: ledger } : {}),
  };
}

/**
 * 执行侧回执：把一条已领取任务标记为已完成（或失败），避免它一直挂在「已领取未完成」里被反复续领。
 */
export function completeDispatchTask(
  config,
  {
    id,
    status = 'done',
    note = '',
    agent,
    claimToken,
    force = false,
    finalCommit,
    changedFiles,
    testResult,
    reviewResult,
    completionSummary,
    verificationId,
  } = {},
) {
  const dir = path.join(config.dataDir, 'dispatch');
  const safeId = normalizeClaimId(id);
  const file = path.join(dir, `${safeId}.md`);
  if (!fs.existsSync(file)) {
    const err = new Error(`任务不存在：${safeId}`);
    err.code = 'task_not_found';
    throw err;
  }
  const callerAgent = String(agent || '').trim();
  const finalStatus = String(status || 'done').trim() === 'failed' ? 'failed' : 'done';
  let verification = null;
  let idempotent = false;
  /**
   * 回执的所有权校验、幂等判定、验证证据判定与落盘都在同一个跨进程临界区内完成（R08）。
   *
   * 校验通过到写入之间不能再有窗口，否则「A 校验通过 → A 暂停 → 租约过期 → B 回收重派 →
   * A 恢复并覆盖」会让旧 Agent 抢回任务所有权。临界区内只剩两种结果：旧方先落地
   * （随后 B 重派并换新令牌），或 B 先落地（旧回执因令牌不匹配被拒，B 的状态不受影响）。
   *
   * 幂等判定也必须在临界区内：区分「原本就已完成」和「刚刚被并发回执完成」。
   */
  const outcome = mutateTaskOwnership(config, {
    id: safeId,
    operation: 'complete',
    agent,
    claimToken,
    force,
    // 幂等回执需要读到「已完成」的记录才能返回既有结果，因此不在这里提前拦 already_done
    allowDone: true,
    // R13：租约过期后不得收口，否则过期结果会覆盖回收重派后的新一次领取
    requireLiveLease: true,
    wording: { verb: '提交回执' },
    mutate: (current) => {
      // 幂等：已经收口过的任务重复回执直接返回既有结果，不重写完成时间，也不允许翻转结论
      if (current?.done && !force) {
        idempotent = true;
        return null;
      }
      /**
       * 验证结果绑定（P0-6 / R05 / R10）：不允许「测试没过但任务算完成」，也不允许拿另一版代码
       * 或别的任务的通过结论来收口。
       *
       * 判定顺序（缺少任何一环都拒绝收口为 done）：
       *   1. 任务要求验证（全局 dispatch.requireVerification 或任务正文声明「必须验证：是」）却没有任何 verificationId → 拒绝；
       *   2. verificationId 指定的记录必须真实存在于台账 → 否则 verification_not_found；
       *   3. 记录的 taskId 必须**严格等于**当前任务 id（R10：null / undefined / 空串 / 非字符串 / 其他任务一律拒绝）；
       *   4. 状态必须严格等于 passed；skipped / failed / timeout / cancelled / unknown 一律不得通过；
       *   5. 要求验证的任务必须给出最终 Commit，且与验证记录 commit 完全一致。
       */
      const taskDoc = (() => {
        try {
          return fs.readFileSync(file, 'utf8');
        } catch {
          return '';
        }
      })();
      const taskRequiresVerification = /^- 必须验证：是\s*$/m.test(taskDoc);
      const verificationRequired = Boolean(config.dispatch?.requireVerification) || taskRequiresVerification;
      if (verificationId) {
        const record = getVerification(config, verificationId);
        if (!record) {
          const err = new Error(`验证记录不存在：${verificationId}`);
          err.code = 'verification_not_found';
          throw err;
        }
        verification = {
          verificationId: record.verificationId,
          taskId: record.taskId || null,
          status: record.status,
          commit: record.commit || null,
          completedAt: record.completedAt || null,
          durationMs: record.durationMs || 0,
        };
        if (!force && finalStatus === 'done') {
          // R05 核心：只有 passed 才算通过。skipped/timeout/cancelled/unknown 都不等于通过。
          // 先判状态再判归属：非 passed 记录无论如何都不能收口，报「验证未通过」比报归属错误
          // 更贴近用户要处理的动作（先修测试，再谈证据归属）。
          if (record.status !== 'passed') {
            const err = new Error(
              `验证状态为 ${record.status || 'unknown'}，不能把任务标记为完成；请修复后重新验证，或改为 status=failed`,
            );
            err.code = 'verification_failed';
            err.verification = verification;
            throw err;
          }
          // R10：严格相等。旧实现写成 `record.taskId && record.taskId !== safeId`，
          // 于是 taskId 缺失（null/undefined/空串）的历史记录会直接跳过归属校验，
          // 等于任何一条不属于本任务的绿单都能拿来收口。
          if (record.taskId !== safeId) {
            const actual = record.taskId === undefined ? '缺失' : JSON.stringify(record.taskId);
            const err = new Error(
              `验证记录 ${verificationId} 未绑定任务 ${safeId}（记录 taskId=${actual}），不能作为任务 ${safeId} 的完成证据；历史缺 taskId 的记录只能展示，不得作为通过证据`,
            );
            err.code = 'verification_task_mismatch';
            err.verification = verification;
            throw err;
          }
          if (verificationRequired) {
            if (!finalCommit) {
              const err = new Error('任务要求验证，回执必须提供 finalCommit，用来证明验证的是最终提交');
              err.code = 'final_commit_missing';
              err.verification = verification;
              throw err;
            }
            if (!record.commit) {
              const err = new Error('验证记录缺少 commit，无法证明通过的是最终提交');
              err.code = 'verification_commit_missing';
              err.verification = verification;
              throw err;
            }
          }
          if (finalCommit && record.commit && finalCommit !== record.commit) {
            const err = new Error(
              `回执提交 ${String(finalCommit).slice(0, 12)} 与验证记录提交 ${String(record.commit).slice(0, 12)} 不一致，验证的不是最终版本`,
            );
            err.code = 'verification_commit_mismatch';
            err.verification = verification;
            throw err;
          }
        }
      } else if (!force && finalStatus === 'done' && verificationRequired) {
        const err = new Error(
          taskRequiresVerification
            ? `任务 ${safeId} 在任务正文中声明必须验证，回执必须绑定验证结果（verificationId）`
            : '当前配置要求完成任务时必须绑定验证结果（verificationId）',
        );
        err.code = 'verification_required';
        throw err;
      }
      return {
        ...(current || {}),
        id: safeId,
        claimedBy: current?.claimedBy || callerAgent || current?.agent || 'trae',
        agent: callerAgent || current?.agent || 'trae',
        claimedAt: current?.claimedAt || new Date().toISOString(),
        done: true,
        status: finalStatus,
        note: String(note || '').trim(),
        completedAt: new Date().toISOString(),
        claimToken: current?.claimToken || String(claimToken || '').trim() || newClaimToken(),
        // 回执证据（9.3）：没有的字段留 null，不用空串冒充「已验证」
        finalCommit: finalCommit || null,
        changedFiles: Array.isArray(changedFiles) ? changedFiles.map((f) => String(f)) : [],
        testResult: testResult === undefined ? null : testResult,
        reviewResult: reviewResult === undefined ? null : reviewResult,
        completionSummary: String(completionSummary || note || '').trim(),
        // 验证证据与完成状态绑定：null 表示本次回执没有可追溯的验证记录，不美化
        verification,
        leaseExpiresAt: null,
        heartbeatAt: new Date().toISOString(),
      };
    },
  });
  const claim = outcome.claim || {};
  if (idempotent || !outcome.written) {
    return { ...claim, file, idempotent: true };
  }
  // 回执把任务推到终态：claimed/running/verifying 都能走到 completed 或 failed，
  // 中途态按顺序补齐再收口，避免出现「台账停在 claimed 而任务实际已完成」的账实不符
  const ledger = syncTaskLedger(config, () => {
    if (!getTask(config, safeId)) {
      createTask(config, { taskId: safeId, taskType: 'dispatch', assignedAgent: claim.agent });
      ensureTaskStatus(config, safeId, TASK_STATUS.QUEUED, { reason: 'ledger-backfill' });
      ensureTaskStatus(config, safeId, TASK_STATUS.CLAIMED, { reason: 'ledger-backfill' });
    }
    const target = finalStatus === 'done' ? TASK_STATUS.COMPLETED : TASK_STATUS.FAILED;
    if (finalStatus === 'done') {
      ensureTaskStatus(config, safeId, TASK_STATUS.RUNNING, { reason: 'complete' });
      ensureTaskStatus(config, safeId, TASK_STATUS.VERIFYING, { reason: 'complete' });
    }
    ensureTaskStatus(config, safeId, target, { reason: String(note || completionSummary || 'complete') });
    patchTask(config, safeId, {
      headCommit: claim.finalCommit,
      leaseExpiresAt: null,
      result: {
        status: claim.status,
        changedFiles: claim.changedFiles,
        completionSummary: claim.completionSummary,
      },
      verificationResult: claim.verification,
      error: finalStatus === 'failed' ? claim.note || null : null,
    });
  });
  return { ...claim, file, ledger: getTask(config, safeId), ...(ledger ? { ledgerError: ledger } : {}) };
}

/**
 * 续租（9.2）：执行方定期调用，刷新 heartbeatAt 并顺延 leaseExpiresAt。
 * 不续租就会被判过期、任务被回收，旧令牌随之作废。
 */
export function heartbeatDispatchTask(config, { id, agent, claimToken, extendMs } = {}) {
  const leaseMs = Number(extendMs) > 0 ? Number(extendMs) : leaseMsOf(config);
  /**
   * 续租走统一所有权入口（R08）：只能在跨进程临界区内基于**最新**领取记录续期。
   * 旧实现「读 claim → 校验 → 写回 → 回读比对令牌」看着安全，实际回读比的是自己刚写进去的
   * 令牌：读校验之后若发生回收重派，旧心跳会连令牌一起写回，把新租约换回旧租约，回读照样通过。
   */
  const { claim, id: safeId } = mutateTaskOwnership(config, {
    id,
    operation: 'heartbeat',
    agent,
    claimToken,
    requireLiveLease: true,
    requireTaskDoc: true,
    wording: { verb: '续租' },
    mutate: (current) => ({
      ...current,
      heartbeatAt: new Date().toISOString(),
      leaseExpiresAt: new Date(Date.now() + leaseMs).toISOString(),
    }),
  });
  // 续租同步台账：界面按 leaseExpiresAt 判断「还在跑」还是「疑似掉线」
  syncTaskLedger(config, () => patchTask(config, safeId, { leaseExpiresAt: claim.leaseExpiresAt }));
  return claim;
}

/**
 * 删除一条派单：把任务正文连同它的领取、唤醒状态一起清掉。
 *
 * 清单只增不减会让历史任务一直占着列表位置，用户也没有回收途径；
 * 删除只作用于 dispatch 目录下本模块生成的三类文件，id 走白名单字符，避免路径穿越。
 */
export function deleteDispatchTask(config, { id, agent, claimToken, force = false } = {}) {
  const dir = path.join(config.dataDir, 'dispatch');
  const safeId = String(id || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) {
    const err = new Error('id 必填');
    err.code = 'task_not_found';
    throw err;
  }
  const taskFile = path.join(dir, `${safeId}.md`);
  if (!fs.existsSync(taskFile)) {
    const err = new Error(`任务不存在：${safeId}`);
    err.code = 'task_not_found';
    throw err;
  }
  const callerAgent = String(agent || '').trim();
  const token = String(claimToken || '').trim();
  const hasCredential = Boolean(callerAgent || token);
  // 绑定的 worktree 目录不动：里面可能还有未合并的改动，误删等于毁掉别人的活；
  // 只清绑定记录，并把目录路径回给调用方，由用户决定是否 removeWorktree。
  const wt = readWorktreeState(config, safeId);

  /**
   * R14：删除必须进任务级互斥区。
   *
   * 旧实现是「读 claim → 校验 → 追加审计 → 直接删文件」，和心跳、回执、租约回收完全不在
   * 同一个临界区：A 心跳续租的同时管理员删除，两个动作各写各的，结果是 claim 被心跳写回来、
   * 任务文件却已经没了，或者删掉一半中断。现在整段「重读最新 claim → 校验凭证 → 写审计 →
   * 删除」都在 withReclaimGuard 内完成，其他操作要么先完成、要么被拒。
   */
  const result = mutateTaskOwnership(config, {
    id: safeId,
    operation: 'delete',
    agent: callerAgent,
    claimToken: token,
    force,
    allowDone: true,
    manageWithoutCredential: true,
    wording: { verb: '删除' },
    mutate: (current) => {
      /**
       * R15：审计先成功，再动文件。写不进去就中止，删完却没有留痕比不删更糟——
       * 事后无法回答「谁把这条任务抹掉了」。
       * 只对「正在被持有」的领取写审计：已完成的领取删除属正常收尾，写进去尽是噪音。
       */
      if (current && !current.done) {
        appendAdminAudit(
          config,
          {
            operation: 'delete-task',
            id: safeId,
            agent: callerAgent || null,
            credentialVerified: hasCredential,
            force: Boolean(force),
            previous: {
              agent: current.agent || current.claimedBy || null,
              claimToken: current.claimToken || null,
              done: Boolean(current.done),
              leaseExpiresAt: current.leaseExpiresAt || null,
            },
          },
          { strict: true },
        );
      }

      const removed = [];
      const warnings = [];
      const claimFile = claimStatePath(dir, safeId);
      /**
       * 删除顺序：正文 → 附属文件 → 领取记录。
       *
       * 先删领取记录、再删正文，一旦正文删不掉，就只剩一条「有记录、没正文」的任务挂在
       * 列表里点不开；反过来先删正文，正文删失败时 claim 从未被碰过，所有权与正文仍然一致，
       * 调用方重试即可，不存在半删除状态。
       */
      try {
        if (fs.existsSync(taskFile)) {
          fs.unlinkSync(taskFile);
          removed.push(taskFile);
        }
      } catch (err) {
        const e = new Error(`删除失败：${String(err?.message || err)}`);
        e.code = 'delete_failed';
        e.warnings = warnings;
        e.removedFiles = removed;
        throw e;
      }
      // 附属文件删不掉不影响删除语义（正文与所有权已一致），明确回传给调用方
      for (const file of [wakeStatePath(dir, safeId), worktreeStatePath(dir, safeId)]) {
        try {
          if (fs.existsSync(file)) {
            fs.unlinkSync(file);
            removed.push(file);
          }
        } catch (err) {
          warnings.push({ file, error: String(err?.message || err) });
        }
      }
      // 领取记录最后删：它在，所有权就在，并发的心跳/回执仍会被正常校验挡住
      if (fs.existsSync(claimFile)) {
        try {
          fs.unlinkSync(claimFile);
          removed.push(claimFile);
        } catch (err) {
          const tail = warnings.length
            ? `；此外有 ${warnings.length} 个附属文件未能删除：${warnings.map((w) => path.basename(w.file)).join('、')}`
            : '';
          const e = new Error(
            `删除失败：任务正文已删除，但领取记录未能清除（${String(err?.message || err)}），请重试删除${tail}`,
          );
          e.code = 'delete_failed';
          // 复合失败时把已累计的附属文件问题一并带出，调用方不必再去猜要手工收尾哪些文件
          e.warnings = warnings;
          e.removedFiles = removed;
          throw e;
        }
      }
      return { __removed: true, removedFiles: removed, warnings };
    },
  });

  const removedFiles = result.removedFiles || [];
  return {
    id: safeId,
    removed: removedFiles,
    count: removedFiles.length,
    warnings: result.warnings || [],
    worktreeDir: wt?.dir || null,
    // 撤销了一次活跃领取、又不是显式 force，才算「管理面干预」，需要界面上明确提示
    adminOperation: Boolean(result.claim && !result.claim.done && !force),
    revokedClaim:
      result.claim && !result.claim.done
        ? { agent: result.claim.agent || result.claim.claimedBy || null }
        : null,
  };
}

/**
 * 读出已派发的任务清单（按文件修改时间倒序）。
 * 领取与完成状态取自 claim.json：已领取未完成、已完成、失败要能区分开，界面才不会把完成项也写成「已领取」。
 */
export function listDispatchTasks(config, { limit = 50 } = {}) {
  const dir = path.join(config.dataDir, 'dispatch');
  if (!fs.existsSync(dir)) return { dir, count: 0, tasks: [] };
  const tasks = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    const file = path.join(dir, name);
    let text = '';
    let mtime = 0;
    try {
      text = fs.readFileSync(file, 'utf8');
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    const pick = (label) => {
      const m = text.match(new RegExp(`^- ${label}：(.+)$`, 'm'));
      return m ? m[1].trim() : null;
    };
    const id = name.replace(/\.md$/, '');
    const title = (text.match(/^# (.+)$/m) || [])[1]?.trim() || id;
    const provider = pick('provider');
    // 唤醒能力随任务一起返回，界面才能显示「能不能叫起来」与上次唤醒结果
    const providerName = resolveProviderName(config, provider);
    const info = providerName ? describeProvider(providerName) : null;
    const def = providerName ? PROVIDERS[providerName] : null;
    const claimState = readClaimState(dir, id);
    tasks.push({
      id,
      file,
      title,
      body: text
        .split('\n')
        .slice(1)
        .join('\n')
        .split(/^- (?:目标文件|provider)：/m)[0]
        .trim(),
      provider,
      from: pick('来源'),
      createdAt: pick('创建时间'),
      mtime,
      providerAvailable: Boolean(info?.available),
      providerReason: info?.reason || '',
      wakeCommand: def ? def.preview({ file, task: title }) : null,
      wakeState: readWakeState(dir, id),
      claimState,
      // 租约健康度随列表一起返回：过期但未完成的任务可以被重新领取，界面不必自己算
      leaseExpired: isLeaseExpired(claimState),
      leaseState: leaseStateOf(claimState).state,
      // 绑定状态同上：没有隔离目录的任务不该被当成「已就绪」直接派给执行方
      worktree: worktreeStateOf(config, id),
    });
  }
  tasks.sort((a, b) => b.mtime - a.mtime);
  return { dir, count: tasks.length, tasks: limit > 0 ? tasks.slice(0, limit) : tasks };
}
