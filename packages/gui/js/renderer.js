/* 职责：视图调度；把当前视图的模板结果通过 mountView 局部落地到 #content。 */
import { nav, mountView } from './dom.js';
import { state } from './state.js';
import { renderWorkbench } from './views/workbench.js';
import { renderOverview } from './views/overview.js';
import { renderReview } from './views/review.js';
import { renderDispatch } from './views/dispatch.js';
import { renderWorktree } from './views/worktree.js';
import { renderSettings } from './views/settings.js';
import { renderTrend } from './views/trend.js';

export function render() {
  if (!state.data) return;
  const views = {
    workbench: renderWorkbench,
    overview: renderOverview,
    review: renderReview,
    dispatch: renderDispatch,
    worktree: renderWorktree,
    settings: renderSettings,
    trend: renderTrend,
  };
  const view = views[state.view] || renderOverview;
  mountView(state.view, view());
  [...nav.querySelectorAll('.nav-item')].forEach((b) => {
    const active = b.dataset.view === state.view;
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
}
