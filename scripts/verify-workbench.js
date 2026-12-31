#!/usr/bin/env node
/**
 * v0.6 工作台（ADE）验证：变更列表 / 逐行 Diff / 意见定位 三栏所需接口与前端资源。
 * 临时工作区 + 独立端口，不碰真实项目；LLM 关闭，走规则审查。
 *
 * 用法: node scripts/verify-workbench.js
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApi, makeCheck, makePost, sleep, startDaemon } from './lib/verify-common.js';

const root = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const daemonEntry = path.join(root, 'packages', 'daemon', 'bin', 'daemon.js');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'zonghen-wb-'));
const port = 44061;
const base = `http://127.0.0.1:${port}`;
const api = makeApi(base);
const post = makePost(api);

let exitCode = 0;
const check = makeCheck(() => {
  exitCode = 1;
});

const SRC = `function pay(amount, user) {
  console.log('pay', user);
  const key = 'sk-live-abcdef1234567890';
  debugger;
  return amount * 2;
}
`;

const DIFF = `diff --git a/src/pay.js b/src/pay.js
index 1111111..2222222 100644
--- a/src/pay.js
+++ b/src/pay.js
@@ -1,4 +1,7 @@
 function pay(amount, user) {
+  console.log('pay', user);
+  const key = 'sk-live-abcdef1234567890';
+  debugger;
   return amount * 2;
 }
`;

async function main() {
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'pay.js'), SRC, 'utf8');
  const daemon = await startDaemon({ entry: daemonEntry, workspace, port });
  try {
    console.log('[1] 变更投递');
    const reviewed = await post('/api/changes', {
      file: 'src/pay.js',
      diff: DIFF,
      content: SRC,
      trigger: 'save',
      agent: 'trae',
      language: 'javascript',
    });
    check('POST /api/changes 成功', reviewed.json && reviewed.json.ok === true, `created=${reviewed.json?.created}`);
    check('规则命中阻塞项', Number(reviewed.json?.created) >= 1, `created=${reviewed.json?.created}`);

    console.log('[2] 变更列表');
    const list = await api('/api/changes?limit=10');
    check('GET /api/changes 200', list.status === 200);
    check('返回数组', Array.isArray(list.json?.changes), `count=${list.json?.count}`);
    const first = (list.json?.changes || [])[0] || {};
    check(
      '列表含文件与行统计',
      Boolean(first.file) && typeof first.added === 'number' && typeof first.removed === 'number',
      `${first.file} +${first.added}/-${first.removed}`,
    );
    check('列表默认不带 diff 正文（轻量）', first.diff === undefined);
    const changeId = first.id;

    console.log('[3] 变更详情');
    const detail = await api(`/api/changes/${encodeURIComponent(changeId)}`);
    check('GET /api/changes/:id 200', detail.status === 200);
    check('详情含 diff 正文', typeof detail.json?.change?.diff === 'string' && detail.json.change.diff.includes('@@'));
    check(
      '详情附带该变更的意见',
      Array.isArray(detail.json?.findings) && detail.json.findings.length >= 1,
      `findings=${detail.json?.findings?.length}`,
    );
    const withLine = (detail.json?.findings || []).filter((f) => f.line > 0);
    check('意见带行号可供逐行定位', withLine.length >= 1, `line=${withLine[0]?.line}`);
    check('详情行号落在 diff 新增行范围内', Number(withLine[0]?.line) >= 2 && Number(withLine[0]?.line) <= 5);

    console.log('[4] 边界');
    const missing = await api('/api/changes/c_not_exist_000');
    check('不存在的变更返回 404', missing.status === 404, `error=${missing.json?.error}`);
    const limited = await api('/api/changes?limit=0');
    check('limit 非法值有兜底', limited.status === 200 && Array.isArray(limited.json?.changes));

    console.log('[5] 前端资源');
    const html = await api('/');
    check('GUI 首页 200', html.status === 200);
    check('导航含工作台入口', html.text.includes('data-view="workbench"') && html.text.includes('工作台'));
    const css = await api('/app/app.css');
    check('样式含三栏栅格', css.text.includes('.wb {') && css.text.includes('grid-template-columns'));
    check('样式含 diff 增删配色', css.text.includes('.df-add') && css.text.includes('.df-del'));
    const js = await api('/app/app.js');
    check('入口脚本以 ESM 方式加载', js.status === 200 && html.text.includes('type="module"'));
    // 前端已拆为多个 ESM 模块：把 GUI 目录下的模块逐个取回拼接后再做结构断言
    const guiModules = [
      '/app/app.js',
      '/app/js/renderer.js',
      '/app/js/views/workbench.js',
      '/app/js/views/diff-pane.js',
      '/app/js/diff.js',
      '/app/js/data.js',
      '/app/js/actions.js',
    ];
    let jsAll = '';
    for (const mod of guiModules) {
      const one = await api(mod);
      check(`模块可访问 ${mod}`, one.status === 200);
      jsAll += one.text;
    }
    check('前端含工作台渲染与 diff 解析', jsAll.includes('renderWorkbench') && jsAll.includes('parseDiff'));
    check('前端走变更详情接口', jsAll.includes('/api/changes/'));

    console.log('[6] 原有能力回归');
    const dash = await api('/api/dashboard');
    check('/api/dashboard 正常', dash.status === 200 && dash.json?.ok === true);
    const tl = await api('/api/timeline?limit=20');
    check('/api/timeline 正常', tl.status === 200 && Array.isArray(tl.json?.events));
    const gate = await api('/api/gate');
    check(
      '/api/gate 正常（blocker 仍阻塞提交）',
      gate.status === 200 && gate.json?.pass === false && (gate.json?.blocking || []).length >= 1,
      `blocking=${(gate.json?.blocking || []).length}`,
    );
  } finally {
    try {
      daemon.child.kill();
    } catch {
      /* ignore */
    }
    await sleep(300);
    console.log(`\n工作区：${workspace}`);
    console.log(exitCode === 0 ? '\n全部通过 ✅' : '\n存在失败项 ❌');
    process.exit(exitCode);
  }
}

main().catch((err) => {
  console.error('验证异常：', err);
  process.exit(1);
});
