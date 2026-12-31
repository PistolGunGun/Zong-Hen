'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 从启动参数里读主进程已落盘的主题：localStorage 被清掉时仍能让首帧颜色保持上次选择。
 * 返回 '' 表示没有可用值，渲染层按系统偏好处理。
 */
function readStoredThemeArg() {
  const prefix = '--mo-theme=';
  const hit = process.argv.find((arg) => typeof arg === 'string' && arg.startsWith(prefix));
  const value = hit ? hit.slice(prefix.length) : '';
  return value === 'dark' || value === 'light' ? value : '';
}

/**
 * 渲染进程桥接层：
 * - 对外暴露受限的原生能力（切换工作区、重启服务、查看日志、打开外链）
 * - 在页面上补充桌面外壳所需的界面元素（工作区切换入口、运行状态灯）
 */

const api = {
  isDesktop: true,
  /* 主进程把已落盘的主题塞进启动参数，这里同步取出来供渲染层定首帧颜色 */
  storedTheme: readStoredThemeArg(),
  getInfo: () => ipcRenderer.invoke('mo:info'),
  chooseWorkspace: () => ipcRenderer.invoke('mo:choose-workspace'),
  restartDaemon: () => ipcRenderer.invoke('mo:restart-daemon'),
  openLog: () => ipcRenderer.invoke('mo:open-log'),
  revealWorkspace: () => ipcRenderer.invoke('mo:reveal-workspace'),
  openExternal: (url) => ipcRenderer.invoke('mo:open-external', url),
  getDaemonState: () => ipcRenderer.invoke('mo:daemon-state'),
  setTitlebarTheme: (theme) => ipcRenderer.send('mo:set-titlebar-theme', theme),
  onDaemonState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, state) => cb(state);
    ipcRenderer.on('mo:daemon-state', listener);
    return () => ipcRenderer.removeListener('mo:daemon-state', listener);
  },
};

contextBridge.exposeInMainWorld('assistantDesktop', api);

function mountShellChrome() {
  if (document.documentElement.dataset.shell === 'desktop') return;
  document.documentElement.dataset.shell = 'desktop';

  const titlebarTitle = document.querySelector('.titlebar-title');
  if (!titlebarTitle || titlebarTitle.querySelector('.mo-ws')) return;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'mo-ws';
  btn.title = '切换工作区';
  btn.setAttribute('aria-label', '切换工作区');

  const dot = document.createElement('i');
  dot.className = 'mo-ws-dot';
  dot.setAttribute('aria-hidden', 'true');

  const name = document.createElement('span');
  name.className = 'mo-ws-name';
  name.textContent = '工作区';

  const caret = document.createElement('span');
  caret.className = 'mo-ws-caret';
  caret.setAttribute('aria-hidden', 'true');
  caret.textContent = '▼';

  btn.append(dot, name, caret);
  btn.addEventListener('click', () => {
    void api.chooseWorkspace();
  });
  titlebarTitle.appendChild(btn);

  let currentPort = null;
  const paint = (state) => {
    if (!state) return;
    const base = state.workspace ? String(state.workspace).split(/[\\/]/).filter(Boolean).pop() : '工作区';
    name.textContent = base;
    btn.title = `${state.workspace || ''}（点击切换工作区）`;
    const ready = state.state === 'ready';
    dot.classList.toggle('is-bad', !ready);
    if (state.port && state.port !== currentPort) currentPort = state.port;
  };

  void api.getInfo().then((info) => {
    paint(info && info.daemon);
    const verEl = document.getElementById('appVer');
    if (verEl && info && info.app && info.app.version) {
      verEl.textContent = `v${info.app.version}`;
      verEl.title = `${info.app.name}${info.app.packaged ? '（安装版）' : '（开发模式）'}`;
    }
  });
  api.onDaemonState(paint);
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', mountShellChrome, { once: true });
} else {
  mountShellChrome();
}
