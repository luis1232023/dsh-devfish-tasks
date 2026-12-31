# S2 尾巴收口（final，2026-12-31 10:00）

## 已全部完成的本轮尾巴

- **真机 E2E（T-0195）**：steer delivered → worker 真实 `task_ack_input` consumed_seq=1 → pause(pause-confirmed) →
  resume followup 唤醒 → done，result_summary 以 `S2_ACK_OK` 开头。
  - 真机 422 根因已修：`agent.steer/followup` 的 UserMessage 必须带 `role:'user'`（README 示例没写，实际类型需要）。
  - T-0193/T-0194 cancelled；T-0195 done。详 `S2-TAILS-FINAL.md`。
- **commandId 幂等全补齐**：
  - `task_command` 已有 commandId。
  - `task_append` / `task_pause` / `task_resume` / `task_cancel` 也新增可选 commandId（通用 `runCommandWithId`）。
  - Web `/api/wechat-tasks/action` 请求体可带 commandId：成功响应自动存 `assistant_commands`（kind=web_action），
    重放同 id 同 `{id,action}` 返回第一次响应，不再重复执行；同 id 不同 action 返回 400 参数冲突。
  - 测试：`web-projection` 增 Web action commandId 项；`s2-execution-core` 增 task_command 重放项。
- **合入的持久一次性审批**：
  - 新表 `assistant_integration_approvals(queue_id PK, code TEXT unique, state pending/used/invalidated, created_at, used_at)`。
  - `enqueueIntegration` 新建队列行时生成 `approvalCode = SHA1(queueId:headSha).slice(0,8).toUpperCase()` 并写 pending。
  - `GET /api/wechat-tasks/integrations` 返回 `approvalCode / approvalState`。
  - `POST /api/wechat-tasks/integration-action` 必须带 `approvalCode` 且与 queue_id 对应、state=pending；
    再加 expectedHeadSha + pending queue 状态 + 队首 + protectedAuthorize 校验。
  - 合并成功后 approval state `used`；冲突 `invalidated`；重放同 id 被拒（queue state no longer pending / approval used）。
  - client 授权合入按钮已带 approvalCode。
  - 测试 `s2-integration-api`：错误审批码拒绝（状态仍 pending）、头不一致拒绝、正确码合并成功→used、重放拒绝。
- 全量 **78 tests / pass 78 / fail 0**；实机已 reload 最新代码并新建 `assistant_integration_approvals` 表；
  plugin active，integrity ok。

## 仍未做（仅剩这两项，不阻塞 S2 核心）

- `integration_mode` 仅实现 `merge`；pull-request（GitHub/GitLab PR）与 patch-only 模式未实现。
- client 的新 UI（待合入候选区、授权合入按钮、paused/stopping 标签）只做语法与路由行为测试，未做浏览器渲染截图。

## 相关文件

- 主要实现：`index.js`、`lib/execution/git-workspaces.mjs`、`lib/routing.mjs`、`client.js`
- 新增/更新测试：`s2-integration-api.test.mjs`、`s2-execution-core.test.mjs`、`s2-host-control.test.mjs`、`web-projection.test.mjs`
- 数据表：assistant_integration_approvals（实机已建）
