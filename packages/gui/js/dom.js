/* 职责：DOM 查询、HTML 转义、以及把模板字符串增量落地到已有节点的局部更新原语。 */

export const $ = (sel) => document.querySelector(sel);
export const content = $('#content');
export const nav = $('#nav');

export const esc = (s) =>
  String(s === null || s === undefined ? '' : s).replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  );

// ---------------- 局部 DOM 更新原语 ----------------
// 视图仍由模板字符串产出 HTML（结构与 class 与单文件版逐字一致），
// 但不再整块替换容器内容：解析出的节点与现有节点按 key 对齐，
// 只写发生变化的文本与属性，未变化的节点（含滚动容器、输入框）原样保留。
const KEY_ATTRS = ['data-act', 'data-id', 'data-task', 'data-view', 'data-val', 'data-days', 'data-status'];

function keyOf(node) {
  if (node.nodeType !== 1) return '#' + node.nodeType;
  let key = node.tagName;
  for (const attr of KEY_ATTRS) {
    const value = node.getAttribute(attr);
    if (value !== null) key += '|' + attr + '=' + value;
  }
  return key;
}

function syncAttrs(oldEl, newEl) {
  const next = newEl.attributes;
  for (let i = 0; i < next.length; i += 1) {
    const { name, value } = next[i];
    if (oldEl.getAttribute(name) !== value) oldEl.setAttribute(name, value);
  }
  for (const name of [...oldEl.getAttributeNames()]) {
    if (!newEl.hasAttribute(name)) oldEl.removeAttribute(name);
  }
}

// 下拉框：候选未变时保留当前选中项，避免刷新把用户的选择重置回第一项
function syncSelect(oldEl, newEl) {
  const before = [...oldEl.options].map((o) => o.value);
  const after = [...newEl.options].map((o) => o.value);
  const picked = oldEl.value;
  if (before.join('\u0001') === after.join('\u0001')) {
    [...newEl.options].forEach((opt, i) => {
      const cur = oldEl.options[i];
      if (cur && cur.textContent !== opt.textContent) cur.textContent = opt.textContent;
    });
    return;
  }
  patchChildren(oldEl, newEl);
  if (after.indexOf(picked) !== -1) oldEl.value = picked;
}

function patchNode(oldNode, newNode) {
  if (oldNode.nodeType !== newNode.nodeType) return false;
  if (oldNode.nodeType === 3) {
    if (oldNode.nodeValue !== newNode.nodeValue) oldNode.nodeValue = newNode.nodeValue;
    return true;
  }
  if (oldNode.nodeType !== 1 || oldNode.tagName !== newNode.tagName) return false;
  syncAttrs(oldNode, newNode);
  const tag = oldNode.tagName;
  if (tag === 'SELECT') {
    syncSelect(oldNode, newNode);
    return true;
  }
  // 输入控件模板只给 placeholder，不写默认内容：保留用户已输入的值
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
  patchChildren(oldNode, newNode);
  return true;
}

function patchChildren(oldParent, newParent) {
  const buckets = new Map();
  for (const child of [...oldParent.childNodes]) {
    const key = keyOf(child);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(child);
  }
  const keep = new Set();
  const ordered = [];
  for (const next of [...newParent.childNodes]) {
    const bucket = buckets.get(keyOf(next));
    let reused = null;
    while (bucket && bucket.length) {
      const candidate = bucket.shift();
      if (!keep.has(candidate) && patchNode(candidate, next)) {
        reused = candidate;
        break;
      }
    }
    const node = reused || next;
    keep.add(node);
    ordered.push(node);
  }
  let cursor = oldParent.firstChild;
  for (const node of ordered) {
    if (node === cursor) {
      cursor = cursor.nextSibling;
      continue;
    }
    oldParent.insertBefore(node, cursor);
  }
  for (const child of [...oldParent.childNodes]) {
    if (!keep.has(child)) child.remove();
  }
}

function parseHtml(html) {
  const doc = new DOMParser().parseFromString('<body><div id="mo-root">' + html + '</div></body>', 'text/html');
  const root = doc.getElementById('mo-root');
  const frag = document.createDocumentFragment();
  if (root) {
    for (const child of [...root.childNodes]) frag.appendChild(document.adoptNode(child));
  }
  return frag;
}

function focusPath() {
  const active = document.activeElement;
  if (!active || active === content || !content.contains(active)) return null;
  const path = [];
  for (let node = active; node && node !== content; node = node.parentElement) path.unshift(keyOf(node));
  return {
    path,
    start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
  };
}

function restoreFocus(saved) {
  if (!saved) return;
  const active = document.activeElement;
  if (active && active !== document.body && active !== content) return;
  let node = content;
  for (const key of saved.path) {
    node = [...node.children].find((child) => keyOf(child) === key);
    if (!node) return;
  }
  if (typeof node.focus !== 'function') return;
  node.focus();
  if (saved.start !== null && typeof node.setSelectionRange === 'function') {
    try {
      node.setSelectionRange(saved.start, saved.end);
    } catch {
      /* 非文本输入忽略 */
    }
  }
}

// 同一视图刷新走局部更新；切换视图结构本就不同，整体替换（与改造前一致）
export function mountView(view, html) {
  const frag = parseHtml(html);
  if (content.dataset.view === view && content.firstChild) {
    const saved = focusPath();
    patchChildren(content, frag);
    restoreFocus(saved);
  } else {
    content.replaceChildren(frag);
  }
  content.dataset.view = view;
}
