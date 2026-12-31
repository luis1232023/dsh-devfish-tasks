# S2 自动模型策略 modelPolicy（2026-12-31）

按用户要求：**不做手工选模型 UI / 任务参数，模型只在 task_create 时由插件配置自动选择一次。**

## 配置

插件配置（本机 profile 的 `cordis.patch.yml` 可在 `dsh-devfish-tasks` 行 config 里加，或直接改插件配置）：

```yaml
modelPolicy:
  rules:
    - when: { kind: code }
      provider: <provider>
      model: <model>
      reasoningEffort: high        # 可选
    - when: { kind: [research, writing] }
      provider: <provider>
      model: <model>
    - when: { minPriority: 8 }
      provider: <provider>
      model: <model>
  default:                          # 可选；null/省略 = 继承 DSH 默认模型
    provider: <provider>
    model: <model>
```

- `when` 支持 `kind`（字符串/数组，大小写不敏感）和 `minPriority`（priority ≥ 值）；可同时写。
- rules 按顺序匹配第一条；匹配不到用 `default`；都没有则继续走 DSH 默认模型（和旧逻辑一致）。
- 结果写入 `assistant_task_models`（task_id / provider / model / reasoning_effort / source / selected_at），之后改配置不影响已有任务。
- `source` 是 `rule:1` 或 `default`；API `/api/wechat-tasks/tasks` 的 `model` 字段返回这个快照，详情显示「模型 ...（规则 1 自动）」。
- **没有 `model` 手工参数，也没有模型选择框**。

## 派发方式（为什么需要 sessionController）

DSH 的 `schedule.create` 新会话 target 只支持 `cwd` / `agentPreset`，没有 model 字段。所以命中 `modelPolicy` 的任务：

1. `sessionController.create({cwd?, agentPreset?})` 先建一个 worker Session（尚未投 prompt）；
2. 用 `agents.get(sessionId)` 拿 Agent，`agent.model.select({provider, model, reasoningEffort?})` 只改这个 Session 的模型；
   - 如果 `ctx.get('llm')?.resolveCallConfig` 存在会先校验模型；
   - **没有调用 `sessionController.selectModel`**，因为那个方法会同时改 DSH 全局默认模型；
3. `schedule.create({target: {kind:'session', sessionId}})` 投 prompt，保证第一条 worker prompt 用的就是自动选中的模型；
4. 若 `sessionController` 不可用 / 模型不可用 / agent.model.select 不可用，则派发失败并写 `dispatch-failed` 事件，不会悄悄用默认模型。

## 测试

`test/s2-model-policy.test.mjs`：
- kind=code → rule1（含 reasoningEffort），priority=8 → rule2，其余 → default；
- 断言没有 `target.create`（先建 session）、`schedule.target = {kind:'session', sessionId}`、`agent.model.select` 收到正确 selection、`assistant_task_models` 快照正确；
- sessionController 不可用时 dispatch_state='failed'、schedule.create 0 次、`dispatch-failed` 记录 `model-policy-unavailable`。

全量 78/78 pass。实机 reload 后 `assistant_task_models` 表存在、integrity ok；当前 profile 未配置任何 modelPolicy → modelPolicy=null，行为与以前一致（继承 DSH 默认模型）。
