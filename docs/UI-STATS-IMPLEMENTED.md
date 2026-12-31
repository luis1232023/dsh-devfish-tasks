# DevFish 任务台 · UI 优化与统计信息（已实现，2026-12-31）

在 `docs/ui-demo/devfish-tasks-ui-demo.html` 的 demo 基础上，已把优化落进真实 client / API。

## 名称

- `client.js` 页面标题与侧边栏 label：`DevFish 任务台`
- README / DESIGN 同步；包名/id 仍为 `@local/dsh-devfish-tasks` / `dsh-devfish-tasks`

## 界面（client.js）

- 顶部增加提醒条：`⚠ N 个任务等审批 · 带审批码回复`、`N 个任务已暂停 · 等待恢复`（点击切到进行中 tab）
- 顶部增加搜索框：按任务号或标题过滤（与 tab 叠加）
- 标题右上角总条数已移除（tab 上已有计数）；搜索框与左侧 tabs 同一行，最右侧对齐
- 已完成组默认只显示 5 条：`展开更多已完成任务（另外 N 个）` / `收起已完成任务`
- TaskCard：
  - 审批中 chip 带一次性审批码：`等审批 · 审批码 7F3A`
  - `已暂停` / `停止中` 文字状态 chip
  - `待确认输入 N` chip（pending/delivered run_inputs）
  - 隐藏内部 workerId chip；正常完成且 `已受理` 的通知文字变淡，非默认状态保持可见
- TaskDetail：
  - 审批提示改为带码的准确格式：`批准 T-0001 7F3A` / `拒绝 T-0001 7F3A`（审批码一次性有效）
  - 执行信息新增：完成时间、耗时、Token 明细、待确认输入数
  - `stopping` 状态下取消按钮禁用（取消中不再重复点）
  - 原有「打开工人会话」按钮完整保留

## 统计信息（server / DB）

- 新表 `assistant_run_usage_events`：`session_id + event_seq` 主键幂等；
  字段 input/output/cache_read/cache_write/reasoning/total_tokens、provider、model、run_id、task_id、at。
- `session/event` 的 `assistant/message` 且带 `usage` 时调用 `recordUsageFromSessionEvent` 写入（按 seq 幂等，重放不重复累计）。
- `/api/wechat-tasks/tasks` 每个 task 新增：
  `usage`（聚合 inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens/reasoningTokens/totalTokens/events，无数据=null）、
  `completedAt`（最近一次 done/failed/cancelled 事件时间，且与当前状态一致）、
  `durationMs`（completedAt - created_at）、
  `pendingApprovalCode`、`pendingInputCount`。
- 已实测真机 T-0195 的会话日志有 9 条 usage；但**历史已完成任务尚未回填到 usage 表**，详情显示“暂无数据”，新发生的 assistant/message 起会入库。

## 验证

- 新 `test/s2-usage-stats.test.mjs`：assistant/message.usage 按 seq 幂等；aggregate usage 正确；
  pendingApprovalCode 正确；done 后 completedAt/durationMs 正确；provider/model 入库；审批码 resolve 后清空。
- 全量 **76 tests / pass 76 / fail 0**；实机 reload 后 10 张 assistant_* 表、plugin active、integrity ok。
- 真实 DSH 窗口的新 UI 截图仍需刷新页面后由用户手动看（自动输入 DSH 主窗被 policy 拒绝）；demo 截图在 `docs/verification/ui-demo-desktop.png`。
