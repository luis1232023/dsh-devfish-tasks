# DevFish 任务台（@local/dsh-devfish-tasks）

把微信当任务信箱，**同时保留聊天**：小问题当场答，明确的大任务入队后**每个任务开一个独立会话**并行执行；结果按重要性分流：重要的即时推、用户等的短窗合并、例行进摘要、无变化归档；失败/审批/卡住仍即时提醒。
**不修改 `@xmanrui/dsh-im`**，只调它公开的 `ctx.dshIm.send()` 和 DSH 的 `ctx.schedule`。

完整设计见 [docs/DESIGN.md](docs/DESIGN.md)，分流规则见 [docs/ROUTING.md](docs/ROUTING.md)。

## 模型

```
微信入站 → 同一会话
  ├─ 普通消息 → 直接回答
  └─ /task xxx → task_command 建任务
                    │
                    ▼
              立刻派发一次性调度（after 2s，target=new）
                    │
                    ▼
              新会话（cwd=default-workspace，一任务一会话，并行）
                    │ task_claim(id) → 执行 → task_finish
                    ▼
              digest_queue（SQLite，持久化）→ 约 2 小时/安静时段后合成一条摘要
                    │
                    ▼
              ctx.dshIm.send() → 微信收到一条「任务摘要」
```

执行过程留在各自会话，不推微信。`task_finish` 的成功结果进入摘要队列（默认不逐条即时推）；`task_fail`、审批请求/超时、看门狗仍即时推。`wechat_test_notify` 是主动直发工具，不受摘要延迟影响。

## 通知分级与个人助手记忆（v0.16.0）

### 通知策略闸门（`lib/notification-policy.mjs`）

`task_finish` 除了 `id / resultSummary / resultPath`，还接受工人的通知判断：`suggestedLevel`（now / soon / digest / silent）、
`needsAction`、`impact`（production / customer / money / data / security / none）、`uncertain`、`userWaiting`、`why`、`nextStep`。
最终档位由策略闸门决定，工人的建议不是最终结果：

- **now 即时推**：需要用户决定/操作、影响生产/资金/客户/数据/安全、结果异常或不确定、或旧工人未传结构化字段但任务标题/正文明显涉及生产/上线/发主分支/回滚/删库。硬信号会自动覆盖工人建议的 digest/silent。
- **soon 短窗合并**：用户正在等的普通结果；默认 `soonCoalesceSeconds=120` 秒内合成一条「⏱ 进展」，不逐条刷屏；不受摘要安静时段限制（它比摘要高一档）。
  S1 01.1 起按**固定窗口批次**（`lib/delivery/batch.mjs` + `soon_batches` 表）发：首项到达时开窗并固定
  `closes_at`，后来同桶（owner / channel / account / target / thread / level / privacy）的项只加入、
  不推迟首项；窗口左闭右开，到期或满 `soonMaxItems` 条关窗，同一批只发一条并共用回执。
  不同 target 不能合批；重启不丢窗口，也不重发已发批次。
- **digest 摘要**：确定的例行成功，沿用原 `digest_queue`（默认约 2 小时、安静时段 22:30–08:00 延迟到 08:00 后）。
- **silent 只归档**：工人明确建议 `silent` 且没有任何硬信号；不推送，只写 `notification_decisions` 与任务流转，`/task show` 可回查。

每次 `task_finish` 都写一条 `notification_decisions`（档位、理由、工人原始建议、影响面、送达状态），方便回放和以后调策略。
旧配置 `digestNotifications=false` 仍然兼容：摘要档会立刻推送。

### 记忆学习（`lib/memory-store.mjs`，SQLite 表 `memory_items` / `memory_evidence` / `feedback_candidates`）

- **核心偏好常驻上下文**：`global` 作用域、`preference/procedure` 类型且 `confirmed/habit` 置信度的记忆，每次组装微信会话系统提示时编译成约 900 字以内的「已学到的协作偏好」块；记忆一改，下一次对话即生效，无需重启。
- **显式反馈立即记**：用户说“以后这种别推/发布完成立刻告诉我/周报放摘要就行”时，主会话助手调用 `memory_remember`，规则、原话证据、作用域立即落库；同一条记忆按 `owner_id + scope + type + key` 定位，A/B 两个项目的同一 key 可并存，同一 `key` 新说法只替代同作用域的旧说法（旧条目保留为历史）。替换与证据写入同一事务；不同日期的独立证据才会把 `confirmed` 升为 `habit`，同一 sourceRef 的证据重放只算一次。
- **查询与遗忘**：`memory_search`、`memory_forget` 工具；用户可直接发 `/task memory` 查看，`/task memory forget <编号>` 删除（标记 deprecated 并留证据）。按 `key` 忘记需带 `scope`（必要时 `type`）；同 key 多作用域未指定时拒绝歧义，不误删别的项目。
- **反馈候选自动采集**：只收集 **dsh-im 明确绑定为微信会话**（与系统提示注入同一 `describeConversationSync` 判定）且带纠正/偏好线索的用户原话进 `feedback_candidates`；未分类/伪造会话、Web 会话、工人提示词、`/task` 命令、普通闲聊不采集，不做全量聊天流水。
- **夜间反思（S1 01.3 起只建议）**：插件借助 `ctx.schedule` 幂等创建每天 `reflectionTime`（默认 03:40 Asia/Shanghai）的整理任务。它调用 `memory_reflection_brief` 读取最近 24h 通知决策、任务结果、当前记忆和反馈候选；**`memory_remember` 只能用 `confidence=hypothesis` 记录建议，不覆盖/二次确认已有 `confirmed/habit` 记忆，也不能升成 habit**（store 层对 `sourceRef=reflection:*` 强制此规则）。处理后用 `memory_reflection_ack` 确认候选；不向用户发消息。`memoryReflection=false` 可关闭。
- **初始偏好**：首次迁移写入 3 条来自 2026-12-27 用户明确纠正的偏好（生产发布即时、例行成功摘要/归档、安静时段只压例行摘要），带原话证据；之后由用户反馈继续修正。
- **每周复盘**：幂等创建每周日 `weeklyReviewTime`（默认 10:00:00 Asia/Shanghai）的「协作习惯周复盘｜每周日」任务；调用 `notification_insights` 取确定性指标、`memory_reflection_brief` 取 7 天记录，生成 300–600 字手机可读周报，经 `wechat_test_notify` 发给用户并邀请纠正；若 7 天没有任何通知记录和记忆变化则不发。`memoryWeeklyReview=false` 可关闭。
- **运行指标**：`notification_insights` 工具、`/task insights [天数]` 命令、`GET /api/wechat-tasks/insights?days=7`（JSON 含 `text`）输出：档位分布、送达/失败/及时率（即时默认 300 秒内算及时）、需要用户行动数及是否即时告知、短窗/摘要消息条数与合并前项数、即时打断次数、归档数、反馈候选、疑似“该推没推/漏发”措辞条数、记忆新增/再确认/稳定习惯数。所有数字来自确定性统计，不交给模型估算。
- **记忆查看接口**：`GET /api/wechat-tasks/memory` 返回生效偏好（id/key/type/scope/confidence/证据数/时间），供侧边栏或排查使用。

### 通知降噪（v0.14.0 保留）

- **先回答，不拟建**：没有 `/task` 时默认直接回答。只有用户明确要求后台执行，或给出足够清楚、确实需要改代码/长测试的独立执行目标，才直接 `task_create`。普通问题、只读分析、方案讨论不再被“要读多个文件/产出文件”触发成草稿；默认模式不再向模型暴露 `task_propose`。
- **兼容草稿自动过期**：显式设置 `triageRequireConfirm: true` 才保留“拟建→确认”；未确认草稿超过 `proposalTtlMinutes`（默认 120 分钟）由后台静默标记取消，不再长期占卡片或统计。
- **成功进摘要**：`task_finish` 把结果写入 `digest_queue`，默认每 120 分钟由插件汇总最近 5 项（每项摘要截到 160 字 + 产物路径），完整结果用 `/task show T-xxxx` 回查。旧的正确结果不会因摘要截断丢失，数据库仍保留全文。
- **即时例外**：`task_fail`、审批请求、审批超时、看门狗保持即时推送；审批仍然是阻塞决策，不应进摘要。
- **安静时段**：默认 `22:30–08:00` 只推迟成功摘要，不推迟失败/审批/看门狗。把 `digestQuietStart` 或 `digestQuietEnd` 设为空字符串即可关闭安静时段。
- **投递可靠性**：摘要仍复用原有 outbox（30s/60s/120s 退避，3 次）。摘要在成功发出或交给 outbox 后离队；交给 outbox 的整条摘要不会再从摘要队列重发，避免重复。`digestNotifications: false` 可回退旧版逐条即时推送成功结果。
- **边界**：`@xmanrui/dsh-im` 自身的忙时回执（“已排队，等待前序消息处理。”）和“已开启新会话”提示由第三方 IM 适配层发送，本插件不修改第三方包，无法静默；需要在上游加通知策略开关。

## 命令

| 命令 | 作用 |
|---|---|
| `/task <描述>` | 建任务并派发 |
| `/task list` / `/task list all` | 列未完成 / 连已完成 |
| `/task show T-0007` | 详情与流转 |
| `/task add T-0007 <补充>` | 追加说明 |
| `/task cancel T-0007 <原因>` | 取消 |
| `/task drafts` | 列待确认草稿 |
| `/task confirm T-0007` | 确认草稿并派发 |
| `/task discard T-0007` | 丢弃草稿 |
| `/task memory` | 查看当前生效的协作偏好与证据数 |
| `/task memory forget <编号>` | 忘掉某条记忆 |
| `/task insights [天数]` | 查看最近 N 天通知与记忆运行指标（默认 7，最多 90） |
| `/task help` | 用法 |

解析在插件里做（`task_command`），模型只负责转发原文。

## 图文命令

`/task` 支持同时带图片/文件，可多张：

```
/task 把这两张图做成 logo    [图片1] [图片2]
/task                        [图片1]        ← 只有图也行，自动命名“图片任务（N 张）”
```

链路：

1. 模型把 `<dsh_im_files>` 里的文件**绝对路径**放进 `attachments` 传给 `task_command`
2. 插件把这些文件复制进工人工作区 `.tmp/wechat-tasks/`（原文件保留不删），命名带任务号前缀
3. 任务行记 `attachments_json`；工人提示词里列出可读路径
4. 工人用 `read_image` / 读文件工具直接处理

为什么必须复制：入站附件在 IM 工作区（`~/.dsh/im`），工人会话的工作区是 `dispatchCwd`，
不复制过去工人读不到，越界读取还会触发审批。

## 发件箱（outbox，S1 01.2）

每次外发（成功 now / soon / digest、失败、审批、看门狗、周报/测试）都**先登记后发送**：

- `outbox` 是投递意图/批次：`pending → sending → accepted | pending(退避) | failed | unknown | blocked`，
  每次领取登记 `attempt_id` 到 `outbox_attempts`；`outbox_items` 记录 `decision_id`、`queue_kind/queue_id` 等成员。
- 只有 `{sent:true}` 记 `accepted`（平台已受理，不等于已读）。明确 `{sent:false}` / `bot-not-connected`
  这类可恢复未受理才按 **30s / 60s / 120s** 有限退避，最多 `notifyRetryMax` 次；配置/目标问题 `blocked`。
- **超时、`delivery-failed` 等不可安全细分的异常 → `unknown` 冻结，不自动重发**；进程在 `sending`
  中途退出，重启后也转 `unknown`（不会重置回 `pending`）。
- 回填按 `outbox_items.decision_id` 精确更新通知决定，并同事务更新 `soon_queue` / `soon_batches` / `digest_queue`
  及统计；不再按“任务最新决定”回填。只有 `sent` 才算已告知，`queued_outbox` 不算及时告知。
- 任务详情的「流转」里能看到 `notify-queued → notify-sent` 或 `notify-failed`。

## 任务报告与取消边界（S1 01.4）

- `task_claim` 成功会返回 `claimToken=<uuid>`（本次认领的归属凭证）。`task_finish` / `task_fail` 必须带
  `claimToken`，且任务必须是 `running`、凭证等于当前 `tasks.claim_token` 才生效。租约过期被重新认领后旧 token 立即失效。
- **未认领的 pending 任务、缺凭证/错凭证（旧版工人）的回报不改任务状态、不触发通知**：只写入
  `task_pending_reports`（原因 `not-running` / `missing-claim-token` / `claim-token-mismatch`）并记
  `report-pending-verification` 事件，`task_get` 显示「待核对回报」。
- `task_cancel` 立即：拒绝并清理该任务的待决审批（晚到的 `task_decide` 返回没有等待审批）、作废未发出的
  审批/通知卡（outbox `pending → cancelled`、soon/digest 队列 `pending|queued → cancelled`、对应决定标 `cancelled`）、
  清空 `claim_token`。取消后的 `task_finish` / `task_fail` 被拒绝，旧批准/拒绝无效。
- 写模式工人提示不再给出自动 Git 分支/暂存/提交/合并流程；未经用户当次明确授权，只交 diff/补丁，是否提交、合并、推送由用户决定。

## 重复任务去重

同一标题 + 未完成（pending / running）+ 10 分钟内 → 不重复创建，直接回：

```
T-0007 已在进行中（同一任务），未重复创建。
```

避免连发同一个 `/task` 建出一堆任务；任务完成后同名可以再建。

## 审批转发（任务会话）

任务会话卡在审批时，插件在 `approval/request` 瀑布链的**最外层**（`prepend`）接住，推微信：

```
⚠️ T-0045 请求审批
工具：pwsh
原因：...
回复「批准 T-0045」或「拒绝 T-0045」，10 分钟内有效；超时按拒绝处理。
```

- 用户回「批准 / 拒绝 T-xxxx」→ 主会话模型调用 `task_decide` → 放行或拒绝这次操作
- 必须先于 `@xmanrui/dsh-im` 和 Web 客户端的 `approval/request` 处理器：后两者可能在等 GUI/IM 回复时一直不调用 `next()`，导致任务审批永远到不了微信
- 非任务会话（主微信聊天等）不做拦截，原样 `next()` 交回原生链路
- 跳过原因（工具过滤 / 已有待决 / 任务不在运行）写进 `task_events` 的 `approval-skipped`
- 改完 `index.js` 需要重载插件（停用再启用 `dsh-devfish-tasks`）才生效

## 工具

| 工具 | 用途 |
|---|---|
| `task_command` | `/task` 命令唯一入口 |
| `task_create` / `task_append` / `task_list` / `task_get` / `task_cancel` | 任务读写 |
| `task_claim` | 认领（可指定 `id`）并置运行中，带租约；返回本次 `claimToken` |
| `task_finish` / `task_fail` | 终态 + 回推微信；必须带当前 `claimToken`（否则只记待核对） |
| `task_ack_input` | 当前执行者确认已读 `task_append`/`/task add` 的补充输入（推进 consumed_seq）；未确认前 `task_finish` 会被拦 |
| `task_pause` / `task_resume` | 暂停/继续任务；暂停会作废待决审批并拒绝认领/完成，继续给运行中任务续租 |
| `task_decide` | 回填审批；S2 起必须带微信审批消息里的 `code`（或 `requestId`），一次性且绑定当前 Run/基线/候选头 |
| `wechat_test_notify` | 验通知链路 |
| `memory_remember` / `memory_search` / `memory_forget` | 个人助手记忆的记住/检索/遗忘（用户明确纠正时由主会话调用） |
| `memory_reflection_brief` / `memory_reflection_ack` | 夜间记忆整理任务的简报与候选确认 |
| `notification_insights` | 通知与记忆运行指标（周复盘的确定性数字来源） |

## 界面

侧边栏「DevFish 任务台」→ 任务卡片：

- 状态色点、任务号、状态、更新时间、标题；点标题展开正文/结果/错误
- 按钮：**看工人会话**（跳该任务自己的会话）、**取消任务**、**重试**、**复制详情**
- 3 秒轮询 `/api/wechat-tasks/tasks` 只读本地投影：明示派发状态（已派发 / 已提交调度等待绑定 /
  未派发（执行器不可用或自动派发关闭）/ 派发失败）和最近通知状态（已排队 / 已受理 / 待核对 / 已归档…），
  按钮按 `availableActions` 显隐；列表请求不再逐条 `schedule.view`。

关掉界面：删掉 `package.json` 的 `dsh.client` 段后重装。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `botId` | — | 机器人标识（非密钥） |
| `targetId` | — | 投递目标 id（设置页生成） |
| `leaseMinutes` | 30 | 认领租约 |
| `dispatch` | true | 建任务即派发独立会话 |
| `dispatchCwd` | — | 工人会话工作目录 |
| `dispatchPreset` | standard | 工人会话 preset |
| `dispatchDelaySeconds` | 2 | 派发延迟（最小 1） |
| `modelPolicy` | null | 自动模型规则：`{ rules: [{ when: { kind, minPriority }, provider, model, reasoningEffort? }] }`；task_create 时匹配第一条并快照；未配置/未命中/分类不清楚都继承 DSH 默认模型；无手工选模型项 |
| `dispatchLookupSeconds` | 30 | 后台补查“未绑定会话”的活跃任务的间隔（秒，最小 0.05；只查未见 session 的活跃项） |
| `dispatchLookupLimit` | 5 | 每轮后台补查最多几条未绑定任务 |
| `worktreesRoot` | `<dshHome>/worktrees/dsh-devfish-tasks` | 每个 Run 的独立 worktree 根目录；仓库由 `task_create({repoPath?})` 目录在运行时识别，不需要在插件配置里注册 |
| `attachmentsRoot` | `<dispatchCwd>/.tmp/wechat-tasks` | 附件暂存目录，必须在工人工作区内 |
| `routingPrompt` | true | 仅对微信通道（`weixin`）绑定会话注入 `/task` 分流规则；Web / 桌面会话不注入。设 false 完全关闭 |
| `triageRequireConfirm` | false | 默认直接回答/明确执行请求直接建任务，不自动拟建；仅显式 true 开启兼容的“拟建→确认”模式 |
| `proposalTtlMinutes` | 120 | 兼容模式下未确认草稿的存活分钟数，超时静默取消 |
| `digestNotifications` | true | 成功结果进摘要队列；false 回退旧版逐条即时推送成功结果 |
| `digestIntervalMinutes` | 120 | 成功摘要最早从入队起的等待分钟数；0 表示到期后下个扫描周期就发 |
| `digestMaxItems` | 5 | 每条摘要最多带几项任务，剩余项下批继续 |
| `digestSummaryChars` | 160 | 每项摘要最多显示字符数（完整结果仍在库内） |
| `digestQuietStart` / `digestQuietEnd` | 22:30 / 08:00 | 安静时段只延迟成功摘要；任一设为空字符串可关闭 |
| `digestSweepSeconds` | 30 | 摘要投递扫描周期（秒） |
| `defaultSuccessLevel` | digest | 工人没有明确建议时的默认成功档位：digest 或 silent；硬信号仍自动升 now |
| `soonCoalesceSeconds` | 120 | 固定窗口秒数（首项开窗、后来项不推迟；0 = 立即关窗，最小 0） |
| `soonSweepSeconds` | 5 | 短窗队列扫描周期（秒，最小 0.05） |
| `soonMaxItems` | 5 | 每个固定窗口最多几条；满即关窗，后来项开下一窗 |
| `memory` | true | 启用个人助手记忆、记忆工具与上下文注入 |
| `memoryReflection` | true | 启用夜间记忆整理定时任务（需要 `schedule` 服务） |
| `reflectionTime` | 03:40:00 | 夜间记忆整理时间（Asia/Shanghai，可写 HH:MM 或 HH:MM:SS） |
| `memoryWeeklyReview` | true | 启用每周日协作习惯复盘（生成周报并经 `wechat_test_notify` 发送；无记录不发送） |
| `weeklyReviewTime` | 10:00:00 | 每周日周报时间（Asia/Shanghai，可写 HH:MM 或 HH:MM:SS） |
| `insightsTimelySeconds` | 300 | 即时通知在多少秒内送达算“及时”（指标口径） |
| `allowRepoWrites` | false | 允许工人修改 `myprojects/` 代码；未经用户当次明确授权不得自动 Git 暂存/提交/合并/建分支，默认交 diff；推送前须用户确认 |
| `approvalForward` | true | 任务会话审批转发到微信，用户回「批准/拒绝 T-xxxx」由 `task_decide` 回填 |
| `approvalTimeoutMinutes` | 10 | 审批等待时长，超时按拒绝处理 |
| `approvalTools` | 空 | 空=所有工具审批都转发；列工具名则只转发这些工具 |
| `leaseRenewMinSeconds` | 60 | 工人会话有动静时滑动续租的最小间隔（秒，最小 5） |
| `stuckWatchdog` | true | 心跳超过 `stuckAfterMinutes` 没动就推微信提醒 |
| `stuckAfterMinutes` | 5 | 看门狗判定卡住的阈值（分钟） |
| `stuckSweepSeconds` | 60 | 看门狗扫描间隔（秒） |
| `stuckRenotifyMinutes` | 30 | 同一任务重复提醒的最小间隔（分钟） |
| `notifyRetry` | true | 通知发送失败进 outbox 自动重试 |
| `notifyRetryMax` | 3 | 最大重试次数，超过标记 `notify-failed` |
| `notifyRetryBaseSeconds` | 30 | 退避基数：30s / 60s / 120s |
| `notifyRetrySweepSeconds` | 15 | 后台扫描间隔 |
| `dedupe` | true | 同标题未完成任务不重复创建 |
| `dedupeWindowMinutes` | 10 | 去重时间窗口（分钟） |
| `dbPath` | `~/.dsh/integrations/dsh-tasks/tasks.db` | 任务库 |

S0 基线（0.16.0）起，bundle 的 `cordis.patch.yml` 只保留安全缺省：不含 `botId` / `targetId` /
`dispatchCwd`，且 `dispatch:false`、`allowRepoWrites:false`。设备和本机授权设置放到本机 profile 的
`cordis.patch.yml`，用同 `id: dsh-devfish-tasks` 覆盖。Loader 的 `config` 是整份替换不是深合并，
覆盖时要把该行需要的字段写全。只读健康投影：`node scripts/s0-health.mjs`；基线见
`docs/S0-BASELINE.md`，契约清单见 `docs/S0-CONTRACT.md`。

### 自动模型策略 `modelPolicy`

**插件默认使用 DSH 默认模型，不配置默认模型。** 在 DevFish 任务台列表顶部点「模型策略」可打开配置页，
模型下拉选项来自 DSH 已配置的模型；规则包含 `kind`（可逗号分隔多个）/ `minPriority` / 模型 / 可选 reasoning。
保存通过 Host configEditor 写回当前 profile。

```yaml
modelPolicy:
  rules:
    - when: { kind: code }
      provider: <provider>
      model: <model>
      reasoningEffort: high          # 可选
    - when: { kind: [research, writing] }
      provider: <provider>
      model: <model>
    - when: { minPriority: 8 }
      provider: <provider>
      model: <model>
```

- 只在 `task_create` 时按 `kind`（字符串或数组）/ `minPriority` 匹配第一条规则并写入任务快照；**没有任务级手工选模型参数**。
- 任务已有快照后修改配置不会改已建任务；重试仍是该任务原模型。
- **没有规则命中、任务分类为空或不清楚 → 不写模型快照 → 继承 DSH 当前默认模型**（没有插件级 default 覆盖）。
- 命中后派发改为：`sessionController.create` 建 worker Session → `agent.model.select` 只改该 Session 的模型 → `schedule.create(target:{kind:'session'})` 投 prompt。
- 配置了规则但当前 DSH 没有 `sessionController` 服务、模型不可用或 Agent 无法选模型时，派发失败并记录 `dispatch-failed`，不会悄悄用默认模型冒充。

## 接口（本机回环、无鉴权）

```
GET  /api/wechat-tasks/tasks?status=&limit=
GET  /api/wechat-tasks/messages?limit=
GET  /api/wechat-tasks/insights?days=7
GET  /api/wechat-tasks/memory
POST /api/wechat-tasks/action   {"id":"T-0007","action":"cancel"|"retry"}
```

`GET /api/wechat-tasks/tasks` 的每个 task 保留旧字段（`id/status/workerId/sessionId/...`），并新增：
`dispatchId`、`dispatchState`（`bound/requested/pending/unavailable/disabled/failed/unknown`）、`dispatchLabel`、
`deliveryState`（最近一条 `notification_decisions.delivery_status`，如 `sent/queued_outbox/unknown/archived`）、
`deliveryLabel`、`deliveryAt`、`availableActions`（`confirm/cancel/retry`）。
S1 01.5 起列表只读 `tasks.worker_session_id / dispatch_state` 等本地列；未绑定会话的活跃任务由后台
`lookupUnboundTaskSessions` 按 `dispatchLookupSeconds` 补查并写回，已绑定/终态/历史任务不查。

## 注意

- **投递目标不要开「会话双向同步」**，否则工人会话的最终回答会和 `task_finish` 的推送重复。
- 新会话创建有节流（DSH `newSessionIntervalSeconds` 默认 60 秒），密集建任务时会排队。
- 改 Host 代码（`index.js`）只需重载插件；改客户端（`client.js`）要重装 + 刷新页面。
