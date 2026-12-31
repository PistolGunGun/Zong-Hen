/**
 * R08 回归测试：任务所有权操作原子化。
 *
 * 覆盖升级3 第 3.3 节不变量与第 3.4 节并发交错场景：
 *  - A 校验通过后暂停（A 的令牌在当时确实有效），B 走完租约过期回收拿到新令牌，
 *    A 恢复执行时的心跳 / 完成 / 失败回执必须全部被拒，且 B 的记录逐字节不变；
 *  - 两个 Agent 同时领取同一任务，只有一个能成功（真实子进程，不是顺序调用）；
 *  - 在「校验通过、尚未写入」这个最危险的窗口内让 B 抢所有权，B 不得成功，
 *    A 的写入照常提交——说明校验与写入之间不存在可插入的窗口；
 *  - 已完成任务不能被旧令牌改回执行中，强制管理操作必须留下可追踪记录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  __setOwnershipInterleaveHook,
  claimDispatchTask,
  completeDispatchTask,
  dispatchTask,
  heartbeatDispatchTask,
} from '../src/providers.js';

function mkConfig(extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r08-'));
  return { dataDir, workspace: dataDir, ...extra };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function claimFile(config, id) {
  return path.join(config.dataDir, 'dispatch', `${id}.claim.json`);
}

function readClaim(config, id) {
  return JSON.parse(fs.readFileSync(claimFile(config, id), 'utf8'));
}

/** 把租约改成已过期：模拟「A 暂停执行、租约到期」这一步，而不是等真实时间流逝 */
function expireLease(config, id) {
  const claim = readClaim(config, id);
  const past = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(claimFile(config, id), JSON.stringify({ ...claim, leaseExpiresAt: past }, null, 2), 'utf8');
  return claim;
}

function setup(provider = 'manual', agent = 'trae') {
  const config = mkConfig();
  const task = dispatchTask(config, { title: 'R08 任务', body: '并发所有权', provider });
  const claim = claimDispatchTask(config, { id: task.id, agent });
  return { config, task, claim };
}

function codeOf(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err.code;
  }
}

test('R08 场景A（完成回执交错）：A 校验通过后 B 重新领取，A 恢复执行被拒且 B 状态不变', () => {
  const { config, task, claim } = setup();
  try {
    // A 的令牌此刻确实有效：先成功心跳一次，代表「A 已经通过校验」
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken, 'A 心跳成功，令牌有效');

    // A 暂停：租约过期，B 完成回收重领，拿到新令牌
    expireLease(config, task.id);
    const bClaim = claimDispatchTask(config, { id: task.id, agent: 'codex' });
    assert.notEqual(bClaim.claimToken, claim.claimToken, '重新领取必须换新令牌');
    assert.equal(bClaim.reclaimedFrom.claimToken, claim.claimToken, '回收记录必须指向 A 的旧令牌');
    const bSnapshot = readClaim(config, task.id);

    // A 恢复执行：三种回执全部必须被拒
    assert.equal(
      codeOf(() =>
        completeDispatchTask(config, {
          id: task.id,
          status: 'done',
          agent: 'trae',
          claimToken: claim.claimToken,
        }),
      ),
      'not_owner',
      '旧 Agent 不得完成已被重新领取的任务',
    );
    assert.equal(
      codeOf(() =>
        completeDispatchTask(config, {
          id: task.id,
          status: 'failed',
          agent: 'trae',
          claimToken: claim.claimToken,
        }),
      ),
      'not_owner',
      '旧 Agent 不得把新 Agent 的任务覆盖为失败',
    );
    assert.equal(
      codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken })),
      'not_owner',
      '旧 Agent 不得续租已被重新领取的任务',
    );

    // B 的记录必须逐字段不变（令牌、agent、租约、完成标记都不许被旧回执写坏）
    assert.deepEqual(readClaim(config, task.id), bSnapshot, 'B 的领取记录不得被旧 Agent 的任何回执改动');

    // B 自己完成仍然成功，说明拒绝的是「旧令牌」而不是把任务锁死
    const doneB = completeDispatchTask(config, {
      id: task.id,
      status: 'done',
      agent: 'codex',
      claimToken: bClaim.claimToken,
    });
    assert.equal(doneB.done, true);
    assert.equal(doneB.status, 'done');
  } finally {
    cleanup(config);
  }
});

test('R08 场景B（心跳交错）：旧心跳不得延长或覆盖新租约', () => {
  const { config, task, claim } = setup();
  try {
    expireLease(config, task.id);
    const bClaim = claimDispatchTask(config, { id: task.id, agent: 'codex' });
    const before = readClaim(config, task.id);

    assert.equal(
      codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken })),
      'not_owner',
    );
    const after = readClaim(config, task.id);
    assert.equal(after.leaseExpiresAt, before.leaseExpiresAt, '新租约到期时间不得被旧心跳延长');
    assert.equal(after.heartbeatAt, before.heartbeatAt, '心跳时间戳不得被旧心跳改写');
    assert.equal(after.claimToken, bClaim.claimToken, '令牌不得被旧心跳覆盖');

    // 反向确认：新主人心跳照常生效
    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'codex', claimToken: bClaim.claimToken });
    assert.equal(beat.claimToken, bClaim.claimToken);
  } finally {
    cleanup(config);
  }
});

test('R08 场景C（失败回执交错）：旧 Agent 不得把 B 的任务写成失败', () => {
  const { config, task, claim } = setup();
  try {
    expireLease(config, task.id);
    claimDispatchTask(config, { id: task.id, agent: 'codex' });
    const before = readClaim(config, task.id);

    assert.equal(
      codeOf(() =>
        completeDispatchTask(config, {
          id: task.id,
          status: 'failed',
          agent: 'trae',
          claimToken: claim.claimToken,
          note: '旧 Agent 迟到的失败回执',
        }),
      ),
      'not_owner',
    );
    const after = readClaim(config, task.id);
    assert.equal(after.done, false, 'B 的任务不得被旧 Agent 标记为已结束');
    assert.equal(after.status || null, before.status || null);
    assert.equal(after.agent, 'codex');
    assert.equal(after.claimToken, before.claimToken);
  } finally {
    cleanup(config);
  }
});

test('R08 租约过期语义：过期即失去所有权，续租被拒须重新 claim；一旦被回收，旧令牌永不复活', () => {
  const { config, task, claim } = setup();
  try {
    // 1) 过期但还没被别人回收：原持有者同样不能续租（R13），领取记录逐字节不变
    expireLease(config, task.id);
    const frozen = readClaim(config, task.id);
    assert.equal(
      codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken })),
      'claim_expired',
      '过期后原持有者不得用旧令牌续租',
    );
    assert.deepEqual(readClaim(config, task.id), frozen, '被拒的续租不得改动领取记录');

    // 2) 重新领取才恢复所有权，必须换新令牌，且换来的独占同样能挡住别人
    const again = claimDispatchTask(config, { id: task.id, agent: 'trae' });
    assert.equal(again.reclaimed, true, '过期租约重新领取应识别为回收');
    assert.notEqual(again.claimToken, claim.claimToken, '重新领取必须换新令牌');
    assert.ok(Date.parse(again.leaseExpiresAt) > Date.now(), '重新领取的租约必须在未来');
    assert.equal(
      codeOf(() => claimDispatchTask(config, { id: task.id, agent: 'codex' })),
      'already_claimed',
      '重新领取有效的任务不能被其他 Agent 领取',
    );

    // 3) 再次过期并被 B 回收：A 的令牌从此刻起永久失效
    expireLease(config, task.id);
    const bClaim = claimDispatchTask(config, { id: task.id, agent: 'codex' });
    assert.notEqual(bClaim.claimToken, again.claimToken, '回收必须换新令牌');

    assert.ok(
      ['not_owner', 'claim_mismatch'].includes(
        codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: again.claimToken })),
      ),
      '被回收后旧令牌不得再续租',
    );
    assert.ok(
      ['not_owner', 'claim_mismatch'].includes(
        codeOf(() =>
          completeDispatchTask(config, { id: task.id, status: 'done', agent: 'trae', claimToken: again.claimToken }),
        ),
      ),
      '被回收后旧令牌不得用于完成回执',
    );
    assert.equal(
      codeOf(() => claimDispatchTask(config, { id: task.id, agent: 'trae' })),
      'already_claimed',
      '旧 Agent 也不能再次领取（本任务已归 B，且 B 的租约未过期）',
    );

    const after = readClaim(config, task.id);
    assert.equal(after.claimToken, bClaim.claimToken, '旧令牌不得重新获得有效性');
    assert.equal(after.attempt, 3, '两次回收各产生一次新的领取尝试');
  } finally {
    cleanup(config);
  }
});

test('R08 场景D：两个 Agent 同时领取同一任务，只能有一个成功（真实子进程）', async () => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '同时领取', body: '并发领取', provider: 'manual' });
    const providersUrl = pathToFileURL(path.join(process.cwd(), 'packages/daemon/src/providers.js')).href;
    const worker = [
      `import { claimDispatchTask } from ${JSON.stringify(providersUrl)};`,
      'const [dataDir, id, agent] = process.argv.slice(1);',
      'try {',
      '  const c = claimDispatchTask({ dataDir }, { id, agent });',
      '  process.stdout.write(JSON.stringify({ ok: true, token: c.claimToken, agent: c.agent }));',
      '} catch (err) {',
      '  process.stdout.write(JSON.stringify({ ok: false, code: err.code }));',
      '}',
    ].join('\n');

    const run = (agent) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', worker, config.dataDir, task.id, agent], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (c) => {
          out += c;
        });
        child.on('close', () => {
          try {
            resolve(JSON.parse(out.trim()));
          } catch {
            resolve({ ok: false, code: 'worker_parse_error', raw: out });
          }
        });
      });

    const [a, b] = await Promise.all([run('codex'), run('trae')]);
    const winners = [a, b].filter((r) => r.ok);
    assert.equal(winners.length, 1, `同一任务不能同时被两个 Agent 领取：${JSON.stringify([a, b])}`);
    const loser = [a, b].find((r) => !r.ok);
    assert.ok(
      ['already_claimed', 'claim_mismatch'].includes(loser.code),
      `失败方错误码必须可解释：${loser.code}`,
    );

    const final = readClaim(config, task.id);
    assert.equal(final.claimToken, winners[0].token, '落盘令牌必须是赢家拿到的那个');
    assert.equal(final.agent, winners[0].agent);
    assert.equal(final.attempt, 1, '并发领取只能有一次成功尝试，不得出现两次 attempt 累加');
  } finally {
    cleanup(config);
  }
});

test('R08 临界区内交错：A 校验通过、尚未写入时，B 无法抢走所有权', () => {
  const { config, task, claim } = setup();
  const attempts = [];
  try {
    // 在「所有权已校验、状态尚未落盘」这一刻插入 B 的领取尝试：
    // 旧实现（校验在临界区外）会在这里让 B 拿到新令牌，随后 A 的写入把 B 覆盖掉。
    __setOwnershipInterleaveHook(({ id }) => {
      if (attempts.length) return;
      try {
        const stolen = claimDispatchTask(config, { id, agent: 'codex' });
        attempts.push({ ok: true, token: stolen.claimToken });
      } catch (err) {
        attempts.push({ ok: false, code: err.code });
      }
    });

    const beat = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(beat.claimToken, claim.claimToken, 'A 的合法心跳必须正常提交');
    assert.equal(attempts.length, 1, '交错点必须被触发');
    assert.equal(attempts[0].ok, false, `B 不得在 A 的临界区内抢到所有权：${JSON.stringify(attempts[0])}`);
    assert.ok(
      ['already_claimed', 'claim_locked'].includes(attempts[0].code),
      `B 的失败原因必须是「别人持有」，实际：${attempts[0].code}`,
    );

    const after = readClaim(config, task.id);
    assert.equal(after.claimToken, claim.claimToken, '令牌不得因交错被替换');
    assert.equal(after.agent, 'trae');
    assert.equal(after.attempt, 1, '不得出现第二次领取尝试');
    assert.equal(after.reclaimedFrom, undefined, '合法心跳不能留下回收记录');
  } finally {
    __setOwnershipInterleaveHook(null);
    cleanup(config);
  }
});

test('R08 不变量：已完成任务不能被旧 Agent 改回执行中', () => {
  const { config, task, claim } = setup();
  try {
    const done = completeDispatchTask(config, {
      id: task.id,
      status: 'done',
      agent: 'trae',
      claimToken: claim.claimToken,
    });
    assert.equal(done.done, true);

    assert.equal(
      codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken })),
      'already_done',
      '已完成任务不能被心跳改回执行中',
    );
    assert.equal(
      codeOf(() => claimDispatchTask(config, { id: task.id, agent: 'trae' })),
      'already_done',
      '已完成任务不能被重新领取',
    );
    assert.equal(
      codeOf(() => claimDispatchTask(config, { id: task.id, agent: 'codex' })),
      'already_done',
      '其他 Agent 也不能重新领取已完成任务',
    );
    assert.equal(readClaim(config, task.id).done, true);
  } finally {
    cleanup(config);
  }
});

test('R08 强制管理操作留痕：force 接管写入可追踪记录，普通领取不留痕', () => {
  const { config, task, claim } = setup();
  try {
    const plain = readClaim(config, task.id);
    assert.equal(plain.adminOperation, undefined, '普通领取不得写入管理留痕');
    assert.equal(plain.adminLog, undefined, '普通领取不得写入管理日志');

    // 人工强制接管：必须换令牌，并记录「谁在什么时候接管了谁」
    const forced = claimDispatchTask(config, { id: task.id, agent: 'admin', force: true });
    assert.notEqual(forced.claimToken, claim.claimToken, '强制接管必须换新令牌');
    const after = readClaim(config, task.id);
    assert.equal(after.adminOperation, true, '强制操作必须被标记为管理操作');
    assert.ok(Array.isArray(after.adminLog) && after.adminLog.length >= 1, '强制操作必须留下可追踪记录');
    const entry = after.adminLog[after.adminLog.length - 1];
    assert.equal(entry.operation, 'claim-force');
    assert.equal(entry.agent, 'admin');
    assert.equal(entry.previous.agent, 'trae', '留痕必须写明被接管方的身份');
    assert.ok(entry.at, '留痕必须带时间');

    // 强制接手后，旧令牌依旧无效（管理操作不能给出旧令牌复活的后门）
    assert.equal(
      codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken })),
      'not_owner',
    );
  } finally {
    cleanup(config);
  }
});
