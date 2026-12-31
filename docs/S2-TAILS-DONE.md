# S2 尾巴收尾（2026-12-31）

替代 `S2-TAILS-STATUS.md` 的未完成清单。

## 已完成

- **语义控制**：routing prompt 的自然语言规则（must pause 示例、task_pause/resume/cancel/append/get、task_decide 带 `code`）；
  `/task pause T-0007 [原因]`、`/task resume T-0007`（continue 别名）命令。
- **UI**：client.js 增加 paused→「已暂停」、stopping→「停止中」；新增待合入候选区（最多 8 条），
  `授权合入` 按钮带 expectedHeadSha；受保护分支按钮文案「授权合入（受保护）」；原有「打开工人会话」按钮保留未动。
- **repo retry**：Web retry 重新解析 target_ref 最新头 → 更新 base_sha → reserveRepoRun 新 epoch worktree；失败 400 + blocked 不派发。
- **protected_refs**：`processNextIntegration` 必须 `protectedAuthorize:true` 才允许命中 protected_refs 的 target，普通 authorize 拒绝。
- **候选自动入队**：repo worktree 任务 finish 有 commit（head != base）自动 enqueue；同 run 重入幂等（已有 pending/merging/merged 直接返回旧 id）。
- **合入 API / 授权**：
  - `GET /api/wechat-tasks/integrations?limit=`：候选列表 + counts(pending/merged/conflict)，带 taskId/targetRef/sourceRef/headSha/baseSha/protectedRefs/error。
  - `POST /api/wechat-tasks/integration-action` `{id, action:'merge', expectedHeadSha, protectedAuthorize?}`：
    必须 pending、expectedHeadSha 与 entry.head_sha 一致、必须是同一 repo+target 队首；否则 400。
    通过后调 `processNextIntegration({authorize:true, protectedAuthorize})`，合并/冲突写 task 事件；重放同 id 被拒（不能再次授权合并）。
  - client.js 任务列表下方显示候选 + 授权合入按钮（调用上述 API，带 expectedHeadSha 和 protectedAuthorize:true）。

## 真实在线 E2E（T-0193，低风险只读自测任务）

- 2026-12-31 00:51:09Z `task_create`「S2 实机控制链自测（只读，不写文件）」→ T-0193，
  dispatch state bound，worker claim → run-193-1 active。
- 00:52:23Z `task_append`「必须包含 S2_STEER_OK，并先 task_ack_input」→ 输入 #1 写入 task_control.last_input_seq=1、revision2，
  **真实 `agent.steer` 送入**，`assistant_run_inputs.status=delivered`，事件 `input-delivered`；无 delivery-failed。
  - 到取消前（约 116 秒）worker 没有调用 task_ack_input：`consumed_seq=0`，input 仍 delivered，未出现 `input-consumed`。
  - 因此真机证实 steer 送达，未证实真机 ack（ack 消费链只见于 fake-agents 测试）。
- 00:54:21Z `task_cancel T-0193` → 返回「正在停止，等待宿主确认停止（尚未取消）」；
  真实事件序列：00:54:21.593Z `stop-requested` → 00:54:21.594Z `cancelled` → 00:54:21.596Z `stop-confirmed`；
  task cancelled / state null / claim_token null，run-193-1 state cancelled。`whenIdle` 确实 resolve 后才变 cancelled。
- 没有观察到真机 paused/resume（pause/resume 仅 fake-agents 测试）；没有让 T-0193 完成。

## 测试与实机

- 全量 **77 tests / pass 77 / fail 0**（新增 integration API 测试 1 项；routing 语义断言、暂停命令断言）。
- 实机 reload 后 plugin active，`integrity_check=ok`；8 张 assistant_* 表在；
  任务计数 cancelled39 / done149 / failed4（含 T-0193 cancelled），`assistant_run_inputs` 1 条 delivered。
- 所有测试用临时 DB/临时 git repo；未动 myprojects。真实 E2E 仅创建了上述只读自测任务 T-0193。

## 仍不是 100% 的边界

- 真实 worker 未验证 `task_ack_input` 的消费确认（只验证 delivered）；未在真实 worker 上验证 pause→resume 的 followup。
- `/task` 与 Web action 的事件级 commandId 幂等仍只覆盖 `task_create`；其他入口还没有通用 commandId 幂等。
- 合入授权按钮是一次 HTTP 请求（expectedHeadSha + queue 状态 + protectedAuthorize），不是独立持久审批表/审批码流程；
  但重复请求会被 pending 状态拒绝，不能重放。
- client.js 新增 UI 只做了语法/源码检查，无浏览器渲染截图。
