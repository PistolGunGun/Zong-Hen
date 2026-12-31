---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f73d477e15f5835617f60db88de6d9b4_2b13083b013511f2b7a2525400f8a581
    ReservedCode1: RjUM06WFfDLhV0v3ZjSxX0cT6Bmi26I0b+Ks0BUL066Lo3KPkY4mii5KM0/rn+Lvb0TtOxJ2fkcXS/QEQXH8jKVq68NXGwpRue0CW80JZ4As6ktVoXfyX3fTkre5eId4Ntm5rSnGwzSVvJWHUXYksZLj6o7YDkkrwjY6JWcenF7MnCsrYm5zTh+ICA0=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f73d477e15f5835617f60db88de6d9b4_2b13083b013511f2b7a2525400f8a581
    ReservedCode2: RjUM06WFfDLhV0v3ZjSxX0cT6Bmi26I0b+Ks0BUL066Lo3KPkY4mii5KM0/rn+Lvb0TtOxJ2fkcXS/QEQXH8jKVq68NXGwpRue0CW80JZ4As6ktVoXfyX3fTkre5eId4Ntm5rSnGwzSVvJWHUXYksZLj6o7YDkkrwjY6JWcenF7MnCsrYm5zTh+ICA0=
---

# 纵横（ZongHen）

**两个 AI 编译助手协同工作，互补互助。**

- **Trae** 负责写：在 IDE 里实现、重构、跑构建，保存即推送变更。
- **Assistant（外部助手）** 负责查：并行读变更、跑规则与逻辑校验，产出可执行意见，并把结论回灌成 Trae 的项目规则。
- 两者共用同一份变更流、任务文件与隔离工作区接力：不互替执行，但每一步都互相补位。

不是「Assistant 被 Trae 调用」的单向审查，而是两个助手同时在线，各干最擅长的一段。

Trae 每保存一次，本地审查服务立刻对这次改动做三层检查（内置规则 / 项目 linter / 逻辑深审），
问题实时进入 Trae 的 Problems 面板，同时自动回灌到 `.trae/rules/assistant-review.md`——
Trae 的 agent 下一轮生成时就会读到这些待修问题，形成「写 → 查 → 修」的闭环。

> 设计参考同类 ADE 产品的思路（worktree 隔离、并行 agent、diff 评审），但目标不是复刻一个通用 IDE，
> 而是把「双 agent 互检」这一件事做到能用。

> 本机实装进度、实测记录与回滚方式见 [docs/接入实装清单.md](docs/接入实装清单.md)。

## 为什么不是「让 Assistant 被 Trae 调用」

实测结论（本机 2026-12-26 验证）：

| 探测项 | 结果 |
|---|---|
| `*-codex-bridge.exe --help`（外部 CLI 桥接器） | 输出 `fail-closed: external_cli_not_found`，它是**单向**的外部 CLI 适配器，不能反向驱动 Assistant |
| 外部助手官方 CLI | 不存在，PATH 中没有对应命令，也无 `.cmd/.bat` 入口 |
| Trae CN CLI (`trae-cn --help`) | 标准 VS Code CLI，仅 IDE 级操作（`--diff/--goto/--install-extension`），无 headless agent 通道 |

因此本项目的接入策略是 **协议中转**，不是进程互调：

```
Trae(agent)  ──保存/变更──▶  Trae 扩展  ──HTTP──▶  审查服务(daemon)
                                   ▲                    │
                                   │ SSE 实时回推        ├─ 内置规则（零依赖）
                                   └────────────────────┤─ 项目 linter / tsc
                                                        └─ LLM 逻辑深审（可插拔）
                                   .trae/rules/*.md ◀── 自动回灌（Trae 自动加载）
Assistant ◀── MCP / HTTP ──▶ daemon（查询、深审、派任务给 Trae）
```

## 目录

```
packages/
  core/protocol.js          三方共享的协议常量与指纹/去重逻辑
  daemon/                   本地审查服务（零依赖 Node，HTTP + SSE）
    src/config.js           配置加载（env > .zonghen/config.json > 默认）
    src/store.js            JSONL 持久化 + 指纹去重
    src/checkers.js         内置规则 / linter / LLM 三层检查
    src/reviewer.js         审查编排与门禁
    src/rules.js            规则文件幂等回灌
    src/server.js           HTTP 路由与 SSE 广播
    src/worktree.js         v0.2 任务 worktree 隔离（创建/回收/越界保护）
    src/hooks.js            v0.2 pre-commit 门禁钩子安装与卸载
    src/limiter.js          v0.2 并发数 / 每小时请求数 / 每小时 token 三重预算
    src/providers.js        v0.3 agent provider 抽象（trae/claude-code/codex/manual）
    src/history.js          v0.3 审查时间线重放与趋势报告
    src/context.js          v0.3 变更级上下文补全（周边代码/导入/符号）
    bin/daemon.js           CLI 入口
  mcp-server/bin/server.js  stdio MCP（供 Trae / Assistant 调用）
  trae-extension/           Trae(VS Code) 扩展：保存即审查、Problems 面板、状态栏
  gui/                      v0.4 协同台前端（零依赖静态页面，daemon 直接托管）
    index.html              无边框窗口骨架：标题栏 / 侧栏 / 内容区 / 状态栏
    app.css                 明暗双主题、卡片、KPI、趋势柱、时间线
    app.js                  页面逻辑 + SSE 实时刷新 + 动作下发
启动协同台.vbs              v0.4 桌面启动器：隐藏拉起 daemon 并以应用模式开窗
scripts/
  smoke.js                  端到端冒烟测试（无需 Trae、无需 Key）
  verify-v02.js             v0.2 四项能力验证（临时仓库 + mock LLM）
  verify-v03.js             v0.3 三项能力验证（临时仓库 + mock LLM）
  verify-v04.js             v0.4 协同台验证：静态托管 / 聚合接口 / 派单 / 鉴权（33 项断言）
```

## 快速开始

```powershell
cd C:\Users\Administrator\Desktop\ZongHen

# 1. 冒烟验证（不依赖 Trae 与模型 Key）
node scripts/smoke.js

# 1b. 阶段验证（临时仓库 + 本地 mock LLM，不消耗真实额度）
node scripts/verify-v02.js   # worktree 隔离 / 回合闭环 / pre-commit 门禁 / 预算限流
node scripts/verify-v03.js   # provider 抽象 / 趋势报告 / 上下文补全

# 2. 在你的项目里启动审查服务
node packages/daemon/bin/daemon.js --workspace "D:\你的项目"

# 3. 接入深度逻辑审查（可选，OpenAI 兼容端点）
$env:ZONGHEN_BASE_URL="https://api.deepseek.com/v1"
$env:ZONGHEN_API_KEY="<你的 Key>"
$env:ZONGHEN_MODEL="deepseek-chat"
node packages/daemon/bin/daemon.js --workspace "D:\你的项目"
```

服务起来后：`http://127.0.0.1:43117/health` 可自检，浏览器打开 `http://127.0.0.1:43117/` 即是协同台。

### 桌面使用（v0.4）

双击 `启动协同台.vbs`：隐藏拉起 daemon（已在运行则复用），随后用系统浏览器的应用模式打开独立窗口。
想让它审查你自己的项目，把项目路径作为参数传入，或给快捷方式加参数：

```powershell
wscript.exe "C:\Users\Administrator\Desktop\ZongHen\启动协同台.vbs" "D:\你的项目"
```

## Trae 扩展安装

```powershell
# 开发期最轻量的方式：软链/复制到 Trae 扩展目录后重启
$dest = "$env:USERPROFILE\.trae-cn\extensions\zonghen-trae-0.1.0"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item "C:\Users\Administrator\Desktop\ZongHen\packages\trae-extension\*" $dest -Recurse -Force
```

重启 Trae 后，右下角出现「外部助手」状态栏；命令面板可用：
`纵横: 立即审查当前文件` / `查看未处理问题` / `同步审查规则到 .trae/rules`。

## MCP 接入（可选）

`packages/mcp-server/bin/server.js` 是一个零依赖 stdio MCP server，暴露 9 个工具：
`review_code` / `list_findings` / `mark_finding` / `commit_gate` / `get_review_rules` /
`dispatch_to_trae` / `get_review_trend` / `list_agent_providers` / `get_change_context`。

注册到 Trae（设置 → MCP → 添加 stdio 服务）时填：

```json
{
  "mcpServers": {
    "zonghen": {
      "command": "node",
      "args": ["C:\\Users\\Administrator\\Desktop\\\\ZongHen\\packages\\mcp-server\\bin\\server.js"],
      "env": { "ZONGHEN_DAEMON": "http://127.0.0.1:43117" }
    }
  }
}
```

## HTTP 接口

除 `/health` 外，所有 `/api` 接口在配置 token（`security.requireAuth` 默认 true）后都必须携带 `x-zonghen-token`；来源校验默认只接受本机 Host / Origin。

**审查**
| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/health` | 自检与健康状态（Daemon、队列、活跃/过期任务、引擎、最近验证） |
| POST | `/api/changes` | 同步审查一次变更 |
| POST | `/api/changes/async` | 异步投递，结果走 SSE |
| GET | `/api/changes` | 变更台账列表 |
| GET | `/api/findings` | 查询意见 |
| POST | `/api/findings` | 外部通道（assistant 等）注入意见，不参与自动闭环 |
| POST | `/api/findings/:id/status` | 流转状态并留痕 |
| GET | `/api/gate` | 提交门禁 |
| GET | `/api/rules` | 取规则文本 |
| GET | `/api/events` | SSE 实时推送 |
| GET | `/api/engines` | 四路审查引擎状态（规则 / 静态 / LLM / 外部通道） |
| POST | `/api/context` | 变更级上下文补全 |

**任务与验证**
| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/dispatch` | 派任务 |
| GET | `/api/dispatch` | 派单列表 |
| POST | `/api/dispatch/claim` | 原子领取（独占锁文件，拒绝重复领取） |
| POST | `/api/dispatch/heartbeat` | 租约续期 |
| POST | `/api/dispatch/complete` | 回执（校验领取者与租约令牌，可绑定 verificationId） |
| POST | `/api/dispatch/worktree` | 为任务创建并绑定 worktree |
| GET | `/api/dispatch/recovery` | 崩溃恢复：过期租约、未完成任务盘点 |
| GET | `/api/tasks` · `/api/tasks/:id` | 任务列表与详情（状态机视图） |
| POST | `/api/tasks/transition` | 显式状态流转（白名单校验） |
| POST | `/api/verify` | 触发验证（语法 / 静态 / 单测 / 构建） |
| GET | `/api/verifications` | 验证记录 |
| GET | `/api/worktrees` · POST | 列出 / 创建任务 worktree |
| DELETE | `/api/worktrees/:taskId` | 回收 worktree |
| GET | `/api/providers` | agent provider 清单 |
| GET | `/api/repos` · POST `/api/repos/scan` | 协同区仓库清单与扫描 |

**运维**
| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/dashboard` | 协同台首屏聚合 |
| GET | `/api/timeline` | 协同时间线 |
| GET | `/api/costs` | 成本账本（按 Agent / Provider / Model 汇总） |
| GET | `/api/budget` | 限流与预算快照 |
| GET | `/api/stats` | 意见与变更统计 |
| GET/POST | `/api/hooks` · `/api/hooks/install` · `/api/hooks/uninstall` | 查看 / 安装 / 卸载 pre-commit 门禁钩子 |
| GET/POST | `/api/config` | 读取 / 保存配置（保留文件内其它字段） |
| GET | `/api/history/trend` | 趋势数据 |
| GET/POST | `/api/history/report` | 趋势报告 |

## 配置
`<workspace>/.zonghen/config.json`（环境变量优先级更高）：
```json
{
  "providers": { "default": "trae" },
  "security": { "requireAuth": true },
  "context": { "enabled": true, "radius": 8, "maxChars": 6000 },
  "budget": {
    "maxConcurrentTasks": 4,
    "taskWaitTimeoutMs": 30000,
    "maxConcurrentLlm": 2,
    "maxLlmRequestsPerHour": 30,
    "maxLlmTokensPerHour": 300000,
    "maxQueueLength": 50,
    "requestTimeoutMs": 60000
  },
  "review": { "debounceMs": 2000, "maxRepairRounds": 3 },
  "gate": { "blockOnSeverity": ["blocker", "major"] },
  "loop": { "autoResolve": true },
  "dispatch": { "leaseMs": 900000, "requireVerification": false }
}
```
- `review.debounceMs`：同文件保存防抖时间窗，0 表示关闭时间窗、退化为「立即审查 + 中间版本合并」。
- `review.maxRepairRounds`：单个意见允许的自动修复轮次上限，超过后拒绝自动修复并转人工；`force` 可显式越过。
- `budget.maxConcurrentTasks`：**任务级**最大并发审查数（与 LLM 并发 `maxConcurrentLlm` 分开计），超限的任务进入等待队列，队列满或等待超时（`budget.taskWaitTimeoutMs`）则显式降级并在结果与台账里写明 `degradedReason`，绝不静默放行。
- `budget.maxQueueLength`：等待队列长度上限，同时用于文件级队列与任务级闸门。
- 旧配置文件可直接使用，新增字段有默认值，不会删除或覆盖用户已有配置。

## 已实现能力与验证状态

| 能力 | 状态 | 验证 |
|---|---|---|
| Findings 自动关闭防误判（引擎完成 + 版本哈希变化 + 原问题行在本轮检查范围，blocker/major 只转待验证，外部通道意见不参与） | 已实现、已测试 | `p0-consistency`、`engines-findings`、`p2-e2e-collab` |
| 审查版本一致性（contentHash / stale 判定，旧结果不覆盖新结果） | 已实现、已测试 | `review-stability`、`p0-consistency` |
| 默认 API 鉴权、本机 Origin 校验、非法来源拒绝 | 已实现、已测试 | `p1-http-security` |
| 任务原子领取与租约续期 | 已实现、已测试 | `p0-dispatch`、`p0-lease`、`providers-claim` |
| 回执所有权与令牌校验、验证记录绑定 | 已实现、已测试 | `p0-dispatch`、`p1-verifications` |
| 统一任务状态机（12 状态 + 白名单流转 + 事件重放） | 已实现、已测试 | `p1-tasks` |
| 同文件保存防抖与最新版本优先 | 已实现、已测试 | `p1-review-queue`、`p1-review-debounce` |
| 审查 Agent 的 13 项结构化上下文（项目/仓库/分支/基准与当前 Commit/修改文件/Diff/变更处代码/所在符号/调用方/相关测试/编码规则/历史未关闭意见/上一次审查结论，可取性三态标注 + 预算裁剪 + 仓库文本一律视为不可信数据） | 已实现、已测试 | `p2-context-structured` |
| 任务级最大并发闸门（独立于 LLM 并发，超限排队/超时显式降级并留痕） | 已实现、已测试 | `p2-concurrency-gate`、`p1-review-queue` |
| Finding 标准结构（17 项字段，含行区间/证据/复现/影响/建议/来源引擎/首次与最近出现时间，旧数据回放自动补齐且不改写历史池） | 已实现、已测试 | `p2-finding-standard` |
| 修复轮次上限 | 已实现、已测试 | `p1-repair-rounds` |
| R01 引擎状态显式化（complete/partial/skipped/failed/timeout + error.code，禁止用 notes 文本判断，整轮完整性单独判定） | 已实现、已测试 | `r01-engine-status` |
| R02 过期审查隔离（有效性判断前移 + `repo::file` 临界区串行化，过期回合不写、不改、不关、不重开 Finding） | 已实现、已测试 | `r02-stale-review` |
| R03 任务所有权双凭证（agent + claimToken 强制，四类错误码区分，旧 Token 拒绝，force 仅人工路径） | 已实现、已测试 | `r03-ownership`、`p0-dispatch`、`providers-claim` |
| R04 审查序号持久化（四类历史来源取最大值，重启后单调递增，不被误判过期） | 已实现、已测试 | `r04-seq-persistence` |
| R05 验证闭环（严格 passed + taskId 与 Commit 一致，skipped 不算通过，强制验证不被全局宽松配置覆盖） | 已实现、已测试 | `r05-verification-gate` |
| R06 Hash 缺失保守处理（双侧 Hash 必须存在且不同才继续关闭判断） | 已实现、已测试 | `r06-hash-guard` |
| R07 Provider 与 Worktree 执行上下文（完整任务提示 + cwd 强制 + 缺失/冲突拒绝启动） | 已实现、已测试 | `r07-worktree-context` |
| R08 任务所有权原子化（统一 `mutateTaskOwnership` 入口 + 租约不变量 + 单实例强制 + force 审计留痕） | 已实现、已测试 | `r08-ownership-atomic`、`r08-daemon-single-instance`、`r08-admin-audit` |
| R09 Shell 注入防护（`spawn(executable, args, {shell:false})`，`.cmd/.bat` 走 node 参数桥接或官方 .exe，无法验证则明确拒绝） | 已实现、已测试（本机 Windows 实跑） | `r09-shell-injection`、`r09-command-surface-injection` |
| R10 验证记录严格绑定 taskId（严格相等，null/undefined/空串/类型不符一律拒绝） | 已实现、已测试 | `r10-taskid-binding` |
| R11 文件状态三态（valid / stale / unverifiable，只有 valid 可自动关闭） | 已实现、已测试 | `r11-file-state` |
| R12 文件级锁安全清理（不破坏串行语义，空闲锁回收） | 已实现、已测试 | `r12-file-lock` |
| Worktree 与任务绑定 | 已实现、已测试 | `p1-worktree`、`worktree` |
| 崩溃恢复（过期租约、未完成任务） | 已实现、已测试 | `p1-recovery` |
| 统一事件与健康状态 | 已实现、已测试 | `health`、`p1-recovery` |
| 成本统计（含未统计/估算口径） | 已实现、已测试 | `p1-costs` |
| Electron 安全（contextIsolation / nodeIntegration=false / sandbox / 导航限制） | 已实现 | 代码审查，未做自动化攻击用例 |
| 端到端协作（编码 → 独立审查 → 修复 → 复审 → 关闭） | 已实现、已测试（本地可控适配器） | `p2-e2e-collab` |

## 当前边界
- 内置规则只覆盖高危模式，真正逻辑靠 LLM；未配置 Key 时 LLM 层自动跳过（会在结果里标为 skipped，不算通过）。
- provider 只做命令探测，外部 agent 是否被拉起由人决定。
- 趋势统计来自 findings.jsonl 时间线重放，跨天口径依赖本机时区。
- v0.4 协同台是本机静态页 + 本地接口，页面在配置 token 后仍可打开，数据接口一律要 token；验证覆盖到接口与资源可达性，视觉外观以浏览器实测为准。
- 端到端协作测试使用本地可控适配器验证协议与时序，真实外部 Agent（Trae / Claude Code 等）的人机链路仍需人工实测。
- 同一文件被多个任务同时修改时只做提示，不自动合并；合并主分支始终需要人工或显式授权。
- R07 的 Worktree 隔离对 claude-code / codex 已强制 cwd；**Trae 以打开任务文件方式启动，无法强制子进程 cwd**，其实际修改目录需人工实测确认，代码中已在 `providerExecutionContext` 如实标注，不宣称强制隔离。
- R07 真实外部 Provider 端到端联调尚未执行（当前仅用假 codex 验证 cwd 与 argv），不能声称真实环境已验证。
- 无 `contentHash` 的历史 Finding 因 R06 保守策略将保持 OPEN 不会被自动关闭，需人工确认；未绑定 Worktree 的历史任务无法唤醒。
- R08 的所有权互斥与单实例约束依赖**单 Daemon 进程**：第二个实例会被 `daemon-lock.js` 拒绝启动；若将来改为多进程共享同一状态目录，需另做跨进程互斥，当前实现不宣称该能力。
- R09 对无法验证入口的 `.cmd/.bat` 采取**明确拒绝**（`unsafe_launcher`）而不是降级运行；若某 Provider 只提供这种 shim，需先安装其官方 `.exe` 入口才能唤醒。
- R10 下，历史缺少 `taskId` 的验证记录不能再作为强制验证任务的通过证据，需重新执行验证。
- R08 临界区的「同进程残留自愈 / 嵌套重入放行」依赖**单线程 + 同步临界区**这一前提（daemon 当前即如此）；若将来在这些临界区内引入 `worker_threads` 或异步等待，需要换成真正的线程级互斥，不能沿用当前判定。
- 单机单 Daemon 部署，未做多机 / 多进程协调。
