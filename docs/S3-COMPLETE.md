# S3 收口：个人记忆与注意力（2027-01-01）

状态：**S3 在本插件的单人本地场景下完成**（仍旧内聚在 `dsh-devfish-tasks`，不拆新插件）。

## 03.1 记忆库 / 上下文

- `memory_items` 保留 owner/scope/type/key、version、source、confidence；`memory_evidence` 以 `memory_id + evidence_key` 去重；替换/撤销同事务留证据（S1 已测）。
- 作用域：`global` / `project:<repo_id>` / `project:<目录名小写>` / `channel:weixin`（按来源消息）；无项目身份的纯会话任务不会误用项目规则。
- 只有 `active + preference + confirmed/habit` 才能影响注意力；`hypothesis` 只供参考，不改通知。
- `compileContextBlock(maxChars=900)` 超长条目跳过并继续尝试较短条目，末尾说明几条因预算未放入；仍只常驻 global 已确认偏好/规则。
- 采集入口沿用已分类微信主会话 + 清洗引用/注入块；工人/定时/无身份消息不进候选。
- `memory_search` / `memory_forget` 可查、可撤销；撤销后规则立即失效并留 correction 证据。

## 03.2 偏好编译 → 注意力规则（真正生效）

- `notification.routine_success` 的已确认记忆编译为有限规则：
  - content 含「只归档/静默/别发/不推送/不打扰…」→ `silent`
  - 含「摘要」→ `digest`
  - 只允许这两档；**永远不覆盖 now**（硬信号），也不覆盖 userWaiting→soon、执行者明确建议 soon。
- 优先级：项目规则（`project:<repo_id>` → `project:<目录名>`）→ channel → global；同作用域有多个时取最新确认版。
- 决策记录写入 `memory_rule_id / memory_revision / reason_codes / baseline_level`（旧库幂等补列）：
  - `baseline_level` = 没命中规则前的档位，`level` = 最终档位；
  - 详情「通知原因」显示 `digest → silent：…命中记忆规则 #id（scope）`；
  - `/api/wechat-tasks/attention` 的 stats 提供 decisions / downgraded 作为回放对照（影子效果统计）。
- 临时专注模式：`attention_focus_windows` 表；`POST /api/wechat-tasks/attention` 支持 `focus/minutes/scope`、`clear/id`。
  - 专注只把普通 digest 压为 silent；
  - 硬信号 now、userWaiting、执行者建议 soon 仍正常；
  - 与安静时段独立，到期自动失效，可手动结束。
- 页面：记忆与注意力页顶部有「专注 1 小时 / 结束专注」，显示当前专注与自动降档统计。

## 03.3 夜间整理 / 日程

- 保留既有每日 `记忆整理` 与每周 `协作习惯周复盘` schedule；`feedback_candidates` 只收集有偏好线索的已分类主会话文本，带编号供 `memory_reflection_brief` 分批（LIMIT 40）读取、`memory_reflection_ack` 标记处理。
- 夜间整理仅写 hypothesis 候选；不覆盖已确认/习惯项（S1 测试保留），无新增合格证据不调用模型（prompt 约束保留）。
- 日程重载利用 `plugin_meta` 的 schedule id 与 title 查找去重，不重复创建。

## 03.4 界面

- DevFish 任务台顶部「记忆与注意力」：
  - 已生效 / 仅供参考 / 待确认 / 已撤销 四个 tab + 计数；
  - 每条显示 scope/confidence/证据数；展开「为什么记得」看 quote + source type；
  - 已生效可「撤销这条记忆」（POST /api/wechat-tasks/memory revoke）。
- 任务详情「通知原因」行与一键按钮「以后这个项目例行成功只归档」：
  - 从 task 的 `projectScope` 写 confirmed 记忆；
  - 下一次 task_finish 直接 baseline digest → silent 并关联 memory_rule_id。
- 撤销后新任务恢复默认；已入队/已归档历史不补发（规则只在 task_finish 时计算）。

## 验证

- `test/s3-memory-attention.test.mjs` 4 项：项目 A 规则静默/B 摘要、硬信号/等待不被静默、撤销恢复、一键记忆、专注模式、四类视图/证据/revoke。
- 全量 **83/83 pass**（含 S0/S1/S2 全部回归）。
- 已 reload 实机；`notification_decisions` 新增列迁移成功、`integrity_check=ok`；插件 active。
- 提交见 git log（S3 收口 commit）。

## 已知边界（设计范围外）

- 当前是单机单 owner（owner='local'），未做多用户身份映射。
- 规则 compiler 基于稳定 key + 明确词，不做 LLM 语义推断；不确定的归纳只进 hypothesis/候选。
- 专注模式 UI 只放全局 1 小时快捷按钮；API 支持 project/channel scope 与 1–1440 分钟。
- 「按项目灰度/影子切换」用 baseline_level 回放对比 + 规则作用域实现；没有单独的 per-project rollout 开关。

## 2027-01-01 补充：初始化默认完成汇报

- **开发类**（code/test/refactor/design/git/update/release/dev/development）默认合并成 **digest 完成摘要**（多个任务按摘要批次一起汇报）；即使工人建议 now/silent，也回到 digest，除非有硬信号/用户等待/明确要求静默。
- **调研/确认/命令类**（research/analysis/command/confirm/confirmation/check/verify/review/ops）完成后默认 **now 即时汇报**；旧 global「摘要」种子不阻止该默认，项目级记忆/专注/明确要求静默除外。
- 硬信号（needsAction/impact/uncertain/attentionInSummary）始终优先 → now；用户正在等待 → soon。
- 其他有分类任务：工人建议 silent 时默认升为 digest；任务标题/正文明确「不用告诉我 / 只归档 / 不推送」、已确认记忆（silent）、临时专注模式可静默。
- 无分类任务沿用旧策略（兼容旧任务与旧测试）。
- worker prompt 增加要求：有分类的完成任务默认给完成摘要，不要用 silent 省略汇报。
- 测试 `test/s3-memory-attention.test.mjs` 覆盖：kind=code + silent 建议 → digest（kind-default:batch）；kind=research + silent 建议 → now（kind-default:immediate）；正文「不用告诉我」→ silent。
