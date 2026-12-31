/* 职责：轻提示、进度条、状态栏、时钟、顶栏胶囊等界面通用件。 */
import { $ } from './dom.js';
import { pad } from './format.js';

export function toast(msg, kind) {
  const wrap = $('#toastWrap');
  const el = document.createElement('div');
  el.className = `toast ${kind || 'info'}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, 2600);
}

export function setProgress(on) {
  const bar = $('#progressBar');
  const setWidth = (cls) => {
    bar.classList.remove('w0', 'w35', 'w72', 'w100');
    bar.classList.add(cls);
  };
  if (on) {
    bar.classList.add('on');
    setWidth('w35');
    setTimeout(() => {
      if (bar.classList.contains('on')) setWidth('w72');
    }, 180);
  } else {
    setWidth('w100');
    setTimeout(() => {
      bar.classList.remove('on');
      setWidth('w0');
    }, 220);
  }
}

export function setStatus(text) {
  $('#statusText').textContent = text;
}

export function tickClock() {
  const d = new Date();
  $('#statusClock').textContent =
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 顶栏胶囊：只切 class 与文本，i.dot 节点复用，避免整块重写
export function setPill(el, tone, label) {
  if (!el) return;
  el.className = tone ? 'pill ' + tone : 'pill';
  let dot = el.querySelector('i.dot');
  if (!dot) {
    dot = document.createElement('i');
    dot.className = 'dot';
    el.insertBefore(dot, el.firstChild);
  }
  const text = [...el.childNodes].find((n) => n.nodeType === 3);
  if (text) {
    if (text.nodeValue !== label) text.nodeValue = label;
  } else {
    el.appendChild(document.createTextNode(label));
  }
}
