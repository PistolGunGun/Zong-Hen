'use strict';

/*
 * 首帧主题引导：必须在 <head> 里同步执行（CSP 禁止内联脚本，所以单独成文件）。
 * 取值优先级：用户上次在应用内选的主题（localStorage）> 主进程落盘的主题（preload 转交）
 * 都没有时保持默认，由 CSS 的 prefers-color-scheme 决定。
 */
(() => {
  let theme = '';
  try {
    const stored = localStorage.getItem('mo_theme');
    if (stored === 'dark' || stored === 'light') theme = stored;
  } catch {
    /* localStorage 不可用（受限于环境）时忽略，继续看主进程传来的值 */
  }
  if (!theme && window.assistantDesktop && typeof window.assistantDesktop.storedTheme === 'string') {
    theme = window.assistantDesktop.storedTheme;
  }
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.dataset.theme = theme;
  }
})();
