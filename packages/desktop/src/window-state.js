'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { screen } = require('electron');

const DEFAULT_SIZE = { width: 1280, height: 820 };

function stateFile(userDataDir) {
  return path.join(userDataDir, 'window-state.json');
}

function loadWindowState(userDataDir) {
  try {
    const raw = fs.readFileSync(stateFile(userDataDir), 'utf8');
    const s = JSON.parse(raw);
    if (!s || typeof s.width !== 'number' || typeof s.height !== 'number') return { ...DEFAULT_SIZE };
    return s;
  } catch {
    return { ...DEFAULT_SIZE };
  }
}

/** 确认窗口落在当前可见的显示器范围内，避免多屏拔插后窗口跑到屏幕外。 */
function ensureVisible(state) {
  const next = { ...DEFAULT_SIZE, ...state };
  const displays = screen.getAllDisplays();
  const inside = displays.some((d) => {
    const b = d.workArea;
    const cx = (next.x ?? 0) + next.width / 2;
    const cy = (next.y ?? 0) + next.height / 2;
    return cx >= b.x && cx <= b.x + b.width && cy >= b.y && cy <= b.y + b.height;
  });
  if (!inside) {
    delete next.x;
    delete next.y;
  }
  next.width = Math.max(next.width, 960);
  next.height = Math.max(next.height, 640);
  return next;
}

function saveWindowState(userDataDir, win) {
  try {
    const bounds = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
    const payload = {
      ...bounds,
      maximized: win.isMaximized(),
    };
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(stateFile(userDataDir), JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    /* 状态保存失败不影响主流程 */
  }
}

module.exports = { loadWindowState, saveWindowState, ensureVisible, DEFAULT_SIZE };
