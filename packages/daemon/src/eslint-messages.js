/* 职责：eslint 原生英文消息的中文模板表，供静态检查与数据出口共用。 */

/**
 * eslint 原生消息是英文模板，逐条译成中文再进池；引号里的标识符、正则、路径属于强制英文，原样保留。
 * 未收录的模板保留原文，宁可露英文也不猜译丢信息。
 */
const ESLINT_MESSAGE_RULES = [
  [
    /^'(.+)' is assigned a value but never used\.?(?:\s*Allowed unused vars must match (.+?))?\.?$/i,
    (m) => `'${m[1]}' 已赋值但从未使用${m[2] ? `（允许的未使用变量需匹配 ${m[2]}）` : ''}`,
  ],
  [
    /^'(.+)' is defined but never used\.?(?:\s*Allowed unused vars must match (.+?))?\.?$/i,
    (m) => `'${m[1]}' 已定义但从未使用${m[2] ? `（允许的未使用变量需匹配 ${m[2]}）` : ''}`,
  ],
  [/^'(.+)' is not defined\.?$/i, (m) => `'${m[1]}' 未定义`],
  [/^'(.+)' is already declared in the upper scope/i, (m) => `'${m[1]}' 已在上层作用域声明`],
  [/^'(.+)' is never reassigned\.?\s*Use '(.+)' instead\.?$/i, (m) => `'${m[1]}' 从未重新赋值，应改用 ${m[2]}`],
  [/^'(.+)' is a restricted (?:global variable|name)/i, (m) => `'${m[1]}' 是被禁用的名称`],
  [/^Unexpected console statement/i, () => '代码里留有 console 语句'],
  [/^Unexpected debugger statement/i, () => '代码里留有 debugger 断点'],
  [/^Missing semicolon/i, () => '缺少分号'],
  [/^(?:Extra|Unnecessary) semicolon/i, () => '多余的分号'],
  [/^Strings must use singlequote/i, () => '字符串应使用单引号'],
  [/^Strings must use doublequote/i, () => '字符串应使用双引号'],
  [/^Expected '(.+)' and instead saw '(.+)'\.?$/i, (m) => `应写作 ${m[1]}，实际为 ${m[2]}`],
  [/^Expected (?:a space|whitespace) /i, () => '此处缺少空格'],
  [/^Expected indentation of (\d+) spaces? but found (\d+)/i, (m) => `缩进应为 ${m[1]} 个空格，实际为 ${m[2]} 个`],
  [/^Trailing spaces not allowed/i, () => '行尾有多余空格'],
  [/^Trailing whitespace/i, () => '行尾有多余空白'],
  [/^Newline required at end of file but not found/i, () => '文件末尾缺少换行'],
  [/^(?:Multiple blank lines|More than \d+ blank line) not allowed/i, () => '出现多余空行'],
  [/^Unexpected var, use let or const instead/i, () => '应使用 let 或 const，不要用 var'],
  [/^Prefer const over let/i, () => '该变量不会被重新赋值，应改用 const'],
  [/^Unexpected any\.?\s*Specify a different type/i, () => '避免使用 any，请写出具体类型'],
  [/^Unnecessary escape character/i, () => '多余的转义字符'],
  [/^Empty block statement/i, () => '空的代码块'],
  [/^Unreachable code/i, () => '存在不可达代码'],
  [/^Definition for rule '(.+)' was not found/i, (m) => `找不到规则 ${m[1]} 的定义`],
  [/^Parsing error: (.+)$/i, (m) => `解析失败：${m[1]}`],
  [/^This line has a length of (\d+)\.?\s*Maximum allowed is (\d+)/i, (m) => `本行长度 ${m[1]}，上限 ${m[2]}`],
  [/^File ignored/i, () => '该文件被忽略规则跳过，未参与检查'],
];

export function translateEslintMessage(message) {
  const text = String(message || '');
  for (const [re, build] of ESLINT_MESSAGE_RULES) {
    const m = re.exec(text);
    if (m) return build(m).replace(/\s+/g, ' ').trim();
  }
  return text;
}
