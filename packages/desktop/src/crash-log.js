'use strict';

/**
 * 崩溃/异常日志（Electron 主进程侧）。
 *
 * 落盘位置：<workspace>/.zonghen/logs/<进程类型>-YYYY-MM-DD.log
 * 轮转策略：单文件超过 5MB 自动切分到 <进程类型>-YYYY-MM-DD.N.log
 * 保留策略：按文件名日期判定，超过 7 天的日志自动清理
 *
 * 与 packages/daemon/src/logger.js 保持同一套落盘规则；
 * daemon 侧是 ESM、主进程是 CommonJS，故各自实现一份而互不耦合。
 * 约束：日志写入属于旁路能力，任何失败都必须静默降级，绝不影响主进程运行。
 */

const fs = require('node:fs');
const path = require('node:path');

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_KEEP_DAYS = 7;

// 仅匹配本模块自己产出的日志文件，避免误删目录里的其它内容
const LOG_FILE_RE = /^([a-z][a-z0-9-]*)-(\d{4})-(\d{2})-(\d{2})(?:\.(\d+))?\.log$/;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(value) {
  return value < 10 ? `0${value}` : String(value);
}

/** 本地日期戳：YYYY-MM-DD */
function dayStamp(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 把任意抛出物归一成 { message, stack } */
function errorInfo(err) {
  if (err === undefined || err === null) return { message: 'unknown error', stack: null };
  if (err instanceof Error) {
    return { message: err.message || err.name || 'Error', stack: err.stack || null };
  }
  if (typeof err === 'string') return { message: err, stack: null };
  try {
    return { message: JSON.stringify(err), stack: null };
  } catch {
    return { message: String(err), stack: null };
  }
}

function safeJson(obj) {
  try {
    return JSON.stringify(obj);
  } catch {
    return '{}';
  }
}

function statSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** 在指定日期内挑一个还没写满的文件名：基础文件写满后依次用 day.1.log / day.2.log ... */
function pickFileName(dir, prefix, day, incomingBytes, maxBytes) {
  const base = `${prefix}-${day}.log`;
  if (statSize(path.join(dir, base)) + incomingBytes <= maxBytes) return base;
  for (let i = 1; i < 1000; i += 1) {
    const name = `${prefix}-${day}.${i}.log`;
    if (statSize(path.join(dir, name)) + incomingBytes <= maxBytes) return name;
  }
  return `${prefix}-${day}.${Date.now()}.log`;
}

/**
 * @param {{
 *   resolveDataDir: () => string|null,
 *   processType?: string,
 *   keepDays?: number,
 *   maxBytes?: number,
 * }} opts
 * resolveDataDir 每次写入时求值，便于工作区切换后自动跟随；
 * 返回的是数据根目录（通常为 <workspace>/.zonghen），日志统一写入其下的 logs/。
 */
function createCrashLogger(opts) {
  const resolveDataDir = typeof opts?.resolveDataDir === 'function' ? opts.resolveDataDir : () => null;
  const processType = opts?.processType || 'desktop';
  const keepDays = Number(opts?.keepDays) > 0 ? Number(opts.keepDays) : LOG_KEEP_DAYS;
  const maxBytes = Number(opts?.maxBytes) > 0 ? Number(opts.maxBytes) : LOG_MAX_BYTES;

  let lastPruneAt = 0;
  let writing = false;
  let lastFile = null;
  let lastDir = null;

  function currentDir() {
    let dataDir = null;
    try {
      dataDir = resolveDataDir();
    } catch {
      dataDir = null;
    }
    if (!dataDir) return null;
    const dir = path.join(dataDir, 'logs');
    if (dir !== lastDir) {
      lastDir = dir;
      lastPruneAt = 0; // 换目录后重新做一次清理
    }
    return dir;
  }

  /** 清理超过保留天数的历史日志（按文件名日期，节流到 6 小时一次） */
  function prune(now = Date.now()) {
    const dir = currentDir();
    if (!dir) return [];
    if (now - lastPruneAt < PRUNE_INTERVAL_MS) return [];
    lastPruneAt = now;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const removed = [];
    for (const name of names) {
      const m = LOG_FILE_RE.exec(name);
      if (!m) continue;
      const [, , y, mo, d] = m;
      const dayStart = new Date(Number(y), Number(mo) - 1, Number(d)).getTime();
      if (!Number.isFinite(dayStart)) continue;
      if (dayStart + DAY_MS < now - keepDays * DAY_MS) {
        try {
          fs.unlinkSync(path.join(dir, name));
          removed.push(name);
        } catch {
          /* 单个文件删不掉不影响其它清理 */
        }
      }
    }
    return removed;
  }

  function write(text) {
    const dir = currentDir();
    if (!dir) return null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      prune();
      const day = dayStamp();
      const name = pickFileName(dir, processType, day, Buffer.byteLength(text, 'utf8'), maxBytes);
      const file = path.join(dir, name);
      fs.appendFileSync(file, text, 'utf8');
      lastFile = file;
      return file;
    } catch {
      return null;
    }
  }

  /**
   * @param {'error'|'warn'|'info'} level
   * @param {string} scope 事件来源，如 uncaughtException / render-process-gone
   * @param {unknown} detail 错误对象或描述文本
   * @param {Record<string, unknown>} [extra] 附加结构化字段
   */
  function log(level, scope, detail, extra) {
    if (writing) return null;
    writing = true;
    try {
      const at = new Date();
      const info = errorInfo(detail);
      const extras = extra && Object.keys(extra).length ? ` ${safeJson(extra)}` : '';
      let block = `[${at.toISOString()}] [${processType}] ${String(level).toUpperCase()} ${scope}${extras}\n`;
      if (info.message) block += `${info.message}\n`;
      if (info.stack) {
        const lines = String(info.stack).split('\n');
        // 栈首行通常就是 "Error: message"，与上一行重复，跳过
        const rest = lines[0] && info.message && lines[0].includes(info.message) ? lines.slice(1) : lines;
        if (rest.length) block += `${rest.join('\n')}\n`;
      }
      return write(block);
    } finally {
      writing = false;
    }
  }

  return {
    log,
    error: (scope, detail, extra) => log('error', scope, detail, extra),
    warn: (scope, detail, extra) => log('warn', scope, detail, extra),
    info: (scope, detail, extra) => log('info', scope, detail, extra),
    prune,
    dir: () => currentDir(),
    lastFile: () => lastFile,
    currentFile: () => {
      const dir = currentDir();
      return dir ? path.join(dir, `${processType}-${dayStamp()}.log`) : null;
    },
  };
}

module.exports = { createCrashLogger, errorInfo, dayStamp, LOG_MAX_BYTES, LOG_KEEP_DAYS };
