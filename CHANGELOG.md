# 变更日志

形态说明：本文件只记录**已实现**的能力，状态标注为「已实现、已测试」「已实现、未测试」「尚未实现」「已知限制」。基于 0.6.9 升级至 0.7.0，未发布项在合入前不对外声称可用。

## [0.7.0] 协作可靠性升级（基于 0.6.9 → 0.7.0，2026-12-30）

### 第七次加固（升级6：R18 严格日历校验、R19 tomb 异常清理）

- **R18 补充修复：日历语义校验**：第六次加固的 `leaseStateOf()` 只用正则校验结构再交给 `Date.parse()`，而 JS 会把日历上不存在的日期静默归一化——`2027-02-30T00:00:00.000Z` 变 3 月 2 日、`2027-04-31` 变 5 月 1 日、非闰年 `2027-02-29` 变 3 月 1 日，归一化后的时刻仍在合理范围内，非法租约会被判 `valid` 并重新拿到续租与回执权限。今改：新增 `parseLeaseTimestamp()` 逐字段校验年月日（含闰年与 400 年规则）、时分秒、毫秒与 UTC 偏移（±14:00 上限、14 点必须整点），换算后再反向比对 `getUTC*` 各字段，任何不一致返回 `null`，`leaseStateOf()` 统一给出新原因 `invalid_calendar` 并判 `unverifiable`；续租、成功回执、失败回执、候选筛选仍全部走 `leaseStateOf()`。合法闰日（如 `2000-02-29`）仍按「已过期」处理，不会被误判成日历非法。
- **R19 守卫 tomb 异常清理**：旧 `reclaimGuard()` 删 tomb 一律 `unlinkSync`，守卫位置是目录时删除必然失败，返回 `reclaimed_left_tomb` 后既不清理也不记录，反复出现会在 dispatch 目录永久堆积。今改：新增 `disposeTomb()` 区分普通文件与目录——文件走 `unlink`、空目录走 `rmdir`（不递归）、非空目录与删除失败一律保留原样；新增 `guardTombResidue` 有界登记（上限 50 条，含状态 `dir_not_empty`/`unlink_failed`/`stat_failed`、类型、错误码与时间）及 `__guardTombResidue()` 供巡检读取；新增 `sweepGuardTombs()` 在取得守卫后清扫放够 30 秒的历史 tomb，只匹配 `*.reclaim.guard.*.tomb`，不递归、不碰守卫本体与 claim。`restoreGuardTomb()` 的副本清理同样走 `disposeTomb()`。已知限制：Windows 下 Node 以 `FILE_SHARE_DELETE` 打开文件，无法稳定构造「文件 tomb 因占用而删不掉」的场景。
- **复核收敛（独立审查后补修，非阻断项一并处理）**：① `recovery.js` 的崩溃恢复扫描与 `/api/health` 的 `expired` 统计原本仍用裸 `Date.parse`，会把日历上不存在的日期归一化后误报「已过期」或「仍在执行」，现统一改用 `leaseStateOf()`——诊断口径与权限口径必须同源；② `sweepGuardTombs()` 只看 mtime 会误清其他**存活**进程刚取走、正在「校验归属 → `linkSync` 复原」的 tomb（`rename` 不改变 mtime，旧的活守卫转成 tomb 后会天然「超龄」），现从 tomb 名解析创建者 pid，创建者仍存活且不是本进程时跳过并计入 `skipped_live`；③ tomb 清理成功后立刻从 `guardTombResidue` 撤下，避免巡检把已清掉的 tomb 继续算作残留；有界登记淘汰的最旧项单独累计 `dropped`（`__guardTombResidueStats()`），滚出窗口后仍能追溯发生过多少次；④ `reclaimGuard()` 的 `conflict` 分支（放回失败）补做残留登记，不再只依赖后续 sweep；⑤ 删除已成死项的 `LEASE_UNVERIFIABLE_HINT.invalid`；⑥ 「创建者仍存活」的豁免加 6 小时硬上界（`GUARD_TOMB_LIVE_ESCAPE_MS`）——pid 会被系统复用，只按存活永久跳过会让 tomb 再也清不掉；⑦ 清扫先按 mtime 从旧到新排序再截断 `limit`——原先先截断后筛选，排在前面的活 tomb / 非空目录会长期占住名额，后面本来可清的永远轮不到；⑧ `rmdir` 的 `ENOENT`（已被他人清掉）记为 `gone` 并撤下登记，不再误记成 `dir_not_empty` 造成幽灵残留。已实现、已测试（`upgrade6-r18-calendar` 8 条、`upgrade6-r19-guard-tomb` 11 条：不存在日期与非闰年 2 月 29 日、400 年规则闰日、非法时分秒与 UTC 偏移、非法租约三条权限路径被拒且可由他人按不可验证回收、空目录 tomb、非空目录不递归误删、删除失败登记、多次异常恢复有记录、清扫不碰守卫本体与 claim、他人存活进程 tomb 跳过、创建者已退出允许清扫、清理成功撤下登记、登记上限淘汰计数）；测试文件 50 → 52，全量 365 → 384。

### 第六次加固（升级5：R16 守卫锁存活判定、R17 首次领取竞态、R18 三态租约）

- **R16 跨进程守卫锁安全**：旧 `withReclaimGuard` 有三处结构性缺陷——① 陈旧判定只看 `mtime > 10s`，持有者被系统挂起或磁盘阻塞超过 10 秒就会被别人判成废弃锁抢走，恢复运行后两个进程同时在临界区改 claim；② 释放是「读 token → `unlinkSync`」，读与删不是原子操作，中途被替换会删掉别人刚建的新守卫；③ 损坏 / 可解析但缺字段的锁没有明确恢复策略，要么永久卡住，要么误删有效锁。现在：守卫写入 `{pid, token, startedAt, at}`；`guardSnapshot` 把守卫分成 **missing / self / valid / dead / corrupt / incomplete / unverifiable** 七类，**持有者 pid 存活（valid）时只等待、绝不因超时回收**，只有能确认持有者失效（`dead`）才立即回收；`corrupt / incomplete / unverifiable` 需要「超过阈值 + 二次观测状态与 mtime 仍未变化」才回收，既不无限期阻塞，也不误删刚写入的守卫。回收与释放统一改为 **rename 到唯一 tomb（原子取走，并发回收只有唯一胜出者）+ 取走后按归属指纹（token + pid）校验**：指纹一致才删，不一致原样 `linkSync` 放回（目标存在即失败，绝不覆盖他人新守卫）。进入临界区前保留入口复核，写回 claim 前新增一次「领取记录令牌比对」，旧持有者失去所有权后的写入直接作废（`claim_mismatch`）。已知限制如实记录：底层无 `flock`，rename 取走与放回之间存在极窄窗口，出现冲突时宁可把取走的那份留在 tomb 也不删除；他人进程启动时刻无法跨平台读取，PID 重用只能记录不能确认，因此 `pid` 存活即按活锁处理。已实现、已测试（`upgrade5-r16-guard-lock` 10 条：活锁 mtime 超阈值不得回收、两进程同时回收同一失效锁只有一个胜出且临界区不交叠、旧持有者释放时新持有者已接管不得删其守卫且不留 tomb、缺 token、坏 JSON、pid 无法确认、进程异常退出、同进程释放失败残留自愈、五进程高并发、旧持有者写入不得覆盖新令牌）。

- **R17 首次领取与删除的并发竞态**：旧 `acquireClaim` 在没有现存 claim 时直接 `writeFileSync(flag:'wx')` 创建，**没有进入任务级互斥区**，而删除已经在互斥区里做。于是「A 读任务 → B 取删除守卫 → B 删正文与 claim → B 放锁 → A 用早先读到的对象创建 claim」会留下正文已删、claim 还在的孤立任务。现在首次领取收口到 `withReclaimGuard`，并在临界区内重新确认：正文仍存在（否则 `task_not_found`）、claim 状态与预期一致，创建后再回读校验令牌；`mutateTaskOwnership` 新增 `requireTaskDoc`，心跳与回执在临界区内复检正文存在，删除完成后任何路径都不会再生成 claim；递归重试改为有界轮次（5 轮），失败返回明确错误而不是无限递归。仅增加 `existsSync()` 检查不算修复——检查与创建必须落在同一互斥保护范围内，这一点由「临界区内校验 + 同一守卫」保证。已实现、已测试（`upgrade5-r17-claim-delete-race` 10 条：已扫描未建 claim 时被删除必须失败且不复活、已入区未创建时删除方排队且状态自洽、删除先获锁 / 领取先获锁双向交错、五进程同时首次领取只有一个赢家、领取续租删除混合并发最终状态可解释、正文缺失但仍有旧 claim、附属文件删除失败的证据链、失败错误码可识别、失败不得污染状态）。

- **R18 租约时间三态**：旧 `isLeaseExpired()` 在 `leaseExpiresAt` 缺失 / 为空 / 非法时返回 `false`，等于把「无法确认有效性」当成「未过期」，于是异常 claim 可以继续续租、提交成功或失败回执，回收机制对它完全失效。现在统一入口 `leaseStateOf()` 返回 **valid / expired / unverifiable（外加 done）**：必须是以 `Z` 或 `±hh:mm` 明确时区的 ISO 时间，且落在 `2000-01-01` 到「当前 + 10 年」的合理范围内，否则判 `unverifiable`；边界取「到期时刻 == 当前时刻即到期」。`requireLiveLease` 路径对 `expired` 抛 `claim_expired`、对 `unverifiable` 抛新增的 `claim_unverifiable`（HTTP 409），续租、成功回执、失败回执三条路径都走同一判定，`claimDispatchTask` 的候选择优也改为「非 valid 即不可视为持有」，`listDispatchTasks` 同时暴露 `leaseState`。历史数据策略明确：**不做自动迁移**——缺 `leaseExpiresAt` 的旧 claim 一律 `unverifiable`，旧持有者不能凭它续租或收口，只能由 `force` 接管或按「不可验证」回收重派（换新令牌并记录 `reclaimedFrom`）；不通过放宽新任务校验来兼容旧数据。已实现、已测试（`upgrade5-r18-lease-state` 8 条：缺失/空/非法/类型错误/无时区、正常/过期/恰好到期/超范围、三条权限路径被拒、历史格式不给权限但可回收重派、有效与异常租约竞争时异常方不得胜出）。

- **回归与静态检查**：R08–R15 全部回归通过（所有权一致性、命令不注入 shell、验证记录绑定 taskId、文件状态三态、文件级锁 Map 不增长、守卫回收、删除不绕过互斥、审计失败不静默放行）；`p0-dispatch` 中「claim 文件已存在时别人不得抢占」用例补齐合法 `leaseExpiresAt`——R18 起缺少租约时间属 `unverifiable`，会被回收重派，该用例验证的是「已有有效领取时抢不走」，因此数据必须符合新契约；并发路径上 Windows 的 `EPERM/EBUSY/EACCES`（文件被占用）统一转为可识别的 `claim_locked`，`writeJsonAtomic` 对瞬时冲突做短重试，避免把平台错误码直接抛给调用方。

### 第五次加固（升级4：R13 回收守卫竞态、R14 删除原子化、R15 审计失败即中止）

> 编号说明：本节 R13/R14/R15 沿用《升级4》的编号，与上一节 0.7.0「第四次加固」中的
> 「R13 租约过期即失去所有权」**不是同一项**（那一条已合入本轮之前的工作区）。

- **R13 回收守卫的跨进程过期回收与释放竞态**：旧 `withReclaimGuard` 判定守卫陈旧/持有者死亡后直接 `unlinkSync` 再重建，两个进程可同时判定陈旧，A 的清理刀落在 B 刚建好的守卫上，A 结束时的 `finally` 又无条件删一次，B 的临界区被无声破坏、双方同时进入；陈旧判定还只看 `mtime`，持有者活着也会被抢。现改为 **compare-and-delete**：`readGuardOwner` 读出守卫 token，只有 `owner.token === 自己 token` 才 `unlinkSync`，内容损坏时才走 `releaseGuardIfUnreadable`；陈旧/持有者死亡分支只清掉刚刚读到的那一个 token；`'wx'` 创建成功后进入 `fn()` 前再加一次入口复核，发现守卫已被他人接管就放弃本次执行并重新竞争；`finally` 由无条件 `unlinkSync` 改为 `releaseGuardIfOwned(guard, token)`。崩溃残留仍能立即回收（`pidAlive` 判定，不必等 10 秒陈旧阈值）。已实现、已测试（`upgrade4-r13-guard-race` 4 条，全部使用真实子进程或真实守卫文件：三进程临界区探测日志必须 E/X 严格配对、持有者进程已退出即使 mtime 很新也立即回收、损坏陈旧守卫不死锁、被接管后退出不得删除他人的新守卫）。
- **R14 任务删除纳入统一所有权原子操作**：旧 `deleteDispatchTask` 自己 `readClaimState`、自己校验、直接 `unlinkSync` 四个文件，完全绕开 `mutateTaskOwnership`/`withReclaimGuard`，与领取、心跳、完成回执、租约回收不在同一临界区，删除期间被心跳写回 claim、删到一半中断都会发生。现整段「重读最新 claim → 校验凭证 → 写审计 → 删除」收口到 `mutateTaskOwnership`（新增 `manageWithoutCredential`：未带凭证的管理删除放行；已被领取且调用方带凭证时仍严格校验，不能用该开关绕开所有权），`mutate` 返回 `__removed`，由入口跳过随后 `writeJsonAtomic` 与回读校验，避免把刚删掉的 claim 重新创建出来。删除顺序改为 **正文 → 附属文件（wake/worktreeState）→ 领取记录**：正文删除失败立即抛 `delete_failed`，此时 claim 从未被碰过，所有权与正文一致，不留「有记录、没正文」的半删除；最后一步领取记录若删不掉，同样抛 `delete_failed` 并在错误里明确「正文已删除、领取记录未清除，请重试」——删除没有回滚能力，这种情况如实报错而不是谎报成功；附属文件删不掉只进 `warnings`。已实现、已测试（`upgrade4-r14-delete-atomic` 4 条：删除与并发心跳（真实子进程）后 claim 不得被写回、删除与并发领取不得让任务复活、正文删不掉时 claim 原样保留、附属文件与领取记录同时删不掉时 `delete_failed` 携带已累计 `warnings` 与 `removedFiles`）。
- **R15 管理审计失败必须中止删除**：旧 `appendAdminAudit` 在 `catch` 里吞掉异常，磁盘满、权限不足、审计文件损坏时删除照常执行，事后无任何痕迹。现 `appendAdminAudit(config, entry, { strict })`：失败且 `strict` 时抛 `admin_audit_failed`（审计写入先于任何 `unlinkSync` 执行，失败即中止，正文与领取记录原样保留）；非 strict 调用点仍返回 `{ ok:false, error }` 保持兼容。仅对「正在被持有的领取」写审计，已完成的领取删除不产生噪音记录。已实现、已测试（`upgrade4-r14-delete-atomic` 1 条：审计路径被同名目录占住时抛 `admin_audit_failed`、文件逐字节不变，恢复后同一任务仍能正常删除）。
- **验证**：全量 `node --test` **337/337 通过**（较上轮 328 新增 9 条），`npx eslint .` **0 错误**。
- **独立复审**：提交前经门禁送审（daemon 深度审查通道），结论「无阻塞项」，累计 3 条意见均已处理（测试里的硬编码令牌字面量改为随机生成；「删除顺序不存在半删除」的绝对化表述按实际行为修正；附属文件失败语义、以及复合失败时 `delete_failed` 是否携带 `warnings` 已补齐实现与文档）。
- **已知限制**：本轮未重新跑第四层真实联调（`scripts/verify-real.js`），上述结论为本机自动化测试、静态检查与 daemon 审查通道结果，不含独立第三方人工复核。

### 第四次加固（R13 与真实联调、环境限制）

- **R13 租约过期即失去所有权**：真实联调暴露的缺陷 —— 租约到期后原持有者仍能用旧 `claimToken` 心跳续租（200）并回执收口，等于「只要还在轮询就永不过期」，接管方拿到任务后还会被旧持有者抢先写入。现 `assertTaskOwnership` 增加 `requireLiveLease`，心跳与完成回执均要求租约此刻有效，过期即抛 `claim_expired`（HTTP 409），提示重新 `claim` 确认当前持有方；重新领取必换新令牌。管理侧 `force` 与删除流程不启用该校验，避免人工处置被过期卡住。已实现、已测试（`r13-lease-expiry` 6 条；`p0-lease`、`r08-ownership-atomic` 的过期用例同步改为新语义）。
- **门禁「未验证」不再伪装成通过（环境限制项）**：`gate.cjs` 原实现遇到 `/api/gate` 返回非布尔 `pass`、或审查服务不可达（HTTP 0）时只打一行 warn 就 `exitCode=0`，提交记录看起来过了门禁、实际一行都没审。现两处统一走 `unverified()`：**默认拦截** `exitCode=1`，明确输出「这不是审查通过，而是根本没审成」；仅当显式 `ZONGHEN_ALLOW_UNVERIFIED=1` 时放行，并强制标注「本次提交的改动没有经过审查，不能算作审查通过」。`ensureGateRunner` 会在安装与 daemon 启动时按模板刷新磁盘 runner，避免「源码已修、运行仍是旧逻辑」。已实现、已测试（`hooks-gate` 11 条，含不可达默认拦截与显式放行两态）。
- **真实环境联调脚本 `scripts/verify-real.js`**：临时建真 git 仓库、真 worktree、真子进程并发、真实租约等待，覆盖 7 节：环境能力矩阵与 MCP 真实握手、git worktree 隔离、双 Agent 并发领取、租约过期与过期结果隔离、唤醒边界、真实 provider 唤醒（`--wake`）、门禁不可达三态。本机 Windows 实测 **PASS 32 / FAIL 0 / BLOCKED 2**，BLOCKED 为 Claude Code、Codex CLI 未安装（不伪造唤醒结果，缺环境即如实记为 BLOCKED，不计入通过）。

### 第三次安全与可靠性加固（R08-R12）

- **R08 任务所有权原子化**：新增统一入口 `mutateTaskOwnership`（任务级互斥 + 读最新状态 + 校验所有权 + 原子持久化 + 返回最新状态），完成回执、心跳续租、失败回执、删除任务等一切修改 claim/lease/任务状态的路径全部收口到该入口；领取仍走 `acquireClaim` 的 `wx` 排他创建 + 租约判定。不变量：一个有效租约只有一个所有者、重新领取必换 `claimToken`、旧 Token 永不复活、已完成任务不能被旧 Agent 改回执行中、`force` 管理接管写入可追踪审计记录。单实例约束由 `daemon-lock.js` 的 PID 锁文件 + 端口抢占强制，第二个实例会被拒绝启动而不是仅靠文档声明。已实现、已测试（`r08-ownership-atomic`、`r08-daemon-single-instance`、`r08-admin-audit`）。
- **R09 Provider Shell 注入防护**：新增 `win-launch.js`，三个 Provider 与静态检查一律改为 `spawn(executable, args, { shell: false, cwd, windowsHide: true })`，可执行文件与参数彻底分离，任务正文只作为普通 argv 元素；Windows 的 `.cmd/.bat` 启动器不再交给 cmd.exe 解释，而是读取 shim 找到真正转发的 node 入口做参数桥接，同目录有官方 `.exe` 时优先用 `.exe`；找不到可验证入口时返回 `unsafe_launcher` 明确拒绝，**绝不静默降级为 shell**。拒绝接受整条命令字符串（`unsafe_spawn`）。已实现、已测试（`r09-shell-injection`、`r09-command-surface-injection`，在本机 Windows 实跑探针程序校验 argv 与 cwd）。
- **R10 验证记录严格绑定 taskId**：`record.taskId === currentTask.id` 严格相等，`null / undefined / 空串 / 非字符串 / 其他任务 ID` 一律拒绝；历史缺 `taskId` 的记录仍可保留与展示，但不得作为强制验证任务的通过证据；不因兼容历史而放宽新任务验证条件。已实现、已测试（`r10-taskid-binding`）。
- **R11 文件状态三态判断**：Hash 检查由 `try/catch return false` 改为 `FILE_STATE = valid / stale / unverifiable` 三态；只有 `valid` 可继续后续自动关闭判断，`stale` 与 `unverifiable` 均不得关闭；文件不存在、被删除、权限不足、路径非法、读取异常全部归入 `unverifiable`，原因与错误写入审查诊断；不因暂时不可读删除历史 Finding。已实现、已测试（`r11-file-state`）。
- **R12 文件级锁安全清理**：`withFileLock` 在保持同文件串行、不同文件并行的前提下，用末尾 Promise 比对实现空闲锁回收：只删除「当前仍是本次尾部」的锁记录，已排队等待者的锁不会被误删，前序任务抛错也不会阻塞后续。已实现、已测试（`r12-file-lock`，含同文件并发 100 次、不同文件并发 100 次、中间抛错、快速排队与 Map 归零检查）。

- **R08 补充（回归实测暴露的缺陷）**：所有权临界区守卫 `<id>.reclaim.guard` 的释放用 `unlink`，Windows 上被扫描/占用挡下后只靠「10 秒 mtime 陈旧」兜底，而等待窗口仅 2 秒 —— 一次清理失败就让该任务在随后 10 秒内所有所有权操作全部 `claim_locked`（全量回归表现为 `providers-claim` 间歇失败 315/316）。现已改为：同进程残留（持有者 pid 是本进程且本进程未持有）立即自愈接管；持有者进程已不存在则直接清理重抢，不再干等 mtime；同进程嵌套重入直接放行；活进程持有仍拒绝。已由 `r08-guard-residue` 五项用例钉死。

### 第二次可靠性加固（R01-R07）

- **R01 引擎状态显式化**：删除「靠 notes 包含『跳过』反推状态」的旧逻辑。所有引擎返回结构化 `{status, error:{code,message}}`，状态取 `complete / partial / skipped / failed / timeout`；HTTP 500 → `failed/HTTP_ERROR`、JSON 解析失败 → `failed/PARSE_ERROR`、请求超时 → `timeout`、未配置 → `skipped`；缺失或未知状态一律按 `failed` 处理。新增 `computeTurnStatus` 把「单引擎结果」与「整轮完整性」分开：任一启用引擎 failed/timeout → 整轮 failed，有 partial/skipped → 整轮 partial，只有整轮 complete 才参与自动关闭；单引擎失败不丢弃其他引擎已成功的结论。已实现、已测试（`r01-engine-status`，11 条）。
- **R02 过期审查隔离**：有效性判断前移到所有状态变更之前。`reviewInvalidReason`（content_changed / superseded_by_newer_turn）在写入 Finding 前执行，写入后再次确认；新增 `withFileLock` 以 `repo::file` 为键把「判定 → 写入 → autoResolve → 规则回灌」串行化为临界区，消除检查与写入之间的竞态。过期回合只保存审查记录与诊断信息，不创建、不更新、不关闭、不重开任何 Finding，也不回灌规则。已实现、已测试（`r02-stale-review`，5 条）。
- **R03 任务所有权强制双凭证**：完成回执、失败回执、心跳续租等一切修改任务状态或租约的接口，非 force 场景必须同时提供 `agent` 与 `claimToken` 且与当前有效领取记录严格一致；错误码区分 `missing_agent` / `missing_claim_token` / `not_owner` / `claim_mismatch`；任务被重新领取后旧 Token 一律拒绝；`force` 仅作为显式人工管理路径。已实现、已测试（`r03-ownership`，10 条）。
- **R04 审查序号持久化**：`_replay` 从 Finding `lastSeenSeq`、Finding 原值、Change `seq`、Change `lastSeenSeq` 四类历史来源取最大值恢复 `_seq`，保证重启后 `nextSeq() > maxHistoricalSeq`，新审查不会被误判为过期；历史缺 seq、空 Store、损坏记录均有兜底。已实现、已测试（`r04-seq-persistence`，6 条）。
- **R05 验证闭环收紧**：任务要求验证时，必须 `verificationId` 存在、记录真实存在、`record.taskId` 与当前任务一致、`status` 严格等于 `passed`、存在有效最终 Commit 且与记录 Commit 一致；`skipped / failed / timeout / cancelled / unknown` 一律不通过，不再把 skipped 当 passed；任务自身声明必须验证时不受全局 `requireVerification=false` 覆盖；无验证命令时明确报告无法验证而非伪造通过。已实现、已测试（`r05-verification-gate`，10 条）。
- **R06 Hash 缺失保守处理**：自动关闭要求两侧 Hash 同时存在且明确不同（Finding Hash 与 Change Hash 任一缺失即终止判断），Hash 不同只是必要条件，仍需满足整轮 complete、回合最新有效、覆盖行数非零等原有条件。已实现、已测试（`r06-hash-guard`，6 条）。
- **R07 Provider 与 Worktree 执行上下文**：`renderWakePrompt` 下发完整任务提示（任务 ID、任务正文、Worktree 路径、约束），不再只传标题；`runDetached` 支持 cwd，claude-code 与 codex 强制把 cwd 设为任务 Worktree；未绑定 Worktree 或目录不存在 → `worktree_missing`，Worktree 被其他任务占用 → `worktree_conflict`，不默认回退主仓库；Trae 以打开任务文件方式启动时无法强制 cwd，已在 `providerExecutionContext` 如实标注该限制，未宣称实现强制隔离。已实现、已测试（`r07-worktree-context`，7 条）。
- **领取竞态加固（附带根因修复）**：移除 `<id>.claim.lock` 自旋锁（残留即永久 `claim_locked`），改为 `wx` 排他创建 + 临时文件 rename 原子替换 + 回收路径 `withReclaimGuard` 串行化，消除「两进程各写一份并都认为领到手」的重复领取窗口。已实现、已测试（`p0-dispatch`、`providers-claim`、`r03-ownership`）。

### 安全性修复（P0）

- **Findings 自动关闭误判**：`autoResolve` 现在要求「来源引擎本轮 complete + 代码内容哈希相对首次出现已变化 + 原问题行落在本轮检查范围内」三条同时成立；blocker / major 只转 `pending_verification`，不再直接置 `fixed`；超时、跳过、失败、LLM 抖动抑制、来源未知、外部通道（assistant 等）注入的意见一律不参与自动闭环。已实现、已测试（`p0-consistency`、`engines-findings`、`p2-e2e-collab`）。
- **审查版本一致性**：每次审查记录 `contentHash / baseCommit / headCommit / seq`，旧版本结果返回时标 `stale`，不覆盖最新结论、不关闭意见。已实现、已测试（`review-stability`）。
- **默认 API 鉴权**：`security.requireAuth` 默认 true，本机生成 token，校验 `x-zonghen-token` / `authorization`；CORS 不开放全来源，非法 Origin 直接拒绝。已实现、已测试（`p1-http-security`）。
- **任务原子领取**：以 `.claim.json` 独占创建（`wx`）实现，禁止「先读后写」竞态，已存在即 `already_claimed`。已实现、已测试（`p0-dispatch`、`providers-claim`）。
- **回执所有权**：只有当前领取者可收口，校验 `claimToken`，重复回执幂等，`verificationId` 需真实存在。已实现、已测试（`p0-dispatch`、`p1-verifications`）。
- **旧任务与过期结果隔离**：租约超时后经 `recovery.js` 判定可回收才重派，旧 Agent 复活提交会被拒绝。已实现、已测试（`p0-lease`、`p1-recovery`）。

### 协作能力（P1）

- 任务状态机 `tasks.js`：12 个状态、`TASK_TRANSITIONS` 白名单、`task-events.jsonl` 事件重放。已实现、已测试（`p1-tasks`）。
- Lease 与心跳：`leaseExpiresAt / heartbeatAt`，`POST /api/dispatch/heartbeat` 续期。已实现、已测试（`p0-lease`）。
- 保存防抖：新增配置 `review.debounceMs`（默认 2000ms，0 关闭），同文件窗口内只审最后一次，正在跑的版本不打断。已实现、已测试（`p1-review-debounce`、`p1-review-queue`）。
- 修复轮次上限：新增配置 `review.maxRepairRounds`（默认 3），`store.bumpRepairAttempt` 计数，超限返回 `409 repair_rounds_exceeded` 并转人工，`force` 可显式越过；预览不计轮次。已实现、已测试（`p1-repair-rounds`）。
- Worktree 与任务强制绑定：任务分支 + 任务工作区落台账，回收有据。已实现、已测试（`p1-worktree`、`worktree`）。
- 独立审查上下文：审查侧只读 Commit / Diff / 被改文件 / 关联文件 / 项目规则，不读编码 Agent 完成说明。已实现、已测试（`p2-e2e-collab`）。
- 审查侧 13 项结构化上下文：`context.js` 按项目与仓库、分支、基准 Commit、当前 Commit、修改文件、Diff、变更处代码、所在符号、相关调用方、相关测试、项目编码规则、历史未关闭意见、上一次审查结论逐项采集，缺失项分 `empty`（查了没有）与 `unavailable`（取不到），仓库事实走只读 git 命令并带短缓存；渲染按核心优先裁剪，预算不足明确标注「上下文未完整」，全部仓库文本作为不可信数据传入并禁止覆盖系统规则。已实现、已测试（`p2-context-structured`）。
- 任务级最大并发闸门：新增 `concurrency.js` 与配置 `budget.maxConcurrentTasks`（默认 4）、`budget.taskWaitTimeoutMs`（默认 30000ms），与 LLM 并发 `maxConcurrentLlm` 分开计数；超限排队、队列满或等待超时返回 `taskGateBusy` 并在结果与台账写入 `degradedReason`，不静默放行；`queueSnapshot().tasks` 暴露闸门状态。已实现、已测试（`p2-concurrency-gate`、`p1-review-queue`）。
- 审查意见标准结构：新增 `FINDING_STANDARD_FIELDS`（17 项）与 `normalizeFindingShape`，补齐 `findingId / title / description / lineStart / lineEnd / evidence / reproduction / impact / recommendation / sourceEngine / firstSeenAt / lastSeenAt` 等字段；新意见落盘前归一化，旧记录回放时内存派生且不回写磁盘，指纹去重口径、一键修复指令与规则回灌行为保持不变。已实现、已测试（`p2-finding-standard`）。

### 工程能力（P2）

- 统一事件 `events.js`、健康快照 `health.js`（Daemon、队列、活跃与过期任务、引擎、最近验证）。已实现、已测试（`p1-recovery`）。
- 成本账本 `cost.js`：区分已统计 / 未统计 / 估算，按 Agent、Provider、Model 汇总。已实现、已测试（`p1-costs`）。
- 验证记录 `verifications.js`：`verificationId / commit / commands / exitCodes / stdout / stderr / duration / status`。已实现、已测试（`p1-verifications`）。
- Electron 安全：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、限制新窗口与导航。已实现，未做自动化攻击用例。
- 端到端协作测试 `p2-e2e-collab`：派单 → 领取 → 落盘 → 独立审查发现问题 → 回执关不掉问题 → 同版本复检不关闭 → 无关行改动不关闭 → 真修复后 blocker 转待验证。已实现、已测试（本地可控适配器）。
- 文档同步：`README.md`、`ARCHITECTURE.md` 按实际代码重写接口表、配置项与判定口径，并标注已知限制。已实现。

### 已知限制

- 端到端测试使用本地可控适配器，真实外部 Agent（Trae / Claude Code / Codex）的人机链路仍需人工实测。
- LLM 层未配置 Key 时标 `skipped`，只跑规则与 linter，不算审查通过。
- 同一文件被多任务同时修改时只做提示与串行调度，不做自动合并；主分支合入需人工或显式授权。
- 单机单 Daemon 部署，未做多机 / 多进程协调。
- 前端视觉未引入自动化视觉回归，最终外观以浏览器实测为准。

### 尚未实现（明确不在本版本承诺范围）

- 多机协同与远程 Agent 调度。
- 自动合并、自动向主分支提交。
- 独立修复任务队列的图形化编排（当前通过审查意见 + 派单接口组合完成）。
