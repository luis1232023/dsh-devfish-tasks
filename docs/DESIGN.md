# DevFish 任务台 · 方案设计

> 状态：已实现、已安装、已迭代。
> 变更：v1.1 改为「`/task` 命令优先」；v1.2 改为「一任务一独立会话」；v1.3 补齐实现细节、验证记录与运维说明；**v0.14.0 默认不再自动拟建，成功结果改为摘要队列（见 README 的通知降噪与 ROUTING.md；下方 4.4/4.5/10.1 已同步为当前行为）**。

## 1. 目标与约束

**要同时满足两件事**：

1. 微信还是聊天窗口——小问题当场答，不变成"填工单"
2. 大任务异步执行——每个任务独立会话、可并行、可追溯、完成回推

**硬约束**：

- 不修改、不 fork `@xmanrui/dsh-im`，只用它公开的服务
- 不改 `myprojects/` 下任何仓库（只读）
- 微信侧不出现执行过程（日志、代码片段、重试细节）

## 2. 已核实的事实基线

| 事实 | 怎么核实的 |
|---|---|
| dsh-im 5.11.0 支持主动投递（9 渠道） | 读 `PROACTIVE_DELIVERY.md` |
| `POST /api/dsh-im/delivery/messages` 已注册 | `GET` 返回 405 + `allow: POST` |
| 投递需要 `botId` + `targetId` | 实测 `unknown-target` / `sent:true` |
| 微信入站 `source.rpcId = "weixin-<uuid>"` | 解压 session 日志样本 |
| **未识别的 `/xxx` 会原样交给模型** | dsh-im 分发链 `Ba()` 首行 `if(!cL(n)) return null` |
| 内置命令集 | `/new /history /stop /compact /clear /status /help /m /menu /steer /send /cancel /session /preset /workspace` |
| **DSH 有 `ctx.schedule` Host 服务** | `dsh-schedule` 的 `ScheduleService`，`create({title,prompt,timing,target})` |
| **timing 立即执行写法** | `{ kind:'after', after_seconds: N }`（N 为正整数） |
| **target 每任务新会话写法** | `{ kind:'new', create:{ cwd, agentPreset } }` |
| **`new` 目标有节流** | 调度配置 `newSessionIntervalSeconds` 默认 60 秒 |
| **客户端有会话跳转 API** | `uiWorkspace.openSession(sessionId)`（聊天页/子代理页在用） |
| 客户端槽位 | `main`、`sidebar.panellist`、`settings.section` |
| Electron 44 / Node 24.21，`node:sqlite` 可用 | 实测 `DatabaseSync` |
| 链接安装的插件不能裸 import `@deepseek-ai/dsh-tools` | 已改为按安装目录回退解析 |

## 3. 总体结构

```
                  ┌────────────── 微信 ──────────────┐
                  │ 对话入口        │ 结果通知出口     │
                  └───┬─────────────┴────────▲────────┘
       /task 开头 ────┤                      │
       普通消息 ──────┤                      │
                      ▼                      │
            ┌──────────────────┐             │
            │  agent turn      │             │
            │  /task → 转发工具 │             │
            │  普通 → 正常对话  │             │
            └────────┬─────────┘             │
                     │ 建任务                 │
              ┌──────▼───────┐               │
              │ tasks.db     │               │
              └──────┬───────┘               │
                     │ 立刻派发（每任务一条一次性调度）
              ┌──────▼─────────────┐          │
              │ 独立会话 × N        │──────────┘
              │ cwd=default-workspace │  task_finish
              │ 一任务一会话，天然并行 │
              └────────────────────┘
```

两条关键点：

1. **命令和普通消息走同一个入口**，命令只多一层确定性解析
2. **执行是任务驱动的**：建一个任务派发一个会话，没任务就什么都不跑

## 4. 触发：命令优先 + 自动兜底

### 4.1 为什么不用「判断大活」当主路径

"这是不是大活"依赖模型主观判断，换句话问就可能翻车；命令是**用户显式声明**，零歧义。
判断权交回用户：**什么时候异步，用 `/task` 决定。**

### 4.2 命令表

| 命令 | 作用 | 回复样例 |
|---|---|---|
| `/task <描述>` | 建任务 | `已登记 T-0007：检查 chat 页取消课程缺陷` |
| `/task list` | 列未完成 | 每行：编号 / 状态 / 标题 / 创建时间 |
| `/task list all` | 连已完成（最近 20） | 同上 |
| `/task show T-0007` | 详情 | 要求、执行者、尝试次数、结果/错误、流转 |
| `/task add T-0007 <补充>` | 追加说明 | `已追加到 T-0007` |
| `/task cancel T-0007 <原因>` | 取消 | `T-0007 已取消` |
| `/task drafts` | 列待确认草稿 | `待确认 N 条` |
| `/task confirm T-0007` | 确认草稿并派发 | `已创建 T-0007 并派发：<标题>` |
| `/task discard T-0007` | 丢弃草稿 | `T-0007 已丢弃。` |
| `/task help` | 用法 | 命令表 |

`/task list` 输出：

```
未完成 2 条
T-0007  运行中   检查 chat 页取消课程缺陷   今天 09:05
T-0008  待处理   生成周报                   今天 09:12
```

`/task show` 输出：

```
T-0007 [done] 检查 chat 页取消课程缺陷
要求：跑一遍 chat 回归，重点验取消课程
执行者：task-7（第 1 次）
结果：取消课程已按预期执行，未出现"更新课程"
产物：output/chat-reports/20261204/
创建：今天 09:05
流转：今天 09:05 pending → 今天 09:05 dispatched → 今天 09:06 running → 今天 09:12 done
```

### 4.3 命令解析下沉到代码

`/task` 是以**文本**到达模型的。若让模型自己解析，`/task cancel T-0007` 可能被理解成建任务。
所以解析在插件里做：

`task_command({ text })`

- 输入整条消息原文
- 正则切分子命令、任务号、原因
- 直接查库执行，返回格式化文本
- 未知子命令 → 当描述建任务；缺参数 → 返回用法
- **业务错误不抛异常**，一律转成一句人话返回（如 `任务 T-0001 已完成，无法取消`）

提示词只留一条硬规则：

> 任何以 `/task` 开头的消息，不要自己理解，直接调用 `task_command` 把原文传进去，原样回复它的结果。

### 4.4 自动兜底（次路径）

| 条件 | 行为 |
|---|---|
| 明确说「新建任务 / 后台跑 / 异步 / 做完通知我 / 挂机跑」 | 直接 `task_create` 入队 |
| 明确、自包含、确实要改代码或跑长测试/构建，关键要素齐全 | 直接 `task_create` 入队 |
| 纯问题、解释、方案讨论、只读分析、审查、总结、短文件产出 | **当前会话直接回答** |
| 可能值得后台做但用户没明确要求 | 最多正文末尾提一句可选；不建草稿、不占编号 |
| 关键信息不足 | 先用一句简短问题问清，不造空壳任务 |

**默认不自动拟建**：不再把普通问题变成「建/不用」的选择。只有显式配置 `triageRequireConfirm: true` 才暴露兼容的 `task_propose`，并且它只用于“用户明确要后台执行，但写入范围有实质歧义”的情况；未确认草稿 `proposalTtlMinutes` 后静默过期。

### 4.5 回执与结果

派活回执（尽量短）：

```
已登记 T-0007，完成后进入摘要。
```

成功完成不再逐条即时推：`task_finish` 写 `done` 并把成功结果入 `digest_queue`，后台默认约 120 分钟汇总一条：

```
📋 任务摘要 · 12-25 16:00
1. T-0007 · 检查 chat 页取消课程缺陷
   取消课程已按预期执行，未出现“更新课程”。（≤160 字）
   产物：output/chat-reports/20261204/screenshot-3.png
完整结果：/task show <编号>
```

失败、审批请求/超时、看门狗仍即时推送。`digestNotifications: false` 可回退逐条即时推成功；`wechat_test_notify` 始终直发。

失败推送：

```
❌ [T-0008] 失败
按方案阶段 2 生成课程

接口返回 500，重试 2 次仍失败。
```

## 5. 数据模型

库位置：`~/.dsh/integrations/dsh-tasks/tasks.db`（WAL）

```sql
tasks(
  id, created_at, updated_at,
  thread_key, origin_message_id,
  title, body, kind, priority,
  status,              -- pending | running | done | failed | cancelled
  attempts, lease_until, worker_id,
  parent_id, context_json,
  result_summary, result_path, error,
  dispatch_id          -- 派发出去的一次性调度 id，保证一任务只派发一次
)
task_events(id, task_id, at, from_status, to_status, note)
  -- to_status 除业务状态外，还可能是 dispatched / dispatch-skipped / dispatch-failed
messages(id, at, channel, session_id, thread_key, sender, raw_text, task_id, event_id)
```

`messages` 只在"这句话生成了任务"时写一条，不做对话存档。

## 6. 三个角色

### 6.1 入口 = 现有微信会话

不变。命令与普通消息都走同一个会话，不做路由分流。

### 6.2 登记员 = 同一会话里的行为约定

不新建会话、不改 preset。插件自己往系统提示注入一段规则（`ctx.systemPrompt.section()`），
但只对 dsh-im 绑定到微信通道（`weixin`）的会话生效；Web / 桌面会话不注入，避免分流规则误拦普通需求。`config.routingPrompt: false` 可完全关闭：

- 命令规则（见 4.3）
- 兜底规则（见 4.4）
- 「不要自己执行，执行是工人的事」

好处：重载插件即生效，不动用户的人格配置，也不用重启 DSH。

### 6.3 工人 = 每个任务一个独立会话

任务登记后，插件立刻用 `ctx.schedule.create()` 建一条**一次性调度**：

```js
schedule.create({
  title: '任务 T-0007',
  prompt: '你是任务工人…调用 task_claim(id=T-0007)…完成后 task_finish…',
  timing: { kind: 'after', after_seconds: 2 },
  target: { kind: 'new', create: { cwd: '…default-workspace', agentPreset: 'standard' } },
})
```

- `target.kind='new'` → 每次触发开**全新会话**
- `after_seconds=2` → 几乎立刻跑
- `kind:'after'` 是**一次性**调度，跑完自动结束，不空转
- `cwd` 指向默认工作区，任务之间互不干扰

派发结果记在 `tasks.dispatch_id`；有 `dispatch_id` 就不再派发。

工人提示词要点（自包含，因为新会话看不到微信聊天）：
任务编号、`task_claim(id)` 指定认领、完成调 `task_finish`、失败调 `task_fail`、
只读约束、缺信息时如实说明。

## 7. 执行模型：一任务一会话

| | 做法 | 理由 |
|---|---|---|
| 触发 | 建任务即派发 | 任务驱动，不是轮询；没任务时零开销 |
| 延迟 | 约 2 秒 | 不用等时间片 |
| 并发 | 任务间天然并行 | 每个任务各自一条调度、各自一个会话 |
| 隔离 | 一任务一会话一 cwd | 一个任务跑飞不影响别的 |
| 可介入 | 卡片「看工人会话」直达该任务会话 | 能看过程、能插话 |
| 重试 | 卡片「重试」→ 回 pending 并重新派发 | 失败/取消的任务可重来 |
| 节流 | `newSessionIntervalSeconds` 默认 60s | 大批量建任务时新会话创建被限速 |

**崩溃挂起**：任务会话若崩溃且没调 `task_finish`，任务停在 `running` 直到租约（30 分钟）过期，届时手动「重试」。

## 8. 通知规范

- 通道：`ctx.dshIm.send(botId, targetId, text, {format:'plain'})`
- 当前配置：`botId=<redacted>`，`targetId=<redacted>`（设置页生成的，不是 `wechat-me`）
- **命令回复不走推送**：`/task list` 是当轮对话回复，天然在聊天里
- **只有终态走推送**：完成 / 失败
- 幂等：已 `done` 再 finish 直接报错，不重复推
- 失败不静默：发送失败原因写 `task_events`
- 不推：执行过程、中间思考、工具调用

> ⚠️ 投递目标**不要开「会话双向同步」**：开了之后 Web 里的对话和工人会话的最终回答都会同步到微信，
> 与 `task_finish` 的推送重复，正好违背"只推终态"。

## 9. 卡片视图（已上线）

- 入口：侧边栏「DevFish 任务台」图标（`sidebar.panellist` + `main` 槽位）
- 内容：状态色点、任务号、状态、尝试次数、更新时间、标题；点标题展开正文/结果/错误
- 按钮：**看工人会话**（`uiWorkspace.openSession(该任务的 sessionId)`）、**取消任务**、**重试**、**复制详情**
- 刷新：3 秒轮询 `GET /api/wechat-tasks/tasks`
- 每张卡的 `sessionId` 来自该任务 `dispatch_id` 对应的调度记录（`involvedSessionIds[0]`），取不到就不显示按钮
- 样式只用 `--dsw-alias-*` 主题变量，跟随明暗；不用 iframe

## 10. 状态机

```
                  /task <描述>（显式命令，跳过确认）
                       │
                       ▼
proposed ──confirm──▶ pending ──dispatch──▶ dispatched(事件) ──claim──▶ running ──finish──▶ done
   │                    │                          │                      │
   │                    │                          │                      └──fail──▶ failed ──retry──▶ pending
   └──discard──▶ cancelled ◀──────────────────────┴──────────────────────┘
```

- `proposed`：仅兼容模式（显式 `triageRequireConfirm: true`）使用的草稿，**不派发**；默认模式不暴露 `task_propose`，并自动过期旧草稿
- `/task <描述>` 与默认模式下的明确执行请求直接建 `pending` 并派发，不走草稿
- `dispatched` 是**事件类型**不是任务状态：任务仍是 `pending`，直到工人 `claim`
- 租约到期未完成 → 可被重新认领（`attempts + 1`）
- 已完成的任务不能取消、不能重试（防止重复执行）

### 10.1 主动分流（v0.14.0：默认不拟建）

没有 `/task` 时默认直接答。只有用户明确说「新建任务/后台跑/异步/挂机/做完通知我」，或给出明确、自包含、确实需要改代码/长测试/构建的执行目标，才直接 `task_create`。
“要读多个文件 / 要产出文件 / 可以建任务”不再作为自动拟建判据——这些默认在当前会话完成。

兼容模式 `triageRequireConfirm: true` 才向模型暴露 `task_propose`，且只用于“用户明确要后台执行、涉及写入但范围有实质歧义”的情况。
未确认草稿超过 `proposalTtlMinutes`（默认 120 分钟）自动标记 cancelled，不推送微信。

### 10.2 投递可靠性（P0）

`notify()` 失败不再只记日志：

```
send 失败 → outbox 表（task_id, text, attempts, next_at, status）
  后台每 15s 扫到期项 → 30s / 60s / 120s 退避
  成功 → status=sent，事件 notify-sent
  3 次失败 → status=failed，事件 notify-failed（卡片可见）
```

配置缺失（`im-unavailable` / `not-configured`）不入队——重试也没意义。

### 10.3 重复任务去重（P1）

建任务前查：**同标题 + 状态 ∈ {pending, running} + 创建于窗口内（默认 10 分钟）**

- 命中 → 抛错，命令层返回「T-0007 已在进行中（同一任务），未重复创建。」
- 未命中 → 正常创建
- 任务已 done/failed/cancelled → 同名可以再建（重跑场景）

只按标题精确匹配，不做模糊相似度：宁可漏合并，也不误合并。

## 11. 配置

`cordis.patch.yml`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `botId` | — | 机器人标识（取自 `~/.dsh/integrations/dsh-weixin/config.json`，非密钥） |
| `targetId` | — | 投递目标，设置页生成的那个 id |
| `leaseMinutes` | 30 | 认领租约 |
| `dispatch` | true | 是否建任务即派发独立会话 |
| `dispatchCwd` | — | 工人会话工作目录（建议 default-workspace） |
| `dispatchPreset` | standard | 工人会话 preset |
| `dispatchDelaySeconds` | 2 | 派发后延迟多久开跑（最小 1） |
| `routingPrompt` | true | 是否注入 `/task` 分流规则（仅微信通道 `weixin` 会话生效；false 完全关闭） |
| `triageRequireConfirm` | false | 默认直接答/明确任务直接建；仅显式 true 开启兼容拟建确认 |
| `proposalTtlMinutes` | 120 | 兼容模式草稿超时静默过期 |
| `digestNotifications` | true | 成功完成进摘要队列；false 回退逐条即时推成功 |
| `digestIntervalMinutes` | 120 | 摘要最早汇总等待时长 |
| `digestMaxItems` | 5 | 每条摘要最多任务数 |
| `digestSummaryChars` | 160 | 每项摘要字符上限（完整结果留库） |
| `digestQuietStart` / `digestQuietEnd` | 22:30 / 08:00 | 成功摘要安静时段；空字符串关闭 |
| `digestSweepSeconds` | 30 | 摘要扫描周期 |
| `allowRepoWrites` | false | 是否允许工人改 `myprojects/` 代码。开启后提示词切换为 dev 分支流：工作分支改、merge 回 dev、master 仅在用户明确指定时合并并 push、push 前报告 |
| `notifyRetry` | true | 通知失败进 outbox 自动重试 |
| `notifyRetryMax` | 3 | 最大重试次数 |
| `notifyRetryBaseSeconds` | 30 | 退避基数（30/60/120 秒） |
| `notifyRetrySweepSeconds` | 15 | 后台扫描间隔 |
| `dedupe` | true | 同标题未完成任务不重复创建 |
| `dedupeWindowMinutes` | 10 | 去重窗口 |
| `dbPath` | `~/.dsh/integrations/dsh-tasks/tasks.db` | 任务库位置 |

## 12. 边界与非目标

**做**：对话、`/task` 命令、派发、并行执行、回推、追溯、卡片查看与介入

**不做**：

- 不做多用户/多租户，单机单人
- 不自建审批流（危险操作仍由 DSH 原生审批决定；任务会话的审批只做微信转发与 `task_decide` 回填）
- 不接管 IM 通道，不改 dsh-im
- 不把对话历史入库
- 不做远程访问（接口只听回环地址）
- 不做任务依赖编排（A 完成再跑 B）；`parent_id` 目前只用于"追加说明"

## 13. 交付阶段与验收

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| P0 | 任务库 + 工具 + 回推 | 建任务→认领→完成，微信收到结果 | ✅ 已验证 |
| P1a | `task_command` 命令解析 | `/task list` 返回清单；`/task 跑回归` 建任务 | ✅ 已验证（17 项离线冒烟） |
| P1b | 分流规则注入系统提示 | 普通问题照常答；`/task` 一律走转发 | ✅ 已生效 |
| P2 | 卡片视图 | 侧边栏出现入口、能看状态并操作 | ✅ 已上线（按钮负向用例已验证） |
| P3 | 一任务一独立会话 | 建任务约 2 秒后开新会话执行并回推 | ✅ 已验证（T-0003 全链路） |

**验证记录**：

- 离线冒烟：命令解析、状态流转、派发（模拟 schedule）、降级（无 dsh-im/schedule）全过
- 真机：`/task` → 2 秒后 `session-8b28ba9f…` 创建 → 认领 `T-0003` → 执行 → 完成 → 微信收到 ✅

## 14. 待决点

1. **命令集是否够用**：要不要 `/task retry T-0007`（命令行重试）、`/task stop`（暂停派发）？
2. **高危任务确认**：涉及写库/删文件的任务，要不要在入队前加一句确认？
3. **任务超时策略**：当前靠 30 分钟租约；要不要做成"超时自动标记失败并推送"？
4. **并发上限**：需不需要限制同时运行的会话数（防止一次丢 20 个任务）？

## 15. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| dsh-im 未来内置 `/task` | 命令被拦截 | 换前缀（`/tk`、`/job`），改一行提示词 |
| 模型没按要求转发 | 命令被当普通问题答 | 提示词硬规则 + 工具描述双保险 |
| 派发失败（schedule 不可用） | 任务停在 pending | 事件记 `dispatch-failed`，可手动重试 |
| 新会话创建被节流 | 密集建任务时排队 | 调 `newSessionIntervalSeconds` 或分批投 |
| 工人会话崩溃 | 任务停在 running | 30 分钟租约过期后手动重试 |
| 回推失败（目标删除/掉线） | 结果看不到 | 原因写 `task_events`，卡片可查 |
| 长任务超租约被重复认领 | 重复执行 | 租约 + `attempts` 记录；重试前确认状态 |
| 双消息 | 工人会话若开了会话同步会推两条 | 保持会话同步关闭 |
| 任务会话被误删 | 「看工人会话」失效 | 按钮静默失败，任务记录不受影响 |

## 16. 运维与排障速查

**接口**（本机回环、无鉴权）：

```
GET  /api/wechat-tasks/tasks?status=&limit=
GET  /api/wechat-tasks/messages?limit=
POST /api/wechat-tasks/action    {"id":"T-0007","action":"cancel"|"retry"}
```

**常用操作**：

| 目的 | 做法 |
|---|---|
| 看任务 | 微信 `/task list` 或侧边栏卡片 |
| 看某个任务执行过程 | 卡片「看工人会话」 |
| 停掉定时/派发 | 改 `dispatch: false` 后重载插件 |
| 重载插件（改 Host 代码后） | `plugin_manager set_bundle` 关→开，不用重启 |
| 客户端改动 | 必须重装 + 刷新页面 |
| 完全卸载 | `plugin_manager remove_bundle @local/dsh-devfish-tasks` |

**排障**：

- 任务一直 pending → 看 `task_events` 里有没有 `dispatch-failed`；查 schedule 列表
- 微信没收到结果 → 先 `wechat_test_notify` 验通道，再看 `task_events` 里推送失败原因
- 卡片不刷新 → 刷新页面；接口用 curl 直接试

---

## 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0 | 2026-12-04 | 初稿：按任务大小分流 |
| v1.1 | 2026-12-07 | 改为 `/task` 命令优先 + 自动兜底；解析下沉到 `task_command` |
| v1.2 | 2026-12-07 | 改为「一任务一独立会话」，用 `ctx.schedule` 派发；删除 10 分钟常驻轮询 |
| v1.3 | 2026-12-07 | 补齐配置项、数据模型 `dispatch_id`、卡片交互、验证记录、运维速查、风险表 |
