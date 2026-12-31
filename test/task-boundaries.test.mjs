import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  claimTokenOf,
  createControllableSchedule,
  createFakeClock,
  createPluginHarness,
  waitFor,
} from './support/plugin-harness.mjs'

const T0 = Date.parse('2026-12-30T06:00:00.000Z')

const baseConfig = {
  memory: false,
  routingPrompt: false,
  dispatch: false,
  stuckWatchdog: false,
  notifyRetry: false,
  digestNotifications: false,
  soonSweepSeconds: 60,
}

function rows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

function createPending(h, title) {
  const out = h.tools.get('task_create').execute({ title, body: `执行 ${title}` })
  return /T-\d{4,}/.exec(out)[0]
}

test('S1 01.4 只有 running + 当前 claimToken 才能报告；未认领/假凭证只收待核结果', async () => {
  const h = createPluginHarness(baseConfig)
  try {
    createPending(h, '未认领任务')

    // 未认领直接 finish（旧版做法）：不能 pending→done，只进待核对。
    const noClaim = await h.tools.get('task_finish').execute({
      id: 'T-0001', resultSummary: '未认领就报完成',
    })
    assert.match(noClaim, /待核对/)
    assert.equal(rows(h.dbPath, 'SELECT status, claim_token FROM tasks WHERE id = 1')[0].status, 'pending')
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM task_pending_reports WHERE task_id = 1')[0].c, 1)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM notification_decisions WHERE task_id = 1')[0].c, 0)

    const claimed = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' })
    assert.match(claimed, /\[running\]/)
    assert.match(claimed, /claimToken=/)
    const token = claimTokenOf(claimed)
    assert.equal(rows(h.dbPath, 'SELECT claim_token FROM tasks WHERE id = 1')[0].claim_token, token)

    // 任务在 running 但凭证不符 → 待核对，状态仍 running。
    const bad = await h.tools.get('task_finish').execute({
      id: 'T-0001', resultSummary: '假凭证报完成', claimToken: 'not-a-real-claim-token',
    })
    assert.match(bad, /待核对/)
    let task = rows(h.dbPath, 'SELECT status, result_summary, claim_token FROM tasks WHERE id = 1')[0]
    assert.equal(task.status, 'running')
    assert.equal(task.result_summary, null)
    assert.equal(task.claim_token, token)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM task_pending_reports WHERE task_id = 1')[0].c, 2)
    assert.match(h.tools.get('task_get').execute({ id: 'T-0001' }), /待核对回报/)

    const ok = await h.tools.get('task_finish').execute({
      id: 'T-0001', resultSummary: '当前执行者完成', claimToken: token,
      suggestedLevel: 'silent', why: '测试无需通知',
    })
    assert.match(ok, /已完成/)
    task = rows(h.dbPath, 'SELECT status, claim_token FROM tasks WHERE id = 1')[0]
    assert.equal(task.status, 'done')
    assert.equal(task.claim_token, null)

    // 失败报告也要求同一凭证。
    createPending(h, '失败边界')
    const claimed2 = h.tools.get('task_claim').execute({ id: 'T-0002', workerId: 'worker-b' })
    const failNoToken = await h.tools.get('task_fail').execute({ id: 'T-0002', error: '旧版没传凭证' })
    assert.match(failNoToken, /待核对/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 2')[0].status, 'running')
    const failOk = await h.tools.get('task_fail').execute({
      id: 'T-0002', error: '真实失败', claimToken: claimTokenOf(claimed2),
    })
    assert.match(failOk, /已标记失败/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 2')[0].status, 'failed')
  } finally {
    await h.close()
  }
})

test('S1 01.4 被接管后的旧 claimToken 失效：迟到回报只待核对，不覆盖新执行者', async () => {
  const h = createPluginHarness(baseConfig)
  try {
    createPending(h, '旧租约任务')
    const claim1 = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-old' })
    const oldToken = claimTokenOf(claim1)

    const db = new DatabaseSync(h.dbPath)
    try {
      db.exec("UPDATE tasks SET lease_until = '2000-01-01T00:00:00.000Z' WHERE id = 1")
    } finally { db.close() }
    const claim2 = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-new' })
    const newToken = claimTokenOf(claim2)
    assert.notEqual(newToken, oldToken)

    const late = await h.tools.get('task_finish').execute({
      id: 'T-0001', resultSummary: '旧工人迟到说完成', claimToken: oldToken,
    })
    assert.match(late, /待核对/)
    const task = rows(h.dbPath, 'SELECT status, worker_id, result_summary FROM tasks WHERE id = 1')[0]
    assert.equal(task.status, 'running')
    assert.equal(task.worker_id, 'worker-new')
    assert.equal(task.result_summary, null)

    const done = await h.tools.get('task_finish').execute({
      id: 'T-0001', resultSummary: '新工人完成', claimToken: newToken,
      suggestedLevel: 'silent', why: '测试无需通知',
    })
    assert.match(done, /已完成/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0].status, 'done')
  } finally {
    await h.close()
  }
})

test('S1 01.4 取消立即拒绝待决审批、作废未发审批卡；晚到的批准无效', async () => {
  const clock = createFakeClock({ start: T0 })
  let sends = 0
  const h = createPluginHarness({
    ...baseConfig,
    approvalForward: true,
    approvalTimeoutMinutes: 10,
    notifyRetry: true,
    notifyRetryBaseSeconds: 30,
    notifyRetryMax: 3,
    notifyRetrySweepSeconds: 5,
  }, {
    clock,
    sendResult: () => { sends += 1; return { sent: false } },
  })
  try {
    createPending(h, '审批取消测试')
    const claimed = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' })
    const token = claimTokenOf(claimed)
    h.defineSession('approval-cancel-session', { title: 'T-0001 审批取消测试' })
    h.sessionEvent('approval-cancel-session', '进度更新')

    const approvalPromise = h.emit('approval/request', {
      agent: { session: { id: 'approval-cancel-session' } },
      toolName: 'pwsh',
      reason: '需要用户批准',
    }, () => 'native')[0]
    await waitFor(() => h.sent.length === 1)
    await waitFor(() => {
      const list = rows(h.dbPath, "SELECT status FROM outbox WHERE purpose = 'approval'")
      return list.length === 1 && list[0].status === 'pending'
    })
    const approvalOutbox = rows(h.dbPath, "SELECT id, status FROM outbox WHERE purpose = 'approval'")[0]
    assert.equal(approvalOutbox.status, 'pending')
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'waiting-approval')

    const cancelled = h.tools.get('task_cancel').execute({ id: 'T-0001', reason: '用户取消' })
    assert.match(cancelled, /已取消/)

    // 待决审批已被立即拒绝（handler 返回 rejected），旧的批准回复永远见不到 pending 记录。
    assert.equal(await approvalPromise, 'rejected')
    const task = rows(h.dbPath, 'SELECT status, state, claim_token FROM tasks WHERE id = 1')[0]
    assert.equal(task.status, 'cancelled')
    assert.equal(task.state, null)
    assert.equal(task.claim_token, null)
    assert.match(h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve' }), /没有等待审批的操作/)
    assert.equal(rows(h.dbPath, 'SELECT status, last_error FROM outbox WHERE id = ?', approvalOutbox.id)[0].status, 'cancelled')
    assert.equal(rows(h.dbPath, 'SELECT status, last_error FROM outbox WHERE id = ?', approvalOutbox.id)[0].last_error, 'task-cancelled')

    await clock.advance(120_000)
    assert.equal(h.sent.length, 1, '取消后未发的审批卡不能自动重试')
    assert.equal(rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0].status, 'cancelled')

    // 取消后旧 worker 的完成凭证也不能再改回状态。
    await assert.rejects(
      () => h.tools.get('task_finish').execute({ id: 'T-0001', resultSummary: '迟到结果', claimToken: token }),
      /不能再标记完成/,
    )
  } finally {
    await h.close()
  }
})

test('S1 01.4 写模式提示不再包含自动 Git 流程；要求 claimToken 和授权', async () => {
  const schedule = createControllableSchedule()
  const h = createPluginHarness({
    ...baseConfig,
    dispatch: true,
    dispatchDelaySeconds: 1,
    dispatchCwd: 'D:\\s1-04-cwd',
    allowRepoWrites: true,
    schedule,
  })
  try {
    h.tools.get('task_create').execute({ title: '改代码任务', body: '只读检查' })
    await waitFor(() => schedule.created.length === 1)
    const prompt = schedule.created[0].prompt
    assert.match(prompt, /claimToken/)
    assert.match(prompt, /未经用户当次明确授权/)
    assert.doesNotMatch(prompt, /\bgit\s+(add|commit|merge|switch|checkout|rebase)\b/i)
    assert.doesNotMatch(prompt, /git add <具体文件>|git commit|git merge --no-ff/)
    assert.doesNotMatch(prompt, /→ git switch -c feat/)
  } finally {
    await h.close()
  }
})
