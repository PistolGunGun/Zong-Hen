---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f73d477e15f5835617f60db88de6d9b4_2be751a8013511f2b7a2525400f8a581
    ReservedCode1: ZISByv17SDfvyiE9PPqQBYTyQYcd8IZf2wJGxuQbnqezUHuH+YzdqSX+mouhwITmtZjsMhn3knz/h0STRiMdpmO3ePx52iibhcPDKaVn0p83r1xjg+5nLfJx/MqmW2tS3H+ggKnJCbNpBhPG8/Ac259EjmmpDxTtECWIJ11LyFNbIr1TzZFDxP3iMyM=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f73d477e15f5835617f60db88de6d9b4_2be751a8013511f2b7a2525400f8a581
    ReservedCode2: ZISByv17SDfvyiE9PPqQBYTyQYcd8IZf2wJGxuQbnqezUHuH+YzdqSX+mouhwITmtZjsMhn3knz/h0STRiMdpmO3ePx52iibhcPDKaVn0p83r1xjg+5nLfJx/MqmW2tS3H+ggKnJCbNpBhPG8/Ac259EjmmpDxTtECWIJ11LyFNbIr1TzZFDxP3iMyM=
---

# 架构与实施路线

## 1. 目标与硬约束

**目标**：Trae 持续写/改代码的同时，外部助手对每个改动做并行审查，把结论实时回流给 Trae，
使"写完再 review 再返工"的长回路压缩成"边写边查"的短回路。

**探测到的硬约束**（2026-12-26 本机实测）：

| 探测项 | 结论 | 影响 |
|---|---|---|
| `*-codex-bridge.exe --help`（外部 CLI 桥接器） | stderr: `fail-closed: external_cli_not_found` | 它把外部 CLI（codex）**包装成 Assistant 可调用**，方向是单向的；无法用它让外部程序驱动 Assistant |
| Assistant PATH / CLI | PATH 无 `assistant`，无 CLI 入口；仅有 `Assistant.exe` / `AssistantHost.exe` / 内建 MCP（FileMCP、ImageMCP、WinUseMCP…） | **Assistant 不是可被子进程调用的服务**，只能由它主动向外操作 |
| Trae CN CLI 3.4.44 | VS Code 标准 CLI：`--diff/--merge/--goto/--install-extension/--mode ide\|agent` | 可做 IDE 级控制，**无 headless agent prompt 注入通道** |
| Trae 扩展体系 | VS Code 内核，支持 `.mcp.json` stdio 范式，`.trae/rules/*.md` 会话自动加载 | 这是唯一稳定的「向 Trae 注入上下文」通道 |

**由此确定的设计原则**：不追求进程级互调，改用**协议中转 + 文件契约**。
Assistant 侧以"外部审查者"身份参与（通过 MCP 工具 / HTTP / 规则文件），
而不是"被 Trae 调用的函数"。

## 2. 分层

```
┌──────────────────────────────────────────────────────────┐
│ L4 规则契约    .trae/rules/assistant-review.md（Trae 自动加载） │
├──────────────────────────────────────────────────────────┤
│ L3 接入层      Trae 扩展（保存钩子 / Problems / 状态栏）     │
│               MCP server（Trae agent 与 Assistant 双向调用）   │
├──────────────────────────────────────────────────────────┤
│ L2 审查引擎    heuristics（零依赖） → static（linter/tsc）  │
│               → llm（OpenAI 兼容，可插拔）                  │
├──────────────────────────────────────────────────────────┤
│ L1 存储与协议  JSONL append-only + 指纹去重 + SSE 广播       │
└──────────────────────────────────────────────────────────┘
```

### 一次改动的完整时序

```
Trae agent 改文件
      │
      ▼ onDidSaveTextDocument
Trae 扩展 ── git diff -U3 ──▶ POST /api/changes/async  (立即返回 202，不阻塞编辑器)
                                        │
                                        ▼ 同文件串行队列（防保存风暴打爆配额）
                                  heuristics ┐
                                  static     ├─并行─▶ 合并去重 ─▶ JSONL 落盘
                                  llm        ┘                   │
                                                                 ├─▶ 幂等回灌 .trae/rules
                                                                 └─▶ SSE 推送
                                        │
      ◀───── SSE findings ─────────────┘
      │
      ▼
diagnosticCollection.set()  → Problems 面板红波浪 / 状态栏计数
      │
      ▼ 用户点「同步审查规则」
.trae/rules/assistant-review.md 更新 → Trae agent 下一轮生成时读到待修清单
```

## 3. 关键设计决策

### 3.1 为什么用 `.trae/rules` 回灌，而不是想办法"注入 Trae 的对话"

Trae 没有开放的 prompt 注入 API。`.trae/rules/*.md` 是官方支持的机制，每次会话自动加载。
写进去的意见 = Trae agent 的系统级上下文，不需要任何 hack，也不违反它的扩展协议。
这是「Assistant → Trae」唯一稳定、可持续的通道。

代价：粒度是"整轮会话"而不是"这一条 diff"。所以回灌只放**未处理 TOP 12 + 硬性要求**，
并做幂等区块替换（`<!-- ZONGHEN:BEGIN/END -->`），不碰用户自己写的内容。

### 3.2 为什么审查放在独立 daemon，而不是塞进扩展

- 扩展运行在 VS Code 宿主进程，做长耗时 LLM 调用会带来卡顿风险；
- daemon 可被 Assistant 的 MCP 客户端、CLI、以后的多 agent 编排器共用；
- 插件崩溃 = 编辑器不崩；daemon 崩溃 = 插件自动重连（5s 退避）。

### 3.3 为什么三层检查全部可降级

真实项目里，"linter 没装""没有 Key""模型超时"是常态，不是异常。
任一层失败只产生一条 `notes`，其余层照常出结果，绝不阻断编辑流程。
零配置时（无 Key、无 linter）仍有 10 条内置高危规则可用——保证首次启动就有价值。

### 3.4 去重指纹为什么按 5 行聚簇

同一问题在代码整体下移 1~4 行后不应重复报。指纹 = `文件|规则|归一化消息|floor(line/5)`。
同时：**用户已标记 fixed/dismissed 的指纹永不复活**，避免"改了又报"的骚扰循环。

### 3.5 门禁拦 blocker + major

`/api/gate` 默认在存在 `blocker` 或 `major` 时拒绝：只拦 blocker 时 major（明确缺陷）会被静默放行，门禁等于失效；
`minor` / `nit` 不拦，避免把建议项变成阻塞，让双 agent 陷入互相等待。
门禁的可配置项是 `gate.blockOnSeverity`（config.json，默认 `["blocker","major"]`，非法值过滤、空数组回落默认），
`/api/gate` 响应会回传生效的 `blockOnSeverity`，便于排查「为什么没拦」。

## 4. 与同类 ADE 产品的对照：取什么、不取什么

| 同类产品能力 | 本项目 | 理由 |
|---|---|---|
| worktree-native 任务隔离 | **v0.2 采纳** | 双 agent 并行必须避免互相覆盖工作区；这是效率提升的前提 |
| bring your own agent（任意 CLI agent） | v0.3 | 先打通 Trae 单一路径，验证闭环再抽象 provider |
| Diff 逐行评论 + 回传 agent | **v0.1 已实现（Diagnostic + 规则回灌）** | 这是"边写边查"的核心动作 |
| Coordinator / Worker 编排、Task-Dispatch-Decision gate 模型 | **v0.2 部分采纳**（dispatch + gate） | 已落 `/api/dispatch` 与 `/api/gate` 两个原语 |
| Bots / Slack / Linear / Sentry 触发 | 不取 | 与本地双 agent 目标无关，属通用 ADE 能力 |
| 内置 Chromium Design Mode、Computer Use | 不取 | 与代码审查无关 |
| 桌面 + 移动端伴侣 | 不取 | 维护成本远超收益 |

**取舍原则**：同类产品是通用 ADE，本项目是专用工具。只保留"让两个 agent 不打架、且互相纠错"的部分。

## 5. 分期路线

### v0.1（已完成，可运行）
- daemon：三层检查、JSONL 存储、指纹去重、状态流转、SSE、门禁、派单
- Trae 扩展：保存即审查、Problems 面板、状态栏、QuickPick 列表、规则同步
- MCP server：6 个工具，stdio JSON-RPC 手写实现（零依赖）
- 冒烟测试：`node scripts/smoke.js`，7 项断言全绿

### v0.2（已完成，可运行，`node scripts/verify-v02.js` 39 项断言全绿）
1. **worktree 隔离**：`packages/daemon/src/worktree.js`，`git worktree add .zonghen/wt/<task>`，
   Trae 在 A 分支写、Assistant 在只读副本上跑测试与深审，互不干扰；`assertInside` 做路径越界保护，
   并对 Windows 8.3 短路径做 realpath 规范化（否则枚举 worktree 会得到 0 条）。
2. **审查回合闭环**：`autoResolve` 对比 `addedLinesOf(diff)`，变更再次送审时若原问题所在行已不在新增行中，
   自动流转为 `fixed`，免手动 ack；已 `dismissed` 的不复活。
3. **提交前钩子**：`hooks.js` 写 `.zonghen/hooks/gate.cjs` + `.git/hooks/pre-commit`，
   blocker/major 未清则 `exit 1`；`ZONGHEN_SKIP_GATE=1` 为逃生门（pre-commit 与 gate.cjs 两处都判定，提示与实现一致）；
   daemon 不可达时 fail-open（不阻塞提交）；送审失败默认显式告警后放行，`ZONGHEN_STRICT_SEND=1` 时升级为拦截。
4. **并发上限与预算**：`limiter.js`，按并发数 + 每小时请求数 + 每小时 token 估算三重限流，
   超预算时 LLM 层直接跳过并记 note，启发式与静态检查不受影响。

### v0.3（已完成，可运行，`node scripts/verify-v03.js` 42 项断言全绿）
5. **多 agent provider 抽象**：`providers.js`，`trae / claude-code / codex / manual` 共用同一份任务契约，
   差异只在「能否探测到命令」与「用什么命令唤醒」；探测不到时如实标记 `available=false`，命令仍给出但不假装可执行。
6. **审查历史与趋势**：`history.js` 直接重放 `findings.jsonl`，按 id 还原时间线
   （首次出现=发现，最后状态变更=处置），产出每日新发现/已修复/已忽略、严重级别分布、高频规则、
   当前未处理清单与一句结论；`POST /api/history/report` 落盘 Markdown。
7. **变更级上下文补全**：`context.js` 给变更行 ±8 行代码、文件导入、变更所在符号，
   随审查请求注入 LLM 提示词（`change.context`），并在摘要里回传 `context` 统计；
   拿不到文件内容或 diff 无新增行时返回 `available=false` + 原因，绝不编造上下文。

## 6. 未验证项与风险（必须如实标注）

1. **LLM 层未做真实链路验证**——本机无可用 Key，`runLlmReview` 只经过代码审查与降级路径测试。
   拿到 Key 后需回归：超时、限流、返回非法 JSON 三种异常。
2. **Trae 扩展未在 Trae 实际加载验证**——代码按 VS Code 扩展 API 编写，
   但 Trae 对扩展的兼容度需实机确认（尤其 `createDiagnosticCollection` 与状态栏）。
3. **`.trae/rules` 的实际生效时机**未实测——其"会话启动时加载"是官方文档行为，
   若 Trae 采用缓存，可能需要重开会话才生效。
4. **MCP 注册位置**：本机 `.trae-cn` 下不存在用户级 `mcp.json`，需通过 Trae 设置界面手动添加，
   无法脚本化写入（state.vscdb 为二进制存储，不建议直接改）。
5. 内置规则为启发式，存在误报（如 `loose-equality` 对某些场景）；已通过 `nit/minor` 降级减少干扰。
6. **v0.2 / v0.3 全部验证都在临时 git 仓库 + 本地 mock LLM 上完成**：验证的是本项目自身的协议、
   存储、限流、时间线重放与渲染逻辑，不等于真实项目里的行为。以下三项仍未实机验证：
   - 真实 `pre-commit` 钩子与 Trae 提交动线的协同（验证仓库是脚本提交，不含 IDE 介入）；
   - 真实 provider（本机未安装 claude / codex）的唤醒；本设计**不自动执行**外部命令，只落任务文件 + 给建议命令，
     是否拉起由人决定，因此「唤醒」本身没有自动化验证；
   - 真实 LLM 对上下文补全的收益（需 Key 后对比有/无上下文的误报率）。
7. **趋势统计口径**：以 `findings.jsonl` 中同一 id 的时间线重放为准，若手工编辑过该文件，
   首次发现时间会随之变化；跨天统计依赖本机时区。
*（内容由AI生成，仅供参考）*
