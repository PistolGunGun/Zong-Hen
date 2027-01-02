const vscode = require('vscode');
const http = require('node:http');
const https = require('node:https');
const { execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const security = require('./security.js');

const SEVERITY_RANK = { blocker: 0, major: 1, minor: 2, nit: 3 };

let diagnosticCollection;
let statusBar;
let output;
let sseRequest = null;
let reconnectTimer = null;
let disposed = false;

function cfg() {
  const c = vscode.workspace.getConfiguration('zonghen');
  // R36-A：daemonUrl 与 token 只认用户级设置与默认值，工作区级注入在运行时被忽略。
  // package.json 里的 scope=machine 是第二道保险，真正的边界在这里。
  const connection = security.readConnectionSettings(c);
  return {
    daemonUrl: connection.daemonUrl,
    token: connection.token,
    workspaceInjected: connection.workspaceInjected,
    reviewOnSave: Boolean(c.get('reviewOnSave')),
    minSeverity: String(c.get('minDiagnosticSeverity') || 'minor'),
    diffContext: Number(c.get('gitDiffContext') || 3),
  };
}

async function request(pathname, { method = 'GET', body } = {}) {
  const { daemonUrl, token } = cfg();
  const target = `${daemonUrl}${pathname}`;
  // R36-B：所有携带令牌的请求都必须先过统一的目的地信任边界
  const trust = await security.ensureDestinationTrusted(target);
  if (!trust.ok) {
    return {
      ok: false,
      error: 'destination_not_trusted',
      reason: trust.reason,
      destination: security.describeDestination(trust.destination),
    };
  }
  const dest = trust.destination;
  const url = new URL(target);
  const lib = dest.scheme === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const req = lib.request(
      {
        hostname: dest.hostname,
        port: dest.port,
        path: url.pathname + url.search,
        method,
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'x-zonghen-token': token } : {}),
          ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
        },
        timeout: 120000,
      },
      (res) => {
        // R36-D：不跟随重定向，也不把令牌转发到新目的地
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          resolve({ ok: false, error: 'redirect_rejected', status: res.statusCode });
          return;
        }
        let raw = '';
        res.on('data', (d) => (raw += d.toString('utf8')));
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve({ ok: false, error: raw.slice(0, 300) });
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => reject(new Error(security.sanitizeError(err))));
    if (payload) req.write(payload);
    req.end();
  });
}

function gitDiffOf(absFile, context) {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(absFile));
  const cwd = folder ? folder.uri.fsPath : path.dirname(absFile);
  const rel = path.relative(cwd, absFile).replace(/\\/g, '/');
  return new Promise((resolve) => {
    execFile(
      'git',
      ['diff', '--no-color', `-U${context}`, 'HEAD', '--', rel],
      { cwd, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve('');
        resolve(String(stdout || ''));
      },
    );
  });
}

function severityToVscode(sev) {
  switch (sev) {
    case 'blocker':
      return vscode.DiagnosticSeverity.Error;
    case 'major':
      return vscode.DiagnosticSeverity.Warning;
    case 'minor':
      return vscode.DiagnosticSeverity.Information;
    default:
      return vscode.DiagnosticSeverity.Hint;
  }
}

function applyFindings(findings) {
  const { minSeverity } = cfg();
  const limit = SEVERITY_RANK[minSeverity] ?? 2;
  const byFile = new Map();
  for (const f of findings || []) {
    if ((SEVERITY_RANK[f.severity] ?? 99) > limit) continue;
    const abs = path.isAbsolute(f.file)
      ? f.file
      : path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '', f.file);
    if (!byFile.has(abs)) byFile.set(abs, []);
    byFile.get(abs).push(f);
  }

  diagnosticCollection.clear();
  let blockers = 0;
  let total = 0;
  for (const [abs, items] of byFile) {
    const uri = vscode.Uri.file(abs);
    const diags = items.map((f) => {
      const line = Math.max(0, Number(f.line || 1) - 1);
      const range = new vscode.Range(line, 0, line, 200);
      const d = new vscode.Diagnostic(
        range,
        `[外部助手/${f.source}] ${f.message}${f.suggestion ? ` | 建议：${f.suggestion}` : ''}`,
        severityToVscode(f.severity),
      );
      d.source = 'zonghen';
      d.code = f.rule || f.category;
      return d;
    });
    diagnosticCollection.set(uri, diags);
    for (const f of items) {
      total += 1;
      if (f.severity === 'blocker') blockers += 1;
    }
  }

  if (total === 0) {
    statusBar.text = '$(check) 外部助手: 无问题';
    statusBar.backgroundColor = undefined;
  } else if (blockers > 0) {
    statusBar.text = `$(error) 外部助手: ${blockers} 阻塞 / ${total}`;
    statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
  } else {
    statusBar.text = `$(warning) 外部助手: ${total} 条待处理`;
    statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  }
  statusBar.tooltip = '点击查看未处理问题';
}

async function connectSSE() {
  if (disposed) return;
  const { daemonUrl, token } = cfg();
  const target = `${daemonUrl}/api/events`;
  // R36-B：SSE 是第二个携带令牌的入口，同样必须先过目的地信任边界
  const trust = await security.ensureDestinationTrusted(target);
  if (disposed) return;
  if (!trust.ok) {
    if (statusBar) {
      statusBar.text = '$(shield) 外部助手: 地址未授权';
      statusBar.tooltip = `未授权向 ${security.describeDestination(trust.destination)} 发送鉴权令牌`;
    }
    return;
  }
  const dest = trust.destination;
  const url = new URL(target);
  const lib = dest.scheme === 'https:' ? https : http;
  sseRequest = lib.request(
    {
      hostname: dest.hostname,
      port: dest.port,
      path: url.pathname,
      method: 'GET',
      headers: token ? { 'x-zonghen-token': token } : {},
    },
    (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        scheduleReconnect();
        return;
      }
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = block.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          try {
            const evt = JSON.parse(line.slice(5).trim());
            onEvent(evt);
          } catch {
            /* ignore */
          }
        }
      });
      res.on('end', scheduleReconnect);
      res.on('error', scheduleReconnect);
    },
  );
  sseRequest.on('error', () => scheduleReconnect());
  sseRequest.end();
}

function scheduleReconnect() {
  if (disposed || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSSE();
  }, 5000);
}

async function onEvent(evt) {
  if (evt.type === 'findings') {
    output.appendLine(
      `[${new Date().toLocaleTimeString()}] ${evt.file} 审查完成：新增 ${evt.summary.created}，更新 ${evt.summary.updated}`,
    );
    for (const note of evt.summary.notes || []) output.appendLine(`  备注: ${note}`);
    await refreshDiagnostics();
  }
  if (evt.type === 'dispatch') {
    vscode.window.showInformationMessage(`外部助手派来任务：${evt.title}`, '查看').then((pick) => {
      if (pick === '查看') vscode.window.showTextDocument(vscode.Uri.file(evt.file));
    });
  }
}

async function refreshDiagnostics() {
  try {
    const res = await request('/api/findings?status=open&limit=500');
    if (res.ok) applyFindings(res.findings);
  } catch (err) {
    output.appendLine(`拉取意见失败: ${err?.message || err}`);
  }
}

async function reviewDocument(doc, trigger) {
  if (!doc || doc.uri.scheme !== 'file') return;
  const abs = doc.uri.fsPath;
  const ext = path.extname(abs).toLowerCase();
  const skippable = ['.md', '.txt', '.png', '.jpg', '.jpeg', '.gif', '.pdf', '.zip', '.lock'];
  if (skippable.includes(ext)) return;

  const diff = await gitDiffOf(abs, cfg().diffContext);
  try {
    const res = await request('/api/changes/async', {
      method: 'POST',
      body: {
        file: abs,
        diff,
        content: doc.getText().slice(0, 200000),
        language: doc.languageId,
        trigger: trigger || 'save',
      },
    });
    if (!res.ok) output.appendLine(`提交审查失败: ${res.error}`);
    else output.appendLine(`已提交审查: ${path.basename(abs)} (${trigger || 'save'})`);
  } catch (err) {
    output.appendLine(`审查服务不可达: ${err?.message || err}（请先启动 daemon）`);
  }
}

function activate(context) {
  output = vscode.window.createOutputChannel('ZongHen');
  diagnosticCollection = vscode.languages.createDiagnosticCollection('zonghen');
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'zonghen.showFindings';
  statusBar.text = '$(sync~spin) 外部助手: 连接中';
  statusBar.show();

  // R36-C：信任记录存用户级 globalState，与工作区内容隔离
  security.configureTrustStore(context.globalState);
  context.subscriptions.push(
    output,
    diagnosticCollection,
    statusBar,
    vscode.commands.registerCommand('zonghen.reviewCurrentFile', async () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!doc) return;
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: '外部助手审查中...' },
        async () => {
          const abs = doc.uri.fsPath;
          const diff = await gitDiffOf(abs, cfg().diffContext);
          const res = await request('/api/changes', {
            method: 'POST',
            body: {
              file: abs,
              diff,
              content: doc.getText().slice(0, 200000),
              language: doc.languageId,
              trigger: 'manual',
            },
          });
          if (!res.ok) {
            vscode.window.showErrorMessage(`审查失败: ${res.error}`);
            return;
          }
          await refreshDiagnostics();
          vscode.window.showInformationMessage(
            `审查完成：新增 ${res.created}，更新 ${res.updated}${res.notes?.length ? `（${res.notes.join('; ')}）` : ''}`,
          );
        },
      );
    }),
    vscode.commands.registerCommand('zonghen.showFindings', async () => {
      let res;
      try {
        res = await request('/api/findings?status=open&limit=200');
      } catch (err) {
        vscode.window.showErrorMessage(`无法连接审查服务: ${err?.message || err}`);
        return;
      }
      if (!res.ok || !res.findings?.length) {
        vscode.window.showInformationMessage('暂无未处理的审查意见');
        return;
      }
      const items = res.findings.map((f) => ({
        label: `$(${f.severity === 'blocker' ? 'error' : f.severity === 'major' ? 'warning' : 'info'}) ${f.severity.toUpperCase()}  ${f.message}`,
        description: f.line ? `${path.basename(f.file)}:${f.line}` : path.basename(f.file),
        detail: f.suggestion ? `建议：${f.suggestion}` : undefined,
        finding: f,
      }));
      const pick = await vscode.window.showQuickPick(items, { placeHolder: '未处理审查意见' });
      if (pick?.finding) {
        const abs = path.isAbsolute(pick.finding.file)
          ? pick.finding.file
          : path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '', pick.finding.file);
        const line = Math.max(0, Number(pick.finding.line || 1) - 1);
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
        const editor = await vscode.window.showTextDocument(doc);
        const pos = new vscode.Position(line, 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    }),
    vscode.commands.registerCommand('zonghen.applyRules', async () => {
      try {
        const res = await request('/api/rules');
        if (!res.ok) {
          vscode.window.showErrorMessage(`获取规则失败: ${res.error}`);
          return;
        }
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) return;
        const target = path.join(folder.uri.fsPath, res.path || '.trae/rules/assistant-review.md');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, res.text, 'utf8');
        vscode.window.showInformationMessage(`已同步审查规则：${res.path}`);
      } catch (err) {
        vscode.window.showErrorMessage(`同步失败: ${err?.message || err}`);
      }
    }),
    vscode.commands.registerCommand('zonghen.checkConnection', async () => {
      try {
        const res = await request('/health');
        if (res.ok) {
          vscode.window.showInformationMessage(
            `已连接 ${cfg().daemonUrl}｜工作区 ${res.workspace}｜未处理 ${res.stats?.open ?? 0} 条｜LLM ${res.llmEnabled ? '已启用' : '未配置'}`,
          );
          await refreshDiagnostics();
        } else {
          vscode.window.showErrorMessage(`连接异常: ${JSON.stringify(res).slice(0, 200)}`);
        }
      } catch (err) {
        vscode.window.showErrorMessage(`连接失败: ${err?.message || err}`);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (!cfg().reviewOnSave) return;
      reviewDocument(doc, 'save').catch(() => undefined);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('zonghen')) {
        sseRequest?.destroy();
        sseRequest = null;
        connectSSE();
      }
    }),
  );

  const injected = cfg().workspaceInjected;
  if (injected.daemonUrl || injected.token) {
    // 只报告「存在工作区级配置」这一事实，不输出任何地址细节与令牌
    output.appendLine('[安全] 已忽略工作区级 zonghen.daemonUrl / zonghen.token 配置，请改用用户级设置。');
  }
  connectSSE();
  refreshDiagnostics().catch(() => undefined);

  // 冷启动时轮询一次健康状态，避免 daemon 未启动时状态栏一直转圈
  setTimeout(() => {
    request('/health')
      .then((res) => {
        if (!res.ok) statusBar.text = '$(debug-disconnect) 外部助手: 未连接';
        else refreshDiagnostics();
      })
      .catch(() => {
        statusBar.text = '$(debug-disconnect) 外部助手: 未连接';
      });
  }, 1500);
}

function deactivate() {
  disposed = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  sseRequest?.destroy();
  diagnosticCollection?.dispose();
}

module.exports = { activate, deactivate, __test: { request, connectSSE, cfg } };
