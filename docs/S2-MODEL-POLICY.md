# S2 自动模型策略 modelPolicy + 配置界面（2026-12-31）

按要求：**插件默认使用 DSH 默认模型；只有任务分类 / 优先级命中插件配置的规则时才自动选模型。** 分类不清楚或没有规则命中时继续使用 DSH 默认模型。不提供任务级手工选择。

## 配置界面

- DevFish 任务台列表顶部 → **「模型策略」**按钮 → 打开自动模型策略配置页。
- 配置页读取 DSH 已配置的模型（`llm.listProviders()` + `llm.listModels(provider)`）并在下拉框中按 `provider / model` 展示。
- 每条规则可配置：
  - `kind` 中文多选标签：写代码 / 测试 / 调研 / 写作 / 运维 / 通用（对应 code / test / research / writing / ops / general）；也可保留自定义值
  - 最低优先级中文下拉：不限 / 普通（0 及以上）/ 较高（5 及以上）/ 高（8 及以上）/ 最高（10 及以上）；旧的自定义数字也保留显示
  - 模型下拉（来自 DSH 模型目录；当前配置但不在目录中的旧模型也会显示）
  - `reasoning`（可选，自由填写 effort id）
- 没有“默认模型”控件：界面只显示当前 DSH 默认模型（`agentDefaultModel.currentSelection()`）作为提示。
- **清空策略** + 保存：规则为空即 `modelPolicy: null`，全部任务回到 DSH 默认模型。
- 保存通过 Host `configEditor.edit(entry, current => ({...current, modelPolicy}))` 写回当前 profile 配置，不直接改 profile 文件；不可保存时显示 503 错误。
- 接口：`GET /api/wechat-tasks/model-policy` 返回 `{policy, models, dshDefault}`；`POST` 接受 `{modelPolicy}`。

## 解析规则

- `resolveTaskModelSelection(policy, {kind, priority})` 按 rules 顺序匹配：
  - `when.kind`：字符串或数组，大小写不敏感；
  - `when.minPriority`：`task.priority >= minPriority`；
  - 一条规则同时有两者时都需满足。
- 匹配第一条后把 `{provider, model, reasoningEffort?, source:'rule:N'}` 快照到 `assistant_task_models`（只在 task_create 时；之后改配置不影响已有任务）。
- **未命中规则 / kind 为空 / 分类不清楚 → 不写 model 快照 → 旧派发路径 `target.new` → 继承 DSH 默认模型。**
- `modelPolicy` 不再支持配置 `default`；`normalizeModelPolicy` 遇到非空 `default` 会拒绝保存，默认模型统一由 DSH 管。

## 派发

命中规则的任务：

1. `sessionController.create({cwd?, agentPreset?})` 先建 worker Session；
2. `agents.get(sessionId)` 拿 Agent，先 `ctx.get('llm').resolveCallConfig(selection)` 校验，再 `agent.model.select(selection)` **只改该 Session**；
   - 不调用会改 DSH 全局默认模型的 `sessionController.selectModel`；
3. `schedule.create({target:{kind:'session', sessionId}})` 投 prompt，保证第一条 prompt 就是选中的模型；
4. sessionController / 模型 / agent.model.select 不可用时派发失败并写 `dispatch-failed`，不悄悄回退。

未命中规则的 task 保持旧行为：`schedule.create({target:{kind:'new', create:{cwd, agentPreset}}})`。

## 测试 / 验证

`test/s2-model-policy.test.mjs`：
- kind=code → rule1（含 reasoningEffort），priority=8 → rule2；
- kind=general priority=0 → 无 `assistant_task_models` 行、**不调 sessionController**、schedule 用 `target.new`；
- `target sessionId`、`agent.model.select` 的 selection、快照 source 正确；
- sessionController 不可用时 dispatch_state=failed、schedule.create 0 次、`dispatch-failed` 记录 `model-policy-unavailable`。

全量测试通过（78+，含旧测试）；实机 reload 后插件 active，当前 profile 未配置策略 → 全部任务继承 DSH 默认模型。
