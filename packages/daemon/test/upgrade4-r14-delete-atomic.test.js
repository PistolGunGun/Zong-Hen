/**
 * 升级4 R14 / R15 回归：任务删除纳入统一所有权原子操作。
 *
 * 升级4 指出的问题：
 *  - R14：deleteDispatchTask 自己读 claim、自己校验、直接 unlink，不经过
 *    mutateTaskOwnership/withReclaimGuard，删除与领取、心跳、完成回执、租约回收完全不在
 *    同一个临界区，删到一半或者删除后被并发心跳把 claim 写回来都会发生；
 *  - R15：appendAdminAudit 失败被 try/catch 吞掉，删除照常执行，事后无痕迹。
 *
 * 用例：
 *  1) 删除与并发心跳（真实子进程）：删除完成后领取记录不得被心跳写回；
 *  2) 删除与并发领取（真实子进程）：并发领取不得让已删任务复活；
 *  3) R15：审计写入失败时抛 admin_audit_failed，正文与领取记录原样不动；
 *  4) 正文删除失败时不留半删除状态（领取记录仍与正文一致）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { claimDispatchTask, deleteDispatchTask, dispatchTask } from '../src/providers.js';

function mkConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-r14-'));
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

function taskFile(config, id) {
  return path.join(dispatchDir(config), `${id}.md`);
}

function claimFile(config, id) {
  return path.join(dispatchDir(config), `${id}.claim.json`);
}

function auditFile(config) {
  return path.join(dispatchDir(config), 'admin-operations.jsonl');
}

function setup() {
  const config = mkConfig();
  const task = dispatchTask(config, { title: 'R14 删除', body: '并发删除', provider: 'manual' });
  const claim = claimDispatchTask(config, { id: task.id, agent: 'trae' });
  return { config, task, claim };
}

function providersUrl() {
  return pathToFileURL(path.join(process.cwd(), 'packages/daemon/src/providers.js')).href;
}

function runWorker(code, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.stderr.on('data', (c) => {
      err += c;
    });
    child.on('close', () => {
      try {
        resolve(JSON.parse(out.trim()));
      } catch {
        resolve({ ok: false, code: 'worker_parse_error', raw: out, stderr: err });
      }
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('R14 删除与并发心跳：删除完成后领取记录不得被心跳写回来', async () => {
  const { config, task, claim } = setup();
  try {
    const worker = [
      `import { heartbeatDispatchTask } from ${JSON.stringify(providersUrl())};`,
      'const [dataDir, id, agent, token, rounds] = process.argv.slice(1);',
      'const sleepSync = (ms) => { const arr = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(arr, 0, 0, ms); };',
      'const codes = [];',
      'for (let i = 0; i < Number(rounds); i += 1) {',
      '  try {',
      '    heartbeatDispatchTask({ dataDir }, { id, agent, claimToken: token });',
      '    codes.push("ok");',
      '  } catch (err) {',
      '    codes.push(err.code || "error");',
      '  }',
      '  sleepSync(15);',
      '}',
      'process.stdout.write(JSON.stringify({ ok: true, codes }));',
    ].join('\n');

    const pending = runWorker(worker, [config.dataDir, task.id, 'trae', claim.claimToken, '45']);
    await sleep(500);
    const res = deleteDispatchTask(config, { id: task.id });
    assert.ok(res.count >= 2, `删除至少要清掉正文与领取记录：${JSON.stringify(res)}`);

    const result = await pending;
    assert.equal(result.ok, true, `心跳子进程应正常结束：${JSON.stringify(result)}`);
    assert.ok(
      result.codes.includes('ok'),
      `删除前必须有心跳成功，否则没测到交错：${result.codes.join(',')}`,
    );
    assert.ok(
      result.codes.every((c) => ['ok', 'not_claimed', 'not_owner', 'task_not_found', 'EPERM'].includes(c)),
      `心跳失败原因必须可解释：${result.codes.join(',')}`,
    );
    // EPERM 是 Windows 上 Defender/杀软扫描临时文件造成的偶发写失败，与删除语义无关；
    // 这里只容许它出现，绝不容许「删除完成后 claim 还在」。

    assert.equal(fs.existsSync(taskFile(config, task.id)), false, '任务正文必须已删除');
    assert.equal(fs.existsSync(claimFile(config, task.id)), false, '领取记录不得被并发心跳写回来');
    await sleep(100);
    assert.equal(fs.existsSync(claimFile(config, task.id)), false, '延迟复查：领取记录不得复活');
  } finally {
    cleanup(config);
  }
});

test('R14 删除与并发领取：已删除的任务不得被并发领取复活', async () => {
  const { config, task } = setup();
  try {
    const worker = [
      `import { claimDispatchTask } from ${JSON.stringify(providersUrl())};`,
      'const [dataDir, id, rounds] = process.argv.slice(1);',
      'const sleepSync = (ms) => { const arr = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(arr, 0, 0, ms); };',
      'const codes = [];',
      'for (let i = 0; i < Number(rounds); i += 1) {',
      '  try {',
      '    claimDispatchTask({ dataDir }, { id, agent: "codex" });',
      '    codes.push("ok");',
      '  } catch (err) {',
      '    codes.push(err.code || "error");',
      '  }',
      '  sleepSync(10);',
      '}',
      'process.stdout.write(JSON.stringify({ ok: true, codes }));',
    ].join('\n');

    const pending = runWorker(worker, [config.dataDir, task.id, '25']);
    await sleep(80);
    deleteDispatchTask(config, { id: task.id });
    const result = await pending;
    assert.equal(result.ok, true, `领取子进程应正常结束：${JSON.stringify(result)}`);

    assert.equal(fs.existsSync(taskFile(config, task.id)), false, '任务正文必须已删除');
    await sleep(120);
    assert.equal(fs.existsSync(claimFile(config, task.id)), false, '并发领取不得把领取记录留在已删任务上');
  } finally {
    cleanup(config);
  }
});

test('R15 审计写入失败：抛 admin_audit_failed 且删除前中止，文件原样保留', () => {
  const { config, task, claim } = setup();
  try {
    const before = fs.readFileSync(claimFile(config, task.id), 'utf8');
    // 用同名目录占住审计文件路径：appendFileSync 必然失败，模拟磁盘满/权限不足/文件损坏
    fs.mkdirSync(auditFile(config), { recursive: true });

    let code = null;
    try {
      deleteDispatchTask(config, { id: task.id });
    } catch (err) {
      code = err.code;
    }
    assert.equal(code, 'admin_audit_failed', '审计失败必须让删除明确失败，不能静默继续');
    assert.equal(fs.existsSync(taskFile(config, task.id)), true, '审计失败时不得删除正文');
    assert.equal(fs.existsSync(claimFile(config, task.id)), true, '审计失败时不得删除领取记录');
    assert.equal(fs.readFileSync(claimFile(config, task.id), 'utf8'), before, '领取记录必须逐字节不变');

    // 审计恢复正常后同一任务仍能正常删除，说明中止不是把任务锁死
    fs.rmdirSync(auditFile(config));
    const res = deleteDispatchTask(config, { id: task.id, agent: 'trae', claimToken: claim.claimToken });
    assert.ok(res.count >= 2, `恢复后应能正常删除：${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(taskFile(config, task.id)), false);
  } finally {
    cleanup(config);
  }
});

test('R14 复合失败：附属文件与领取记录都删不掉时，delete_failed 必须带出已累计的 warnings', () => {
  const { config, task } = setup();
  try {
    const claimPath = claimFile(config, task.id);
    const wakePath = path.join(dispatchDir(config), `${task.id}.wake.json`);
    fs.writeFileSync(wakePath, JSON.stringify({ wake: true }), 'utf8');
    // 把 wake 与 claim 都换成同名目录：两个都删不掉，构造「附属失败 + 领取记录失败」同时发生
    fs.unlinkSync(wakePath);
    fs.mkdirSync(wakePath);
    fs.unlinkSync(claimPath);
    fs.mkdirSync(claimPath);

    let caught = null;
    try {
      deleteDispatchTask(config, { id: task.id });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, '正文删除成功后附属与领取记录都失败，必须报错而不是静默成功');
    assert.equal(caught.code, 'delete_failed');
    assert.ok(Array.isArray(caught.warnings), '错误对象必须携带 warnings 数组');
    assert.equal(caught.warnings.length, 1, `warnings 应记录附属文件失败：${JSON.stringify(caught.warnings)}`);
    assert.equal(caught.warnings[0].file, wakePath);
    assert.ok(String(caught.message).includes(`${task.id}.wake.json`), '错误信息里要能看出是哪个附属文件没删掉');
    assert.ok(
      Array.isArray(caught.removedFiles) && caught.removedFiles.includes(taskFile(config, task.id)),
      '已删除的正文要如实带出，调用方才能判断当前状态',
    );
    assert.equal(fs.existsSync(taskFile(config, task.id)), false, '正文确实已删除');
  } finally {
    cleanup(config);
  }
});

test('R14 正文删除失败：不留「有领取记录、没正文」的半删除状态', () => {
  const { config, task } = setup();
  try {
    const before = fs.readFileSync(claimFile(config, task.id), 'utf8');
    // 把正文换成同名目录：unlinkSync 在 Windows 上会失败，构造「正文删不掉」
    fs.unlinkSync(taskFile(config, task.id));
    fs.mkdirSync(taskFile(config, task.id));

    let code = null;
    try {
      deleteDispatchTask(config, { id: task.id });
    } catch (err) {
      code = err.code;
    }
    assert.equal(code, 'delete_failed', '正文删不掉必须明确报错，不能报成功');
    assert.equal(fs.existsSync(claimFile(config, task.id)), true, '正文失败时领取记录必须保留，所有权与正文一致');
    assert.equal(fs.readFileSync(claimFile(config, task.id), 'utf8'), before, '领取记录必须逐字节不变');
  } finally {
    cleanup(config);
  }
});
