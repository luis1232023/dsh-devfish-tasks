# DevFish 任务台 · 中文名与界面优化提案

## 中文名

- 主推：**DevFish 任务台**（产品名 DevFish，中文功能名「任务台」）
- 副标题：**任务信箱 · 执行控制**

已应用（本轮）：
- `client.js` 页面标题 h2：`微信任务` → `DevFish 任务台`
- `client.js` 侧边栏 label：`微信任务` → `DevFish 任务台`
- 文件头注释、`README.md`、`docs/DESIGN.md` 的标题/入口描述同步更新
- 已触发 profile reload；client 是前端 bundle，页面需要刷新后看到新标题
- **界面优化本身先只做 HTML demo，不改 live client 的列表/详情布局**

## HTML demo

- 文件：`docs/ui-demo/devfish-tasks-ui-demo.html`（自包含、无外部依赖；演示数据）
- 截图：`docs/verification/ui-demo-desktop.png`
- 用 Playwright 在临时 loopback 静态服务器实际渲染并截图（不是真实任务数据）

Demo 里展示的优化：

1. 标题/副标题：`DevFish 任务台` + `任务信箱 · 执行控制`
2. 顶部提醒条：`1 个任务等审批 · 带审批码回复` / `1 个任务已暂停 · 等待 task_resume`
3. 卡片有文字状态 chip：`等审批 · 审批码 7F3A`、`已暂停`、`停止中`、`执行中`
4. 详情抽屉显示审批码与可复制回复格式：`批准 T-0204 7F3A` / `拒绝 T-0204 7F3A`
5. 已完成组默认只显示最近 5 条；`展开更多已完成任务（另外 N 个）` / 收起
6. 正常完成/通知默认弱化为安静小字（`通知：已受理`），不再让每行都抢注意力；错误/失败红色保留
7. 顶部搜索框：按任务号或标题筛选，和状态 tab 叠加
8. 卡片不显示内部 workerId；详情保留「打开工人会话」按钮与 retry/continue/cancel 对应态

> 仍需在真实 client + API 落地的：`pendingApprovalCode`/pendingInputCount 投影、折叠状态、搜索框和详情抽屉等；
> 本轮只改名称相关标题，未把这些 demo 交互写进客户端。
