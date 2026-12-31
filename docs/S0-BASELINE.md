# S0 基线：dsh-devfish-tasks 0.16.0（2026-12-30）

本轮**只做 S0（固定可回放基线）**，没有开始 S1 的边界修复，也没有动另一个插件
`dsh-centime-reports`。证据来自本机源码、真实运行宿主、ZIP，以及内存 stub 测试。

## 1. 版本与来源（00.1）

| 项 | 实测 |
|---|---|
| 本机源码 | `default-workspace/dsh-devfish-tasks/`，`package.json` 版本 **0.16.0** |
| ZIP | `default-workspace/dsh-devfish-tasks.zip`，SHA-256 `9EF602EE…BAB3C4C`，与设计书 02 记录的基线一致 |
| ZIP ⇄ 源码 | 解压到 `.tmp/s0-baseline/` 后逐文件 SHA-256 比对：**20/20 相同，无差异**（修改前） |
| 已安装插件 | `~/.dsh/profiles/desktop/node_modules/@local/dsh-devfish-tasks` 是指向本机源码目录的 junction，不是第二份拷贝 |
| 运行中的 DSH | `0.3.0-rc.2`（`cordis_inspect` → host Runtime.getVersion） |
| 运行中的插件 | `plugin_manager` → `include:dsh-devfish-tasks`，`enabled:true`，`fiberPhase:active` |
| 宿主服务 | `schedule` 服务存在；`dsh-im` 插件 active；`cordis_inspect` host Tool.listTools 能看到 18 个 `task_*` / `memory_*` 工具 |
| 源码仓库 | 该目录不是 Git 仓库，没有分支/commit 可报（不是在 myprojects 下改的仓库） |

> 设计书里写的 `D:/otherdesk/...`、`D:/luisdesk/...` 在这台机器上不存在；本机实际来源就是
> 当前工作目录下的源码和 ZIP。上面的哈希已把它与设计书基线对齐。

### 配置快照（脱敏）

**不给值**：`botId`、`targetId`、`dispatchCwd` 的值不写进本文，也不在健康投影里输出。

| 项 | 改前 | 改后 |
|---|---|---|
| bundle 模板 `cordis.patch.yml` 含 `botId` | 是 | **否** |
| bundle 模板含 `targetId` | 是 | **否** |
| bundle 模板含 `dispatchCwd` | 是 | **否** |
| 模板 `dispatch` / `allowRepoWrites` | `true` / `true` | **`false` / `false`（安全缺省）** |
| 本机 profile 覆盖 | 无 | `~/.dsh/profiles/desktop/cordis.patch.yml` 新增 `id: dsh-devfish-tasks` 的整份 `config`（20 个键） |

- 用本机 `yaml` 包解析验证：覆盖后的 config 与**改前模板 config JSON 深度相等**（20/20 键）；模板里已无
  三个设备值，YAML 解析正常。
- Loader 的 `config` 是整份替换、不是深合并，所以 profile 覆盖写全了该行需要的字段；没有改其它插件条目。
- 原文件备份在 `default-workspace/.tmp/s0-baseline/*.bak`（临时文件，不属于提交物）。
- 改后 `plugin_manager` 再次显示插件仍 `enabled:true / active`。

### 微信通道实测（2026-12-30 16:36，新配置下）

- 配置落位只读核对（只输出布尔值，不输出值）：本机 profile 覆盖含微信相关字段
  `botId`、`targetId`、`routingPrompt:true`、`approvalForward:true`、`approvalTimeoutMinutes:10`、
  `digestNotifications:true`；覆盖里的 `botId` 与 `~/.dsh/integrations/dsh-weixin/config.json` 的
  已连接账号一致，账号有 `connectedAt`。
- 真实发送一次：调用 `wechat_test_notify`，文本
  「DSH S0 微信通道测试：新配置（设备值走本机 profile 覆盖）已生效。收到这条说明通知链路是通的。」，
  工具返回 `测试消息已发送。`
- **用户随后在微信确认收到该条消息**。这证明新配置下
  「profile 覆盖 → 插件 notify → `dshIm.send` → 微信」的当前目标一次端到端可达。
- 这只是这一次人工确认；`dshIm.send` 的 `{sent:true}` 仍不是逐消息送达回执，C4 的自动回执结论仍是 unverified。

### 基线测试（改动前）

Node `v22.24.0`，命令 `node --test --test-reporter=spec "test/*.test.mjs"`，共 **23** 项：

- 第 1 轮 23 项全过；
- 随后 1 轮 **22/23**：失败的是
  `task_finish：用户正在等的普通结果进短窗合并，多条合成一条进展`（真实时间短窗/扫描的抖动）；
- 之后连续 6 轮均为 23/23。

即：原包的短窗时间相关断言存在偶发失败，**不能把「某次全绿」当作固定基线**。本轮新增的假时钟用例
（见 `test/s0-harness.test.mjs`）把这条路径改成手动推进 120 秒，不再依赖真实 sleep。

## 2. 可回放测试支架（00.2）

`test/support/plugin-harness.mjs` 在旧接口不变的前提下新增了可选项：

| 能力 | 入口 | 说明 |
|---|---|---|
| 假时钟 | `createFakeClock({start})` → `clock.install()` / `await clock.advance(ms)` / `clock.uninstall()` | 替换 `setTimeout/setInterval/clearTimeout/clearInterval/Date`；只在手动推进时触发到期定时器；`test/support/fake-clock.mjs` |
| 可等待事件 | `h.nextEvent(name, predicate?, {timeout})`，`await h.emitAsync(name, ...args)` | 事件仍同步分发给现有监听器；`nextEvent` 在匹配的 emit 时才 resolve（真实超时 `unref`） |
| 可控 Schedule | `createControllableSchedule()` → `create/list/view`、`created`、`bindDelivery(scheduleId, sessionId)` | 不建真实会话；`bindDelivery` 模拟投递回执把 schedule id 指向真实会话，供会话归属/审批测试用 |
| 会话归属 | `h.defineSession(id,{title})` / `h.sessionEvent(id, text)` | 生成与 dsh-im 同形的 `session/event`（user/message），可带标题模拟工人会话 |
| 模拟重启 | `await h.restart()` / `await h.restart({...config})` | 先跑旧 disposers（清定时器、关 SQLite），**保留临时目录与库**，再按当前配置重新 `apply()` 同一 dbPath |
| 去真外发 | `createPluginHarness` 的 `dshIm.send` 全部进入内存 `sent[]`；`close()` 最后删临时目录 | harness 内没有真 dshIm，不会发微信 |

> `waitFor`/`sleep` 仍走真实计时（不会被人为装上的假时钟卡住）；要推进模拟时间用 `clock.advance()`。

`test/s0-harness.test.mjs` 的 7 个用例（S0 交付的合同测试）：

0. 模板守卫：`cordis.patch.yml` 不含 `botId` / `targetId` / `dispatchCwd`，`dispatch:false`、`allowRepoWrites:false`。
1. 假时钟：120 秒短窗在 `advance(119_000)` 后不发，再 `advance(1_000)` 发一条 `⏱ 进展`；close 后无定时器残留。
2. 模拟重启：60 秒时重启，同一临时库存在、任务仍为 `done`、工具重新注册、再推 60 秒才发短窗。
3. 可控 Schedule：捕获派发请求的 `timing.after_seconds`、`target.create.cwd`、`agentPreset`；回执 `lastDelivery.targetSessionId` 可回绑会话。
4. 审批：按 schedule 回执的会话归属接住 `approval/request`，`task_decide` 回填一次；重启后旧审批按 rejected 结束且不再可回填。
5. 可等待事件：`nextEvent` 只在匹配值到来时 resolve；`emitAsync` 收集同步监听器结果不抛。
6. 降级：无 schedule → 建单成功但写 `dispatch-skipped`、`dispatch_id=NULL`；无 `botId/targetId` → `not-configured` 且不调 send。

结果见下一节；用例只操作内存 stub 和临时 SQLite。

## 3. 本轮验证结果

- 加入模板守卫后的第一次全量（`node --no-warnings --test --test-reporter=spec "test/*.test.mjs"`）：
  `tests 30 / pass 30 / fail 0`（旧 23 项 + 新 7 项）。
- 随后再跑 2 轮全量：一轮 30/30；一轮 **29/30**，失败仍是改动前就偶发的真实时间用例
  `task_finish：用户正在等的普通结果进短窗合并，多条合成一条进展`。
  **这是旧 S1 要修的边界，S0 没有改 index.js 的去修它**。
- 新 `test/s0-harness.test.mjs` 单独连续跑 5 轮：每轮 **7/7 pass**（假时钟，不依赖真实 sleep）。

所以：S0 的 7 个合同测试稳定通过；旧 23 项仍有 1 项真实时间抖动，**不能把某一次 30/30 当作稳定基线**。
S1 的「旧 23 项逐条复核 + 固定时钟连续 20 轮」退出条件**还没做**（属于下一阶段）。

只读健康投影：`node scripts/s0-health.mjs`（输出脱敏 JSON；可能写系统临时目录的 harness 临时库并随即删除）。
契约清单见 `docs/S0-CONTRACT.md`，本次输出快照见 `docs/S0-HEALTH.json`。
