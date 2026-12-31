/**
 * Daemon 单实例锁（R08 运行模型约束）。
 *
 * 任务所有权的互斥是在进程内用 Promise 队列 + 原子替换做的。这个做法的前提是
 * 「同一份 dataDir 只有一个 daemon 进程在写」。如果这个前提不成立（用户手动再起
 * 一个、桌面端拉起时没检测到旧实例、崩溃残留的旧进程仍在跑），两个进程会各自持有
 * 自己的内存队列去改同一批 JSON，所有权语义立刻失效。
 *
 * 因此这里把「单实例」做成可执行的机制而不是文档声明：启动时用 O_EXCL（flag: 'wx'）
 * 原子创建 <dataDir>/daemon.lock，写清自己的 pid/workspace/port。第二个实例创建失败，
 * 会读到持有者信息并**拒绝启动**（退出码 1），不会静默降级为「两个实例共享存储」。
 *
 * 崩溃残留处理：持有者 PID 已不存在时视为残留，清理后重试一次。
 * 正在写入的锁（读到空文件/坏 JSON）不会被当成残留抢走，除非它已经超过宽限期。
 */
import fs from 'node:fs';
import path from 'node:path';

export const DAEMON_LOCK_FILENAME = 'daemon.lock';

/** 空/损坏锁文件的宽限期：可能是别的进程刚创建还没写完，不能立刻抢占 */
export const LOCK_GRACE_MS = 30_000;

export function daemonLockPath(dataDir) {
  return path.join(dataDir, DAEMON_LOCK_FILENAME);
}

function readLockFile(file) {
  try {
    const stat = fs.statSync(file);
    const raw = fs.readFileSync(file, 'utf8');
    let info = null;
    try {
      info = JSON.parse(raw);
    } catch {
      info = null;
    }
    return { exists: true, stat, raw, info };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, stat: null, raw: '', info: null };
    return { exists: true, stat: null, raw: '', info: null, error: String(err?.message || err) };
  }
}

/** PID 是否存在（跨平台可用；Windows 下 EPERM 说明进程存在但无权限） */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/**
 * 获取单实例锁。
 * @returns {{ok: true, file: string, info: object, release: Function}
 *          | {ok: false, code: string, file: string, holder: object|null, message: string}}
 */
export function acquireDaemonLock({ dataDir, workspace, port, now = Date.now(), graceMs = LOCK_GRACE_MS } = {}) {
  if (!dataDir) throw new Error('acquireDaemonLock 需要 dataDir');
  fs.mkdirSync(dataDir, { recursive: true });
  const file = daemonLockPath(dataDir);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const info = {
      pid: process.pid,
      workspace: workspace ? path.resolve(workspace) : null,
      port: Number(port) || null,
      at: new Date(now).toISOString(),
    };
    try {
      // flag 'wx' = O_CREAT|O_EXCL：创建与占用是同一个原子操作，不存在「先查有没有再写」的空窗
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeFileSync(fd, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
        try {
          fs.fsyncSync(fd);
        } catch {
          /* 某些文件系统不支持 fsync，内容已经落盘即可 */
        }
      } finally {
        fs.closeSync(fd);
      }
      return {
        ok: true,
        file,
        info,
        release() {
          // 只删自己的锁：新实例已经接管时不能把它的锁一起删掉
          const cur = readLockFile(file);
          if (cur.exists && cur.info && Number(cur.info.pid) === process.pid) {
            try {
              fs.unlinkSync(file);
              return true;
            } catch {
              return false;
            }
          }
          return false;
        },
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        return {
          ok: false,
          code: 'lock_failed',
          file,
          holder: null,
          message: `无法创建 daemon 锁 ${file}: ${err?.message || err}`,
        };
      }
      const cur = readLockFile(file);
      const holder = cur.info || null;
      const holderPid = holder ? Number(holder.pid) : NaN;
      const ageMs = cur.stat ? Math.max(0, now - Number(cur.stat.mtimeMs || 0)) : Number.POSITIVE_INFINITY;

      if (!holder || !Number.isInteger(holderPid)) {
        // 锁文件存在但读不出持有者：可能是别人刚创建还没写完。
        // 只有超过宽限期才认定是残留，否则一律拒绝，避免两个实例同时跑。
        if (cur.stat && ageMs > graceMs) {
          try {
            fs.unlinkSync(file);
          } catch {
            /* 竞争下可能已被别人删掉，重试即可 */
          }
          continue;
        }
        return {
          ok: false,
          code: 'lock_corrupt',
          file,
          holder: null,
          message: `daemon 锁 ${file} 内容不完整（可能是另一个实例正在启动）`,
        };
      }

      if (pidAlive(holderPid)) {
        return {
          ok: false,
          code: 'already_running',
          file,
          holder,
          message: `已有 daemon 实例在运行（pid ${holderPid}${
            holder.workspace ? `，工作区 ${holder.workspace}` : ''
          }${holder.port ? `，端口 ${holder.port}` : ''}），本实例拒绝启动`,
        };
      }

      // 持有者已不存在：崩溃残留，清掉后重试一次
      try {
        fs.unlinkSync(file);
      } catch {
        /* 忽略：下一轮会重新判定 */
      }
    }
  }

  const cur = readLockFile(file);
  return {
    ok: false,
    code: 'already_running',
    file,
    holder: cur.info || null,
    message: `已有 daemon 实例持有 ${file}，本实例拒绝启动`,
  };
}
