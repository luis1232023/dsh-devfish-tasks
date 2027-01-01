# 通道来源数据库支持（2027-01-01）

当前仍以微信为主力测试；先把「任务来源」做成通道中立的 DB 事实，为后续飞书/多通道回复路由做准备。

## 新表 `assistant_task_sources`（task_id PK）

| 字段 | 说明 |
|---|---|
| `channel` | canonical 通道名：`weixin` / `feishu` / 其他小写 channel |
| `bot_id` | dsh-im 当前会话的机器人 id（内部用，不对外返回） |
| `conversation_key` / `chat_type` / `chat_id` / `thread_id` | dsh-im `describeConversationSync` 返回的对话路由信息 |
| `sender_id` / `sender_name` | 来源发送者（来自 dsh-im 元数据；可为空） |
| `source_session_id` | 发起会话 id（从 `ctx.agents.currentInitiator()` 取） |
| `reply_target_id` | **预留**，后续注册好的 dsh-im 主动投递 target alias；当前为 NULL |
| `source_kind` | `dsh-im` / `raw-text` / `legacy` / `default` |
| `captured_at` | 来源快照时间 |

## 来源捕获顺序

1. `ctx.agents.currentInitiator()` → sessionId → `dshIm.describeConversationSync(sessionId)`：取真实 `channel` 与对话元数据（`source_kind='dsh-im'`）。
2. 没会话元数据时解析 `rawText` 中 `<dsh_im_source>{...}</dsh_im_source>` 的 `channel`（`source_kind='raw-text'`）。
3. 仍没有则按当前主力测试通道 `weixin` 兜底（`source_kind='default'`）。
4. 通道名归一：`wechat`/`weixin`/`微信` → `weixin`；`lark`/`feishu`/`飞书` → `feishu`。

## 旧数据迁移

- `messages.channel = 'wechat'` → `'weixin'`（canonical 统一）。
- 旧任务从 `tasks.origin_message_id → messages.channel/session_id` 回填 `assistant_task_sources`，`source_kind='legacy'`。
- task_create 的 origin message 现在回写 `task_id` 与 canonical channel（之前 channel 写死 wechat、task_id 为空）。

## API / UI

- `GET /api/wechat-tasks/tasks` 每项新增 `sourceChannel` 与：
  `source: {channel, chatType, threadId, senderId, sessionId, replyTargetId, sourceKind, capturedAt}`。
- 任务详情显示「来源：微信/飞书」。

## 后续通道计划 CH1–CH4（待做）

- **CH1 来源 → 主动投递 target 映射**：用 dsh-im 已有 target 列表/注册能力，把来源对话的 `botId + conversationKey/chatId/threadId` 解析成稳定 `botId + targetId`，写入 `assistant_task_sources.reply_target_id`。不要拿平台原生路由冒充 targetId，也不从任务正文接受收件人。
- **CH2 Outbox 按来源路由**：`deliver` 现在仍只用 profile 全局 `botId + targetId`（当前微信主力测试可用）；要给它和 outbox 行加 route 快照（channel / botId / targetId），发送按来源路由；读不到或未授权时明确 `blocked/unavailable`，**默认不跨通道改投**；补「不同来源不串消息」测试。
- **CH3 飞书接入**：把 `WECHAT_CHANNEL='weixin'` 的硬编码（routing prompt、记忆候选、候选事件筛选）泛化为「已授权通道会话」；先微信主力，飞书只在明确配置和授权后开启；默认只回原来源通道。
- **CH4 兼容/安全**：旧微信任务 `source_kind=legacy` 行为不变；多通道 target 映射冲突、过期、机器人被删/改名可解释；跨通道不回放历史、不重复派发、不泄露。

- `fallback_channel` 仍只是承诺记录字段，不参与投递。
- S5 主动发现仍排在后面，且属于独立插件 `@local/dsh-devfish-discovery`，不在 Tasks 通道计划内。

## 测试

- `test/task-source-channel.test.mjs` 2 项：
  - dsh-im currentInitiator 返回飞书会话时，source 存 `feishu`、botId/conversationKey/chatType/threadId/senderId/sessionId 全部入表；API 返回 sourceChannel=feishu；origin message channel=feishu；
  - 无会话元数据时 rawText 的 `<dsh_im_source>{"channel":"lark"}` → `feishu`；无来源信息 → `weixin` + default。
- 全量 **88/88 pass**。
