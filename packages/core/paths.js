/* 职责：跨进程共享的本机路径规则（daemon 写入、MCP/CLI 读取），避免各包各写一份。 */
import os from 'node:os';
import path from 'node:path';

/**
 * daemon 端点文件：{APPDATA|~/AppData/Roaming}/zonghen/daemon.json。
 * daemon 启动时写入 { baseUrl, token }，其它进程每次请求前读取（不缓存），
 * 保证 daemon 重启换 token 后能自动跟上。
 */
export function endpointFilePath() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'zonghen', 'daemon.json');
}
