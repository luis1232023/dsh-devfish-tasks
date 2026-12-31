# S2 简化版：Git 规则回归「按目录 + 项目自己的规则」（2026-12-31）

按用户纠正：**插件不定义 Git 工作流平台**。仓库的 remote、SSH/凭据、PR 平台、main/master/dev 流程由项目自己的
AGENTS/README/CI 和本机 git 全局配置负责。插件只保留执行隔离和与任务号关联的简单规则。

## 做了什么

- **删掉插件级仓库注册表/策略**：不再读取 `config.repositories`；不再要求 `repoId / targetRef / integrationRef /
  allowedIntegrationRefs / protectedRefs / branchPrefix / integrationMode` 配置。
- **删掉合入编排**：`assistant_integration_queue` / `assistant_integration_approvals` 不再被任何流程使用；
  `enqueueIntegration`、`processNextIntegration`、`/api/wechat-tasks/integrations`、
  `/api/wechat-tasks/integration-action`、client 待合入候选区和授权合入按钮全部移除。
- 不再做 merge / push / PR-ready 包 / patch-only 产物；`assistant_repositories` 等旧表留作历史 schema（未 drop，避免破坏性迁移），
  但新流程不写、不读。
- `lib/execution/git-workspaces.mjs` 精简为：`identifyRepository`（按目录 git-common-dir 得出 repo_id）、
  `resolveRepositoryBase`、`prepareRunWorktree`、`captureRunCandidate`。

## 现在仅有的简单规则

1. `task_create` 新增可选 **`repoPath`**（本机 Git 仓库目录）和 **`baseRef`**（可省略）。
   - 不传 repoPath：老行为不变，不创建 worktree。
   - 传 repoPath：运行时识别仓库（无需插件注册表）；`baseRef` 显式指定则用它。
   - 不传 `baseRef` 时按仓库现有本地分支依次选：**dev → fat → main → master**（都没有时再看
     `refs/remotes/origin/{dev,fat,main,master}`）；再没有就用当前检出的分支/HEAD。
2. 每个 Run 自动从选定 base 建独立分支 + worktree；分支名固定为 **`task/T-0001-r1`**（任务号 + epoch）。
   - 同 repo 多任务：各自以 dev/fat/main/master 为 base 拉自己的分支/worktree，互不共享分支；branch lease 单写者。
   - `task_claim` 复用派发前的 reserved Run/worktree。
   - prompt 写清 worktree/branch/base 和：PR/MR 标题必须包含任务号 `T-xxxx`，使用项目自己的 gh/glab/脚本流程；
     不自行合并到 dev/main/master。
3. 插件**不合并、不 push、不创建 GitHub/GitLab PR**；是否提 PR/怎么提由项目规则和用户当次授权决定。
4. 保留的仍是执行控制：Run/epoch/租约/真实 session 绑定、审批快照+code、run_inputs/steer/ack、
   pause/resume、cancel→stopping→whenIdle→stop-confirmed、commandId 幂等、本地投影/会话按钮回填。

## 测试

- 删除了依赖旧注册表/整合队列的 `s2-integration-api.test.mjs`、`s2-git-workspaces.test.mjs`
  （其中旧的 merge/patch-only/pull-request 测试随功能一起移除）。
- `s2-worktree-wiring.test.mjs` 重写：无 config.repositories；`task_create({repoPath})` 自动取 dev（dev 优先）、
  建 `refs/heads/task/T-0001-r1` worktree、prompt 含 worktree 与 PR 标题含任务号规则、claim 复用 Run；
  无效目录/baseRef 在创建任务前拒绝。
- 全量 **75 tests / pass 75 / fail 0**。

## 说明

- `assistant_repositories / assistant_integration_queue / assistant_integration_approvals` 及
  `assistant_runs.target_ref/repo_id` 等列在旧库还在（不 drop 数据），新代码不再使用它们；
  `assistant_task_control.repo_path` 是新增的简化字段。
- README 的 `repositories` 配置项已删除；`worktreesRoot` 保留。
