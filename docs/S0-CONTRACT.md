# S0 契约测试清单与只读健康投影（dsh-devfish-tasks 0.16.0）

> **结论只到证据的强度为止。** `supported` 若 scope 是 `harness`，只表示插件侧在当前 harness 上
> 过了自动化合同测试，不等于真实宿主或真实微信已经验证。`unverified` 是还没验证；`unavailable`
> 是当前实现里没有这条可信路径。状态只有 `supported` / `unavailable` / `unverified` 三种。

## 运行方式

```powershell
cd default-workspace/dsh-devfish-tasks
node scripts/s0-health.mjs                                  # 只读健康投影，脱敏 JSON
node --test --test-reporter=spec "test/s0-harness.test.mjs"  # S0 的 7 个合同测试
node --test --test-reporter=spec "test/*.test.mjs"           # 30 项全部回归
```

`scripts/s0-health.mjs` 读取 package / ZIP 哈希 / 模板与 profile 的配置**键名** / profile junction，
再用 `createPluginHarness`（临时 SQLite + 内存 dshIm stub）看工具注册。它**不调用** `wechat_test_notify`，
**不连接**真实 dshIm / 微信；输出不包含 `botId`、`targetId`、`dispatchCwd` 的值。可传
`--profile-dir`、`--plugin-dir`、`--zip` 指向其它位置。

## 检查清单（2026-12-30 运行 `scripts/s0-health.mjs` 的结果）

| # | 检查（id） | 状态 | 范围 | 证据 | 缺失/不确定时的表现 |
|---|---|---|---|---|---|
| C1 | 工具实际可见性 `tools.visibility` | **supported** | live + harness | `cordis_inspect` host `Tool.listTools` 看到 18 个 `task_*` / `memory_*` 工具；harness 同名注册 18 个，无缺失 | `task_*` 由 tools 硬依赖注册；缺 `schedule`/`dshIm` 是可选注入，不静默切别的执行器 |
| C2 | 派发请求形状 `dispatch.request-shape` | **supported** | harness | 可控 Schedule 捕获 `timing.kind=after`、`after_seconds`、`target.kind=new`、`target.create.cwd`、`agentPreset`；`tasks.dispatch_id` 等于返回的 id | 见 C9 |
| C3 | 真实宿主 cwd 是否生效 `dispatch.working-directory-effective` | **unverified** | live | 只证明请求里带了 `target.create.cwd`；没有在真实 `dsh-schedule` 上确认目标会话真的用了该目录 | 未设 `dispatchCwd` 时请求里就没有 cwd，退回宿主会话默认 |
| C4 | 投递回执 `delivery.receipt` | **unverified** | live | `dshIm.send` 返回 `{sent:true}` 只被当作接口接受；没有微信送达回执。harness 只证明内存 stub 被调用 | 非 `sent:true` 或抛错 → 进 outbox 重试；这是 S1 要修的重试/去重边界，不表示已送达 |
| C5 | 审批转发（插件侧） `approval.forward` | **supported** | harness | 按 `schedule.view.lastDelivery.targetSessionId` 的会话归属接住 `approval/request`；`task_decide` 只能回填一次；重启后旧审批返回 rejected | 无 deliver → 交给原生 `next()`；会话映射不到 → 也 `next()`（不冒认） |
| C6 | 真实宿主审批互操作 `approval.live-interop` | **unverified** | live | 没有在真实任务会话触发过宿主 `approval/request`；只走了 harness 上同一段处理函数 | 需要实际审批场景才能升级为 supported |
| C7 | 可信会话归属 `session.ownership-trusted` | **unavailable** | live | 没有宿主签发的 session→task 绑定；当前靠会话标题里的 `T-xxxx`、工人提示词文本、`schedule.view` 回执推断（`index.js` 的 `rememberWorkerSession` / `rememberWorkerSessionFromEvent` / `resolveTaskIdBySession`） | 找不到就退回 `next()`/无映射；**不能把标题/文本推断当授权证明** |
| C8 | 停止信号 `stop.signal` | **unavailable** | live | `task_cancel` 只改 SQLite 的 status（`cancelTaskRow`），没有调用 schedule / agent 取消，没有停止回执；运行中的工人收不到停止 | 取消后只能显示「已取消」，**不能声称已停**；这是 S1/S2 的边界 |
| C9 | 缺 schedule 的降级 `degrade.no-schedule` | **supported** | harness | 无 schedule 时建单成功，但 `task_events` 写 `dispatch-skipped: 派发跳过：schedule 服务不可用`，`dispatch_id=NULL` | 不会谎报已派发；任务留在 pending |
| C10 | 缺 botId/targetId 的降级 `degrade.no-target` | **supported** | harness | `wechat_test_notify` 返回 `测试消息未发送：not-configured`，`h.sent.length=0`，没调 send | 不静默改用其它收件人 |
| C11 | 配置脱敏与等价 `config`（见基线报告） | **supported** | 本机实测 | YAML 解析通过；模板无设备值、`dispatch:false`、`allowRepoWrites:false`；profile 覆盖与原模板 config 深度相等（20/20 键） | 缺省不绑定设备/不自动派发/不写仓库；本机能力由 profile 覆盖恢复 |

`statusCounts`：supported 5、unverified 3、unavailable 2。

2026-12-30 实测：新 7 项合同测试单独连跑 5 轮均 7/7 通过；全量 30 项第一次 30/30，
之后有一轮 29/30（旧的真实时间短窗用例偶发失败，属于 S1 的修复范围，本轮没有改 `index.js`）。
**不能把旧 23 项某次全绿当稳定基线。**

**微信通道端到端（2026-12-30 16:36）**：新 profile 覆盖下调用 `wechat_test_notify` 返回
`测试消息已发送。`，**用户在微信确认收到**。所以“当前微信目标可达、新配置在真实链路上能用”
这一次是 **supported（人工一次实测）**；但 C4 的「每一条消息有自动送达回执」仍 **unverified**，
不能从一次人工确认推出自动回执能力。

## 本轮已关闭的合同测试（可重复）

- [x] **假时钟 120 秒**：`advance(119_000)` 不发，`advance(1_000)` 才发 `⏱ 进展`；`close` 后无残留定时器。
- [x] **同一临时库重启**：旧 disposers 只清定时器/关 SQLite，不删目录；`restart()` 后任务还在，再推进 60 秒能发。
- [x] **可控 Schedule / 回执**：请求可检查、`dispatch_id` 正确、`lastDelivery.targetSessionId` 可回绑会话。
- [x] **审批一次**：`approval/request` 按会话归属接住 → 微信卡 → `task_decide approve` → `allowed-once`；重启后旧审批 rejected。
- [x] **可等待事件**：`nextEvent` 等匹配值；`emitAsync` 等到监听器结果。
- [x] **降级**：no-schedule / no-target 都明确报错或记事件，不静默改走真发送。
- [x] **模板脱敏守卫**：bundle 模板不含三个设备值，`dispatch:false`、`allowRepoWrites:false`。

## 仍未验证 / 不可用的（留给后续阶段，不在 S0 假装有）

- **真实 dshIm 的 `sent:true` 是否等于已送达微信**：unverified（C4）。
- **真实 `dsh-schedule` 是否把 `target.create.cwd` / preset 用在目标会话**：unverified（C3）。
- **真实宿主审批事件能否到插件的 `prepend` 监听器**：unverified（C6）。
- **可信会话归属**：unavailable（C7）；现有标题/文本匹配只作兜底，不能授信。
- **停止运行中的工人**：unavailable（C8）；目前 `task_cancel` 只改库。
- 真正部署过的微信收件目标、消息正文、凭据值不在本文与投影里出现。
