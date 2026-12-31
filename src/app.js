// 审查链路验证用最小模块（已修复阻塞项）
function safeParse(text) {
  return JSON.parse(text);
}

function run(raw) {
  const token = process.env.API_TOKEN || "";
  if (!token) {
    throw new Error("API_TOKEN 未配置");
  }
  return safeParse(raw);
}

module.exports = { run };
