# S2 尾巴状态（2026-12-31）

## 已完成

- **会话按钮回归**：历史任务 `worker_session_id` 后台回填（`backfillHistoricalTaskSessions`）；列表仍返回
  `sessionId`（= `worker_session_id`），原「打开工人会话」按钮的渲染/点击未改。实机 155/155 条带 dispatch_id 的任务有映射。
- **语义控制**：`lib/routing.mjs` 增自然语言规则：「暂停/继续/取消/补充/查看 T-xxxx」「必须暂停 T-0007 任务」→
  `task_pause` / `task_resume` / `task_cancel` / `task_append` / `task_get`；`task_decide` 提示带审批卡一次性 `code`。
  明确只对点了任务编号/上下文指向任务的语义控制执行，指代不清先问。
- **中文命令**：`/task pause T-xxxx [原因]`、`/task resume T-xxxx`（别名 continue）。
- **Web UI**：`metaOf` 支持 `paused`→已暂停、`stopping`→停止中；不动会话按钮。
- **repo retry**：`/api/wechat-tasks/action retry` 对 `task_control.repo_id` 有值的任务先重新解析 target_ref 的最新头，
  更新 base_sha，再 `reserveRepoRun` 建新 epoch 的 worktree；解析/准备失败回 400 并标 blocked，不 dispatch。
- **protected_refs 硬门禁**：`processNextIntegration` 命中仓库 `protected_refs` 时，普通 `authorize:true` 不够，必须另传
  `protectedAuthorize:true`；否则返回 `protected-target-needs-explicit-authorization` 且不动队列/target。
- **候选自动入队**：repo worktree 任务 `task_finish` 且有新 commit（head != base）时 `enqueueIntegration` 自动把候选放进队列并记
  `integration-queued`；`enqueueIntegration` 对同 run 幂等（已有 pending/merging/merged 返回原 id，不再重复）。
- 测试：`test/s2-git-workspaces.test.mjs` 增 protected_refs 拒绝断言；全量 **76/76 pass**。

## 仍然没做（明确列账）

- **P2 integration UI / 审批**：尚无 `/api/wechat-tasks/integrations` 列表与「授权合入」UI/一次性审批绑定 target_ref/head_sha；
  `processNextIntegration` 仍是模块 API + protectedAuthorize 参数，Web 没有按钮。
- **P2 事件级 command 幂等**：仍只有 `task_create.commandId`；`/task pause/resume/cancel`、Web action 的 commandId 幂等未接。
- **P3 真实在线 E2E**：`agent.steer` / `followup` / `cancel` / `whenIdle` 只用 fake agents 按本机 DSH 接口契约回放，
  没有用真实在线 worker 做停止/改口 E2E（避免擅自在真实任务上实验）。
- expected: 以上三项是余下尾巴；其余 P1 和 P2 门禁/自动入队/幂等候选层已落地。
