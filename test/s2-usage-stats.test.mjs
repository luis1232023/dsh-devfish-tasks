import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { claimTokenOf, createPluginHarness, waitFor } from './support/plugin-harness.mjs'

const baseConfig = {
  memory: false, routingPrompt: false, dispatch: false, stuckWatchdog: false,
  notifyRetry: false, digestNotifications: false, soonSweepSeconds: 86400,
}

function rows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return db.prepare(sql).all(...params) } finally { db.close() }
}

function callRoute(h, path) {
  const route = h.webRoutes.get(path.split('?')[0])
  assert.ok(route)
  return new Promise((resolve, reject) => {
    const req = new EventEmitter(); req.method = 'GET'; req.url = path; req.destroy = () => {}
    const res = { status: 0, writeHead(status) { this.status = status }, end(body) { try { resolve({ status: this.status, body: JSON.parse(body) }) } catch (e) { reject(e) } } }
    try { route.handler(req, res) } catch (e) { reject(e) }
  })
}

test('S2 统计：assistant/message.usage 按 seq 幂等入库，API 返回 token / 完成时间 / 耗时 / 审批码', async () => {
  const h = createPluginHarness({ ...baseConfig, approvalForward: true, approvalTimeoutMinutes: 10 }, { webServer: true })
  try {
    h.tools.get('task_create').execute({ title: '统计投影', body: 'x' })
    const claimed = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' })
    const token = claimTokenOf(claimed)
    h.defineSession('sess-stats', { title: 'T-0001 统计投影' })
    h.sessionEvent('sess-stats', '开始')
    const session = { id: 'sess-stats', title: 'T-0001 统计投影' }
    const emitUsage = (seq, u) => h.emit('session/event', session, {
      type: 'assistant/message', seq, time: 1798684000000 + seq,
      data: { usage: u, message: { source: { provider: 'provider-x', model: 'model-y' } } },
    })
    emitUsage(10, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 0, reasoningTokens: 5, totalTokens: 425 })
    emitUsage(10, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 0, reasoningTokens: 5, totalTokens: 425 }) // 重放
    emitUsage(11, { inputTokens: 50, outputTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 260 })
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM assistant_run_usage_events WHERE task_id = 1')[0].c, 2, '同 seq 重放不重复累计')

    const approvalPromise = h.emit('approval/request', {
      agent: { session: { id: 'sess-stats' } }, toolName: 'pwsh', reason: '统计测试',
    }, () => 'native')[0]
    await waitFor(() => h.sent.some((entry) => /请求审批/.test(entry.content)))
    const message = [...h.sent].reverse().find((entry) => /请求审批/.test(entry.content)).content
    const code = /审批码\s+([0-9A-F]{4})/.exec(message)[1]
    let res = await callRoute(h, '/api/wechat-tasks/tasks?limit=20')
    assert.equal(res.status, 200, JSON.stringify(res.body))
    let task = res.body.tasks[0]
    assert.equal(task.pendingApprovalCode, code)
    assert.deepEqual(task.usage, {
      inputTokens: 150, outputTokens: 30, cacheReadTokens: 500, cacheWriteTokens: 0,
      reasoningTokens: 5, totalTokens: 685, events: 2,
    })
    assert.equal(task.completedAt, null)
    assert.equal(task.durationMs, null)

    assert.match(h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'reject', code }), /已拒绝/)
    assert.equal(await approvalPromise, 'rejected')
    const done = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: token, resultSummary: '完成', suggestedLevel: 'silent', why: 'test',
    })
    assert.match(done, /已完成/)
    res = await callRoute(h, '/api/wechat-tasks/tasks?limit=20')
    task = res.body.tasks[0]
    assert.ok(task.completedAt)
    assert.equal(task.durationMs, Date.parse(task.completedAt) - Date.parse(task.createdAt))
    assert.equal(task.usage.totalTokens, 685)
    assert.equal(task.pendingApprovalCode, null)
    const stored = rows(h.dbPath, 'SELECT provider, model FROM assistant_run_usage_events LIMIT 1')[0]
    assert.equal(stored.provider, 'provider-x')
    assert.equal(stored.model, 'model-y')
  } finally {
    await h.close()
  }
})
