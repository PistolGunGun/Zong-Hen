// ESLint 扁平配置（P0：工程化约束）
// 定位：只做语法与常见缺陷检查，不承担格式化职责（排版统一交给 Prettier）
// 用法：npm run lint / npm run lint:fix

const browserGlobals = {
  window: 'readonly',
  document: 'readonly',
  navigator: 'readonly',
  location: 'readonly',
  history: 'readonly',
  localStorage: 'readonly',
  sessionStorage: 'readonly',
  fetch: 'readonly',
  EventSource: 'readonly',
  WebSocket: 'readonly',
  AbortController: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  Blob: 'readonly',
  FormData: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  CustomEvent: 'readonly',
  DOMException: 'readonly',
  requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly',
  getComputedStyle: 'readonly',
  matchMedia: 'readonly',
  performance: 'readonly',
  queueMicrotask: 'readonly',
  structuredClone: 'readonly',
  alert: 'readonly',
  confirm: 'readonly',
  prompt: 'readonly',
};

const nodeGlobals = {
  process: 'readonly',
  Buffer: 'readonly',
  global: 'readonly',
  __dirname: 'readonly',
  __filename: 'readonly',
  module: 'writable',
  require: 'readonly',
  exports: 'writable',
  console: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  setImmediate: 'readonly',
  clearImmediate: 'readonly',
};

export default [
  {
    // 生成物与运行期数据不参与检查
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      // 历史打包产物目录形如 dist-0.6.4-build，不属于源码，避免旧副本污染 lint 结果
      '**/dist-*/**',
      '**/out/**',
      '**/release/**',
      '**/coverage/**',
      '**/*.min.js',
      '.zonghen/**',
      '.trae/**',
      'docs/**',
      '**/*.log',
    ],
  },
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...browserGlobals, ...nodeGlobals },
    },
    linterOptions: {
      reportUnusedDisableDirectives: false,
    },
    rules: {
      // 明确错误：直接导致运行期故障
      'no-undef': 'error',
      'no-redeclare': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      'no-fallthrough': 'error',
      'no-unsafe-negation': 'error',
      'no-unsafe-optional-chaining': 'error',
      'no-self-assign': 'error',
      'no-self-compare': 'error',
      'no-cond-assign': ['error', 'except-parens'],
      'no-debugger': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error',

      // 告警：可读性与维护性
      'no-unused-vars': ['warn', { args: 'none', varsIgnorePattern: '^_' }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-constant-condition': ['warn', { checkLoops: false }],
      eqeqeq: ['warn', 'smart'],
      'no-var': 'warn',
      'prefer-const': ['warn', { destructuring: 'all' }],
      'no-alert': 'warn',
      // 本项目的 GUI 与 daemon 都以控制台输出作为运行状态来源
      'no-console': 'off',
    },
  },
  {
    // 静态前端：浏览器环境原生 ESM 模块（零第三方依赖，由 index.html 以 type="module" 加载）
    files: ['packages/gui/**/*.js'],
    languageOptions: {
      sourceType: 'module',
      globals: { ...browserGlobals, DOMParser: 'readonly' },
    },
    rules: {
      'no-restricted-globals': [
        'warn',
        { name: 'process', message: 'GUI 运行在浏览器，禁止直接访问 process' },
        { name: 'require', message: 'GUI 运行在浏览器，禁止直接使用 require' },
      ],
    },
  },
];
