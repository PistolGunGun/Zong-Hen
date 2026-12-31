'use strict';

const fs = require('node:fs');
const path = require('node:path');

const WORKSPACE_MARKERS = ['.git', 'package.json', '.zonghen', '.trae'];

/** 判断目录是否像一个代码工作区。 */
function looksLikeWorkspace(dir) {
  return WORKSPACE_MARKERS.some((m) => fs.existsSync(path.join(dir, m)));
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
  } catch {
    /* 忽略持久化失败 */
  }
}

class WorkspaceStore {
  constructor(userDataDir) {
    this.userDataDir = userDataDir;
    this.file = path.join(userDataDir, 'workspaces.json');
  }

  read() {
    const data = readJson(this.file, { recent: [], last: null });
    const recent = Array.isArray(data.recent) ? data.recent : [];
    return {
      recent: recent.filter((p) => typeof p === 'string' && fs.existsSync(p)),
      last: typeof data.last === 'string' && fs.existsSync(data.last) ? data.last : null,
    };
  }

  remember(dir) {
    const abs = path.resolve(dir);
    const data = this.read();
    const recent = [abs, ...data.recent.filter((p) => path.resolve(p) !== abs)].slice(0, 12);
    writeJson(this.file, { recent, last: abs });
    return abs;
  }
}

module.exports = { WorkspaceStore, looksLikeWorkspace };
