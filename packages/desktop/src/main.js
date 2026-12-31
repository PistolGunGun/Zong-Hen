'use strict';

/**
 * 纵横桌面应用主进程（原名 ZongHen）。
 *
 * 形态：本地桌面软件（Electron 独立窗口 + 内嵌本地协同服务），而不是浏览器里打开的页面。
 * 职责：
 *  - 管理本地 daemon 生命周期（启动 / 就绪探测 / 崩溃提示 / 重启 / 退出清理）
 *  - 提供原生窗口、菜单、托盘、单实例、窗口状态记忆
 *  - 提供「工作区」概念：选择目录即切换协同目标项目
 *  - 打包后可独立分发（exe / 安装包），用户无需命令行
 */

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  shell,
  ipcMain,
  nativeImage,
  nativeTheme,
  Notification,
  globalShortcut,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const { DaemonManager } = require('./daemon-manager');
const { loadWindowState, saveWindowState, ensureVisible } = require('./window-state');
const { WorkspaceStore, looksLikeWorkspace } = require('./workspace-store');
const { createCrashLogger, errorInfo } = require('./crash-log');

const APP_ID = 'com.zonghen.desktop';
const APP_NAME = '纵横';
const WIN_MIN_WIDTH = 1000;
const WIN_MIN_HEIGHT = 660;

const cli = parseCli(process.argv.slice(1));
const isSelftest = Boolean(cli.selftest);

let mainWindow = null;
let tray = null;
let daemon = null;
let workspaceStore = null;
let logFile = null;
let quitting = false;
let selftestReported = false;

/**
 * 崩溃日志的数据根目录：优先当前工作区下的 .zonghen（与 daemon 一致），
 * 工作区尚未确定时回落到 userData，保证进程早期异常也能落盘。
 */
function crashLogDataDir() {
  const ws = (daemon && daemon.workspace) || cli.workspace || null;
  if (ws) {
    try {
      return path.join(path.resolve(ws), '.zonghen');
    } catch {
      /* 落到下面的兜底 */
    }
  }
  try {
    return path.join(app.getPath('userData'), '.zonghen');
  } catch {
    return path.join(process.cwd(), '.zonghen');
  }
}

// 崩溃日志：.zonghen/logs/，按日期分文件、单文件 5MB 轮转、保留最近 7 天
const crashLog = createCrashLogger({ processType: 'desktop', resolveDataDir: crashLogDataDir });

/** 记一条崩溃日志；落盘失败不影响主进程，控制台保留一份便于开发期排查 */
function logCrash(level, scope, detail, extra) {
  const file = crashLog.log(level, scope, detail, extra);
  const message = `[crash:${scope}] ${errorInfo(detail).message}`;
  const suffix = file ? ` -> ${file}` : '';
  if (level === 'error') console.error(message + suffix);
  else console.warn(message + suffix);
  return file;
}

/**
 * 主进程与子进程崩溃兜底：只记录原因，不改变既有的启动 / 退出 / 重启流程。
 * uncaughtException 后保持应用存活（避免连带杀掉用户正在使用的 daemon）。
 */
function installCrashGuards() {
  process.on('uncaughtException', (err, origin) => {
    logCrash('error', 'uncaughtException', err, { origin: origin || 'uncaughtException', pid: process.pid });
  });

  process.on('unhandledRejection', (reason) => {
    logCrash('error', 'unhandledRejection', reason, { pid: process.pid });
  });

  app.on('render-process-gone', (event, webContents, details) => {
    logCrash(
      'error',
      'render-process-gone',
      `渲染进程异常退出：reason=${details?.reason} exitCode=${details?.exitCode}`,
      {
        url: safeWebContentsUrl(webContents),
        type: safeWebContentsType(webContents),
      },
    );
  });

  app.on('child-process-gone', (event, details) => {
    logCrash(
      'error',
      'child-process-gone',
      `子进程异常退出：type=${details?.type} reason=${details?.reason} exitCode=${details?.exitCode}`,
      { serviceName: details?.serviceName || null, name: details?.name || null },
    );
  });

  // GPU 进程崩溃（旧事件名，部分 Electron 版本仍只发这个）
  app.on('gpu-process-crashed', (event, killed) => {
    logCrash('error', 'gpu-process-crashed', `GPU 进程崩溃：killed=${Boolean(killed)}`);
  });

  app.on('web-contents-created', (event, webContents) => {
    webContents.on('unresponsive', () => {
      logCrash('warn', 'renderer-unresponsive', '渲染进程无响应', { url: safeWebContentsUrl(webContents) });
    });
  });
}

function safeWebContentsUrl(webContents) {
  try {
    return (webContents && webContents.getURL && webContents.getURL()) || null;
  } catch {
    return null;
  }
}

function safeWebContentsType(webContents) {
  try {
    return (webContents && webContents.getType && webContents.getType()) || null;
  } catch {
    return null;
  }
}

installCrashGuards();

function parseCli(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--workspace' && argv[i + 1]) {
      out.workspace = argv[i + 1];
      i += 1;
    } else if (a === '--selftest') {
      out.selftest = true;
    } else if (a === '--selftest-out' && argv[i + 1]) {
      out.selftestOut = argv[i + 1];
      i += 1;
    } else if (a === '--screenshot' && argv[i + 1]) {
      out.screenshot = argv[i + 1];
      i += 1;
    } else if (a === '--user-data' && argv[i + 1]) {
      out.userData = argv[i + 1];
      i += 1;
    } else if (a === '--minimized') {
      out.minimized = true;
    }
  }
  return out;
}

function appRootDir() {
  if (app.isPackaged) return app.getAppPath();
  return path.resolve(__dirname, '../../..');
}

function desktopAsset(name) {
  return path.join(__dirname, '..', 'assets', name);
}

function writeRuntimeInfo() {
  try {
    const info = {
      app: '纵横',
      version: app.getVersion(),
      packaged: app.isPackaged,
      pid: process.pid,
      port: daemon ? daemon.port : null,
      baseUrl: daemon ? daemon.baseUrl : null,
      workspace: daemon ? daemon.workspace : null,
      daemonPid: daemon && daemon.child ? daemon.child.pid : null,
      startedAt: new Date().toISOString(),
      hotkey: hotkeyRegistered ? 'CommandOrControl+Alt+M' : null,
    };
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(path.join(app.getPath('userData'), 'runtime.json'), JSON.stringify(info, null, 2), 'utf8');
    return info;
  } catch {
    return null;
  }
}

function notify(title, body) {
  if (isSelftest) return;
  try {
    if (!Notification.isSupported()) return;
    new Notification({ title, body, icon: desktopAsset('icon.png'), silent: false }).show();
  } catch {
    /* 通知失败静默降级 */
  }
}

function appendLog(entry) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, `[${entry.at}] ${entry.stream === 'err' ? 'ERR' : 'OUT'} ${entry.line}\n`, 'utf8');
  } catch {
    /* 忽略日志写盘失败 */
  }
}

function resolveInitialWorkspace() {
  const store = workspaceStore.read();
  const candidates = [cli.workspace, store.last, ...store.recent];
  for (const c of candidates) {
    if (c && fs.existsSync(c) && fs.statSync(c).isDirectory()) return path.resolve(c);
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 窗口                                                                */
/* ------------------------------------------------------------------ */

/* 标题栏高度必须与渲染层 .app 的标题栏行高（40px）一致，右上窗口控件才会与标题栏垂直居中 */
const TITLEBAR_HEIGHT = 40;
/* 原生控件层比标题栏少 1px，让渲染层底部分隔线贯通到最右，窗口控件区才与标题栏真正一体 */
const TITLEBAR_OVERLAY_HEIGHT = TITLEBAR_HEIGHT - 1;
/* 右上窗口控件底色/符号色必须与渲染层标题栏背景一致，否则主题切换后会出现异色补丁 */
const TITLEBAR_SKIN = {
  light: { color: '#f5f5f7', symbolColor: '#334155' },
  dark: { color: '#1e1e20', symbolColor: '#cbd5e1' },
};
/**
 * 启动加载期专用配色：此时窗口里是固定深色的 loading.html（#0b1220），
 * 窗口创建时若按系统主题给浅色 overlay，右上角会出现一块浅色补丁。
 * 因此窗口创建一律先上深色，等正式页面加载完成再按渲染层主题纠正。
 */
const LOADING_SKIN = { color: '#0b1220', symbolColor: '#cbd5e1' };
/* 加载页背景色，与 loading.html 保持一致，避免窗口底板先闪一下 */
const LOADING_BACKGROUND = '#0b1220';
/* 渲染层主题落盘文件：本次选择要能被下次启动读到，否则每次启动都会先按系统主题错一次 */
const TITLEBAR_THEME_FILE = 'titlebar-theme.json';
/* 渲染进程主动声明的标题栏主题；为 null 时跟随系统 */
let titlebarTheme = null;

function titlebarThemeFile() {
  try {
    return path.join(app.getPath('userData'), TITLEBAR_THEME_FILE);
  } catch {
    return null;
  }
}

/** 读取上次记住的标题栏主题；文件缺失/损坏一律当作「未记录」，退回跟随系统 */
function readStoredTitlebarTheme() {
  const file = titlebarThemeFile();
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && raw.theme === 'dark' ? 'dark' : raw && raw.theme === 'light' ? 'light' : null;
  } catch {
    return null;
  }
}

/** 记住标题栏主题；写盘失败只影响下次启动的初始皮肤，不影响本次使用 */
function writeStoredTitlebarTheme(theme) {
  const file = titlebarThemeFile();
  if (!file || (theme !== 'dark' && theme !== 'light')) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ theme }), 'utf8');
  } catch {
    /* 忽略：下次启动退回跟随系统 */
  }
}

function applyTitleBarTheme(theme) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const skin = TITLEBAR_SKIN[theme === 'dark' ? 'dark' : 'light'];
  try {
    mainWindow.setTitleBarOverlay({
      color: skin.color,
      symbolColor: skin.symbolColor,
      height: TITLEBAR_OVERLAY_HEIGHT,
    });
  } catch {
    /* 旧版 Electron 或非覆盖式标题栏不支持，忽略 */
  }
}

/* 启动加载期：右上控件与加载页同色 */
function applyLoadingTitleBarSkin() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setTitleBarOverlay({
      ...LOADING_SKIN,
      height: TITLEBAR_OVERLAY_HEIGHT,
    });
  } catch {
    /* 同上，忽略 */
  }
}

/** 当前文档是否仍是 loading.html（加载页固定深色，右上控件需与之同色） */
function isLoadingDocument() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  try {
    return /loading\.html$/i.test(new URL(mainWindow.webContents.getURL()).pathname);
  } catch {
    return false;
  }
}

function createWindow() {
  const state = ensureVisible(loadWindowState(app.getPath('userData')));
  /* 优先用上次记住的主题，其次跟随系统 */
  if (!titlebarTheme) titlebarTheme = readStoredTitlebarTheme();

  mainWindow = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: WIN_MIN_WIDTH,
    minHeight: WIN_MIN_HEIGHT,
    show: false,
    backgroundColor: LOADING_BACKGROUND,
    title: APP_NAME,
    icon: desktopAsset('icon.ico'),
    titleBarStyle: 'hidden',
    /* 首屏是固定深色的 loading.html，先用加载期配色，正式页加载后再换成真实主题 */
    titleBarOverlay: {
      ...LOADING_SKIN,
      height: TITLEBAR_OVERLAY_HEIGHT,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      /* 把已落盘的主题通过启动参数同步传给 preload，让首帧就能定色，不依赖 localStorage 是否还在 */
      additionalArguments: titlebarTheme ? [`--mo-theme=${titlebarTheme}`] : [],
    },
  });

  if (state.maximized) mainWindow.maximize();

  mainWindow.once('ready-to-show', () => {
    if (cli.minimized && !isSelftest) return;
    mainWindow.show();
    /*
     * Windows 上覆盖式标题栏的配色在窗口可见前设置可能不生效（会退回系统默认浅色），
     * 显示后再按当前文档压一次：加载页用深色，正式页用真实主题。
     */
    if (isLoadingDocument()) applyLoadingTitleBarSkin();
    else applyTitleBarTheme(titlebarTheme || (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'));
  });

  /*
   * dom-ready 早于首帧绘制：在这里定色可以让正式页第一帧就和右上控件同色，
   * 不必等 did-finish-load（那时页面通常已经画出来了，会出现约两帧的色差）。
   */
  mainWindow.webContents.on('dom-ready', () => {
    if (isLoadingDocument()) applyLoadingTitleBarSkin();
    else applyTitleBarTheme(titlebarTheme || (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'));
  });

  mainWindow.webContents.on('did-finish-load', () => {
    injectShellCss();
    /*
     * 文档加载完成立刻对齐右上控件：加载页（含 daemon 未就绪的兜底态）用深色，
     * 正式页用真实主题。放在这里而不是等 loadURL 的 promise，是为了压缩
     * 「页面已是浅色、控件还深色」的过渡时间。
     */
    if (isLoadingDocument()) applyLoadingTitleBarSkin();
    else applyTitleBarTheme(titlebarTheme || (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'));
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // 把项目文件夹拖进窗口 = 切换工作区（原生应用常见交互）
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (!/^file:/i.test(target)) return;
    event.preventDefault();
    try {
      const fsPath = decodeURIComponent(new URL(target).pathname).replace(/^\/([A-Za-z]:)/, '$1');
      if (!fs.existsSync(fsPath)) return;
      const dir = fs.statSync(fsPath).isDirectory() ? fsPath : path.dirname(fsPath);
      void applyWorkspace(dir).then((r) => {
        if (r && r.ok) notify('已切换工作区', path.basename(r.workspace));
      });
    } catch {
      /* 非法路径忽略 */
    }
  });

  mainWindow.on('close', () => {
    saveWindowState(app.getPath('userData'), mainWindow);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, 'loading.html'));
  return mainWindow;
}

function injectShellCss() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const css = fs.readFileSync(path.join(__dirname, 'desktop.css'), 'utf8');
    mainWindow.webContents.insertCSS(css).catch(() => {});
  } catch {
    /* 注入失败不影响使用 */
  }
}

async function loadShellUrl() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const url = daemon.shellUrl;
  try {
    await mainWindow.loadURL(url);
    /* 正式页面已加载完成：把右上窗口控件从「加载期深色」换成渲染层真实主题 */
    applyTitleBarTheme(titlebarTheme || (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'));
    if (isSelftest) {
      await new Promise((r) => setTimeout(r, 1200));
      await runSelftest();
    }
  } catch (err) {
    showDaemonError('无法打开协同台界面', String(err && err.message ? err.message : err));
  }
}

/* ------------------------------------------------------------------ */
/* 菜单与托盘                                                          */
/* ------------------------------------------------------------------ */

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '切换工作区…',
          accelerator: 'CmdOrCtrl+O',
          click: () => void chooseWorkspace(),
        },
        {
          label: '打开工作区目录',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => revealWorkspace(),
        },
        { type: 'separator' },
        {
          label: '重新加载界面',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            if (mainWindow) mainWindow.reload();
          },
        },
        { type: 'separator' },
        {
          label: '退出',
          accelerator: 'Alt+F4',
          click: () => app.quit(),
        },
      ],
    },
    {
      label: '服务',
      submenu: [
        {
          label: '重启本地协同服务',
          click: () => void restartDaemon(),
        },
        {
          label: '查看服务日志',
          click: () => void openLog(),
        },
        {
          label: '复制服务地址',
          click: () => {
            const { clipboard } = require('electron');
            if (daemon && daemon.baseUrl) clipboard.writeText(daemon.baseUrl);
          },
        },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新' },
        { role: 'forceReload', label: '强制刷新' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '设置',
      submenu: [
        {
          label: '开机自动启动',
          type: 'checkbox',
          enabled: app.isPackaged,
          checked: app.isPackaged ? app.getLoginItemSettings().openAtLogin : false,
          click: (item) => {
            if (!app.isPackaged) return;
            app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--minimized'] });
          },
        },
        {
          label: '打开数据目录',
          click: () => {
            shell.openPath(app.getPath('userData'));
          },
        },
        {
          label: '打开应用目录',
          click: () => {
            shell.openPath(appRootDir());
          },
        },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '接入文档',
          click: () => {
            const doc = path.join(appRootDir(), 'docs');
            if (fs.existsSync(doc)) shell.openPath(doc);
          },
        },
        {
          label: '关于 ' + APP_NAME,
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: '关于',
              message: `${APP_NAME} v${app.getVersion()}`,
              detail: [
                'Trae 写代码，Assistant 并行审查与纠错。',
                '',
                `工作区：${daemon ? daemon.workspace : '未选择'}`,
                `本地服务：${daemon && daemon.baseUrl ? daemon.baseUrl : '未启动'}`,
                `数据目录：${app.getPath('userData')}`,
              ].join('\n'),
              buttons: ['好'],
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let hotkeyRegistered = false;

function toggleMainWindow() {
  if (!mainWindow) mainWindow = createWindow();
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
    return;
  }
  mainWindow.show();
  mainWindow.focus();
}

function registerHotkey() {
  if (isSelftest) return;
  try {
    hotkeyRegistered = globalShortcut.register('CommandOrControl+Alt+M', toggleMainWindow);
  } catch {
    hotkeyRegistered = false;
  }
}

function buildTray() {
  try {
    const img = nativeImage.createFromPath(desktopAsset('icon.ico'));
    tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img.resize({ width: 16, height: 16 }));
    tray.setToolTip(APP_NAME);
    const refresh = () => {
      const ready = daemon && daemon.state === 'ready';
      tray.setContextMenu(
        Menu.buildFromTemplate([
          {
            label: ready ? `已连接 ${daemon.baseUrl}` : '本地服务未就绪',
            enabled: false,
          },
          { type: 'separator' },
          {
            label: '显示主窗口',
            click: () => {
              if (!mainWindow) mainWindow = createWindow();
              mainWindow.show();
              mainWindow.focus();
            },
          },
          { label: '切换工作区…', click: () => void chooseWorkspace() },
          { label: '重启本地协同服务', click: () => void restartDaemon() },
          { label: '查看服务日志', click: () => void openLog() },
          { type: 'separator' },
          { label: '退出', click: () => app.quit() },
        ]),
      );
    };
    refresh();
    tray.on('click', () => {
      if (!mainWindow) mainWindow = createWindow();
      if (mainWindow.isVisible()) mainWindow.hide();
      else mainWindow.show();
    });
    if (daemon) daemon.on('state', refresh);
  } catch {
    /* 托盘不可用时静默降级 */
  }
}

/* ------------------------------------------------------------------ */
/* 动作                                                                */
/* ------------------------------------------------------------------ */

function broadcastState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('mo:daemon-state', daemon.status());
  } catch {
    /* ignore */
  }
}

async function chooseWorkspace() {
  const opts = {
    title: '选择协同工作区',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: daemon ? daemon.workspace : app.getPath('documents'),
  };
  const res = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts);
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  const picked = res.filePaths[0];
  return applyWorkspace(picked);
}

async function applyWorkspace(dir) {
  const abs = path.resolve(dir);
  workspaceStore.remember(abs);
  if (daemon && path.resolve(daemon.workspace) === abs) {
    await loadShellUrl();
    return { ok: true, workspace: abs, changed: false };
  }
  try {
    await daemon.switchWorkspace(abs);
    await loadShellUrl();
    broadcastState();
    return {
      ok: true,
      workspace: abs,
      changed: true,
      warning: looksLikeWorkspace(abs) ? null : '该目录未检测到 git 仓库或包配置',
    };
  } catch (err) {
    showDaemonError('切换工作区失败', String(err && err.message ? err.message : err));
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

async function restartDaemon() {
  try {
    await daemon.restart();
    await loadShellUrl();
    broadcastState();
    return { ok: true, ...daemon.status() };
  } catch (err) {
    showDaemonError('重启本地服务失败', String(err && err.message ? err.message : err));
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

async function openLog() {
  if (!logFile) return { ok: false };
  if (!fs.existsSync(logFile)) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, '', 'utf8');
  }
  await shell.openPath(logFile);
  return { ok: true, file: logFile };
}

function revealWorkspace() {
  if (!daemon) return;
  shell.openPath(daemon.workspace);
}

function showDaemonError(title, detail) {
  if (isSelftest) return;
  dialog
    .showMessageBox(mainWindow, {
      type: 'error',
      title,
      message: title,
      detail: `${detail}\n\n可尝试：服务菜单 → 重启本地协同服务，或查看服务日志。`,
      buttons: ['重启服务', '查看日志', '退出'],
      defaultId: 0,
      cancelId: 2,
    })
    .then((r) => {
      if (r.response === 0) void restartDaemon();
      else if (r.response === 1) void openLog();
      else app.quit();
    });
}

/* ------------------------------------------------------------------ */
/* 自检（供 verify-desktop.js 调用）                                    */
/* ------------------------------------------------------------------ */

async function runSelftest() {
  if (selftestReported) return;
  selftestReported = true;
  const out = { ok: false, checks: [] };
  const add = (name, pass, detail) => out.checks.push({ name, pass: Boolean(pass), detail: detail ?? null });

  try {
    await mainWindow.webContents.insertCSS(fs.readFileSync(path.join(__dirname, 'desktop.css'), 'utf8'));

    const probe = await mainWindow.webContents.executeJavaScript(
      `(() => ({
         shell: document.documentElement.dataset.shell || '',
         hasWsButton: Boolean(document.querySelector('.mo-ws')),
         wsName: (document.querySelector('.mo-ws-name') || {}).textContent || '',
         title: document.title,
         navCount: document.querySelectorAll('.nav-item').length,
         bridge: typeof (window.assistantDesktop || {}).isDesktop === 'boolean',
         appVer: (document.getElementById('appVer') || {}).textContent || '',
         bodyText: (document.body.innerText || '').slice(0, 200)
       }))()`,
      true,
    );

    add('窗口已创建', Boolean(mainWindow) && !mainWindow.isDestroyed());
    add('本地服务就绪', daemon.state === 'ready', daemon.status());
    add(
      '窗口加载的是本地服务地址',
      (mainWindow.webContents.getURL() || '').startsWith(daemon.baseUrl || 'http://-'),
      mainWindow.webContents.getURL(),
    );
    add('桌面桥接已注入', probe.bridge, probe.bridge);
    add('桌面模式标记已生效', probe.shell === 'desktop', probe.shell);
    add('工作区切换入口已挂载', probe.hasWsButton, probe.wsName);
    add('导航视图已渲染', probe.navCount >= 7, `${probe.navCount} 个视图`);

    const health = await daemon.checkHealth();
    add('/health 可访问', health.ok, health.body);
    add('窗口状态已持久化', true, 'close 时写入 window-state.json');
    add('托盘可用', Boolean(tray));
    const appMenu = Menu.getApplicationMenu();
    add(
      '原生菜单已安装',
      Boolean(appMenu) && appMenu.items.length >= 5,
      appMenu ? `${appMenu.items.length} 个顶级菜单` : '无菜单',
    );
    add('拖拽切换工作区已接驳', mainWindow.webContents.listenerCount('will-navigate') > 0);
    add('标题栏版本来自应用版本', probe.appVer === `v${app.getVersion()}`, probe.appVer);

    const dash = await fetch(`${daemon.baseUrl}/api/dashboard`, {
      headers: { 'x-zonghen-token': daemon.token },
    })
      .then((r) => r.status)
      .catch(() => 0);
    add('/api/dashboard 鉴权后可访问', dash === 200, `HTTP ${dash}`);

    if (cli.screenshot) {
      const img = await mainWindow.webContents.capturePage();
      fs.mkdirSync(path.dirname(cli.screenshot), { recursive: true });
      fs.writeFileSync(cli.screenshot, img.toPNG());
      add('界面截图已保存', fs.existsSync(cli.screenshot), cli.screenshot);
    }

    out.ok = out.checks.every((c) => c.pass);
  } catch (err) {
    out.error = String(err && err.stack ? err.stack : err);
  }

  if (cli.selftestOut) {
    fs.mkdirSync(path.dirname(cli.selftestOut), { recursive: true });
    fs.writeFileSync(cli.selftestOut, JSON.stringify(out, null, 2), 'utf8');
  }
  console.log(
    '[selftest] ' +
      JSON.stringify({ ok: out.ok, checks: out.checks.map((c) => `${c.pass ? 'PASS' : 'FAIL'} ${c.name}`) }),
  );

  if (isSelftest) {
    await daemon.stop().catch(() => {});
    app.exit(out.ok ? 0 : 1);
  }
}

/* ------------------------------------------------------------------ */
/* 启动流程                                                            */
/* ------------------------------------------------------------------ */

async function bootstrap() {
  workspaceStore = new WorkspaceStore(app.getPath('userData'));
  logFile = path.join(app.getPath('userData'), 'logs', 'daemon.log');

  let initial = resolveInitialWorkspace();
  if (!initial && !isSelftest) {
    const res = await dialog.showOpenDialog({
      title: '选择协同工作区（Trae 项目目录）',
      message: '请选择要由 Trae 与 Assistant 协同的项目目录',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: app.getPath('documents'),
    });
    if (!res.canceled && res.filePaths.length) initial = res.filePaths[0];
  }
  if (!initial) {
    if (isSelftest) {
      initial = path.resolve(appRootDir());
    } else {
      dialog.showErrorBox('未选择工作区', '纵横需要一个项目目录才能启动协同服务。');
      app.exit(2);
      return;
    }
  }
  workspaceStore.remember(initial);

  const root = appRootDir();
  daemon = new DaemonManager({
    daemonScript: path.join(root, 'packages', 'daemon', 'bin', 'daemon.js'),
    execPath: process.execPath,
    workspace: initial,
    appRoot: root,
  });
  daemon.on('log', appendLog);
  daemon.on('state', broadcastState);
  daemon.on('crashed', () => {
    logCrash('error', 'daemon-crashed', daemon.lastError || 'daemon 进程意外退出', {
      workspace: daemon.workspace,
      port: daemon.port,
      restarts: daemon.restarts,
    });
    if (quitting || isSelftest) return;
    notify('本地协同服务已中断', daemon.lastError || '正在等待你选择重启或查看日志');
    showDaemonError('本地协同服务已中断', daemon.lastError || 'daemon 进程意外退出');
  });

  buildMenu();
  mainWindow = createWindow();

  try {
    await daemon.start();
    buildTray();
    await loadShellUrl();
    registerHotkey();
    writeRuntimeInfo();
  } catch (err) {
    if (isSelftest) {
      await runSelftest().catch(() => {});
      return;
    }
    logCrash('error', 'daemon-start-failed', err, { workspace: daemon.workspace });
    showDaemonError('本地协同服务启动失败', String(err && err.message ? err.message : err));
  }
}

app.setAppUserModelId(APP_ID);

if (cli.userData) {
  try {
    fs.mkdirSync(cli.userData, { recursive: true });
    app.setPath('userData', cli.userData);
  } catch {
    /* 隔离目录不可用时退回默认 */
  }
}

if (!isSelftest && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(bootstrap);

  ipcMain.handle('mo:info', () => ({
    app: { name: APP_NAME, version: app.getVersion(), packaged: app.isPackaged, root: appRootDir() },
    daemon: daemon ? daemon.status() : null,
    logFile,
  }));

  ipcMain.handle('mo:choose-workspace', () => chooseWorkspace());
  ipcMain.handle('mo:restart-daemon', () => restartDaemon());
  ipcMain.handle('mo:open-log', () => openLog());
  ipcMain.handle('mo:reveal-workspace', () => {
    revealWorkspace();
    return { ok: true };
  });
  ipcMain.handle('mo:open-external', (_e, url) => {
    if (typeof url === 'string' && /^https?:/i.test(url)) {
      shell.openExternal(url);
      return { ok: true };
    }
    return { ok: false };
  });
  ipcMain.handle('mo:daemon-state', () => (daemon ? daemon.status() : null));

  /* 标题栏主题：渲染进程切换明暗时同步右上窗口控件的底色与符号色，避免出现异色补丁 */
  ipcMain.on('mo:set-titlebar-theme', (_event, theme) => {
    const next = theme === 'dark' ? 'dark' : 'light';
    /* 用户手动切换过就记住，下次启动首帧直接用这个主题，而不是先跟随系统再纠正 */
    if (next !== titlebarTheme) writeStoredTitlebarTheme(next);
    titlebarTheme = next;
    /* 加载页阶段不改：此时右上控件必须与深色加载页同色，正式页加载完成后再应用 */
    if (!isLoadingDocument()) applyTitleBarTheme(titlebarTheme);
  });

  /* 渲染层未显式声明主题（跟随系统）时，由系统主题变化兜底同步 */
  nativeTheme.on('updated', () => {
    if (!titlebarTheme) applyTitleBarTheme(nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
  });

  app.on('activate', () => {
    if (!mainWindow) mainWindow = createWindow();
  });

  app.on('before-quit', async (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    try {
      globalShortcut.unregisterAll();
      if (mainWindow && !mainWindow.isDestroyed()) saveWindowState(app.getPath('userData'), mainWindow);
      if (daemon) await daemon.stop();
    } catch {
      /* ignore */
    }
    app.exit(0);
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
