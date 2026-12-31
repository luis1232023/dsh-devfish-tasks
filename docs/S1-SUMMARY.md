# S1 阶段总结 · dsh-devfish-tasks（2026-12-30）

**范围**：只改 `dsh-devfish-tasks` 一个插件；`dsh-centime-reports` 没动；S2 未开始。

| 项 | 状态 | 设计文档 / 测试 |
|---|---|---|
| 01.1 固定窗口批次 | 完成 | `docs/S1-01.1-FIXED-WINDOW.md` · `test/delivery-batch.test.mjs` (7) |
| 01.2 统一发件箱 outbox | 完成 | `docs/S1-01.2-OUTBOX.md` · `test/delivery-outbox.test.mjs` (8) |
| 01.3 记忆作用域/事务/反思只建议 | 完成 | `docs/S1-01.3-MEMORY-SCOPE.md` · `test/memory-scope.test.mjs` (4) |
| 01.4 running/审批/取消边界 | 完成 | `docs/S1-01.4-TASK-BOUNDARIES.md` · `test/task-boundaries.test.mjs` (4) |
| 01.5 client 投影 | 完成 | `docs/S1-01.5-CLIENT-PROJECTION.md` · `test/web-projection.test.mjs` (4) |

## 代码面

- 新 `lib/delivery/batch.mjs`：固定窗口纯函数。
- 新 `lib/delivery/outbox.mjs`：投递分类、退避、幂等键。
- `lib/memory-store.mjs`：owner+scope+type+key 定位、事务、证据去重、反思只建议。
- `index.js`：schema/migrations、短窗批次、outbox、记忆边界、claimToken、取消清理、派发投影/后台补查、旧 API 新字段、写模式 prompt。
- `client.js`：派发/通知标签、详情两行、availableActions 控制按钮、不再误写“结果已推送到微信”。
- `lib/insights.mjs`：queued_outbox 不算及时告知。

## 退出条件复核

- 旧 23 项：都保留通过。唯一迁移是 01.4 的 claim 辅助 —— 旧的“claim 后无凭证 finish”按新契约变为待核对，测试辅助改成从 `task_claim` 返回的 `claimToken=` 解析后原样传入；理由/等价保护见 `S1-01.4-TASK-BOUNDARIES.md`。
- **固定时钟回放连续 20 轮**：最后全量 `node --no-warnings --test --test-reporter=dot "test/*.test.mjs"` 连跑 **20 轮，0 失败**（57 tests 每轮）。
- 回填不一致时停止自动重试：outbox 的 unknown/failed/cancelled 不会被 `status='pending'` 扫描；01.2/01.4 测试覆盖。
- 实机每个阶段都用数据库副本 dry-run + profile 重组后迁移验证；原任务状态计数未变、`integrity_check=ok`、插件 active。迁移时没有 pending/running 在途任务。
- 没有做 Live 浏览器截图（本地 tasks API 401）；UI 用 harness 假 webServer 的同一 route handler 测过。

## 已知边界（S2 再做）

- claimToken 是工具层凭证，不是宿主级 Run/session 绑定。
- 没有真正停止 worker 的 `agent.cancel`；取消只做状态/审批/未发卡边界。
- 审批仍是进程内按任务号 Map；跨重启的一次性请求绑定仍在 S2。
- 后台补查只覆盖活跃未绑定任务；历史终态任务不补 session 映射。
- 记忆 owner 仅 `local`；完整 owner 映射/规则编译器/预算在 S3。
