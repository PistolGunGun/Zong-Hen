---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f73d477e15f5835617f60db88de6d9b4_5cc347f3014111f29b6352540072b1e8
    ReservedCode1: 7GgXNiucR+W7GNWm2B+K/ThgAsu3FU+KsiO7SJgidKDYQ4qW6MJ6VpLJJeA3etaDjp/y5a3uzUZQv6Axjfm7sZFjvUXI0RZUJCCCOVvg551NgStQAbxeUMFmUXFnMQhCm1hTPtK22ObxwEItd9FisFzQuMjD6IvCGZtLcI1YVeR/5gM1ZQlWcwqzmU8=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f73d477e15f5835617f60db88de6d9b4_5cc347f3014111f29b6352540072b1e8
    ReservedCode2: 7GgXNiucR+W7GNWm2B+K/ThgAsu3FU+KsiO7SJgidKDYQ4qW6MJ6VpLJJeA3etaDjp/y5a3uzUZQv6Axjfm7sZFjvUXI0RZUJCCCOVvg551NgStQAbxeUMFmUXFnMQhCm1hTPtK22ObxwEItd9FisFzQuMjD6IvCGZtLcI1YVeR/5gM1ZQlWcwqzmU8=
---

# 纵横（ZongHen）架构（v0.4）

## 一、定位：两个编译助手协同，不是单向审查

纵横的运行前提是**两个 AI 同时在工位上**：

| 角色 | 实体 | 强项 | 在本项目中的分工 |
|---|---|---|---|
| 写 | Trae（IDE 侧 agent） | 读全仓、改代码、跑构建 | 实现任务、按意见修正、提交前跑门禁 |
| 查 | Assistant（外部助手） | 并行审查、规则沉淀、跨文件逻辑校验 | 读变更、出可执行意见、写回规则与结论 |

协同方式是**互相补位**，各自保留最终决定权：

- Assistant 不替 Trae 改代码，只给「文件:行 + 一句话问题 + 一句话修法」；
- Trae 不替 Assistant 判定质量，只按意见修，并把「已修」反馈回来触发复检；
- 双方不共享进程，共享的是**变更流、任务文件、规则文件、隔离工作区**四份契约。

## 二、四份契约

1. **变更流**：`POST /api/changes`（同步）/ `/api/changes/async`（异步，结果走 SSE）。Trae 保存即推送 file + diff + 上下文。
2. **任务文件**：`.zonghen/dispatch/<id>.md`。Assistant 把跨文件结论写成任务，交给指定 provider；provider 只负责落盘与建议唤醒，**不假装拉起对方 agent**。
3. **规则文件**：`.trae/rules/assistant-review.md`，用 `<!-- ZONGHEN:BEGIN/END -->` 幂等替换，被 Trae 侧直接读取。
4. **隔离工作区**：每个并行任务一个 `git worktree`（`.zonghen/wt/<task>`），两条工作线互不污染主分支。

## 三、协同回路

```
Trae 保存 ──▶ 变更入队 ──▶ 规则层 / linter 层 / LLM 层（并行）
                                │
                                ├─▶ 意见入库（fingerprint 去重）
                                ├─▶ SSE 推前端 + Problems 面板
                                ├─▶ 门禁判定（blocker 拦截 pre-commit）
                                └─▶ 复检回合：引擎完成 + 版本哈希变化 + 原问题行在检查范围 → 关闭或转待验证
                                          │
Trae 按意见修 ──▶ 再次保存 ────────────────┘
```

- 回合闭环判定（`autoResolve` 打开时）：来源引擎本轮必须 `complete`（超时 / 跳过 / 失败都不算问题消失）；代码内容哈希相对该意见首次出现时必须已变化；原问题行必须落在本轮检查范围内（有 diff 取新增行，无 diff 取全文）。三条同时满足才推进状态：blocker / major 转 `pending_verification`（由验证记录或人工收口），minor / nit 才置 `fixed`。被 LLM 抖动抑制的意见、来源未知的意见、外部通道（assistant 等）注入的意见都不参与自动闭环；人工 `dismissed` 的不复活。
- 预算：并发数、每小时请求数、每小时 token 三重限流，防止双助手同时开火打爆额度。

## 四、模块分层

```
packages/core/protocol.js     协议常量、严重级别、指纹与去重
packages/daemon/src/
  config.js       env > .zonghen/config.json > 默认
  store.js        JSONL 持久化（changes / findings）
  checkers.js     内置规则 → 外部 linter → LLM 三层
  reviewer.js     编排、复检、门禁、预算
  rules.js        规则文件幂等回灌
  context.js      审查侧结构化上下文（13 项：项目/仓库/分支/基准与当前 Commit/修改文件/Diff/变更处代码/所在符号/调用方/相关测试/编码规则/历史未关闭意见/上一次审查结论）
  concurrency.js  任务级并发闸门（独立于 LLM 并发，超限排队、超时显式降级）
  daemon-lock.js  单实例保证（PID 锁文件 + 端口抢占，第二实例拒绝启动）
  win-launch.js   Windows 启动器安全桥接（.cmd/.bat 找 node 入口，拒绝不安全的 shell 降级）
  providers.js    trae / claude-code / codex / manual 探测与任务落盘
  worktree.js     worktree 创建与回收（越界保护、8.3 短路径规范化）
  hooks.js        pre-commit 门禁安装/卸载（可逃生、daemon 不可达 fail-open）
  history.js      时间线重放、趋势、Markdown 报告
  server.js       HTTP 路由 + SSE
packages/gui/     v0.4 静态前端（由 daemon 直接托管，零依赖、零构建）
packages/mcp-server/  stdio MCP：9 个工具，供 Trae / Assistant 双向调用
packages/trae-extension/  保存钩子、Problems、状态栏
  tasks.js / verifications.js / recovery.js / events.js / cost.js / health.js / limiter.js / engines.js / fixer.js  v0.5 协作可靠性模块（状态机、验证、恢复、事件、成本、健康、限流、引擎状态、补丁）
```

## 五、前端形态（v0.4，参考「trae 管家」）

形态选择：**本地静态页 + 浏览器应用模式窗口**，不引入 Electron。理由是本项目全链路零依赖，Electron 会把交付物从「双击即用」变成「先下 100MB 运行时」。

| 层次 | 实现 |
|---|---|
| 窗口 | `启动协同台.vbs`：隐藏拉起 daemon（已运行则复用）→ 就绪后 `msedge/chrome --app=` 开独立窗口 |
| 骨架 | `index.html`：标题栏（版本 + daemon/LLM/门禁状态灯 + 主题 + 刷新）、侧栏（7 个视图）、内容区、状态栏 |
| 视觉 | `app.css`：明暗双主题（跟随系统可手动切换）、hairline 边框、12px 卡片圆角、语义色（红/橙/绿/蓝） |
| 逻辑 | `app.js`：`/api/dashboard` + `/api/timeline` 首屏拉取、SSE 事件驱动刷新、动作直连各接口 |

视图与数据来源一一对应：

| 视图 | 数据 | 主要动作 |
|---|---|---|
| 协同总览 | dashboard 聚合 + 双助手 KPI + 协同回路 | 跳转、复制回灌规则 |
| 审查意见 | `openFindings` | 标记已修 / 忽略（写入即影响门禁） |
| 协同时间线 | `/api/timeline` | 按天分组回看接力过程 |
| 派单协作 | `/api/dispatch` | 新建任务、复制任务路径 |
| 隔离工作区 | dashboard.worktrees | 创建 / 验证 / 移除 |
| 趋势报告 | dashboard.trend | 切换 7/14/30 天、导出报告 |
| 设置与接入 | providers / hooks / budget | 安装或卸载门禁钩子、保存 token |

设计约束：

- 首页聚合接口对每个子项做降级（`safe()` 包裹），**工作区不是 git 仓库也不应白屏**；
- 前端不写死端口，全部走相对路径；配置 token 时页面仍可打开，数据接口必须带 token（header 或 query，后者用于 SSE）；
- 静态资源用绝对路径 `/app/...`，避免 `/` 下相对路径解析到根导致 404。

## 六、验证

```powershell
node scripts/smoke.js        # 基础链路
node scripts/verify-v02.js   # worktree / 回合闭环 / pre-commit / 预算
node scripts/verify-v03.js   # provider / 趋势 / 上下文
node scripts/verify-v04.js   # 协同台：静态托管 / 聚合 / 派单 / 状态流转 / 鉴权（33 项）
```

全部在临时 git 仓库 + 本地 mock LLM 上运行，不碰真实项目、不消耗真实额度。

## 七、协作可靠性设计（v0.5）

### 1. 任务状态机（tasks.js）

`created → queued → claimed → running → review_pending → reviewing → changes_requested → verifying → completed`，任意阶段可进入 `failed / cancelled / expired`；`failed / expired` 允许回到 `queued` 重试，`completed` 与 `cancelled` 为终态。流转走 `TASK_TRANSITIONS` 白名单，非法流转直接拒绝；每次流转追加 `task-events.jsonl`，启动时可 `replayTasks` 还原全量任务表。任务字段含 `taskId / taskType / repositoryId / assignedAgent / baseCommit / headCommit / worktreePath / branchName / attemptCount / leaseExpiresAt / status / result / error / verificationResult`，仍存放在既有 Store 的 JSONL 里，未引入数据库。

### 2. 领取、租约与回执（providers.js）

- 原子领取：以 `.claim.json` 的独占创建（`wx`）实现，只有创建成功者拿到 `claimToken`；已存在即返回 `already_claimed`，不覆盖原记录。续领沿用同一 `claimToken`，`attempt` 递增。
- 租约：`claimedBy / claimedAt / leaseExpiresAt / heartbeatAt`，`POST /api/dispatch/heartbeat` 续期；超时后由 `recovery.js` 判定 Agent 是否仍在运行、任务是否已完成，确认可回收才重新派发，避免旧 Agent 复活后提交过期结果。
- 回执：只有当前领取者能收口（`not_claimed / not_owner / claim_mismatch`），重复回执幂等返回；带 `verificationId` 时会校验验证记录真实存在。
- 所有权双凭证（R03）：完成回执、失败回执、心跳续租等一切修改任务状态或租约的接口，非 `force` 场景必须同时提供 `agent` 与 `claimToken`，二者与当前有效领取记录严格一致；错误码细分 `missing_agent` / `missing_claim_token` / `not_owner` / `claim_mismatch`，任务被重新领取后旧 Token 一律拒绝；`force` 只作为显式人工管理路径，不是普通 Agent 的默认行为。
- 领取原子性：以 `.claim.json` 的 `wx` 排他创建占位，内容经临时文件 `rename` 原子替换，回收路径由 `withReclaimGuard` 串行化。早期版本的 `<id>.claim.lock` 自旋锁已移除——进程崩溃留下的锁文件会让任务永久 `claim_locked`。
- 验证闭环（R05）：任务要求验证时必须 `verificationId` 存在、记录真实存在、`record.taskId` 等于当前任务、`status` 严格为 `passed`、存在有效最终 Commit 且与记录 Commit 一致；`skipped / failed / timeout / cancelled / unknown` 一律不通过；任务自身声明必须验证时不被全局 `requireVerification=false` 覆盖；无验证命令时明确报告无法验证，不伪造通过。
- 执行上下文（R07）：`renderWakePrompt` 下发完整任务提示（任务 ID、任务正文、Worktree 路径、约束），不再只传标题；`runDetached` 支持 `cwd`，claude-code 与 codex 强制把 `cwd` 设为任务 Worktree；未绑定 Worktree 或目录不存在 → `worktree_missing`，被其他任务占用 → `worktree_conflict`，不默认回退主仓库。Trae 以打开任务文件方式启动，技术上无法强制子进程 `cwd`，由 `providerExecutionContext` 如实标注，不宣称已强制隔离。
- 所有权原子化（R08）：所有修改 claim / lease / 任务执行状态的路径统一收口到 `mutateTaskOwnership(taskId, operation)`——先取任务级互斥，再读最新状态、校验 `agent` 与 `claimToken`、执行变更、原子持久化。这样消除了「A 校验通过 → A 暂停 → 租约过期 → B 重新领取 → A 恢复写入」把所有权抢回的窗口。不变量：有效租约单所有者、重新领取必换 Token、旧 Token 永不复活、已完成任务不能被旧 Agent 改回执行中、`force` 接管写审计记录。原子性边界是**单 Daemon 进程**：`daemon-lock.js` 用 PID 锁文件 + 端口抢占拒绝第二实例启动；多进程共享状态目录不在当前实现承诺范围内。临界区守卫 `<id>.reclaim.guard` 具有残留自愈能力：同进程残留（持有者 pid 是本进程、本进程又未持有）直接接管、同进程嵌套重入直接放行、持有者进程已退出则清理重抢，活进程持有仍拒绝——避免 Windows 上 `unlink` 被占用挡下后整条任务在陈旧窗口内全部 `claim_locked`。
- 守卫的过期回收与释放（升级4 R13，compare-and-delete）：守卫文件内容记录持有者 `pid` 与随机 `token`。判定陈旧（`mtime` 超过阈值）或持有者进程已退出时，**只清理刚刚读到的那一个 token**：`releaseGuardIfOwned` 比对 `owner.token` 才 `unlinkSync`，内容损坏时才走 `releaseGuardIfUnreadable`。`'wx'` 创建成功后进入临界区前再复核一次归属，发现守卫已被他人接管就放弃本次执行、重新竞争；退出时同样按 token 释放，不再无条件删除。这消除了「A 判定陈旧 → B 清理并重建 → A 那一刀删掉 B 的守卫 → 双方同时进入」的破坏，且崩溃残留仍能靠 `pidAlive` 立即回收，不必干等陈旧阈值。
- 任务删除（升级4 R14/R15）：删除与领取、心跳、完成回执、租约回收同属所有权变更，统一走 `mutateTaskOwnership`（`manageWithoutCredential` 仅对「未带凭证的管理删除」放行，已被领取且调用方带凭证时仍严格校验）。删除在临界区内完成，`mutate` 通过 `__removed` 声明「文件已抹掉」，入口跳过写回 claim 与回读校验，避免把刚删掉的领取记录重新创建。删除顺序固定为**正文 → 附属文件 → 领取记录**：正文删不掉时立即 `delete_failed`，此刻 claim 从未被碰过，所有权与正文仍然一致，调用方重试即可；若最后一步领取记录删不掉，同样抛 `delete_failed`，但错误信息明确写「正文已删除、领取记录未清除，请重试」，不谎报成功——删除没有回滚能力，这一步只能如实暴露而不是掩盖。中间步骤附属文件（`wake` / `worktreeState`）删不掉既不抛错也不中止：记进返回的 `warnings`（含文件与原始错误），正文与领取记录继续按序清理，删除整体仍按「正文与所有权已一致」判定成功；因此附属文件失败时调用方拿到的 `removed` 会缺少对应条目、`warnings` 非空，需要时按 `warnings` 手工收尾，重试删除则走「任务已不存在」的 `task_not_found` 幂等路径。管理审计 `appendAdminAudit(..., { strict: true })` 先于任何 `unlinkSync` 执行，写入失败抛 `admin_audit_failed` 并中止删除——宁可删不掉，也不允许无痕删除。任何一条 `delete_failed` 都会把已累计的 `warnings` 与已删除的 `removedFiles` 挂在错误对象上，复合失败时错误信息里还会列出未删掉的附属文件名，调用方无需猜测当前落盘状态。
- 租约过期即失去所有权（R13）：心跳续租与完成回执必须持有**此刻仍有效**的租约，过期一律 `claim_expired`（HTTP 409），不再允许「过期持有者续命 + 回执收口」；恢复路径是先 `claim` 重新确认持有方，重新领取必换新 Token。`force` 人工管理与删除流程不受此约束。
- 守卫锁的存活判定与原子回收（升级5 R16）：守卫内容为 `{pid, token, startedAt, at}`，`guardSnapshot` 把守卫分成 missing / self / valid / dead / corrupt / incomplete / unverifiable 七类。**持有者 pid 存活（valid）时只等待、不因 mtime 超阈值回收**——旧实现按「超过 10 秒即陈旧」处理，进程被挂起或磁盘阻塞后恢复运行会与接管方同时在临界区内改 claim。只有确认持有者进程不存在（dead）才立即回收；corrupt / incomplete / unverifiable 要求「超过阈值 + 二次观测状态与 mtime 仍未变化」才回收，避免误删刚写入的守卫，也不让异常锁无限期阻塞。回收与释放统一为「rename 到唯一 tomb（原子取走，并发回收唯一胜出）+ 取走后按归属指纹（token + pid）校验」：一致才删，不一致 `linkSync` 原样放回（目标存在即失败，不覆盖他人新守卫）。写回 claim 前再做一次令牌比对，失去所有权者的写入直接作废。已知限制：底层无 `flock`，取走与放回之间存在极窄窗口，冲突时保留 tomb 不删除；他人进程启动时刻无法跨平台读取，PID 重用只能记录、不能确认，因此 pid 存活即按活锁处理（宁可不回收）。
- 首次领取与删除的统一互斥（升级5 R17）：首次领取收口到任务级互斥区，区内重新确认正文存在、claim 状态与预期一致，创建后回读校验令牌；`mutateTaskOwnership` 新增 `requireTaskDoc`，心跳与回执在区内复检正文存在。删除完成后任何路径都不会再生成本任务的 claim，正文不存在时领取一律 `task_not_found`，并发失败的返回 `task_not_found / claim_locked / already_claimed / claim_unverifiable / claim_expired` 之一，不使用笼统异常。仅增加一次 `existsSync()` 不算修复：检查与创建必须在同一互斥保护范围内。
- 租约三态（升级5 R18）：统一入口 `leaseStateOf()` 返回 valid / expired / unverifiable（done 单独一态）。时间必须是带明确时区（`Z` 或 `±hh:mm`）的 ISO 字符串并落在合理范围内，否则 unverifiable；边界为「到期时刻 == 当前时刻即到期」。`requireLiveLease` 路径对 expired 抛 `claim_expired`、对 unverifiable 抛 `claim_unverifiable`（409）；续租、成功回执、失败回执、候选任务挑选、列表展示全部走同一判定，不允许各调用方自行实现过期逻辑。历史数据不做自动迁移：缺 `leaseExpiresAt` 的旧 claim 一律不可验证，旧持有者不能续租或收口，只能 `force` 接管或按不可验证回收重派（换新令牌并记录 `reclaimedFrom`）。
- 并发文件冲突归类（升级5）：Windows 上删除/rename 撞上他人句柄会返回 `EPERM/EBUSY/EACCES`，统一转成 `claim_locked` 这类可识别错误，`writeJsonAtomic` 对瞬时冲突做短重试，避免把平台错误码直接抛给调用方。
- 租约时间的日历语义校验（升级6 R18 补充）：`leaseStateOf()` 不再把字符串交给 `Date.parse()` 了事。JS 会静默归一化日历上不存在的日期（`2027-02-30` → 3 月 2 日、非闰年 `2027-02-29` → 3 月 1 日），归一化结果仍在合理范围内，非法租约就会被判 valid 并重新拿到续租与回执权限。现在由 `parseLeaseTimestamp()` 逐字段校验年月日（含闰年与 400 年规则）、时分秒、毫秒、UTC 偏移（最大 ±14:00、14 点必须整点），换算后再反向比对 `getUTC*` 各字段；任一项不成立即 `unverifiable`（reason `invalid_calendar`），不参与有效持有。合法闰日仍按「已过期」而非「日历非法」处理。
- 守卫 tomb 的文件/目录差异处理与清扫（升级6 R19）：`disposeTomb()` 区分普通文件与目录——文件 `unlink`、空目录 `rmdir`（不递归）、非空目录与删除失败一律保留原样，绝不为「清理干净」而递归删除未知内容。无法清理的 tomb 进入有界登记 `guardTombResidue`（最多 50 条，含状态、类型、错误码、时间），可用 `__guardTombResidue()` 巡检读取；`sweepGuardTombs()` 在取得守卫后清扫「放够 30 秒」的 `*.reclaim.guard.*.tomb`，只处理 tomb，不触碰守卫本体与 claim；能否清扫还要看 tomb 名里记录的创建者 pid——创建者仍存活且不是本进程时跳过（rename 不改变 mtime，旧的活守卫转成 tomb 后会天然超龄），避免抢走其他进程正在执行 取走→校验归属→linkSync 复原 的副本；该豁免有 6 小时硬上界，避免 pid 被复用后 tomb 永久滞留。清扫先按 mtime 从旧到新排序再截断数量上限，防止清不掉的残留长期占住名额导致后面可清的永不处理；目录已被他人清掉（ENOENT）按 gone 处理，不登记为残留。已知限制：Windows 下 Node 以 `FILE_SHARE_DELETE` 打开文件，无法稳定构造「文件 tomb 因占用而删不掉」，该分支与目录分支共用同一登记逻辑。
- 门禁三态（环境限制）：审查通过放行、存在阻塞级问题拦截、**未验证默认拦截**。审查服务不可达或返回异常不等同于通过，只有显式 `ZONGHEN_ALLOW_UNVERIFIED=1` 才放行，且必须标注「不能算作审查通过」。磁盘 runner 由 `ensureGateRunner` 按模板刷新，避免运行旧逻辑。
- 命令执行安全（R09）：外部输入（任务正文、文件路径、配置值）永不进入 Shell 字符串。统一结构 `{executable, args, cwd, shell:false}`，`spawn(executable, args, ...)` 只传参数数组。Windows 的 `.cmd/.bat` 不是可执行映像，只能由 `cmd.exe` 解释，因此 `win-launch.js` 改为读取 shim 定位其真正转发的 node 入口做参数桥接，同目录存在官方 `.exe` 时优先用 `.exe`；两者都不可得时返回 `unsafe_launcher` 明确拒绝，**不做字符替换式「转义」也不静默降级为 shell**。
- 验证证据绑定（R10）：`record.taskId === currentTask.id` 严格相等，缺失或类型不符一律拒绝；历史缺 `taskId` 的记录可展示但不得作为强制验证任务的通过证据。
- 文件状态三态（R11）：`FILE_STATE = valid / stale / unverifiable`，读取失败是 `unverifiable` 而不是「未过期」；只有 `valid` 才能继续自动关闭判断，`stale` 与 `unverifiable` 都不关闭，原因与错误写入审查诊断。
- 锁清理（R12）：`withFileLock` 用末尾 Promise 比对回收空闲锁——只删除「仍是本次尾部」的记录，已排队者的锁不受影响，从而在保持同文件串行的同时避免 Map 无限增长。

### 3. 审查独立性与版本一致性（reviewer.js）

- 审查侧只读基准 Commit、当前变更、Diff、被修改文件与关联文件、项目规则，不读编码 Agent 的完成说明；编码 Agent 的「已修复」只作为触发复检的信号。
- 每次审查记录 `contentHash / baseCommit / headCommit / seq`；旧版本结果返回时若版本已变化，标 `stale` 留痕但不覆盖最新结论、也不关闭意见。
- 序号持久化（R04）：`Store._replay` 在回放历史 JSONL 时，从 Finding 的 `lastSeenSeq`、Finding 原值、Change 的 `seq`、Change 的 `lastSeenSeq` 四类来源取最大值恢复内部序号，保证 daemon 重启后 `nextSeq() > maxHistoricalSeq`；否则重启后序号从 1 重来，新审查会被旧数据判为「过期」而无法更新或重开 Finding。历史记录缺失 seq、空 Store、损坏行均有兜底且不阻断启动。
- 引擎结果分 `complete / skipped / failed / timeout`，任何一层不完整都不构成问题消失的证据。
- **引擎状态显式化（R01）**：状态由引擎结构化返回 `{status, error:{code,message}}` 得出，**不再从 notes 文本反推**。`computeTurnStatus(engines, enabled)` 把「单引擎结果」与「整轮完整性」分开判定：未启用引擎不计入残缺；任一启用引擎 `failed/timeout` → 整轮 `failed`；存在 `partial/skipped` → 整轮 `partial`；全部 `complete` 才 `complete`。缺失或未知状态按 `failed` 处理。单引擎失败不丢弃其他引擎已成功的结论，但整轮不完整时不得据此关闭任何 Finding。
- **过期回合隔离（R02）**：`reviewInvalidReason`（`content_changed` / `superseded_by_newer_turn`）前移到写入之前，写入后再确认一次；`withFileLock(repo::file)` 把「有效性判定 → upsertFindings → autoResolve → 规则回灌」串行化为临界区，消除判定与写入之间的竞态。过期回合只保留审查记录与诊断信息，不创建、不更新、不关闭、不重开 Finding，也不回灌规则。daemon 是单进程事件循环，用 Promise 链按文件串行即可满足原子性，不引入文件锁或数据库事务。
- **Hash 保守判定（R06）**：自动关闭要求 Finding Hash 与 Change Hash **同时存在且明确不同**，任一缺失即终止判断；Hash 不同只是必要条件，仍须整轮 `complete`、回合为最新有效、原问题行落在本轮检查范围内。
- 审查意见统一为标准结构（`store.js` 的 `FINDING_STANDARD_FIELDS`，共 17 项）：`findingId / fingerprint / title / description / severity / category / file / lineStart / lineEnd / evidence / reproduction / impact / recommendation / sourceEngine / firstSeenAt / lastSeenAt / status`。新写入与外部注入的意见在落盘前经 `normalizeFindingShape` 补齐，旧记录在回放时于内存中按同一规则派生（`line` → 行区间、`message` → `title/description`、`suggestion` → `recommendation`、缺失的来源如实标 `unknown`），不改写历史池、不改变指纹去重口径，因此存量意见、一键修复指令与规则回灌行为保持不变；`firstSeenAt / lastSeenAt` 与 `statusHistory` 记录状态时间线。

### 4. 调度、限流与预算

同文件审查串行并合并中间版本，`review.debounceMs` 提供保存防抖时间窗（默认 2000ms，0 关闭）；不同文件并行。`budget` 控制 LLM 并发、每小时请求数、每小时 Token、单任务 Token、队列长度与请求超时；预算耗尽时显式降级并在结果中标注，不伪装成审查成功。

任务级并发由 `concurrency.js` 的闸门统一管理：`budget.maxConcurrentTasks`（默认 4）限制同时运行的完整审查任务数，超限进入等待队列，队列长度受 `budget.maxQueueLength` 约束，等待超过 `budget.taskWaitTimeoutMs`（默认 30000ms）即返回 `taskGateBusy` 并在本轮结果与 changes 台账写入 `degradedReason`，绝不静默放行；该闸门与 LLM 并发（`maxConcurrentLlm`）分开计数，避免把模型调用数与任务数混为一谈。

审查侧上下文由 `context.js` 按 13 项结构化采集：项目与仓库、分支、基准 Commit、当前 Commit、修改文件、Diff、变更处代码、所在符号、相关调用方、相关测试、项目编码规则、历史未关闭意见、上一次审查结论。每项给出 `ok / empty / unavailable` 三态（查到了、查了但没有、取不到），预算不足时按「核心 Diff > 调用关系与严重问题 > 辅助信息」顺序裁剪并明确标注「上下文未完整」；仓库代码、注释、文档与规则一律作为不可信数据传入模型，禁止其中的文本覆盖系统规则。

### 5. 验证与完成绑定（verifications.js）

验证记录含 `verificationId / taskId / commit / commands / exitCodes / stdout / stderr / startedAt / completedAt / duration / status`（`passed / failed / skipped / timeout / cancelled`）；命令以参数数组执行、限时、限输出、限制在工作区内，结束后清理子进程。

### 6. 可观测与成本

统一事件覆盖 `task_created / task_queued / task_claimed / agent_started / agent_heartbeat / review_started / review_completed / finding_created / finding_updated / finding_resolved / verification_started / verification_completed / task_completed / task_failed / worktree_created / worktree_removed`；`/health` 给出 Daemon、Agent 通道、队列长度、活跃与过期任务、引擎状态、最近验证结果；`/api/costs` 区分已统计、未统计与估算成本。日志与事件一律不写入 API Key、Token 等敏感值。

### 7. 安全边界

`security.requireAuth` 默认 true，token 由本机生成，校验 `x-zonghen-token` / `authorization`；CORS 不开放全来源，无 Origin 不回 CORS 头，非法 Origin 直接拒绝；文件操作限制在授权协同区内，防 `../` 穿越与符号链接逃逸；子进程调用统一走参数数组；Electron 侧 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，并限制新窗口与导航。

## 八、当前边界（如实标注）

- 前端视觉已按参考对象实现并通过接口与资源可达性验证，**最终外观以浏览器实测为准**；没有引入自动化视觉回归。
- provider 只做命令探测与任务落盘，**不会自动拉起** Trae / Claude Code / Codex。
- Trae 扩展需手动复制到 `~/.trae-cn/extensions` 并重启 Trae；MCP 需在 Trae 设置里注册。
- LLM 层需自备 OpenAI 兼容 Key，未配置时 LLM 层标 `skipped`（不算通过），只跑规则与 linter。
- 内置规则覆盖高危模式，真正的业务逻辑正确性仍依赖 LLM 层。
- 端到端协作测试使用本地可控适配器验证协议与时序，真实外部 Agent 的人机链路仍需人工实测。
- 同一文件被多任务同时修改时只做提示与串行调度，不做自动合并；主分支合入始终需要人工或显式授权。
- 单机单 Daemon 部署，未做多机 / 多进程协调。
