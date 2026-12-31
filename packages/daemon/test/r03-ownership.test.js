/**
 * R03 回归测试：回执与心跳必须强制校验任务所有权。
 *
 * 核心约束：非 force 场景下 agent 与 claimToken 必须同时提供且与当前有效领取记录严格一致，
 * 缺字段不等于免检；任务被回收重派后旧令牌必须被拒。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  claimDispatchTask,
  completeDispatchTask,
  dispatchTask,
  heartbeatDispatchTask,
} from '../src/providers.js';

function mkConfig(extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r03-'));
  return { dataDir, ...extra };
}

function cleanup(config) {
  try {
    fs.rmSync(config.dataDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
}

function setup(provider = 'manual') {
  const config = mkConfig();
  const task = dispatchTask(config, { title: 'R03 任务', body: '只做校验', provider });
  const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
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

test('R03 回执：正确 agent + 正确 claimToken 才能收口', () => {
  const { config, task, claim } = setup();
  try {
    assert.ok(claim.claimToken, '领取必须发令牌');
    const done = completeDispatchTask(config, {
      id: task.id,
      status: 'done',
      agent: 'trae',
      claimToken: claim.claimToken,
    });
    assert.equal(done.done, true);
    assert.equal(done.status, 'done');
  } finally {
    cleanup(config);
  }
});

test('R03 回执：缺少 agent / 缺少 claimToken 必须拒绝，且错误码可区分', () => {
  const { config, task, claim } = setup();
  try {
    assert.equal(
      codeOf(() => completeDispatchTask(config, { id: task.id, status: 'done', claimToken: claim.claimToken })),
      'missing_agent',
    );
    assert.equal(
      codeOf(() => completeDispatchTask(config, { id: task.id, status: 'done', agent: 'trae' })),
      'missing_claim_token',
    );
    // 两个都缺也必须是「身份缺失」而不是默认放行
    assert.equal(codeOf(() => completeDispatchTask(config, { id: task.id, status: 'done' })), 'missing_agent');
    // 空字符串不能被当成「提供了字段」
    assert.equal(
      codeOf(() => completeDispatchTask(config, { id: task.id, status: 'done', agent: '   ', claimToken: '   ' })),
      'missing_agent',
    );
    // 被拒绝后任务不能被收口
    const still = completeDispatchTask(config, {
      id: task.id,
      status: 'done',
      agent: 'trae',
      claimToken: claim.claimToken,
    });
    assert.equal(still.done, true);
  } finally {
    cleanup(config);
  }
});

test('R03 回执：agent 不匹配（not_owner）与 token 不匹配（claim_mismatch）必须区分', () => {
  const a = setup();
  try {
    assert.equal(
      codeOf(() =>
        completeDispatchTask(a.config, {
          id: a.task.id,
          status: 'done',
          agent: 'codex',
          claimToken: a.claim.claimToken,
        }),
      ),
      'not_owner',
    );
    assert.equal(
      codeOf(() =>
        completeDispatchTask(a.config, { id: a.task.id, status: 'done', agent: 'trae', claimToken: 'bogus-token' }),
      ),
      'claim_mismatch',
    );
  } finally {
    cleanup(a.config);
  }
});

test('R03 回执：未领取的任务不允许直接回执（不能凭已知 id 收口）', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '未领取', body: 'x', provider: 'manual' });
    assert.equal(
      codeOf(() => completeDispatchTask(config, { id: task.id, status: 'done', agent: 'trae', claimToken: 'any' })),
      'not_claimed',
    );
  } finally {
    cleanup(config);
  }
});

test('R03 回执：任务被回收重派后，旧 agent 与旧令牌一律被拒', () => {
  const { config, task, claim } = setup();
  try {
    // force 重领＝人工接管，令牌必须轮换
    const reclaimed = claimDispatchTask(config, { id: task.id, agent: 'codex', force: true });
    assert.notEqual(reclaimed.claimToken, claim.claimToken, '重派必须换新令牌');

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
    );
    assert.equal(
      codeOf(() =>
        completeDispatchTask(config, {
          id: task.id,
          status: 'done',
          agent: 'codex',
          claimToken: claim.claimToken,
        }),
      ),
      'claim_mismatch',
    );
    // 旧令牌也不能靠心跳续命
    assert.equal(
      codeOf(() =>
        heartbeatDispatchTask(config, { id: task.id, agent: 'codex', claimToken: claim.claimToken }),
      ),
      'claim_mismatch',
    );
    // 新持有者可以正常收口
    const done = completeDispatchTask(config, {
      id: task.id,
      status: 'done',
      agent: 'codex',
      claimToken: reclaimed.claimToken,
    });
    assert.equal(done.agent, 'codex');
  } finally {
    cleanup(config);
  }
});

test('R03 心跳：缺 agent / 缺 token / agent 错 / token 错都必须拒绝', () => {
  const { config, task, claim } = setup();
  try {
    assert.equal(codeOf(() => heartbeatDispatchTask(config, { id: task.id })), 'missing_agent');
    assert.equal(
      codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae' })),
      'missing_claim_token',
    );
    assert.equal(
      codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'codex', claimToken: claim.claimToken })),
      'not_owner',
    );
    assert.equal(
      codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: 'nope' })),
      'claim_mismatch',
    );
    const ok = heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.equal(ok.agent, 'trae');
    assert.ok(ok.leaseExpiresAt);
  } finally {
    cleanup(config);
  }
});

test('R03 心跳：未领取的任务不能续租', () => {
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '未领取心跳', body: 'x', provider: 'manual' });
    assert.equal(
      codeOf(() => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: 'any' })),
      'not_claimed',
    );
  } finally {
    cleanup(config);
  }
});

test('R03 force 是人工管理路径：可无凭证收口，但必须被显式调用', () => {
  const { config, task } = setup();
  try {
    const forced = completeDispatchTask(config, { id: task.id, status: 'failed', note: '人工终止', force: true });
    assert.equal(forced.done, true);
    assert.equal(forced.status, 'failed');
  } finally {
    cleanup(config);
  }
});

test('R03 幂等回执也要先过身份校验：他人不能用正确 token 冒充重复回执', () => {
  const { config, task, claim } = setup();
  try {
    completeDispatchTask(config, { id: task.id, status: 'done', agent: 'trae', claimToken: claim.claimToken });
    // 已完成任务再回执：同一身份应幂等返回
    const again = completeDispatchTask(config, {
      id: task.id,
      status: 'done',
      agent: 'trae',
      claimToken: claim.claimToken,
    });
    assert.equal(again.idempotent, true);
    // 但缺凭证的重复回执不得借幂等短路
    assert.equal(
      codeOf(() => completeDispatchTask(config, { id: task.id, status: 'failed' })),
      'missing_agent',
    );
  } finally {
    cleanup(config);
  }
});


test('R03 并发过期回收：两个进程同时抢同一条过期任务，只能有一个真正领到手', async () => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const config = mkConfig();
  try {
    const task = dispatchTask(config, { title: '过期任务', body: '回收竞争', provider: 'manual' });
    const dispatchDir = path.join(config.dataDir, 'dispatch');
    // 造一条已过期、仍由旧 agent 持有的领取记录
    fs.writeFileSync(
      path.join(dispatchDir, `${task.id}.claim.json`),
      JSON.stringify(
        {
          id: task.id,
          claimedBy: 'trae',
          agent: 'trae',
          claimedAt: new Date(Date.now() - 3600_000).toISOString(),
          heartbeatAt: new Date(Date.now() - 3600_000).toISOString(),
          leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
          done: false,
          attempt: 1,
          claimToken: 'stale-token',
        },
        null,
        2,
      ),
      'utf8',
    );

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
        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', worker, config.dataDir, task.id, agent],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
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

    const [a, b] = await Promise.all([run('codex'), run('claude-code')]);
    const winners = [a, b].filter((r) => r.ok);
    assert.equal(winners.length, 1, `必须只有一个进程领到手：${JSON.stringify([a, b])}`);
    const loser = [a, b].find((r) => !r.ok);
    assert.ok(['already_claimed', 'claim_mismatch'].includes(loser.code), `失败方错误码应可解释：${loser.code}`);

    // 最终落盘的令牌必须就是赢家拿到的那个，不能出现两份覆盖
    const final = JSON.parse(fs.readFileSync(path.join(dispatchDir, `${task.id}.claim.json`), 'utf8'));
    assert.equal(final.claimToken, winners[0].token);
    assert.equal(final.agent, winners[0].agent);
    assert.equal(final.reclaimedFrom.claimToken, 'stale-token');
    assert.equal(final.attempt, 2);
  } finally {
    cleanup(config);
  }
});
