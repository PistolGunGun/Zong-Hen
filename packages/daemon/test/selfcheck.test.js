import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkBackup,
  checkConflictMarkers,
  checkLint,
  checkNotEmpty,
  checkSyntax,
  describeSelfCheck,
  runEnvSelfCheck,
  runSelfCheck,
  summarize,
} from '../src/selfcheck.js';

function tempDir(prefix = 'zonghen-selfcheck-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('checkNotEmpty：空白内容判失败，正常内容通过', () => {
  assert.equal(checkNotEmpty('  \n\t ').status, 'fail');
  assert.equal(checkNotEmpty('const a = 1;').status, 'pass');
});

test('checkConflictMarkers：残留冲突标记判失败并给出行号', () => {
  const bad = checkConflictMarkers('line1\n<<<<<<< HEAD\nx\n');
  assert.equal(bad.status, 'fail');
  assert.match(bad.detail, /第 2 行/);
  assert.equal(checkConflictMarkers('ok\n=======\n').status, 'pass');
});

test('checkSyntax：合法脚本通过，语法错误失败并映射回原文件名', () => {
  assert.equal(checkSyntax('a.js', 'export const a = 1;\n').status, 'pass');
  const bad = checkSyntax('probe-target.js', 'function ( {\n');
  assert.equal(bad.status, 'fail');
  assert.ok(!bad.detail.includes(os.tmpdir()), '不应把临时目录路径暴露给用户');
});

test('checkSyntax：JSON 走 JSON.parse，其它后缀跳过', () => {
  assert.equal(checkSyntax('a.json', '{"a":1}').status, 'pass');
  assert.equal(checkSyntax('a.json', '{a:1}').status, 'fail');
  assert.equal(checkSyntax('a.md', '# 标题').status, 'skip');
});

test('checkBackup：内容一致通过，不一致或缺失失败', () => {
  const dir = tempDir();
  const file = path.join(dir, 'a.js.bak');
  fs.writeFileSync(file, 'before');
  try {
    assert.equal(checkBackup(file, 'before').status, 'pass');
    assert.equal(checkBackup(file, 'after').status, 'fail');
    assert.equal(checkBackup(path.join(dir, 'missing.bak'), 'before').status, 'fail');
    assert.equal(checkBackup('', 'before').status, 'skip');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkLint：找不到本地 eslint 时跳过而不是报错', () => {
  const dir = tempDir();
  try {
    assert.equal(checkLint(dir, 'a.js').status, 'skip');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runSelfCheck：语法错误导致整体不通过，且不触发 lint', () => {
  const result = runSelfCheck({ relFile: 'a.js', content: 'function ( {' });
  assert.equal(result.ok, false);
  assert.ok(result.failed.some((c) => c.name === 'syntax'));
});

test('summarize：warn 不影响 ok，fail 影响 ok', () => {
  assert.equal(summarize([{ name: 'a', status: 'warn', detail: '' }]).ok, true);
  const mixed = summarize([
    { name: 'a', status: 'warn', detail: '警告' },
    { name: 'b', status: 'fail', detail: '坏了' },
  ]);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.warned.length, 1);
});

test('describeSelfCheck：区分通过/未通过文案', () => {
  assert.match(describeSelfCheck({ ok: true, warned: [] }), /^通过/);
  assert.match(describeSelfCheck(summarize([{ name: 'syntax', status: 'fail', detail: 'x' }])), /未通过.*syntax/);
  assert.equal(describeSelfCheck(null), '未执行');
});

test('runEnvSelfCheck：钩子缺失降级为注意，daemon 不可达判失败', async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
  try {
    const noDaemon = await runEnvSelfCheck({
      workspace: dir,
      request: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    assert.equal(noDaemon.ok, false);
    assert.equal(noDaemon.checks.find((c) => c.name === 'hook').status, 'warn');
    assert.equal(noDaemon.checks.find((c) => c.name === 'daemon').status, 'fail');

    const withDaemon = await runEnvSelfCheck({
      workspace: dir,
      request: async (method, apiPath) => {
        if (apiPath.startsWith('/api/findings')) return { findings: [{ id: 'f1' }] };
        if (apiPath === '/api/providers') return { providers: [{ enabled: true }] };
        return { path: path.join(dir, 'rules.md') };
      },
    });
    assert.equal(withDaemon.checks.find((c) => c.name === 'daemon').status, 'pass');
    assert.match(withDaemon.checks.find((c) => c.name === 'daemon').detail, /1 条/);
    assert.equal(withDaemon.checks.find((c) => c.name === 'providers').status, 'pass');
    assert.equal(withDaemon.checks.find((c) => c.name === 'rules').status, 'warn');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runEnvSelfCheck：未提供连接信息时 daemon 项跳过', async () => {
  const dir = tempDir();
  try {
    const result = await runEnvSelfCheck({ workspace: dir });
    assert.equal(result.checks.find((c) => c.name === 'daemon').status, 'skip');
    assert.equal(result.checks.find((c) => c.name === 'hook').status, 'warn');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});