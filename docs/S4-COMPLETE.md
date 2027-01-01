# S4 收口：自动研发交付与跨天承诺（2027-01-01）

状态：**S4 在本插件单人本地范围完成**（仍不拆新插件）。

## 04.1 研发契约（与 S2 精简规则衔接）

- task_create 的 `repoPath` → 自动从目录识别仓库、选 dev → fat → main → master base；Run 有固定 base_sha、branch_ref、worktree_path（S2 已有）。
- task_finish 的验证记录保存本次 Run 的 `base_sha` / `head_sha` / `branch_ref` / `worktree_path`（若 worktree 可用先 captureRunCandidate）。
- 无 repoPath 的普通任务也记录验证（base/head 可为空）。

## 04.2 执行与验证证据

- 新增表 `assistant_task_verifications`（同任务历次保留）：
  - `verification_status`：passed / failed / partial / unverified
  - `summary`、`checks_json`、`uncovered_json`、`baseline_failure`
  - `base_sha` / `head_sha` / `branch_ref` / `worktree_path`
- `task_finish` 新增参数（可选）：
  `verificationStatus / verificationSummary / verificationChecks[{name,status,command,exitCode,passed,failed,skipped,durationMs,note}] / verificationUncovered[] / baselineFailure`
- 语义：
  - 未提供验证 → 记录 unverified（旧任务兼容，不改变旧通知档位）
  - 显式 partial/unverified → 通知决策按 `uncertain:true` 升 now，不把部分验证说成通过
  - 显式 failed → **task_finish 被拒，任务保持 running**，记录 verification-failed，让 worker 先修或 task_fail
  - 通过也记录检查、未覆盖项、基线失败；交付详情展示验证状态、检查列表、未覆盖项、基线→候选 SHA
- 新 worker prompt 提示必须如实填验证证据（部分验证不能写 passed）。
- API `GET /api/wechat-tasks/tasks` 每任务新增 `verification` 对象。

## 04.3 跨天承诺 / 回访

- 新表 `assistant_commitments`：task_id (nullable) / title / detail / owner_id / due_at / timezone / check_at / fallback_channel / state / outbox_id / notified_at / fulfilled_at / created_at / updated_at。
- 新工具：
  - `commitment_create`：title + dueAt（ISO 8601）+ 可选 detail/taskId/timezone/checkAt/fallbackChannel
  - `commitment_list`：按 state 过滤，显示 #id state title due task notified
  - `commitment_update`：fulfill / cancel / reopen / reschedule(dueAt)
- 后台 `sweepCommitments`：
  - 每 commitmentSweepSeconds（默认 30s）扫描 pending 且 `due_at <= now`；
  - 经统一 outbox 发「⏰ 约定回访 #id…」，purpose=`commitment-due`，idempotencyKey=`commitment:<id>:due`（重启/重复扫描不重复发）；
  - sent→notified；queued/unknown/sending→notifying；配置缺失→blocked；
  - apply 末尾启动（启动先 queueMicrotask 扫一次，重启可补过期 pending）。
- UI：任务台顶部「承诺回访」页面：
  - 列表 + 状态中文标签；pending 可「已完成回访」「改到1小时后」「取消」
  - 表单登记：标题、datetime-local 回访时间、可选说明
  - GET/POST `/api/wechat-tasks/commitments`。
- 任务完成 **不会自动完成承诺**（工作完成与按约回访分开结算）。

## 04.4 交付卡

- 任务详情在结果信息下新增「交付与验证」区：验证状态、摘要、检查、基线失败、未覆盖、基线→候选 SHA。
- 任务详情已有结论/结果、影响、下一步、通知原因、权限/审批/取消等操作；验证证据在任务页展开，不外发长日志。
- 新增 `verification`/原有 `resultSummary` 一起构成第一屏结论 + 可展开证据。

## 参数 / 配置

- `commitmentSweepSeconds`：默认 30，>=1 的整数（profile config 可选）。
- 新旧库幂等建表（CREATE TABLE IF NOT EXISTS），无破坏性迁移。

## 验证

- 新增 `test/s4-delivery-commitments.test.mjs` 2 项：
  - partial 验证记录 JSON 检查/未覆盖/基线，通知升 now 且 factors uncertain；failed 被拒，任务保持 running 且验证行记录 failed；API verification 对象可读。
  - commitment 到期扫描发回访→notified；GET/POST API；reschedule/pending、cancel；commitment_list/update。
- 全量 **85/85 pass**（S0–S4 全部回归）。
- 工具数 memory:false 18 / 默认 24（新增 3 个 commitment 工具，测试已更新）。
- 已实机 reload：新表建立、integrity ok、插件 active。
