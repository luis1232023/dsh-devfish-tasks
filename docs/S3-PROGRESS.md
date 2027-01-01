# S3 开发进展（2026-12-31 启动，2027-01-01 收口）

S3 目标：**让偏好真正生效**（个人记忆和注意力仍在 `dsh-devfish-tasks` 内，不单拆插件）。

## 本轮已落地

### 03.2（第一段）结构化注意力规则

- `lib/memory-store.mjs` 新增 `matchNotificationRule(key, scopes)`：
  - 只匹配 `active + preference + confidence in (confirmed, habit)`；
  - `hypothesis` 永不改变行为（仅供参考）；
  - scope 按调用方顺序（更具体 → 更宽泛）匹配；
  - 对 `notification.routine_success`：`routineSuccessLevel(content)` 只产出 `silent` / `digest`（内容含「只归档/静默/别发/不推送」→ silent；含「摘要/digest」→ digest；无明确档位不算规则）。
- `task_finish` 通知计算后应用规则：
  - 只能把默认 `digest` 降为 `silent`；
  - **`now`（硬信号）不被覆盖；`userWaiting` → soon 不被覆盖；执行者明确建议 soon 也不被覆盖**；
  - decision 记 `memory_rule_id` / `memory_revision` / `reason_codes`（新增列，旧库幂等迁移）；
  - reason 写明「命中记忆规则 #id（scope）」。
- 作用域推导 `taskMemoryScopes(task)`：`project:<repo_id>` → `project:<repo目录名>`（含小写）→ `channel:weixin`（按来源消息）→ `global`。
  - 没有 repo path 的纯会话任务只可能是 channel/global；不伪装为项目作用域。
- `memory_remember` 工具文案补充：项目级「以后这个项目例行成功别发」用 `key=notification.routine_success`, `scope=project:<项目名>`, `confidence=confirmed`，content 写明只归档/不推送微信。
- 现有 3 条 `memory_seed` 保持 `confirmed`；其中全局 routine_success 的 content 含「摘要」→ 规则为 digest（与默认一致，不扩大静默范围）。

### 03.4（第一段）记忆视图 + 解释 + 撤销

- `GET /api/wechat-tasks/memory?view=active|reference|pending|revoked`：
  - active = 已生效（confirmed/habit，含 evidence/evidenceCount）
  - reference = 仅供参考（hypothesis）
  - pending = 待确认反馈候选（feedback_candidates new）
  - revoked = 已撤销/已被替代
  - 返回 counts（四类）
- `POST /api/wechat-tasks/memory {action:'revoke', id}` → 走 `memory.forget`（deprecated + 留纠正证据）。
- DevFish 任务台列表顶部新增「记忆与注意力」按钮 → `MemoryPanel`：
  - 四个 tab（带计数）、每项显示 scope/confidence/证据数；
  - 「为什么记得（查看证据）」展开 quote 与 source_type；
  - active 项「撤销这条记忆」。
- 任务详情新增「通知原因」行：显示最近一次 notification_decisions 的 level + reason（来自 `notificationDecision` API 字段）。

## 尚未完成（下一步 S3）

- 03.1 统一 memory repository/context：owner 映射、project registry 稳定 ID、上下文预算/来源过滤/候选隔离的完整版；当前只有全局 + 项目/渠道匹配的最小实现。
- 03.2 后半：影子模式（新旧策略回放对比）、临时专注模式、通知规则版本快照/回放 UI、完整 reason_codes。
- 03.3 reflection：日/周整理游标、候选批量公平、无变化静默等完整改造。
- 03.4 完整四类 UI（当前只有 memory 页与通知原因；"以后合并"快捷操作、更多回放入口未做）。
- `memory-store` 老接口仍保留，未迁移 `/task memory` 命令到新的来源/版本模型。

## 测试

- `test/s3-memory-attention.test.mjs` 2 项：
  - 项目 A confirmed 规则让 A 例行成功 → silent；B 保持 digest；needsAction → now；userWaiting → soon；forget 后恢复 digest；
  - 四类视图、证据、counts、POST revoke → revoked。
- 全量 **81/81 pass**。

## 说明

- 本轮只做了 S3 第一段可运行闭环；未把 S3 标成完成。

> **2027-01-01 更新：S3 已在单人本地插件范围收口，完整清单见 `docs/S3-COMPLETE.md`。**
> 后续继续加了临时专注模式、上下文预算跳过、通知 baseline 审计与影子统计、一键项目规则。

## 继续（2027-01-01）

- 任务详情新增一键按钮「以后这个项目例行成功只归档」：
  - 只对 `status=done` 且有 `projectScope` 的任务显示；
  - `POST /api/wechat-tasks/memory {action:'remember_routine_success', taskId}` 写入该项目的 confirmed `notification.routine_success` 记忆（sourceRef 记录任务号）；
  - `GET /api/wechat-tasks/tasks` 新增 `projectScope`（优先 `project:<repo目录名小写>`，否则 repo_id）。
- 通知决策新增 `baseline_level`（规则生效前档位）并随 API `notificationDecision.baselineLevel` 返回；
  详情「通知原因」显示 `digest → silent：…命中记忆规则 #…`，可直接看出被哪条规则降档。
- 新测试覆盖：一键按钮对应的 API 写入项目规则后，下一次 task_finish 从 baseline digest 降为 silent 并关联 memory_rule_id。
