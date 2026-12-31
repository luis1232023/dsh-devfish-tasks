# S2 尾巴最终状态（2026-12-31 09:30）

本文件取代 `S2-TAILS-DONE.md` 的真机 E2E 结论（旧 T-0193 时真实 ack 未观察到；T-0194 暴露了 role 缺失 422；T-0195 已修并验证全链路）。

## 真机发现并修复的 bug：agent 消息必须带 `role: 'user'`

- T-0194 真机 `agent.steer` / `agent.followup` 后 session 日志显示模型请求 422：
  `messages[7]: missing field role`。
- 根因：按 README 示例只发 `{content, source}`，实际 `UserMessage` 还需 `role: 'user'`。
  已在 `deliverRunInput` 的 `agent.steer` 和 `resumeTaskRow` 的 `agent.followup` 补 `role:'user'`；
  `s2-host-control.test.mjs` 加断言防回归。
- T-0194 因旧消息已污染，无法修复；按真机取消链 cancelled（stop-confirmed），再创建 T-0195 验证修复。

## 真机成功 E2E：T-0195（只读自测任务）

时间线（真实 DB 事件）：

1. 01:28:03Z `task_create` → T-0195；01:28:06Z claim → `run-195-1` active。
2. 01:28:10Z `task_append` → `input-appended` + `input-delivered`（真实 agent.steer 成功）。
3. 01:28:12Z **`input-consumed`**：worker 真实调用 `task_ack_input`，`consumed_seq=1`，input status=consumed，
   `consumed_at=01:28:12.574Z`。**真机 ack 链已验证**。
4. 01:28:18Z `task_pause` → `task-paused` / `pause-requested` / `pause-confirmed`（whenIdle 约 24ms 后）；
   停止期间 state=paused，无 done。
5. 01:28:26Z `task_resume` → `resume-sent`（真实 agent.followup）/ `task-resumed`；worker 被唤醒继续。
6. 01:28:29Z `task_finish` → done；`result_summary`：
   「S2_ACK_OK：已确认补充输入 #1；任务暂停后已恢复，控制链自测通过，未写任何文件。」
   run-195-1 state=reported，consumed_seq=1；无 error。
7. 最后人工查 DB：soon_queue T-0195 pending（silent 档也排摘要？这是原逻辑的 soon 队列，任务已 done；不改）。

- T-0194 真机还验证了：pause-requested→pause-confirmed（whenIdle 立即），resume followup 后曾因 422 失败（已修），
  最后 `task_cancel`：stop-requested→cancelled→stop-confirmed。
- T-0193 真机验证：steer delivered + cancel→stop-confirmed（未 ack）。

## 其它尾巴

- **commandId 幂等**：新增通用 `runCommandWithId`，`task_command` 增可选 `commandId`；同 id 同 payload 重放返回第一次文本，
  同 id 不同 payload 抛错。测试已覆盖 `/task pause T-0002` 重放。
  - 仍未覆盖：Web `/api/wechat-tasks/action` 的 commandId；`task_pause/resume/cancel/append` 直接工具调用没有 commandId。
- **合入 UI/API**：`/api/wechat-tasks/integrations` 与 `/api/wechat-tasks/integration-action` 已接；client 候选区 + 授权合入按钮。
  - 授权 = UI 点击 + expectedHeadSha + pending 状态 + 队首 + protectedAuthorize 校验；重放同 id 被拒。
  - 不是独立审批表/审批码；只有 merge 模式。
- **protected_refs** 硬门禁、自动入队、repo retry worktree（已做）。
- **UI**：paused/stopping 标签、候选区、授权按钮；「打开工人会话」未动。无浏览器渲染截图。
- 全量 **77 tests / pass 77 / fail 0**。实机插件 active、integrity ok。

## 真机 E2E 留下的数据

- T-0193 cancelled、T-0194 cancelled、T-0195 done（只读）。
- T-0194 的 delivered 输入未 consumed 残留在 DB（任务已 cancelled）；T-0195 consumed=1。
- 没有触碰 myprojects/真实微信外发（silent/soon 摘要队列待定时？T-0195 进了 soon_queue pending，后续原调度可能发摘要，
  这是原 `task_finish` 的正常行为；如不要可手动清理，但本轮未动）。
