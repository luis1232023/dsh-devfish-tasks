# S2 阶段总结（2026-12-31）

按优化后的 S2 设计执行（先改设计文档，再开工）。
设计文档：`D:\基于dsh个人助理开发\DSH-S2-执行权与Git并行优化设计.md`；原设计书 S2 节已替换为本版引用。

## 完成情况

| 子项 | 状态 | 记录 |
|---|---|---|
| 02.1 控制表 / Run / 租约 / 输入 / commandId 幂等 | 完成 | `docs/S2-02.1-EXECUTION-CORE.md` |
| 02.2 真实 Session 绑定 / 心跳与报告的 Run CAS / 调度中断待核对 | 完成 | `docs/S2-02.2-RUN-OWNERSHIP.md` |
| 02.3 repo 注册 / target_ref 可配 / 每 Run worktree / branch lease / 同目标集成队列 / task_create 接线 | 完成（核心） | `docs/S2-02.3-GIT-WORKSPACES.md` |
| 02.4 一次性审批 / 改口输入 / 暂停继续 / 宿主 agents 接线 | 完成（核心） | `docs/S2-02.4-APPROVAL-INPUTS.md` |

## 最终核对的关键能力

- **不复用旧执行权**：每次认领/接管 epoch 递增；旧 claimToken / 旧 session 心跳 / 旧结果只待核对；旧 session 不能给新 Run 续租。
- **Git 原生并行**：锁 `git:<repo_id>:branch:<full_ref>`，不锁整库；同 repo 不同分支/worktree 可并行写；同分支单写者；
  `target_ref` 由任务显式 → 仓库 `integrationRef` → 本地 origin/HEAD → 问用户（**不写死 dev/main/master**）。
- **合入串行**：`git:<repo_id>:integration:<target_ref>` 一次一个；用最新 target head 做 `git merge --no-ff`，冲突变 conflict 不改 target；
  CAS update-ref；不 push；`protected_refs` 只是已存的配置（硬门禁/审批 UI 尚未接）。
- **worktree 真实接线**：config.repositories 注册后 `task_create({repoId,targetRef})` 在派发前建 reserved Run/worktree/branch；
  prompt 带 worktree/branch/base/target/run；claim 复用该 Run；主工作区不动。
- **一次性审批**：`assistant_approvals` 持久化，审批码 + Run/epoch/revision/branch/base/head/diff 快照；错码/旧码/第二次不带码不生效；
  快照变化/超时/取消/重启失效；批准只消费一次。
- **改口**：`task_append` 写 `assistant_run_inputs` seq、revision+1、旧审批失效；有 live agent 时 `agent.steer` 送到当前会话（status=delivered）；
  没有 live agent 时保留 pending；`task_ack_input` 确认后 consumed_seq 推进，之前 `task_finish` 被拦。
- **暂停/取消**：暂停经 `agent.cancel({kind:'user'}, {keepInbox:true})` 中止当前回合，继续经 `agent.followup` 唤醒并续租；
  取消有 live agent 时进入 `stopping`，`agent.cancel(...,{keepInbox:false})` 后等 `agent.whenIdle()` resolve 才 `cancelled`，记 `stop-confirmed`；
  无 live agent 的旧路径仍立即取消。

## 验证

- 最终全量：**72 tests / pass 72 / fail 0**，连跑 2 轮 exit 0。
- 新增 S2 测试文件：`s2-execution-core`(3)、`s2-run-ownership`(2)、`s2-git-workspaces`(2)、`s2-worktree-wiring`(2)、
  `s2-approval-inputs`(4)、`s2-host-control`(3)。02.4+host-control 联合循环 10 轮通过；git 工作区测试 3 轮通过。
- 既有 S0/S1 测试在更新工具计数/旧凭证辅助后全部通过。
- 实机已应用 8 张 `assistant_*` 表（task_control/runs/resource_leases/run_inputs/commands/repositories/integration_queue/approvals），
  integrity_check=ok；最后 reload 后 plugin active。
- 最后实机检查时发现已有运行中任务 **T-0192**（非本轮创建，有 active Run，无 repo metadata）——本轮只读观察，未对它操作；
  本轮测试全部用临时 DB/临时 git repo，不碰真实任务/myprojects/微信。

## 会话按钮回归修复（2026-12-31）

- 01.5 把列表 sessionId 改为读本地 `worker_session_id` 后，旧库 154 条有 dispatch_id 的任务
  没有该列值，UI 的「打开工人会话」按钮（client.js：`task.sessionId && openSession && task.status !== 'proposed'`
  → `openSession(task.sessionId)`）会消失。
- 已加 `backfillHistoricalTaskSessions`：schedule 服务注入后通过 queueMicrotask 在后台分批（每次 25 条，最多 20 轮）
  对 `dispatch_id` 有值且 `worker_session_id` 为空的任务调 `schedule.view`，只回填映射（`bindTaskSession`），
  不重派、不改状态、不在列表请求里查询。实机 reload 后 155/155 个带 dispatch_id 的任务都有映射（原 1，回填后 155）。
- 按钮的 DOM/点击逻辑没有改：`client.js` 仍是 `task.sessionId && openSession && task.status !== 'proposed'` 时渲染
  「打开工人会话」，点击 `openSession(task.sessionId)`。测试 `test/web-projection.test.mjs` 增 1 项验证回填后
  `/api/wechat-tasks/tasks` 返回 `sessionId` 且列表不调 schedule.view；全量现在 74 tests / pass 74。

## 仍留作后续（未宣称已做）

- `/task` 文本命令入口未增加 pause/resume/ack；Web UI 未展示审批码、pending inputs、paused/stopping 的单独视觉标签。
- `protected_refs` 未执行硬门禁；`processNextIntegration` 未接 UI/审批授权流程，仅 `merge` 模式，pull-request/patch-only 未做。
- repo 任务 retry（Web retry/`task_confirm`）不会重新预留 worktree；只有 `task_create(repoId)` 路径接了。
- 02.1 “同一事件并发接入”只有 `task_create.commandId` 幂等；其他命令/入口的幂等未全覆盖。
- 宿主 agents 的 steer/followup/cancel/whenIdle 用 fake agents 按本机 DSH 接口契约回放，没有用真实在线 worker 做停止/改口 E2E；
  真实在线任务未演练这些控制操作。
- 回退流程（先撤新 Run 执行权、保留分支/worktree/diff）已有部分原语（cancel→stopping→cancelled、lease 清空、worktree 保留），
  没有一键回退编排。
