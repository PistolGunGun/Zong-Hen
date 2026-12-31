/**
 * 升级6 R19：守卫 tomb 异常清理。
 *
 * 遗留缺陷：守卫位置被目录占用时，rename 到 tomb 成功，但 unlinkSync 删不掉目录，
 * reclaimGuard() 返回 reclaimed_left_tomb 就算完事——原守卫路径虽然空出来了，
 * dispatch 目录里却会永久留下 tomb，反复出现就不断堆积。
 *
 * 修复要点：
 *  - 普通文件 tomb：unlink
 *  - 空目录 tomb：rmdir（不递归）
 *  - 非空目录 / 文件被占用：保留原样并登记残留，绝不递归删未知内容
 *  - 放够时间的残留由 sweepGuardTombs() 清扫，且不碰守卫本体与 claim
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  __guardTombResidue,
  __guardTombResidueStats,
  __resetGuardTombResidue,
  claimDispatchTask,
  dispatchTask,
  heartbeatDispatchTask,
  sweepGuardTombs,
} from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r19-'));
  return { dataDir, workspace: dataDir };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function dispatchDir(config) {
  return path.join(config.dataDir, 'dispatch');
}

function guardFile(config, id) {
  return path.join(dispatchDir(config), `${id}.reclaim.guard`);
}

function setup() {
  const config = mkConfig();
  const task = dispatchTask(config, { title: 'R19 tomb', body: '异常目录回收', provider: 'manual' });
  const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
  return { config, task, claim };
}

function tombNames(config) {
  try {
    return fs.readdirSync(dispatchDir(config)).filter((n) => n.includes('.reclaim.guard.') && n.endsWith('.tomb'));
  } catch {
    return [];
  }
}

function ageFile(target, msAgo = 60_000) {
  const past = new Date(Date.now() - msAgo);
  fs.utimesSync(target, past, past);
}

test('R19.1 空目录守卫回收后不留下永久 tomb', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    fs.mkdirSync(guard);
    ageFile(guard);
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken, '空目录占位不得阻塞临界区');
    assert.equal(fs.existsSync(guard), false, '守卫原位必须清空');
    assert.deepEqual(tombNames(config), [], '空目录 tomb 必须被 rmdir 清掉，不能留下永久残留');
  } finally {
    cleanup(config);
  }
});

test('R19.2 非空目录守卫不得被递归误删，内容原样保留', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  try {
    fs.mkdirSync(guard);
    const keep = path.join(guard, 'user-data.txt');
    fs.writeFileSync(keep, '不要把这份文件删掉', 'utf8');
    fs.mkdirSync(path.join(guard, 'nested'));
    fs.writeFileSync(path.join(guard, 'nested', 'inner.txt'), 'nested', 'utf8');
    ageFile(guard);

    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken, '非空目录占位同样要能继续互斥');
    assert.equal(fs.existsSync(guard), false, '守卫原位必须空出');

    const tombs = tombNames(config);
    assert.equal(tombs.length, 1, `应保留 1 个 tomb 目录，实际 ${JSON.stringify(tombs)}`);
    const tomb = path.join(dispatchDir(config), tombs[0]);
    assert.equal(fs.statSync(tomb).isDirectory(), true, 'tomb 应仍是目录');
    const keptInTomb = path.join(tomb, 'user-data.txt');
    assert.equal(fs.existsSync(keptInTomb), true, '目录里的用户文件不得被递归删除');
    assert.equal(fs.readFileSync(keptInTomb, 'utf8'), '不要把这份文件删掉', '文件内容必须原样保留');
    assert.equal(fs.existsSync(path.join(tomb, 'nested', 'inner.txt')), true, '嵌套内容同样不得删除');
  } finally {
    cleanup(config);
  }
});

test('R19.3 无法清理的 tomb 必须留下记录，而不是悄悄堆积', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  __resetGuardTombResidue();
  try {
    fs.mkdirSync(guard);
    fs.writeFileSync(path.join(guard, 'blocker.txt'), 'x', 'utf8');
    ageFile(guard);

    heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });

    const residue = __guardTombResidue();
    assert.equal(residue.length, 1, `应登记 1 条残留，实际 ${JSON.stringify(residue)}`);
    assert.equal(residue[0].status, 'dir_not_empty', '残留原因应为目录非空');
    assert.equal(residue[0].kind, 'directory', '残留类型应为目录');
    assert.ok(residue[0].tomb.endsWith('.tomb'), '记录里应包含 tomb 路径');
    assert.ok(residue[0].at, '记录里应有登记时间');
  } finally {
    cleanup(config);
  }
});

test('R19.4 多次异常恢复：tomb 全部有记录，不出现无记录残留', () => {
  const { config, task, claim } = setup();
  const guard = guardFile(config, task.id);
  __resetGuardTombResidue();
  try {
    for (let i = 0; i < 3; i += 1) {
      fs.mkdirSync(guard);
      fs.writeFileSync(path.join(guard, `round-${i}.txt`), String(i), 'utf8');
      ageFile(guard);
      heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    }
    const tombs = tombNames(config);
    assert.equal(tombs.length, 3, `3 轮异常应留下 3 个 tomb，实际 ${tombs.length}`);
    const recorded = new Set(__guardTombResidue().map((r) => path.basename(r.tomb)));
    for (const tomb of tombs) {
      assert.ok(recorded.has(tomb), `残留 ${tomb} 必须有登记，不能无记录堆积`);
    }
  } finally {
    cleanup(config);
  }
});

test('R19.5 sweepGuardTombs 只清放够时间的残留，且不碰守卫本体与 claim', () => {
  const { config, task, claim } = setup();
  const dir = dispatchDir(config);
  const guard = guardFile(config, task.id);
  __resetGuardTombResidue();
  try {
    // 放一个「放够时间」的旧目录 tomb 和一个「刚产生」的 tomb
    const oldTomb = path.join(dir, `${task.id}.reclaim.guard.990001-aaaa.tomb`);
    fs.mkdirSync(oldTomb);
    ageFile(oldTomb, 120_000);
    const freshTomb = path.join(dir, `${task.id}.reclaim.guard.990002-bbbb.tomb`);
    fs.mkdirSync(freshTomb);

    const summary = sweepGuardTombs(dir);
    assert.equal(summary.scanned, 1, `只应扫描放够时间的 tomb，实际 ${summary.scanned}`);
    assert.equal(summary.removed, 1, '空目录旧 tomb 应被清掉');
    assert.equal(fs.existsSync(oldTomb), false, '旧空目录 tomb 应消失');
    assert.equal(fs.existsSync(freshTomb), true, '刚产生的 tomb 不归本次清扫，避免抢走他人正在校验的副本');
    assert.equal(fs.existsSync(path.join(dir, `${task.id}.claim.json`)), true, 'claim 不得被清扫影响');
    assert.equal(fs.existsSync(guard), false, '清扫不应在守卫原位留下东西');

    // 守卫本体存在时，sweep 也不能动它
    fs.writeFileSync(guard, JSON.stringify({ pid: process.pid, token: 'other', at: new Date().toISOString() }), 'utf8');
    const before = fs.readFileSync(guard, 'utf8');
    sweepGuardTombs(dir);
    assert.equal(fs.existsSync(guard), true, 'sweep 绝不能删除守卫本体');
    assert.equal(fs.readFileSync(guard, 'utf8'), before, 'sweep 不得改写守卫内容');
    assert.equal(claim.claimToken.length > 0, true);
  } finally {
    cleanup(config);
  }
});

test('R19.6 tomb 非空目录在清扫时仍保留，只清空目录', () => {
  const { config, task } = setup();
  const dir = dispatchDir(config);
  __resetGuardTombResidue();
  try {
    const tomb = path.join(dir, `${task.id}.reclaim.guard.990003-cccc.tomb`);
    fs.mkdirSync(tomb);
    fs.writeFileSync(path.join(tomb, 'keep.txt'), 'keep', 'utf8');
    ageFile(tomb, 120_000);

    const summary = sweepGuardTombs(dir);
    assert.equal(summary.scanned, 1);
    assert.equal(summary.left, 1, '非空目录 tomb 不得被清理');
    assert.equal(summary.removed, 0);
    assert.equal(fs.existsSync(path.join(tomb, 'keep.txt')), true, '非空目录里的文件必须保留');
    const residue = __guardTombResidue();
    assert.equal(residue.length, 1, '保留的 tomb 必须有登记');
    assert.equal(residue[0].status, 'dir_not_empty');
  } finally {
    cleanup(config);
  }
});

test('R19.7 普通文件 tomb 正常清理，且不误伤同目录其他文件', () => {
  const { config, task } = setup();
  const dir = dispatchDir(config);
  __resetGuardTombResidue();
  try {
    /**
     * 说明：Windows 下 Node 用 FILE_SHARE_DELETE 打开文件，即使持有句柄也能删除，
     * 「文件 tomb 因占用而 unlink 失败」这一分支在本机无法稳定构造。
     * 该分支的登记行为与目录分支共用同一套 rememberTombResidue 逻辑，已由 R19.3 覆盖。
     */
    const tomb = path.join(dir, `${task.id}.reclaim.guard.990004-dddd.tomb`);
    fs.writeFileSync(tomb, JSON.stringify({ pid: 1, token: 'x' }), 'utf8');
    ageFile(tomb, 120_000);
    const other = path.join(dir, `${task.id}.md`);
    const otherBefore = fs.readFileSync(other, 'utf8');

    const summary = sweepGuardTombs(dir);
    assert.equal(summary.removed, 1, '普通文件 tomb 应被删除');
    assert.equal(fs.existsSync(tomb), false);
    assert.equal(fs.readFileSync(other, 'utf8'), otherBefore, '同目录的任务正文不得被误改');
    assert.equal(__guardTombResidue().length, 0, '成功删除的 tomb 不应留下登记');
  } finally {
    cleanup(config);
  }
});


test('R19.8 其他存活进程的 tomb 不得被清扫（可能正在复原活守卫）', async () => {
  const { config, task } = setup();
  const dir = dispatchDir(config);
  __resetGuardTombResidue();
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const tombName = `${task.id}.reclaim.guard.${child.pid}-beef.tomb`;
    const tomb = path.join(dir, tombName);
    fs.mkdirSync(tomb);
    ageFile(tomb, 120_000);

    const summary = sweepGuardTombs(dir);
    assert.equal(summary.skipped_live, 1, '创建者进程仍存活时必须跳过，实测未跳过');
    assert.equal(summary.scanned, 0, '活进程的 tomb 不进入扫描');
    assert.equal(fs.existsSync(tomb), true, '活进程的 tomb 不得删除，否则对方的 linkSync 复原会失败');
  } finally {
    try {
      child.kill();
    } catch {
      /* 子进程可能已退出 */
    }
    cleanup(config);
  }
});

test('R19.9 创建者已退出的 tomb 允许清扫（不会因为 pid 判定导致永不清理）', async () => {
  const { config, task } = setup();
  const dir = dispatchDir(config);
  __resetGuardTombResidue();
  try {
    const tombName = `${task.id}.reclaim.guard.990009-d00d.tomb`;
    const tomb = path.join(dir, tombName);
    fs.mkdirSync(tomb);
    ageFile(tomb, 120_000);

    const summary = sweepGuardTombs(dir);
    assert.equal(summary.skipped_live, 0, '死进程的 tomb 不应被跳过');
    assert.equal(summary.removed, 1, '死进程的空目录 tomb 应被清理');
    assert.equal(fs.existsSync(tomb), false);
  } finally {
    cleanup(config);
  }
});

test('R19.10 清理成功后残留登记必须撤下（巡检不能把已清掉的 tomb 继续算作残留）', () => {
  const { config, task } = setup();
  const dir = dispatchDir(config);
  __resetGuardTombResidue();
  try {
    const tomb = path.join(dir, `${task.id}.reclaim.guard.424242-a1b2.tomb`);
    fs.mkdirSync(tomb);
    const inner = path.join(tomb, 'inner.txt');
    fs.writeFileSync(inner, 'x', 'utf8');
    // 老化到超过「活 pid 豁免上界」：本用例要验证清扫行为，不能因为宿主机恰好复用了这个 pid 而跳过
    ageFile(tomb, 7 * 60 * 60 * 1000);

    const first = sweepGuardTombs(dir, { limit: 10 });
    assert.equal(first.left, 1, '非空目录 tomb 先保留');
    assert.equal(__guardTombResidue().length, 1, '保留时必须登记');

    fs.unlinkSync(inner);
    ageFile(tomb, 120_000); // 删内容会刷新目录 mtime，需要重新老化才符合「放够时间」的清扫条件
    const second = sweepGuardTombs(dir, { limit: 10 });
    assert.equal(second.removed, 1, '目录变空后应能清掉');
    assert.equal(fs.existsSync(tomb), false);
    assert.equal(__guardTombResidue().length, 0, '清理成功后登记必须撤下，否则巡检会虚报残留');
  } finally {
    cleanup(config);
  }
});

test('R19.11 登记上限淘汰后仍保留淘汰计数（滚出窗口不等于没发生过）', () => {
  const { config, task } = setup();
  const dir = dispatchDir(config);
  __resetGuardTombResidue();
  try {
    for (let i = 0; i < 55; i += 1) {
      const tomb = path.join(dir, `${task.id}.reclaim.guard.${500000 + i}-beef.tomb`);
      fs.mkdirSync(tomb);
      fs.writeFileSync(path.join(tomb, 'inner.txt'), 'x', 'utf8');
      ageFile(tomb, 7 * 60 * 60 * 1000); // 同上：绕过活 pid 豁免，确保这一轮全部进入登记
    }
    // limit 给足，保证这一轮把 55 个残留全部登记一遍，触发上限淘汰
    sweepGuardTombs(dir, { limit: 60 });
    const stats = __guardTombResidueStats();
    assert.equal(stats.limit, 50, '登记窗口保持有界');
    assert.equal(stats.size, 50, '窗口内最多 50 条');
    assert.equal(stats.dropped, 5, '被淘汰的 5 条必须计入 dropped，不能无声消失');
  } finally {
    cleanup(config);
  }
});
