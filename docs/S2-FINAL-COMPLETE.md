# S2 最终收口（2026-12-31 10:05）

## 上轮最后两项

### 1) integration_mode：patch-only / pull-request（provider-agnostic）

- `assistant_integration_queue` 新增 `artifact_path TEXT`（旧库 ALTER）；GET integrations 返回 `artifactPath`。
- `processNextIntegration` 按 repo.integration_mode 分支：
  - `merge`：原逻辑不动（同 target 串行，按最新 target head 做 merge，CAS update-ref）。
  - `patch-only`：用 `git diff --binary <base_sha>..<head_sha>` 生成补丁写到
    `<worktreesRoot>/_integration_patches/<repoId>/<queueId>.patch`；队列 state=`patched`；
    **不改 target、不 push**；失败 state=`conflict`。
  - `pull-request`：**不推远端、不调平台 API**；生成平台无关 PR 请求包
    `<worktreesRoot>/_integration_pr/<repoId>/<queueId>.json`（queueId/taskId/repoId/repoRoot/targetRef/sourceRef/baseSha/headSha/diffDigest/remote/createdAt）；
    队列 state=`pr-ready`。人工或上层适配器按这个包创建 PR。
  - 仍然都要 integration lease（同 repo+target 串行）、protectedRefs 门禁、approvalCode（pending→used）。
- client 候选列表会显示 artifact 文件名；状态按原样显示。
- `test/s2-git-workspaces.test.mjs` 新测试：patch-only 生成补丁（含 diff），pull-request 生成请求包（targetRef/headSha/sourceRef），
  两者 target dev 都保持初始 sha；全过。

### 2) 浏览器截图

尝试用 Playwright 打开 http://127.0.0.1:49680，得到 401 Unauthorized（该 Web 连接需要认证）；
用 Windows CUA 点击 DSH 主窗口的「微信任务」被 HOST_INPUT_DENIED 拒绝（desktop input cannot target a DSH host executable window）。
**未拿到带新 UI 的浏览器截图**。client 的新待合入区域/授权按钮/paused/stopping 标签只经过语法检查和路由/handler 行为测试。
这不是功能缺失；只是自动化截图被本机权限限制。原「打开工人会话」按钮此前已实机确认可见。

## 状态

- 全量 **79 tests / pass 79 / fail 0**。
- 实机 reload 后 9 张 assistant_* 表、plugin active、integrity ok；未再创建真实任务（E2E 在前一轮用 T-0195 已完成：真实 ack、pause-confirm、resume followup、done）。
- 之前 doc `S2-TAILS-CLOSED.md` 中的「仅剩两项」在 10:05 已被本文件覆盖。

## 手动打开后的视觉确认（2026-12-31 10:23）

- 用户手动把 DSH 窗口切到「微信任务」列表；wincu 只读截图确认：标题「微信任务」、tab 计数（全部 194、完成 150、失败 4、取消 40）、
  顶部 T-0195「S2 真机确认与暂停自测 v2（只读，不写文件）」+「通知：已受理」，以及 T-0192 等历史任务行均可见。
- 截图保存在 `docs/verification/s2-task-list-manual-20261231.png`（1600×870、320KB 左右）。
- 自动截图仍被 401 / HOST_INPUT_DENIED 阻止；这次是用户手动打开后用只读 screenshot 拿到的。
- 因未进入详情，截图里看不到「打开工人会话」按钮；该按钮之前用户已确认可见（列表数据和 client 渲染逻辑未改）。
