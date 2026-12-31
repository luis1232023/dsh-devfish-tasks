import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  claimTokenOf,
  createControllableSchedule,
  createPluginHarness,
  sleep,
  waitFor,
} from './support/plugin-harness.mjs'

const baseConfig = {
  memory: false,
  routingPrompt: false,
  dispatch: false,
  stuckWatchdog: false,
  notifyRetry: false,
  digestNotifications: false,
  soonSweepSeconds: 86400,
}

function rows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

test('S2 02.2 真实 Session 绑定到当前 Run；被接管后旧 session 不能续新 Run 的心跳', async () => {
  const h = createPluginHarness({ ...baseConfig, leaseRenewMinSeconds: 5 })
  try {
    h.tools.get('task_create').execute({ title: '归属测试', body: 'x' })
    const claimA = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' })
    const tokenA = claimTokenOf(claimA)
    let runA = rows(h.dbPath, 'SELECT * FROM assistant_runs WHERE task_id = 1')[0]
    assert.equal(runA.epoch, 1)
    assert.equal(runA.session_id, null)

    // 先有真实 session 绑定，再有心跳续租。
    h.defineSession('sess-A', { title: 'T-0001 归属测试' })
    await sleep(8)
    const before = rows(h.dbPath, 'SELECT lease_until FROM tasks WHERE id = 1')[0].lease_until
    h.sessionEvent('sess-A', '继续执行')
    runA = rows(h.dbPath, 'SELECT * FROM assistant_runs WHERE task_id = 1')[0]
    const afterFirst = rows(h.dbPath, 'SELECT lease_until, worker_session_id FROM tasks WHERE id = 1')[0]
    assert.equal(runA.session_id, 'sess-A')
    assert.equal(afterFirst.worker_session_id, 'sess-A')
    assert.ok(Date.parse(afterFirst.lease_until) > Date.parse(before), '绑定 session 的活动应续租')
    assert.equal(runA.lease_until_ms, Date.parse(afterFirst.lease_until))

    // 租约过期，B 以新 epoch 接管：旧 Run 保留 sess-A 但已 lost；新 Run 不继承旧 session。
    const db = new DatabaseSync(h.dbPath)
    try { db.exec("UPDATE tasks SET lease_until = '2000-01-01T00:00:00.000Z' WHERE id = 1") } finally { db.close() }
    const claimB = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-b' })
    const tokenB = claimTokenOf(claimB)
    const runs = rows(h.dbPath, 'SELECT * FROM assistant_runs WHERE task_id = 1 ORDER BY epoch')
    assert.deepEqual(runs.map((run) => run.state), ['lost', 'active'])
    assert.equal(runs[0].session_id, 'sess-A')
    assert.equal(runs[1].session_id, null)
    assert.equal(rows(h.dbPath, 'SELECT worker_session_id FROM tasks WHERE id = 1')[0].worker_session_id, null)
    const leaseAfterClaimB = rows(h.dbPath, 'SELECT lease_until FROM tasks WHERE id = 1')[0].lease_until

    // A 的迟到 session 事件只走旧映射：不得把新 Run 绑回 sess-A，不得续新 Run 租约。
    h.sessionEvent('sess-A', 'A 迟到心跳')
    const afterLate = rows(h.dbPath, 'SELECT lease_until FROM tasks WHERE id = 1')[0].lease_until
    assert.equal(afterLate, leaseAfterClaimB)
    assert.equal(rows(h.dbPath, 'SELECT session_id FROM assistant_runs WHERE task_id = 1 AND epoch = 2')[0].session_id, null)
    assert.equal(rows(h.dbPath, 'SELECT lease_until_ms FROM assistant_runs WHERE task_id = 1 AND epoch = 2')[0].lease_until_ms, Date.parse(leaseAfterClaimB))

    // A 的迟到凭证也只能待核对，不改状态、不续租。
    const lateReport = await h.tools.get('task_finish').execute({ id: 'T-0001', resultSummary: 'A 迟到完成', claimToken: tokenA })
    assert.match(lateReport, /待核对/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0].status, 'running')

    // 新 session B 绑定当前 Run 后，才能续租并完成。
    h.defineSession('sess-B', { title: 'T-0001 归属测试' })
    await sleep(8)
    h.sessionEvent('sess-B', 'B 开始干活')
    const afterB = rows(h.dbPath, 'SELECT lease_until, worker_session_id FROM tasks WHERE id = 1')[0]
    assert.equal(afterB.worker_session_id, 'sess-B')
    assert.equal(rows(h.dbPath, 'SELECT session_id FROM assistant_runs WHERE task_id = 1 AND epoch = 2')[0].session_id, 'sess-B')
    assert.ok(Date.parse(afterB.lease_until) > Date.parse(leaseAfterClaimB))
    // B 绑定后，A 再发事件仍然不能改绑/续租。
    const leaseWithB = afterB.lease_until
    h.sessionEvent('sess-A', 'A 再次迟到')
    assert.equal(rows(h.dbPath, 'SELECT lease_until FROM tasks WHERE id = 1')[0].lease_until, leaseWithB)
    assert.equal(rows(h.dbPath, 'SELECT worker_session_id FROM tasks WHERE id = 1')[0].worker_session_id, 'sess-B')

    const done = await h.tools.get('task_finish').execute({
      id: 'T-0001', resultSummary: 'B 完成', claimToken: tokenB,
      suggestedLevel: 'silent', why: '测试无需通知',
    })
    assert.match(done, /已完成/)
  } finally {
    await h.close()
  }
})

test('S2 02.2 调度 create 已发出但宿主中断：重启标记待核对，不自动重派', async () => {
  const schedule = createControllableSchedule()
  const h = createPluginHarness({
    ...baseConfig,
    dispatch: true,
    dispatchDelaySeconds: 1,
    dispatchCwd: 'D:\\s2-02-2-cwd',
    schedule,
  })
  try {
    await h.tools.get('task_create').execute({ title: '中断派发', body: 'x' })
    await waitFor(() => schedule.created.length === 1)
    const before = rows(h.dbPath, 'SELECT dispatch_id, dispatch_state FROM tasks WHERE id = 1')[0]
    assert.equal(before.dispatch_state, 'requested')
    assert.equal(before.dispatch_id, schedule.created[0].id)

    // 模拟 create 成功后、写回结果前宿主退出：数据库停在 dispatching。
    const db = new DatabaseSync(h.dbPath)
    try { db.exec("UPDATE tasks SET dispatch_state = 'dispatching' WHERE id = 1") } finally { db.close() }

    await h.restart()
    const after = rows(h.dbPath, 'SELECT dispatch_id, dispatch_state FROM tasks WHERE id = 1')[0]
    assert.equal(after.dispatch_state, 'unknown')
    assert.equal(after.dispatch_id, before.dispatch_id)
    assert.equal(schedule.created.length, 1, '重启后不能自动再 create 一次')
    const uncertain = rows(h.dbPath, "SELECT * FROM task_events WHERE task_id = 1 AND to_status = 'dispatch-uncertain'")
    assert.equal(uncertain.length, 1)

    // 再重启一次仍不会自动重派，状态保持待核对。
    await h.restart()
    assert.equal(schedule.created.length, 1)
    assert.equal(rows(h.dbPath, 'SELECT dispatch_state FROM tasks WHERE id = 1')[0].dispatch_state, 'unknown')
  } finally {
    await h.close()
  }
})
