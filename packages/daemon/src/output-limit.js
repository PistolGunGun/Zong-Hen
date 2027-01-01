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
  // F2：0.5 这类「大于 0 但取整为 0」的值不能把限额算成 0。
  // 链路：转换 → 有限性 → > 0 → 向下取整 → 再查 > 0 → 不合法回退默认值。
  let n;
  try {
    // Number(Symbol()) / 带抛错 valueOf 的对象会抛异常，同样按非法值回退
    n = Number(value);
  } catch {
    return fallback;
  }
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const floored = Math.floor(n);
  if (!Number.isFinite(floored) || floored <= 0) return fallback;
  return floored;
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

/** 未完成字符的尾部暂存上限：UTF-8 最长 4 字节，未完成部分最多 3 字节 */
export const UTF8_MAX_PENDING = 3;

/**
 * 缓存结构的页大小（F4）：每条流的缓存是一个按需扩容的 Buffer，容量按该页大小向上取整，
 * 并封顶在预算内。页大小只影响「未写满部分的余量」，不影响可缓存字节数。
 */
export const OUTPUT_CACHE_PAGE_BYTES = 64 * 1024;

/** 空视图常量：未写入任何字节时对外返回同一个空 Buffer，不额外分配对象 */
const EMPTY_BUFFER = Buffer.alloc(0);

/** 按首字节推断 UTF-8 字符长度；非法首字节（0xC0/0xC1、0xF5+、孤立尾字节）返回 0 */
export function utf8CharLength(lead) {
  if (lead <= 0x7f) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

/**
 * 判断合法首字节之后紧跟的第二字节是否落在 UTF-8 合法区间内（F3）。
 * 覆盖四类特殊边界：E0 A0-BF（排除 overlong 80-9F）、ED 80-9F（排除代理区 A0-BF）、
 * F0 90-BF（排除 overlong 80-8F）、F4 80-8F（排除 > U+10FFFF 的 90-BF）。
 * 其余合法首字节（C2-DF、E1-EC、EE-EF、F1-F3）的第二字节 80-BF 即合法。
 */
export function utf8SecondByteValid(lead, second) {
  if (second < 0x80 || second > 0xbf) return false;
  if (lead === 0xe0) return second >= 0xa0;
  if (lead === 0xed) return second <= 0x9f;
  if (lead === 0xf0) return second >= 0x90;
  if (lead === 0xf4) return second <= 0x8f;
  return true;
}

/**
 * 把 buffer 切成「完整前缀」+「仍可能合法的尾部 UTF-8 前缀」。
 * cut 之前全部按完整单元放行（合法字符，或无法再补全的非法字节按单字节处理）；
 * cut 之后只会是「首字节合法且第二字节合法/尚未到达」的未完成前缀，长度必然 < 4。
 * 已能确定不可能合法的前缀（C0/C1、F5-FF、孤立尾字节、第二字节越界、首字节后跟非续字节）
 * 一律立即放行，既不卡住解析，也不会留下无界或无效暂存。
 */
export function splitCompletePrefix(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return { cut: 0, pendingLen: 0 };
  let i = buf.length - 1;
  let back = 0;
  // 连续尾字节（10xxxxxx）最多 3 个，加上首字节正好覆盖 4 字节字符
  while (i >= 0 && back < 3 && (buf[i] & 0xc0) === 0x80) {
    i -= 1;
    back += 1;
  }
  // 整段都是尾字节：孤立 continuation，逐字节放行
  if (i < 0) return { cut: buf.length, pendingLen: 0 };
  const lead = buf[i];
  const need = utf8CharLength(lead);
  // C0/C1、F5-FF 等非法首字节：按单字节放行
  if (need === 0) return { cut: buf.length, pendingLen: 0 };
  const tailLen = buf.length - i;
  // 字节已够一个完整字符（或 ASCII 后跟孤立尾字节）：直接放行
  if (tailLen >= need) return { cut: buf.length, pendingLen: 0 };
  // 尚未补齐：第二字节已到达时必须先满足首字节约束，越界即确定非法，立即放行
  if (tailLen >= 2 && !utf8SecondByteValid(lead, buf[i + 1])) {
    return { cut: buf.length, pendingLen: 0 };
  }
  // 仍可能合法的不完整前缀才允许暂存
  return { cut: i, pendingLen: tailLen };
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
  while (i >= 0 && back < 3 && (buf[i] & 0xc0) === 0x80) {
    i -= 1;
    back += 1;
  }
  if (i < 0) return Buffer.alloc(0);

  const need = utf8CharLength(buf[i]);
  // 非法首字节按单字节处理，避免把整段输出丢光
  if (need === 0) return buf.subarray(0, end);
  if (i + need > end) {
    // 尾部字符不完整：第二字节若已确定越界（E0 80 等），它是非法单字节，可保留到 end；
    // 只有仍可能合法的不完整前缀才必须整体回退到 i 之前。
    if (end - i >= 2 && !utf8SecondByteValid(buf[i], buf[i + 1])) return buf.subarray(0, end);
    return buf.subarray(0, i);
  }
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
  // F4/F5：缓存结构。每条流恒为「0 或 1 个按需扩容的 Buffer」，
  // 并且两条流的容量共用同一个池：capacity.stdout + capacity.stderr <= limits.totalBytes。
  // 旧实现用 chunks[key].push(part) 无限追加：字节数虽被 allowance 卡住，但每来一个 data 事件
  // 就永久多一个数组元素和一个独立 Buffer 对象，每次 1 字节的极小分片会让对象数量没有上界。
  const cacheState = {
    capacity: { stdout: 0, stderr: 0 },
    bytes: { stdout: 0, stderr: 0 },
    buffers: { stdout: null, stderr: null },
    allocations: { stdout: 0, stderr: 0 },
    shrinks: { stdout: 0, stderr: 0 },
  };

  const stores = { stdout: createStreamStore('stdout'), stderr: createStreamStore('stderr') };

  function peerKey(key) {
    return key === 'stdout' ? 'stderr' : 'stdout';
  }

  /**
   * 容量回收：把一条流的容量缩到它的实际字节数，未使用的预留容量还给共享池。
   * 只在另一条流扩容且共享池不足时触发，保证不会因为「对方的预留余量」拒绝本流的真实预算。
   */
  function shrinkTo(key, target) {
    if (cacheState.capacity[key] <= target) return;
    if (target <= 0) {
      cacheState.buffers[key] = null;
      cacheState.capacity[key] = 0;
      cacheState.shrinks[key] += 1;
      return;
    }
    const smaller = Buffer.allocUnsafe(target);
    if (cacheState.bytes[key] > 0) {
      cacheState.buffers[key].copy(smaller, 0, 0, cacheState.bytes[key]);
    }
    cacheState.buffers[key] = smaller;
    cacheState.capacity[key] = target;
    cacheState.shrinks[key] += 1;
  }

  /**
   * 共享池扩容。need 是本次写入后该流需要的总容量。
   *  1) 本流余量够 → 直接用，不动共享池；
   *  2) 本流余量不够 → 先回收对端未使用的预留容量（shrink 到对端实际字节），再重算可用容量；
   *  3) 回收后仍不够 → 返回 false，由调用方按超限处理（此时是真实容量不足，不是被对方的余量挤掉）。
   * 不变式：capacity[key] <= streamLimit[key] 且 capacity.stdout + capacity.stderr <= totalBytes。
   */
  function ensureCapacity(key, extra) {
    const need = cacheState.bytes[key] + extra;
    if (need <= cacheState.capacity[key]) return true;
    if (need > streamLimit[key] || need > limits.totalBytes) return false;

    const peer = peerKey(key);
    let avail = Math.min(streamLimit[key], limits.totalBytes - cacheState.capacity[peer]);
    if (need > avail && cacheState.capacity[peer] > cacheState.bytes[peer]) {
      shrinkTo(peer, cacheState.bytes[peer]);
      avail = Math.min(streamLimit[key], limits.totalBytes - cacheState.capacity[peer]);
    }
    if (need > avail) return false;

    let target =
      cacheState.capacity[key] === 0
        ? Math.min(OUTPUT_CACHE_PAGE_BYTES, avail)
        : cacheState.capacity[key];
    while (target < need) target *= 2;
    if (target > avail) target = avail;

    const grown = Buffer.allocUnsafe(target);
    if (cacheState.bytes[key] > 0) {
      cacheState.buffers[key].copy(grown, 0, 0, cacheState.bytes[key]);
    }
    cacheState.buffers[key] = grown;
    cacheState.capacity[key] = target;
    cacheState.allocations[key] += 1;
    return true;
  }

  /** 单流缓存句柄：长期持有的 Buffer 数量恒为 0 或 1，容量由共享池统一分配 */
  function createStreamStore(key) {
    return {
      /** 把片段复制进自有 Buffer：外部 chunk 引用不再被长期持有 */
      write(part) {
        if (part.length === 0) return true;
        if (!ensureCapacity(key, part.length)) return false;
        part.copy(cacheState.buffers[key], cacheState.bytes[key]);
        cacheState.bytes[key] += part.length;
        return true;
      },
      view() {
        return cacheState.buffers[key] === null
          ? EMPTY_BUFFER
          : cacheState.buffers[key].subarray(0, cacheState.bytes[key]);
      },
      get bytes() {
        return cacheState.bytes[key];
      },
      get capacity() {
        return cacheState.capacity[key];
      },
      get objects() {
        return cacheState.buffers[key] === null ? 0 : 1;
      },
      get allocations() {
        return cacheState.allocations[key];
      },
      get shrinks() {
        return cacheState.shrinks[key];
      },
    };
  }

  /** 写入完整字符片段；理论不会失败（片段已受 allowance 约束），万一失败按超限处理，不静默丢字节 */
  function writeChunk(key, part) {
    if (part.length === 0) return;
    if (stores[key].write(part)) return;
    exceeded = true;
    exceededStream = key;
  }
  const kept = { stdout: 0, stderr: 0 };
  const raw = { stdout: 0, stderr: 0 };
  // 已占用的预算字节：pending 从收到那一刻起就计费（不依赖 kept/totalKept）。
  // 补齐转完整缓存时只搬迁、不重复计费；stop() 丢弃 pending 也不退还占用。
  const occupied = { stdout: 0, stderr: 0 };
  // F1：每条流独立的 UTF-8 增量解析状态。Node 的 data 事件不保证字符完整落在同一个
  // Buffer 里，尾部残留字节必须先暂存、等后续字节补齐再一次性计费，否则会把一个字切两半。
  const pendings = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  let totalKept = 0;
  let totalRaw = 0;
  let totalOccupied = 0;
  let stopped = false;
  let exceeded = false;
  let exceededStream = null;

  /**
   * 写入一个 chunk：先按流拼合暂存 → 切出完整字符前缀 → 用完整字符的实际字节数
   * 去对预算 → 放得下才保存 → 放不下立即置超限并停止缓存。
   * 返回 false 表示这条流已经放不下了，调用方无需再关心。
   */
  function push(stream, chunk) {
    const key = stream === 'stderr' ? 'stderr' : 'stdout';
    if (stopped) return false;
    if (chunk === null || chunk === undefined) return true;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (buf.length === 0) return true;

    // 原始流入字节照常记账（超限后也计，用来区分「来了多少」与「留了多少」）
    raw[key] += buf.length;
    totalRaw += buf.length;
    if (exceeded) return false;

    const head = pendings[key];
    const work = head.length > 0 ? Buffer.concat([head, buf]) : buf;

    const { cut } = splitCompletePrefix(work);
    const restBytes = work.length - cut;

    // 预算只看已占用字节（kept + pending + 已丢弃但已计费的 pending），不只看 kept。
    // head 在上一次到达时已经计费，本次只需为新到达的 buf 字节计费。
    const streamLeft = Math.max(streamLimit[key] - occupied[key], 0);
    const totalLeft = Math.max(limits.totalBytes - totalOccupied, 0);
    const allowance = Math.min(streamLeft, totalLeft);

    if (buf.length > allowance) {
      // 新字节放不下：只接纳 allowance 字节（pending 首字节同样计入），剩余丢弃并立即超限。
      // 保留部分仍按完整字符边界截断，不存半个字符；暂存整体清空，不再缓存。
      const accepted = head.length + allowance;
      occupied[key] += allowance;
      totalOccupied += allowance;
      const part =
        accepted > 0 ? truncateAtCharBoundary(work.subarray(0, cut), accepted) : Buffer.alloc(0);
      if (part.length > 0) {
        writeChunk(key, part);
        kept[key] += part.length;
        totalKept += part.length;
      }
      pendings.stdout = Buffer.alloc(0);
      pendings.stderr = Buffer.alloc(0);
      exceeded = true;
      exceededStream = key;
      return false;
    }

    // 新字节全部在预算内：收到即计费（包含即将暂存的尾字节）。
    occupied[key] += buf.length;
    totalOccupied += buf.length;

    if (cut > 0) {
      // pending 转完整缓存：字节已经计费，这里只搬迁，不再增加占用。
      const part = work.subarray(0, cut);
      writeChunk(key, part);
      kept[key] += part.length;
      totalKept += part.length;
    }

    if (restBytes > 0) {
      // 有限暂存：UTF-8 未完成部分最多 3 字节；超出说明是非法序列，只留上限内的部分，
      // 不做无界累加，也不悄悄扩大预算。
      const keep = Math.min(restBytes, UTF8_MAX_PENDING);
      pendings[key] = Buffer.from(work.subarray(cut, cut + keep));
    } else {
      pendings[key] = Buffer.alloc(0);
    }
    return true;
  }

  /** 结束写入（进程已关闭 / 已超时 / 已失败）：此后到达的 chunk 一律不再缓存 */
  function stop() {
    stopped = true;
    // 残留字节无法独立成字，结束即丢弃，绝不让它进缓存（也就不会出现 U+FFFD）。
    // 但已发生的预算占用（occupied）不退还，超限状态也不因此撤销。
    pendings.stdout = Buffer.alloc(0);
    pendings.stderr = Buffer.alloc(0);
  }

  /** 取当前缓存快照；任何时刻调用结果一致，与 close/error/timeout 的先后无关 */
  function snapshot() {
    return {
      stdout: stores.stdout.view().toString('utf8'),
      stderr: stores.stderr.view().toString('utf8'),
      bytes: { stdout: kept.stdout, stderr: kept.stderr, total: totalKept },
      occupied: { stdout: occupied.stdout, stderr: occupied.stderr, total: totalOccupied },
      raw: { stdout: raw.stdout, stderr: raw.stderr, total: totalRaw },
      limits: { ...limits },
      limitExceeded: exceeded,
      limitExceededStream: exceededStream,
      limitCode: exceeded ? OUTPUT_LIMIT_CODE : null,
      pending: { stdout: pendings.stdout.length, stderr: pendings.stderr.length },
      // F4：缓存结构统计。objects 是长期持有的 Buffer 对象数（每流恒为 0 或 1），
      // capacity 是已分配的容量（按页向上取整，封顶在预算内），bytes 是实际缓存字节数。
      cache: {
        objects: { stdout: stores.stdout.objects, stderr: stores.stderr.objects },
        capacity: {
          stdout: stores.stdout.capacity,
          stderr: stores.stderr.capacity,
          total: stores.stdout.capacity + stores.stderr.capacity,
        },
        allocations: { stdout: stores.stdout.allocations, stderr: stores.stderr.allocations },
        // F5：容量回收次数。只在对端扩容且共享池不足时发生，可用来观察是否出现抖动。
        shrinks: { stdout: stores.stdout.shrinks, stderr: stores.stderr.shrinks },
        bytes: {
          stdout: stores.stdout.bytes,
          stderr: stores.stderr.bytes,
          total: stores.stdout.bytes + stores.stderr.bytes,
        },
      },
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