/**
 * R27：事件流完整性扫描必须覆盖回放层真正忽略的每一类记录，并且不能把「读不出来」伪装成「没有异常」。
 *
 * 两条历史缺陷：
 *   1. `readEvents()` 用 `catch { return [] }` 吞掉所有读取错误，ENOENT（确实没有记录）
 *      和 EACCES/EIO（读不出来）被压成同一个「零异常」。
 *   2. `scanEventIntegrity()` 只统计「无主键」与「JSON 解析失败」，但回放层还会忽略
 *      「没有 created 记录的状态/patch 事件」和「未知事件类型」，这两类在健康视图里完全隐身。
 *
 * 修复后扫描与回放共用 classifyEvent / applyEvent，本文件同时锁定「分类互斥」与「与回放同源」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EVENT_READ_STATE,
  replayTasks,
  scanEventIntegrity,
} from '../src/tasks.js';

function mkConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r27-events-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { config: { workspace: root, dataDir }, root };
}

function eventsFile(config) {
  return path.join(config.dataDir, 'task-events.jsonl');
}

function writeLines(config, lines) {
  fs.writeFileSync(eventsFile(config), lines.map((l) => `${l}\n`).join(''), 'utf8');
}

function writeEvents(config, events) {
  writeLines(
    config,
    events.map((ev) => JSON.stringify(ev)),
  );
}

function cleanup(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* 清理失败不影响断言 */
  }
}

/**
 * 临时替换 fs.readFileSync，只对指定路径生效，其余调用原样转发。
 * 必须 try/finally 恢复，避免污染同文件里后续测试。
 */
async function withReadFileSyncPatched(target, patched, fn) {
  const original = fs.readFileSync;
  fs.readFileSync = function patchedReadFileSync(file, ...rest) {
    if (typeof file === 'string' && path.resolve(file) === path.resolve(target)) {
      return patched(file, ...rest);
    }
    return original.call(fs, file, ...rest);
  };
  try {
    return await fn();
  } finally {
    fs.readFileSync = original;
  }
}

function fsError(code, target, message) {
  const err = new Error(message || `${code}: mocked read failure`);
  err.code = code;
  err.path = target;
  return err;
}

test('R27-A：正常事件文件只报零异常，且回放结果不变', async () => {
  const { config, root } = mkConfig();
  try {
    const at = new Date().toISOString();
    writeEvents(config, [
      { type: 'created', taskId: 'task-a', title: '正常任务', at },
      { type: 'status', taskId: 'task-a', status: 'queued', at },
      { type: 'patch', taskId: 'task-a', patch: { leaseExpiresAt: null }, at },
    ]);

    const integrity = scanEventIntegrity(config);
    assert.equal(integrity.readState, EVENT_READ_STATE.READABLE);
    assert.equal(integrity.readError, null);
    assert.equal(integrity.checkable, true);
    assert.equal(integrity.total, 3);
    assert.equal(integrity.ignoredNoKey, 0);
    assert.equal(integrity.ignoredBadLine, 0);
    assert.equal(integrity.orphanReferences, 0);
    assert.equal(integrity.unknownEventTypes, 0);
    assert.equal(integrity.appliedEvents, 3);

    const tasks = replayTasks(config);
    assert.equal(tasks.size, 1);
    assert.equal(tasks.get('task-a').status, 'queued');
  } finally {
    cleanup(root);
  }
});

test('R27-B：事件文件不存在时判为 missing，属于「确实没有记录」而不是读取失败', async () => {
  const { config, root } = mkConfig();
  try {
    const integrity = scanEventIntegrity(config);
    assert.equal(integrity.readState, EVENT_READ_STATE.MISSING);
    assert.equal(integrity.readError, null);
    assert.equal(integrity.checkable, true, '文件不存在是可确认的空台账，仍可下结论');
    assert.equal(integrity.total, 0);
    assert.deepEqual(replayTasks(config).size, 0);
  } finally {
    cleanup(root);
  }
});

test('R27-C：权限不足必须标记为读取失败，不得伪装成零异常', async () => {
  const { config, root } = mkConfig();
  try {
    writeEvents(config, [{ type: 'created', taskId: 'task-a', at: new Date().toISOString() }]);
    const target = eventsFile(config);

    await withReadFileSyncPatched(
      target,
      () => {
        throw fsError('EACCES', target);
      },
      () => {
        const integrity = scanEventIntegrity(config);
        assert.equal(integrity.readState, EVENT_READ_STATE.READ_FAILED);
        assert.equal(integrity.checkable, false, '读不出来就等于没检查过，必须标记不可检查');
        assert.equal(integrity.readError?.code, 'EACCES');
        // 关键断言：不能因为「读不到」而对外表现为「一切正常」
        assert.notEqual(integrity.checkable, true);
        assert.equal(integrity.total, 0);
      },
    );

    // 恢复后必须回到可读，证明 mock 没有污染后续读取
    assert.equal(scanEventIntegrity(config).readState, EVENT_READ_STATE.READABLE);
  } finally {
    cleanup(root);
  }
});

test('R27-D：I/O 错误同样归入读取失败，与 missing 严格区分', async () => {
  const { config, root } = mkConfig();
  try {
    writeEvents(config, [{ type: 'created', taskId: 'task-a', at: new Date().toISOString() }]);
    const target = eventsFile(config);

    await withReadFileSyncPatched(
      target,
      () => {
        throw fsError('EIO', target);
      },
      () => {
        const integrity = scanEventIntegrity(config);
        assert.equal(integrity.readState, EVENT_READ_STATE.READ_FAILED);
        assert.equal(integrity.checkable, false);
        assert.equal(integrity.readError?.code, 'EIO');
        assert.notEqual(integrity.readState, EVENT_READ_STATE.MISSING);
      },
    );
  } finally {
    cleanup(root);
  }
});

test('R27-E：ENOENT 但路径不是事件文件本身，不得当作 missing', async () => {
  const { config, root } = mkConfig();
  try {
    writeEvents(config, [{ type: 'created', taskId: 'task-a', at: new Date().toISOString() }]);
    const target = eventsFile(config);

    await withReadFileSyncPatched(
      target,
      () => {
        throw fsError('ENOENT', path.join(root, 'somewhere-else.jsonl'));
      },
      () => {
        const integrity = scanEventIntegrity(config);
        assert.equal(
          integrity.readState,
          EVENT_READ_STATE.READ_FAILED,
          '无法确认事件文件本身不存在时，不能报成「没有记录」',
        );
        assert.equal(integrity.checkable, false);
      },
    );
  } finally {
    cleanup(root);
  }
});

test('R27-F：坏 JSON 行与无主键记录分别计数，互不覆盖', async () => {
  const { config, root } = mkConfig();
  try {
    const at = new Date().toISOString();
    writeLines(config, [
      JSON.stringify({ type: 'created', taskId: 'task-a', at }),
      '{"type":"status","taskId":"task-a","status":"queued"' /* 半行，解析失败 */,
      JSON.stringify({ type: 'status', status: 'queued', at }), // 缺 taskId
      '123', // 解析成功但不是对象
    ]);

    const integrity = scanEventIntegrity(config);
    assert.equal(integrity.ignoredBadLine, 1, '坏行单独计数');
    assert.equal(integrity.ignoredNoKey, 2, '缺 taskId 与非对象记录都归入无主键');
    assert.equal(integrity.unknownEventTypes, 0);
    assert.equal(integrity.total, 4, 'total 是非空行数，坏行也计入');
    assert.equal(replayTasks(config).size, 1);
  } finally {
    cleanup(root);
  }
});

test('R27-G：没有 created 记录的 status 事件归入 orphanReferences', async () => {
  const { config, root } = mkConfig();
  try {
    const at = new Date().toISOString();
    writeEvents(config, [
      { type: 'status', taskId: 'task-ghost', status: 'queued', at },
      { type: 'created', taskId: 'task-a', at },
    ]);

    const integrity = scanEventIntegrity(config);
    assert.equal(integrity.orphanReferences, 1);
    assert.equal(integrity.ignoredNoKey, 0, '孤儿事件有主键，不得混进无主键计数');
    assert.equal(integrity.appliedEvents, 1);
    // 回放行为不变：孤儿事件不会凭空造出任务
    const tasks = replayTasks(config);
    assert.equal(tasks.size, 1);
    assert.equal(tasks.has('task-ghost'), false);
  } finally {
    cleanup(root);
  }
});

test('R27-H：没有 created 记录的 patch 事件同样归入 orphanReferences', async () => {
  const { config, root } = mkConfig();
  try {
    const at = new Date().toISOString();
    writeEvents(config, [{ type: 'patch', taskId: 'task-ghost', patch: { headCommit: 'abc' }, at }]);

    const integrity = scanEventIntegrity(config);
    assert.equal(integrity.orphanReferences, 1);
    assert.equal(integrity.total, 1);
    assert.equal(replayTasks(config).size, 0);
  } finally {
    cleanup(root);
  }
});

test('R27-I：未知事件类型单独计数，不被当成已应用也不被漏掉', async () => {
  const { config, root } = mkConfig();
  try {
    const at = new Date().toISOString();
    writeEvents(config, [
      { type: 'created', taskId: 'task-a', at },
      { type: 'renamed', taskId: 'task-a', title: '改名', at }, // 未知类型
      { type: 'renamed', taskId: 'task-ghost', at }, // 未知类型 + 无 created
    ]);

    const integrity = scanEventIntegrity(config);
    assert.equal(integrity.unknownEventTypes, 2);
    assert.equal(integrity.orphanReferences, 0, '未知类型优先归入 unknownEventTypes，不重复计孤儿');
    assert.equal(integrity.appliedEvents, 1);
    assert.equal(replayTasks(config).size, 1);
    assert.equal(replayTasks(config).get('task-a').title, null, '未知类型不得改动任务字段');
  } finally {
    cleanup(root);
  }
});

test('R27-J：同一条事件只落一个分类，不重复计数', async () => {
  const { config, root } = mkConfig();
  try {
    const at = new Date().toISOString();
    writeEvents(config, [
      // 既缺 taskId 又是未知类型：只能计一次，归入 ignoredNoKey
      { type: 'renamed', at },
      // 既无 created 又缺 taskId 的 patch：同样只计一次
      { type: 'patch', patch: { headCommit: 'x' }, at },
    ]);

    const integrity = scanEventIntegrity(config);
    assert.equal(integrity.ignoredNoKey, 2);
    assert.equal(integrity.unknownEventTypes, 0);
    assert.equal(integrity.orphanReferences, 0);
    assert.equal(
      integrity.total,
      integrity.appliedEvents +
        integrity.ignoredNoKey +
        integrity.ignoredBadLine +
        integrity.orphanReferences +
        integrity.unknownEventTypes,
      '每条事件必须恰好落进一个分类',
    );
  } finally {
    cleanup(root);
  }
});

test('R27-K：扫描分类与回放忽略行为逐条一致', async () => {
  const { config, root } = mkConfig();
  try {
    const at = new Date().toISOString();
    writeEvents(config, [
      { type: 'created', taskId: 'task-a', at },
      { type: 'status', taskId: 'task-a', status: 'queued', at },
      { type: 'status', taskId: 'task-ghost', status: 'queued', at },
      { type: 'bogus', taskId: 'task-a', at },
      { type: 'patch', taskId: 'task-ghost', patch: { headCommit: 'x' }, at },
      JSON.stringify({ type: 'status', status: 'queued', at }),
    ]);

    const integrity = scanEventIntegrity(config);
    const tasks = replayTasks(config);
    const ignored = integrity.total - integrity.appliedEvents;
    assert.equal(
      ignored,
      integrity.ignoredNoKey + integrity.orphanReferences + integrity.unknownEventTypes,
      '坏行之外，被忽略的条数必须等于三类忽略之和',
    );
    // 回放侧同样只能认出 2 条有效事件（created + 合法 status）
    assert.equal(integrity.appliedEvents, 2);
    assert.equal(tasks.size, 1);
    assert.equal(tasks.get('task-a').status, 'queued');
  } finally {
    cleanup(root);
  }
});

test('R27-L：读取失败不会显示成零异常（不可检查必须显式暴露）', async () => {
  const { config, root } = mkConfig();
  try {
    writeEvents(config, [
      { type: 'created', taskId: 'task-a', at: new Date().toISOString() },
      { type: 'status', at: new Date().toISOString() },
    ]);
    const target = eventsFile(config);

    await withReadFileSyncPatched(
      target,
      () => {
        throw fsError('EPERM', target);
      },
      () => {
        const integrity = scanEventIntegrity(config);
        assert.equal(integrity.readState, EVENT_READ_STATE.READ_FAILED);
        assert.equal(integrity.checkable, false);
        assert.equal(integrity.readError?.code, 'EPERM');
        assert.equal(integrity.ignoredNoKey, 0);
        assert.equal(integrity.ignoredBadLine, 0);
        // 三个零本身不足以说明健康：必须结合 checkable 才能判断「确实没有异常」
        assert.equal(
          integrity.checkable === false,
          true,
          '调用方必须能从 checkable=false 看出这些零是「没检查」，不是「没问题」',
        );
      },
    );
  } finally {
    cleanup(root);
  }
});
