/* 职责：全局视图状态，只有数据，不含 DOM 与渲染逻辑。 */

export const state = {
  view: 'workbench',
  data: null,
  timeline: [],
  reviewFilter: { status: 'open', severity: 'all' },
  loading: false,
  // 工作台（ADE）：变更列表 + 当前打开的变更详情 + 该变更下的审查意见
  changes: [],
  activeChangeId: null,
  activeChange: null,
  activeFindings: [],
  // 协同区多仓库：/api/repos 快照 + 列表的仓库过滤 + 单仓库门禁查询结果
  // repoFilter: 'all' 不限仓库 / 'coop' 只看协同区级（无仓库归属）/ 具体仓库名
  repos: null,
  repoFilter: 'all',
  gateRepo: null,
  // 审查引擎（设置页）：服务端状态快照 + 表单草稿 + 最近一次保存的草稿（用于判断未保存改动）
  engines: null,
  engineForm: null,
  engineFormSaved: null,
  engineConfig: null,
  engineSaving: false,
  engineError: '',
  // 审查趋势（GET /api/history/trend）：统计区间天数 + 接口快照
  trend: null,
  trendDays: 14,
};
