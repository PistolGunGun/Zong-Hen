/**
 * 升级6 R18 补充修复：严格日历日期验证。
 *
 * 第五轮遗留缺陷：leaseStateOf() 只用正则校验结构 + Date.parse() 转时间戳，
 * 而 JS 会把日历上不存在的日期静默归一化：
 *   2027-02-30T00:00:00.000Z → 2027-03-02T00:00:00.000Z
 *   2027-04-31T00:00:00.000Z → 2027-05-01T00:00:00.000Z
 *   2027-02-29T00:00:00.000Z → 2027-03-01T00:00:00.000Z
 * 归一化后的时刻仍在合理范围内，非法租约因此被判 valid 并拿到所有权权限。
 *
 * 本文件同时验证「返回值」与「权限」：不仅 leaseStateOf 要判 unverifiable，
 * 续租、成功回执、失败回执都必须被拒。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  LEASE_STATE,
  claimDispatchTask,
  completeDispatchTask,
  dispatchTask,
  heartbeatDispatchTask,
  leaseStateOf,
} from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r18-cal-'));
  return { dataDir, workspace: dataDir };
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

function patchClaim(config, id, patch) {
  const current = readClaim(config, id);
  fs.writeFileSync(claimFile(config, id), JSON.stringify({ ...current, ...patch }, null, 2), 'utf8');
}

function setup(agent = 'trae') {
  const config = mkConfig();
  const task = dispatchTask(config, { title: 'R18 日历', body: '严格日期校验', provider: 'manual' });
  const claim = claimDispatchTask(config, { id: task.id, agent });
  return { config, task, claim };
}

/** 一个确定合法的未来时间串（用于对照） */
function futureIso(daysAhead = 30, hour = 10) {
  const d = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(hour)}:00:00.000Z`;
}

test('R18日历：日历上不存在的日期一律 unverifiable（Date.parse 会归一化，这里必须拒绝）', () => {
  // 固定基准：不用 Date.now()，否则对照用例过了 2027-03-02 就会自然失效（时间炸弹）
  const now = Date.UTC(2026, 11, 30);
  const impossible = [
    '2027-02-30T00:00:00.000Z', // 2 月没有 30 日，Date.parse 归一化为 3-02
    '2027-04-31T00:00:00.000Z', // 4 月只有 30 天，归一化为 5-01
    '2027-02-29T00:00:00.000Z', // 2027 非闰年，归一化为 3-01
    '2028-06-31T00:00:00.000Z', // 6 月只有 30 天
    '2027-01-32T00:00:00.000Z', // 1 月没有 32 日
    '2027-00-10T00:00:00.000Z', // 月份 0
    '2027-01-00T00:00:00.000Z', // 日期 0
  ];
  for (const bad of impossible) {
    const state = leaseStateOf({ leaseExpiresAt: bad }, now);
    assert.equal(state.state, LEASE_STATE.UNVERIFIABLE, `${bad} 必须判为 unverifiable，实际 ${state.state}`);
    assert.equal(state.reason, 'invalid_calendar', `${bad} 的 reason 应为 invalid_calendar，实际 ${state.reason}`);
  }
  // 对照：归一化后的真实日期本身是合法的，说明问题出在语义被替换，而不是范围
  assert.equal(
    leaseStateOf({ leaseExpiresAt: '2027-03-02T00:00:00.000Z' }, now).state,
    LEASE_STATE.VALID,
    '归一化目标日期本身合法，证明漏洞来自静默改写而非越界',
  );
});

test('R18日历：闰年与月末边界按真实日历判定', () => {
  const now = Date.UTC(2026, 11, 30); // 固定基准，避免测试运行时区/时点漂移
  const valid = [
    '2028-02-29T00:00:00.000Z', // 2028 是闰年，合法
    '2027-01-31T00:00:00.000Z',
    '2027-04-30T00:00:00.000Z',
    '2027-12-31T23:59:59.999Z',
    '2027-06-30T00:00:00.000Z',
  ];
  for (const good of valid) {
    assert.equal(
      leaseStateOf({ leaseExpiresAt: good }, now).state,
      LEASE_STATE.VALID,
      `${good} 应为合法租约`,
    );
  }
  // 400 年规则的合法闰日：日期本身成立，只是已经过期——不能误判成 invalid_calendar
  const leap2000 = leaseStateOf({ leaseExpiresAt: '2000-02-29T00:00:00.000Z' }, now);
  assert.equal(leap2000.state, LEASE_STATE.EXPIRED, '2000-02-29 是合法闰日，应判过期而非不可验证');
  assert.notEqual(leap2000.reason, 'invalid_calendar', '合法闰日不得被当成日历非法');
  const invalid = [
    '2100-02-29T00:00:00.000Z', // 2100 不是闰年（整百年需被 400 整除）
    '2027-02-29T00:00:00.000Z',
    '2027-11-31T00:00:00.000Z',
  ];
  for (const bad of invalid) {
    const state = leaseStateOf({ leaseExpiresAt: bad }, now);
    assert.equal(state.state, LEASE_STATE.UNVERIFIABLE, `${bad} 必须判为 unverifiable`);
    assert.equal(state.reason, 'invalid_calendar', `${bad} 的拒绝原因应为 invalid_calendar，实际 ${state.reason}`);
    assert.equal(state.expiresAt, null, `${bad} 不得给出任何到期时刻`);
  }
});

test('R18日历：非法时分秒与时区偏移一律 unverifiable', () => {
  const now = Date.now();
  const cases = [
    '2027-01-01T25:00:00.000Z',
    '2027-01-01T00:61:00.000Z',
    '2027-01-01T00:00:61.000Z',
    '2027-01-01T99:99:99.000Z',
    '2027-01-01T00:00:00.000+25:00', // 偏移小时越界
    '2027-01-01T00:00:00.000+14:30', // ISO 最大 ±14:00，14 点只能整点
    '2027-01-01T00:00:00.000+00:60', // 偏移分钟越界
    '2027-01-01T00:00:00.000-99:00',
  ];
  for (const bad of cases) {
    const state = leaseStateOf({ leaseExpiresAt: bad }, now);
    assert.equal(state.state, LEASE_STATE.UNVERIFIABLE, `${bad} 必须判为 unverifiable，实际 ${state.state}`);
    assert.equal(state.reason, 'invalid_calendar', `${bad} 的拒绝原因应为 invalid_calendar，实际 ${state.reason}`);
    assert.equal(state.expiresAt, null, `${bad} 不得给出任何到期时刻`);
  }
});

test('R18日历：合法时区偏移按真实时刻换算，不受写法影响', () => {
  const now = Date.now();
  const utc = leaseStateOf({ leaseExpiresAt: futureIso(30, 0) }, now);
  const offset = leaseStateOf({ leaseExpiresAt: futureIso(30, 8).replace('Z', '+08:00') }, now);
  assert.equal(utc.state, LEASE_STATE.VALID, '+00:00 写法应合法');
  assert.equal(offset.state, LEASE_STATE.VALID, '+08:00 写法应合法');
  assert.equal(offset.expiresAt, utc.expiresAt, '同一天 08:00+08:00 与 00:00Z 必须是同一时刻');

  const neg = leaseStateOf({ leaseExpiresAt: '2027-01-01T00:00:00.000-05:00' }, Date.UTC(2026, 11, 30));
  assert.equal(neg.state, LEASE_STATE.VALID, '负偏移写法应合法');
  assert.equal(neg.expiresAt, Date.parse('2027-01-01T05:00:00.000Z'), '-05:00 应换算为 +5 小时');
});

test('R18日历：非法日期不得续租（claim_unverifiable）', () => {
  const { config, task, claim } = setup();
  try {
    patchClaim(config, task.id, { leaseExpiresAt: '2027-02-30T00:00:00.000Z' });
    assert.throws(
      () => heartbeatDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => err.code === 'claim_unverifiable',
      '日历上不存在的日期不得续租',
    );
    assert.equal(readClaim(config, task.id).claimToken, claim.claimToken, '被拒的续租不得改写令牌');
  } finally {
    cleanup(config);
  }
});

test('R18日历：非法日期不得提交成功回执与失败回执', () => {
  const { config, task, claim } = setup();
  try {
    patchClaim(config, task.id, { leaseExpiresAt: '2027-04-31T00:00:00.000Z' });
    assert.throws(
      () => completeDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken }),
      (err) => err.code === 'claim_unverifiable',
      '非法日期不得提交成功回执',
    );
    assert.throws(
      () =>
        completeDispatchTask(config, {
          id: task.id,
          agent: 'trae',
          claimToken: claim.claimToken,
          status: 'failed',
        }),
      (err) => err.code === 'claim_unverifiable',
      '非法日期不得提交失败回执',
    );
    const after = readClaim(config, task.id);
    assert.equal(after.done, false, '被拒绝的回执不得把任务标记完成');
    assert.equal(after.leaseExpiresAt, '2027-04-31T00:00:00.000Z', '被拒绝的回执不得改写租约时间');
  } finally {
    cleanup(config);
  }
});

test('R18日历：非法日期租约同样不能被别人当成有效持有，可被回收重派', () => {
  const { config, task, claim } = setup('trae');
  try {
    patchClaim(config, task.id, { leaseExpiresAt: '2027-02-30T00:00:00.000Z' });
    assert.throws(
      () => claimDispatchTask(config, { id: task.id, agent: 'trae' }),
      (err) => err.code === 'claim_unverifiable',
      '原持有者不得用非法日期续领',
    );
    const other = claimDispatchTask(config, { id: task.id, agent: 'codex' });
    assert.ok(other.claimToken, '其他 Agent 可以按不可验证回收重派');
    assert.notEqual(other.claimToken, claim.claimToken, '重派必须换新令牌');
    assert.equal(other.claimedBy || other.agent, 'codex', '重派后持有者应为新领取方');

    const fresh = readClaim(config, task.id);
    assert.equal(leaseStateOf(fresh).state, LEASE_STATE.VALID, '重派后的新租约必须是可验证的有效租约');
  } finally {
    cleanup(config);
  }
});

test('R18日历：归一化边界前后一致（3-01 与 2-29 不得混用）', () => {
  const now = Date.UTC(2026, 11, 30);
  // 2027-03-01 真实存在；2027-02-29 不存在，即使 Date.parse 会把它算成 3-01
  assert.equal(leaseStateOf({ leaseExpiresAt: '2027-03-01T00:00:00.000Z' }, now).state, LEASE_STATE.VALID);
  assert.equal(leaseStateOf({ leaseExpiresAt: '2027-02-29T00:00:00.000Z' }, now).state, LEASE_STATE.UNVERIFIABLE);
  // 毫秒位也参与校验：三位必须原样还原
  assert.equal(leaseStateOf({ leaseExpiresAt: '2027-01-01T00:00:00.123Z' }, now).state, LEASE_STATE.VALID);
  assert.equal(leaseStateOf({ leaseExpiresAt: '2027-01-01T00:00:00.12Z' }, now).state, LEASE_STATE.VALID);
});
