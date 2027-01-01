import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { claimTokenOf, createPluginHarness, waitFor } from './support/plugin-harness.mjs'

const baseConfig = {
  routingPrompt: false, dispatch: false, stuckWatchdog: false, notifyRetry: false,
  memory: false, digestSweepSeconds: 86400, soonSweepSeconds: 86400,
}

function readRows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return db.prepare(sql).all(...params) } finally { db.close() }
}
function callRoute(h, method, path, payload) {
  const route = h.webRoutes.get(path.split('?')[0])
  assert.ok(route)
  return new Promise((resolve, reject) => {
    const req = new EventEmitter(); req.method = method; req.url = path; req.destroy = () => {}
    const res = {
      status: 0,
      writeHead(status) { this.status = status },
      end(text) { try { resolve({ status: this.status, body: JSON.parse(text) }) } catch (e) { reject(e) } },
    }
    try { route.handler(req, res) } catch (e) { reject(e); return }
    if (method === 'POST') queueMicrotask(() => { req.emit('data', Buffer.from(JSON.stringify(payload ?? {}))); req.emit('end') })
  })
}
function createClaim(h, title) {
  const created = h.tools.get('task_create').execute({ title, body: 'x' })
  const id = /T-\d+/.exec(created)[0]
  const claimed = h.tools.get('task_claim').execute({ workerId: 's4-worker', id })
  return { id, numeric: Number(id.slice(2)), token: claimTokenOf(claimed) }
}

test('S4 交付验证：passed/partial/未覆盖/基线入证据；partial 变不确定；failed 不把任务当完成', async () => {
  const h = createPluginHarness({ ...baseConfig }, { webServer: true })
  try {
    const t1 = createClaim(h, '修复按钮文案并验证')
    const res = await h.tools.get('task_finish').execute({
      id: t1.id, claimToken: t1.token, resultSummary: '已修复，但未跑 E2E',
      verificationStatus: 'partial', verificationSummary: '单测和 lint 通过；E2E 环境缺失',
      verificationChecks: [
        { name: 'lint', status: 'passed', command: 'npm run lint', exitCode: 0, passed: 12, failed: 0, skipped: 1, durationMs: 12 },
        { name: 'e2e', status: 'skipped', command: 'npm run e2e', exitCode: null, passed: 0, failed: 0, skipped: 3 },
      ],
      verificationUncovered: ['E2E 登录流程', '移动端 375px'],
      baselineFailure: '修复前按钮点击无反应',
    })
    assert.match(res, /已完成/)
    const v1 = readRows(h.dbPath, 'SELECT * FROM assistant_task_verifications WHERE task_id = ? ORDER BY id DESC LIMIT 1', t1.numeric)[0]
    assert.equal(v1.verification_status, 'partial')
    assert.equal(v1.summary, '单测和 lint 通过；E2E 环境缺失')
    assert.equal(JSON.parse(v1.checks_json).length, 2)
    assert.equal(JSON.parse(v1.checks_json)[0].passed, 12)
    assert.deepEqual(JSON.parse(v1.uncovered_json), ['E2E 登录流程', '移动端 375px'])
    assert.equal(v1.baseline_failure, '修复前按钮点击无反应')
    assert.ok(v1.run_id)
    const dec1 = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', t1.numeric)[0]
    assert.equal(dec1.level, 'now')
    assert.match(dec1.factors_json, /"uncertain":true/)
    const api1 = await callRoute(h, 'GET', '/api/wechat-tasks/tasks?limit=20')
    const row1 = api1.body.tasks.find((t) => t.id === t1.id)
    assert.equal(row1.verification.status, 'partial')
    assert.equal(row1.verification.uncovered.length, 2)

    const t2 = createClaim(h, '验证失败的任务')
    const failed = await h.tools.get('task_finish').execute({
      id: t2.id, claimToken: t2.token, resultSummary: '测试失败', verificationStatus: 'failed',
      verificationSummary: '单测 3 项失败', verificationChecks: [{ name: 'unit', status: 'failed', exitCode: 1, failed: 3 }],
    })
    assert.match(failed, /验证未通过/)
    assert.equal(readRows(h.dbPath, 'SELECT status FROM tasks WHERE id = ?', t2.numeric)[0].status, 'running')
    assert.equal(readRows(h.dbPath, 'SELECT verification_status FROM assistant_task_verifications WHERE task_id = ? ORDER BY id DESC LIMIT 1', t2.numeric)[0].verification_status, 'failed')
    assert.equal(readRows(h.dbPath, 'SELECT COUNT(*) c FROM notification_decisions WHERE task_id = ?', t2.numeric)[0].c, 0)
  } finally {
    await h.close()
  }
})

test('S4 跨天承诺：到期扫描发回访 → 已提醒；完成/改期/取消', async () => {
  const h = createPluginHarness({ ...baseConfig, commitmentSweepSeconds: 1 }, { webServer: true })
  try {
    const dueAt = new Date(Date.now() - 1000).toISOString()
    const created = h.tools.get('commitment_create').execute({ title: '明早问修复结果', dueAt, detail: '请说明测试覆盖', timezone: 'Asia/Shanghai' })
    assert.match(created, /已登记承诺 #1/)
    await waitFor(() => readRows(h.dbPath, 'SELECT state FROM assistant_commitments WHERE id = 1')[0]?.state === 'notified')
    assert.ok(h.sent.some((entry) => String(entry.content).includes('约定回访 #1')))
    assert.ok(h.sent.some((entry) => String(entry.content).includes('明早问修复结果')))
    const row = readRows(h.dbPath, 'SELECT * FROM assistant_commitments WHERE id = 1')[0]
    assert.ok(row.notified_at)

    let list = await callRoute(h, 'GET', '/api/wechat-tasks/commitments')
    assert.equal(list.status, 200)
    assert.equal(list.body.commitments.length, 1)
    assert.equal(list.body.commitments[0].state, 'notified')
    assert.equal(list.body.counts.notified, 1)

    let result = await callRoute(h, 'POST', '/api/wechat-tasks/commitments', { id: 1, action: 'reschedule', dueAt: new Date(Date.now() + 3600_000).toISOString() })
    assert.equal(result.status, 200)
    assert.equal(result.body.commitment.state, 'pending')
    assert.equal(result.body.commitment.notifiedAt, null)
    result = await callRoute(h, 'POST', '/api/wechat-tasks/commitments', { id: 1, action: 'cancel' })
    assert.equal(result.status, 200)
    assert.equal(result.body.commitment.state, 'cancelled')

    result = await callRoute(h, 'POST', '/api/wechat-tasks/commitments', { action: 'create', title: '另一个约定', dueAt: new Date(Date.now() + 86400_000).toISOString() })
    assert.equal(result.status, 200)
    assert.equal(result.body.commitment.state, 'pending')
    const listed = h.tools.get('commitment_list').execute({ state: 'pending' })
    assert.match(listed, /另一个约定/)
    assert.match(h.tools.get('commitment_update').execute({ id: result.body.commitment.id, action: 'fulfill' }), /fulfilled/)
  } finally {
    await h.close()
  }
})
