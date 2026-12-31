'use strict';

/**
 * daemon 生命周期管理：在桌面应用内以子进程方式启动本地 daemon。
 * 子进程使用 Electron 自身二进制（ELECTRON_RUN_AS_NODE=1），
 * 因此打包后无需额外安装 Node 运行时。
 */

const { spawn } = require('node:child_process');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const EventEmitter = require('node:events');

const PORT_PREFERRED = 43117;
const PORT_SCAN_LIMIT = 24;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 探测一个空闲端口，从期望端口开始向后扫描。 */
function findFreePort(preferred = PORT_PREFERRED) {
  const tryPort = (port) =>
    new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(null));
      srv.once('listening', () => {
        const got = srv.address().port;
        srv.close(() => resolve(got));
      });
      srv.listen(port, '127.0.0.1');
    });

  return (async () => {
    for (let i = 0; i < PORT_SCAN_LIMIT; i += 1) {
      const port = preferred + i;
      const free = await tryPort(port);
      if (free) return free;
    }
    const any = await tryPort(0);
    if (!any) throw new Error('无法分配本地端口');
    return any;
  })();
}

function httpGetJson(url, token, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: token ? { 'x-zonghen-token': token } : {}, timeout: timeoutMs }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
      });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(buf || '{}') });
        } catch {
          resolve({ status: res.statusCode, json: null });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

class DaemonManager extends EventEmitter {
  /**
   * @param {{ daemonScript: string, execPath: string, workspace: string, appRoot: string }} opts
   */
  constructor(opts) {
    super();
    this.daemonScript = opts.daemonScript;
    this.execPath = opts.execPath;
    this.appRoot = opts.appRoot;
    this.workspace = opts.workspace;
    this.token = crypto.randomBytes(16).toString('hex');
    this.port = null;
    this.child = null;
    this.state = 'idle'; // idle | starting | ready | crashed | stopped
    this.logs = [];
    this.restarts = 0;
    this.lastError = null;
    this.stopping = false;
  }

  get baseUrl() {
    return this.port ? `http://127.0.0.1:${this.port}` : null;
  }

  get shellUrl() {
    if (!this.baseUrl) return null;
    const u = new URL(this.baseUrl);
    u.searchParams.set('token', this.token);
    u.searchParams.set('shell', 'desktop');
    return u.toString();
  }

  log(line, stream = 'app') {
    const entry = { at: new Date().toISOString(), stream, line: String(line).replace(/\s+$/, '') };
    this.logs.push(entry);
    if (this.logs.length > 800) this.logs.splice(0, this.logs.length - 800);
    this.emit('log', entry);
  }

  status() {
    return {
      state: this.state,
      port: this.port,
      baseUrl: this.baseUrl,
      workspace: this.workspace,
      restarts: this.restarts,
      lastError: this.lastError,
      // 渲染进程靠它续用最新鉴权：daemon 重启会换 token，页面不能一直用加载时那一个
      token: this.token,
    };
  }

  async start() {
    if (this.state === 'starting' || this.state === 'ready') return this.status();
    this.state = 'starting';
    this.stopping = false;
    this.emit('state', this.status());

    const port = await findFreePort(PORT_PREFERRED);
    this.port = port;
    this.log(`启动 daemon：workspace=${this.workspace} port=${port}`);

    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ZONGHEN_TOKEN: this.token,
      ZONGHEN_APP_ROOT: this.appRoot,
    };
    delete env.ELECTRON_NO_ATTACH_CONSOLE;

    const child = spawn(this.execPath, [this.daemonScript, '--workspace', this.workspace, '--port', String(port)], {
      cwd: this.workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => this.log(d, 'out'));
    child.stderr.on('data', (d) => this.log(d, 'err'));

    child.on('exit', (code, signal) => {
      const wasStopping = this.stopping;
      this.child = null;
      if (wasStopping) {
        this.state = 'stopped';
        this.emit('state', this.status());
        return;
      }
      this.state = 'crashed';
      this.lastError = `daemon 退出 code=${code} signal=${signal}`;
      this.log(this.lastError, 'err');
      this.emit('state', this.status());
      this.emit('crashed', this.status());
    });

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (this.state === 'crashed') throw new Error(this.lastError || 'daemon 启动失败');
      try {
        const { status, json } = await httpGetJson(`${this.baseUrl}/health`, this.token, 1200);
        if (status === 200 && json) {
          this.state = 'ready';
          this.log(`daemon 就绪：${this.baseUrl}`);
          this.emit('state', this.status());
          return this.status();
        }
      } catch {
        /* 尚未监听，继续等待 */
      }
      await delay(220);
    }
    this.lastError = 'daemon 启动超时（20s）';
    this.log(this.lastError, 'err');
    this.state = 'crashed';
    this.emit('state', this.status());
    throw new Error(this.lastError);
  }

  async stop() {
    this.stopping = true;
    const child = this.child;
    if (!child) {
      this.state = 'stopped';
      this.emit('state', this.status());
      return;
    }
    child.kill();
    const deadline = Date.now() + 4000;
    while (this.child && Date.now() < deadline) await delay(120);
    if (this.child) {
      try {
        this.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
    this.state = 'stopped';
    this.emit('state', this.status());
  }

  async restart() {
    this.log('重启 daemon');
    await this.stop();
    this.state = 'idle';
    this.restarts += 1;
    return this.start();
  }

  async switchWorkspace(nextWorkspace) {
    const target = path.resolve(nextWorkspace);
    if (target === path.resolve(this.workspace)) return this.status();
    this.log(`切换工作区：${this.workspace} → ${target}`);
    await this.stop();
    this.workspace = target;
    this.state = 'idle';
    return this.start();
  }

  async checkHealth() {
    if (!this.baseUrl) return { ok: false };
    try {
      const { status, json } = await httpGetJson(`${this.baseUrl}/health`, this.token, 2000);
      return { ok: status === 200, status, body: json };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  }
}

module.exports = { DaemonManager, findFreePort };
