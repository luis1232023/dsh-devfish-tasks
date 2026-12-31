import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { claimTokenOf, createPluginHarness } from './support/plugin-harness.mjs'
import { acquireLease, leaseResourceKey, releaseLease, renewLease } from '../lib/execution/leases.mjs'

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

test('S2 02.1 认领创建活动 Run/epoch/租约；旧活动 Run 变 lost；终态关闭 Run', async () => {
  const h = createPluginHarness(baseConfig)
  try {
    const created = h.tools.get('task_create').execute({ title: 'Run 生命周期', body: 'x' })
    assert.match(created, /T-0001/)
    const claim1 = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' })
    const token1 = claimTokenOf(claim1)

    let runs = rows(h.dbPath, 'SELECT * FROM assistant_runs ORDER BY epoch')
    assert.equal(runs.length, 1)
    assert.equal(runs[0].run_id, 'run-1-1')
    assert.equal(runs[0].epoch, 1)
    assert.equal(runs[0].revision, 1)
    assert.equal(runs[0].state, 'active')
    assert.equal(runs[0].claim_token, token1)
    const task = rows(h.dbPath, 'SELECT lease_until FROM tasks WHERE id = 1')[0]
    assert.equal(runs[0].lease_until_ms, Date.parse(task.lease_until))
    let ctrl = rows(h.dbPath, 'SELECT * FROM assistant_task_control WHERE task_id = 1')[0]
    assert.equal(ctrl.epoch, 1)
    assert.equal(ctrl.phase, 'running')
    assert.equal(ctrl.revision, 1)

    // 用过期租约重新认领：上一个活动 Run 必须变 lost，新 Run epoch+1。
    const db = new DatabaseSync(h.dbPath)
    try { db.exec("UPDATE tasks SET lease_until = '2000-01-01T00:00:00.000Z' WHERE id = 1") } finally { db.close() }
    const claim2 = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-b' })
    const token2 = claimTokenOf(claim2)
    assert.notEqual(token2, token1)

    runs = rows(h.dbPath, 'SELECT * FROM assistant_runs ORDER BY epoch')
    assert.deepEqual(runs.map((run) => run.epoch), [1, 2])
    assert.equal(runs[0].state, 'lost')
    assert.ok(runs[0].finished_at)
    assert.equal(runs[1].state, 'active')
    assert.equal(runs[1].run_id, 'run-1-2')
    assert.equal(runs[1].claim_token, token2)
    ctrl = rows(h.dbPath, 'SELECT * FROM assistant_task_control WHERE task_id = 1')[0]
    assert.equal(ctrl.epoch, 2)
    assert.equal(
      rows(h.dbPath, "SELECT COUNT(*) AS c FROM assistant_runs WHERE task_id = 1 AND state IN ('reserved','bound','active','stopping','verifying')")[0].c,
      1,
      '同一 task 只能有一个活动 Run',
    )

    // 旧凭证仍被 S1 01.4 拒为待核对；新凭证完成 → reported。
    const late = await h.tools.get('task_finish').execute({ id: 'T-0001', resultSummary: '旧工人', claimToken: token1 })
    assert.match(late, /待核对/)
    const done = await h.tools.get('task_finish').execute({
      id: 'T-0001', resultSummary: '新工人完成', claimToken: token2,
      suggestedLevel: 'silent', why: '测试无需通知',
    })
    assert.match(done, /已完成/)
    runs = rows(h.dbPath, 'SELECT * FROM assistant_runs ORDER BY epoch')
    assert.equal(runs[1].state, 'reported')
    assert.ok(runs[1].finished_at)
    assert.equal(runs[0].state, 'lost')
    ctrl = rows(h.dbPath, 'SELECT * FROM assistant_task_control WHERE task_id = 1')[0]
    assert.equal(ctrl.phase, 'reported')

    // 取消也关闭活动 Run。
    h.tools.get('task_create').execute({ title: '取消关闭 Run', body: 'x' })
    h.tools.get('task_claim').execute({ id: 'T-0002', workerId: 'worker-c' })
    h.tools.get('task_cancel').execute({ id: 'T-0002', reason: 'test' })
    const cancelled = rows(h.dbPath, "SELECT state FROM assistant_runs WHERE task_id = 2")
    assert.deepEqual(cancelled.map((run) => run.state), ['cancelled'])
    assert.equal(rows(h.dbPath, 'SELECT phase FROM assistant_task_control WHERE task_id = 2')[0].phase, 'cancelled')
  } finally {
    await h.close()
  }
})

test('S2 02.1 命令幂等：同 commandId 重放返回原结果不重复建任务；同 id 不同参数拒绝', async () => {
  const h = createPluginHarness(baseConfig)
  try {
    const args = { title: '命令幂等', body: 'x', commandId: 'cmd-test-1' }
    const first = h.tools.get('task_create').execute(args)
    const replay = h.tools.get('task_create').execute(args)
    assert.equal(replay, first)
    assert.match(first, /T-0001/)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM tasks')[0].c, 1)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM assistant_commands')[0].c, 1)
    assert.equal(rows(h.dbPath, 'SELECT task_id FROM assistant_commands WHERE command_id = ?', 'cmd-test-1')[0].task_id, 1)

    assert.throws(
      () => h.tools.get('task_create').execute({ ...args, title: '换了参数' }),
      /commandId cmd-test-1 已用于不同命令参数/,
    )
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM tasks')[0].c, 1)

    const second = h.tools.get('task_create').execute({ title: '另一条命令', body: 'y', commandId: 'cmd-test-2' })
    assert.match(second, /T-0002/)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM tasks')[0].c, 2)
    const paused = h.tools.get('task_command').execute({ text: '/task pause T-0002', commandId: 'cmd-test-3' })
    assert.match(paused, /已暂停/)
    assert.equal(
      h.tools.get('task_command').execute({ text: '/task pause T-0002', commandId: 'cmd-test-3' }),
      paused,
      '同一 commandId 同参数重放返回第一次的命令结果',
    )
    assert.throws(
      () => h.tools.get('task_command').execute({ text: '/task resume T-0002', commandId: 'cmd-test-3' }),
      /已用于不同命令参数/,
    )
  } finally {
    await h.close()
  }
})

test('S2 02.1 resource_leases：互斥、只让持有者续/放、过期才可再领', async () => {
  const h = createPluginHarness(baseConfig)
  try {
    const db = new DatabaseSync(h.dbPath)
    try {
      const key = leaseResourceKey('repo-A', 'branch', 'refs/heads/assistant/t-1-r1')
      assert.equal(key, 'git:repo-A:branch:refs/heads/assistant/t-1-r1')
      const a = acquireLease(db, { resourceKey: key, runId: 'run-1', taskId: 1, epoch: 1, ttlMs: 1000, nowMs: 10_000 })
      assert.equal(a.acquired, true)
      assert.equal(a.expiresAtMs, 11_000)

      const b = acquireLease(db, { resourceKey: key, runId: 'run-2', taskId: 2, epoch: 1, ttlMs: 1000, nowMs: 10_500 })
      assert.equal(b.acquired, false)
      assert.equal(b.holder.owner_run_id, 'run-1')

      assert.equal(renewLease(db, { resourceKey: key, runId: 'run-2', epoch: 1, ttlMs: 5000, nowMs: 10_600 }), false)
      assert.equal(renewLease(db, { resourceKey: key, runId: 'run-1', epoch: 1, ttlMs: 5000, nowMs: 10_600 }), true)
      assert.equal(rows(h.dbPath, 'SELECT expires_at_ms FROM assistant_resource_leases WHERE resource_key = ?', key)[0].expires_at_ms, 15_600)

      assert.equal(releaseLease(db, { resourceKey: key, runId: 'run-2', epoch: 1 }), false)
      assert.equal(releaseLease(db, { resourceKey: key, runId: 'run-1', epoch: 1 }), true)

      const c = acquireLease(db, { resourceKey: key, runId: 'run-3', taskId: 3, epoch: 1, ttlMs: 1000, nowMs: 20_000 })
      assert.equal(c.acquired, true)
      const d = acquireLease(db, { resourceKey: key, runId: 'run-4', taskId: 4, epoch: 1, ttlMs: 1000, nowMs: 21_001 })
      assert.equal(d.acquired, true, '过期租约先清掉再领')
      assert.equal(rows(h.dbPath, 'SELECT owner_run_id FROM assistant_resource_leases WHERE resource_key = ?', key)[0].owner_run_id, 'run-4')
    } finally { db.close() }
  } finally {
    await h.close()
  }
})
