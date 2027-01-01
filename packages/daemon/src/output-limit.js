/**
 * R43-A：子进程输出缓存硬上限。
 *
 * 旧实现（worktree.js.runSpawn / checkers.js.runCommand）对 stdout / stderr 做
 * `stdout += d.toString()` 纯字符串无界累加：既没有单流上限，也没有合计上限，
 * 更没有任何「停止缓存」的动作。验证命令一旦持续输出（日志刷屏、把大文件 cat 到
 * 标准输出、构建工具打详细日志），缓存会一直涨到 V8 字符串上限抛 RangeError，
 * 该异常从 data 回调里抛出、不属于 runSpawn 的 Promise 链，最终被 daemon 的
 * uncaughtException 兜住并 shutdownAfterFatal()，验证记录来不及落台账，
 * 任务永远停在 verifying。
 *
 * 这里的约束是「执行期」的，而不是执行完再截：
 *  - 字节统计：按 Buffer 字节数算，不用字符串 length（length 是 UTF-16 码元数，
 *    中文/emoji 会严重低估真实内存占用）；
 *  - 三个限额：单流 stdout、单流 stderr、stdout+stderr 合计；
 *  - 超限即停：一旦某个 chunk 放不进去，立刻置超限状态，后续 chunk 直接丢弃，
 *    既不拼接也不缓存；
 *  - UTF-8 边界：截断只在完整字符的边界上发生，不把多字节字符切一半；
 *  - 状态先于事件顺序：超限状态在 data 回调内同步置位，不依赖 close/error/timeout
 *    谁先到，调用方任何时候取快照拿到的都是同一个结论。
 *
 * 本模块只负责「缓存多少、怎么截、超没超」，不负责进程终止策略（R43-B 范围）。
 */

/** 超限统一标识：调用方据此判定「这条结果不是成功，也不是干净失败」 */
export const OUTPUT_LIMIT_CODE = 'OUTPUT_LIMIT_EXCEEDED';

/** 默认限额：单流 4MiB、合计 6MiB（合计小于两流之和，先到先限） */
export const OUTPUT_LIMIT_DEFAULTS = Object.freeze({
  stdoutBytes: 4 * 1024 * 1024,
  stderrBytes: 4 * 1024 * 1024,
  totalBytes: 6 * 1024 * 1024,
});

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * 归一限额配置。允许调用方（config.verify.outputLimits / config.static.outputLimits）
 * 覆盖默认值，非法值一律回落到默认值，不因为配置写错就退化成无上限。
 */
export function resolveOutputLimits(source) {
  const raw = source && typeof source === 'object' ? source : {};
  return {
    stdoutBytes: positiveInt(raw.stdoutBytes, OUTPUT_LIMIT_DEFAULTS.stdoutBytes),
    stderrBytes: positiveInt(raw.stderrBytes, OUTPUT_LIMIT_DEFAULTS.stderrBytes),
    totalBytes: positiveInt(raw.totalBytes, OUTPUT_LIMIT_DEFAULTS.totalBytes),
  };
}

/**
 * 从 buffer 头部取 maxBytes 字节，且不切断 UTF-8 多字节字符。
 * 尾部如果正好落在一个字符中间，就回退到该字符的起始字节之前，
 * 宁可少留几个字节，也不让结果里出现 U+FFFD 碎片。
 */
export function truncateAtCharBoundary(buf, maxBytes) {
  if (!Buffer.isBuffer(buf)) return Buffer.alloc(0);
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (buf.length <= maxBytes) return buf;

  const end = maxBytes;
  let i = end - 1;
  let back = 0;
  // 连续尾字节（10xxxxxx）最多 3 个，加首字节正好覆盖 4 字节字符
  while (i >= 0 && back < 3 && (buf[i] & 0xc0) === 0x80) {
    i -= 1;
    back += 1;
  }
  if (i < 0) return Buffer.alloc(0);

  const lead = buf[i];
  let need = 1;
  if ((lead & 0x80) === 0x00) need = 1;
  else if ((lead & 0xe0) === 0xc0) need = 2;
  else if ((lead & 0xf0) === 0xe0) need = 3;
  else if ((lead & 0xf8) === 0xf0) need = 4;
  // 非法首字节按单字节处理，避免把整段输出丢光
  if (i + need > end) return buf.subarray(0, i);
  return buf.subarray(0, end);
}

/**
 * 创建一份输出预算。一个子进程一份，stdout / stderr 共用同一个合计额度。
 *
 * @param {{ stdoutBytes?: number, stderrBytes?: number, totalBytes?: number }} [options]
 */
export function createOutputBudget(options = {}) {
  const limits = resolveOutputLimits(options);
  const streamLimit = { stdout: limits.stdoutBytes, stderr: limits.stderrBytes };
  const chunks = { stdout: [], stderr: [] };
  const kept = { stdout: 0, stderr: 0 };
  let totalKept = 0;
  let stopped = false;
  let exceeded = false;
  let exceededStream = null;

  /**
   * 写入一个 chunk。返回 false 表示「这条流已经放不下了」，调用方无需再关心，
   * 后续 chunk 会在这里被直接丢弃。
   */
  function push(stream, chunk) {
    const key = stream === 'stderr' ? 'stderr' : 'stdout';
    if (stopped || exceeded) return false;
    if (chunk === null || chunk === undefined) return true;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (buf.length === 0) return true;

    const streamLeft = Math.max(streamLimit[key] - kept[key], 0);
    const totalLeft = Math.max(limits.totalBytes - totalKept, 0);
    const allowed = Math.min(buf.length, streamLeft, totalLeft);

    if (allowed > 0) {
      const part = allowed === buf.length ? buf : truncateAtCharBoundary(buf, allowed);
      if (part.length > 0) {
        chunks[key].push(part);
        kept[key] += part.length;
        totalKept += part.length;
      }
    }

    // 有字节被丢掉就算超限：不区分「刚好填满」和「填满后还继续来」
    if (allowed < buf.length) {
      exceeded = true;
      exceededStream = key;
    }
    return !exceeded;
  }

  /** 结束写入（进程已关闭 / 已超时 / 已失败）：此后到达的 chunk 一律不再缓存 */
  function stop() {
    stopped = true;
  }

  /** 取当前缓存快照；任何时刻调用结果一致，与 close/error/timeout 的先后无关 */
  function snapshot() {
    return {
      stdout: Buffer.concat(chunks.stdout).toString('utf8'),
      stderr: Buffer.concat(chunks.stderr).toString('utf8'),
      bytes: { stdout: kept.stdout, stderr: kept.stderr, total: totalKept },
      limits: { ...limits },
      limitExceeded: exceeded,
      limitExceededStream: exceededStream,
      limitCode: exceeded ? OUTPUT_LIMIT_CODE : null,
    };
  }

  return {
    limits,
    push,
    stop,
    snapshot,
    get exceeded() {
      return exceeded;
    },
    get stopped() {
      return stopped;
    },
  };
}