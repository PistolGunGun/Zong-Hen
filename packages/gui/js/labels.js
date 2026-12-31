/* 职责：审查意见枚举值的中文标签，界面只出中文，内部协议值继续用英文枚举。 */

const SEVERITY = { blocker: '阻塞', major: '重要', minor: '次要', nit: '提示', info: '提示' };
const CATEGORY = {
  logic: '逻辑',
  arch: '架构',
  security: '安全',
  style: '风格',
  test: '测试',
  perf: '性能',
  type: '类型',
};
const SOURCE = { llm: '大模型', assistant: '外部助手', heuristic: '启发式', eslint: 'ESLint', tsc: '类型检查' };
const STATUS = {
  open: '待处理',
  acked: '已确认',
  fixed: '已修复',
  dismissed: '已忽略',
  false_positive: '误报',
};

/** 内置启发式与深度审查常见规则短标识的中文名，eslint / tsc 的规则 ID 可检索，不走这张表 */
const RULE = {
  'no-debugger': '断点残留',
  'no-console': '调试输出',
  'hardcoded-secret': '硬编码密钥',
  'dangerous-eval': '动态求值',
  'empty-catch': '空捕获',
  'loose-equality': '宽松相等',
  'ts-any': '显式 any',
  'todo-marker': '待办标记',
  'async-without-await': '异步混用',
  'unbounded-loop-await': '串行等待',
  'tracking-state': '状态跟踪',
  'overbroad-filter': '过滤过宽',
  'over-restrictive-ignore-filter': '忽略过严',
  'input-validation': '输入校验',
  'flex-min-height': '伸缩高度',
  'over-assertion': '断言过度',
  'weak-test-assertion': '断言过弱',
  'weakened-assertion': '断言弱化',
  'test-credential-false-positive': '测试凭证误报',
  'viewport-min-height': '视口高度',
  'llm-review': '深度审查',
};

export const sevLabel = (v) => SEVERITY[v] || SEVERITY.minor;
export const categoryLabel = (v) => CATEGORY[v] || '';
export const sourceLabel = (v) => SOURCE[v] || '';
export const statusLabel = (v) => STATUS[v] || '';

/** 严重度枚举本身仍是英文值，样式类名要继续用原值 */
export const sevClass = (v) => (SEVERITY[v] ? v : 'minor');

/** 规则名：静态检查保留原始 ID 便于配规则，自定义短标识转中文，其余保留原文不猜译 */
export function ruleName(rule) {
  const key = String(rule || '');
  return RULE[key] || key;
}

export function ruleLabel(it) {
  const source = String(it?.source || '');
  const rule = String(it?.rule || '');
  if (source === 'eslint' || source === 'tsc') return rule || source;
  return ruleName(rule) || categoryLabel(it?.category) || '代码规则';
}

/** 列表副标题：规则名 · 来源，来源缺失就不占位 */
export function findingMeta(it) {
  const src = sourceLabel(it?.source);
  return src ? `${ruleLabel(it)} · ${src}` : ruleLabel(it);
}
