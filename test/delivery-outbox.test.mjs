import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  OUTBOX_OUTCOME,
  classifyDeliveryError,
  classifyDeliveryResult,
  retryDelaySeconds,
} from '../lib/delivery/outbox.mjs'
import { summarizeInsights } from '../lib/insights.mjs'
import { claimTokenOf, createFakeClock, createPluginHarness, waitFor } from './support/plugin-harness.mjs'

const T0 = Date.parse('2026-12-30T06:00:00.000Z')

const baseConfig = {
  memory: false,
  routingPrompt: false,
  dispatch: false,
  stuckWatchdog: false,
  digestNotifications: false,
  soonCoalesceSeconds: 120,
  soonSweepSeconds: 5,
}

function rows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

function createRunningTask(h, title = '发布到生产并验证') {
  h.claimTokens = h.claimTokens ?? new Map()
  const created = h.tools.get('task_create').execute({ title, body: `执行 ${title}` })
  const id = /T-\d{4,}/.exec(created)[0]
  const claimed = h.tools.get('task_claim').execute({ id, workerId: 'outbox-worker' })
  assert.match(claimed, /\[running\]/)
  h.claimTokens.set(id, claimTokenOf(claimed))
  return id
}

function finishNow(h, id) {
  return h.tools.get('task_finish').execute({
    id,
    claimToken: h.claimTokens.get(id),
    resultSummary: '已上线并验证通过。',
    needsAction: true,
    impact: 'production',
    nextStep: '无需操作，已验证通过。',
  })
}

test('S1 01.2 归类纯函数：只有 sent:true 是 accepted；超时/异常默认 unknown；退避 30/60/120', () => {
  assert.equal(classifyDeliveryResult({ sent: true }), OUTBOX_OUTCOME.ACCEPTED)
  assert.equal(classifyDeliveryResult({ sent: false }), OUTBOX_OUTCOME.RETRYABLE)
  assert.equal(classifyDeliveryResult({ sent: false, code: 'target-rejected' }), OUTBOX_OUTCOME.BLOCKED)
  assert.equal(classifyDeliveryResult(undefined), OUTBOX_OUTCOME.UNKNOWN)
  assert.equal(classifyDeliveryResult({}), OUTBOX_OUTCOME.UNKNOWN)

  const withCode = (code) => Object.assign(new Error(code), { code })
  assert.equal(classifyDeliveryError(withCode('bot-not-connected')), OUTBOX_OUTCOME.RETRYABLE)
  assert.equal(classifyDeliveryError(withCode('invalid-target')), OUTBOX_OUTCOME.BLOCKED)
  assert.equal(classifyDeliveryError(withCode('delivery-failed')), OUTBOX_OUTCOME.UNKNOWN)
  assert.equal(classifyDeliveryError(withCode('ETIMEDOUT')), OUTBOX_OUTCOME.UNKNOWN)
  assert.equal(classifyDeliveryError(new Error('timeout')), OUTBOX_OUTCOME.UNKNOWN)

  assert.equal(retryDelaySeconds(1, 30), 30)
  assert.equal(retryDelaySeconds(2, 30), 60)
  assert.equal(retryDelaySeconds(3, 30), 120)
})

test('S1 01.2 首次明确失败后重试成功：outbox、attempt、成员、决定全部一致', async () => {
  const clock = createFakeClock({ start: T0 })
  let calls = 0
  const h = createPluginHarness({
    ...baseConfig,
    notifyRetry: true,
    notifyRetryBaseSeconds: 30,
    notifyRetryMax: 3,
    notifyRetrySweepSeconds: 15,
  }, {
    clock,
    sendResult: () => (++calls === 1 ? { sent: false } : { sent: true }),
  })
  try {
    const id = createRunningTask(h)
    const finished = await finishNow(h, id)
    assert.match(finished, /已入队自动重试/)
    assert.equal(h.sent.length, 1, '只是第一次尝试；还没成功')

    let outbox = rows(h.dbPath, 'SELECT * FROM outbox ORDER BY id DESC LIMIT 1')[0]
    assert.equal(outbox.status, 'pending')
    assert.equal(outbox.attempts, 1)
    assert.equal(outbox.purpose, 'success_now')
    assert.equal(outbox.next_at, new Date(T0 + 30_000).toISOString())

    const decision = rows(h.dbPath, 'SELECT * FROM notification_decisions ORDER BY id DESC LIMIT 1')[0]
    assert.equal(decision.delivery_status, 'queued_outbox')
    assert.equal(decision.outbox_id, outbox.id)
    assert.equal(decision.delivered_at, null)

    const members = rows(h.dbPath, 'SELECT * FROM outbox_items WHERE outbox_id = ?', outbox.id)
    assert.equal(members.length, 1)
    assert.equal(members[0].decision_id, decision.id)
    assert.equal(members[0].task_id, 1)

    let attempts = rows(h.dbPath, 'SELECT * FROM outbox_attempts WHERE outbox_id = ? ORDER BY id', outbox.id)
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0].attempt_no, 1)
    assert.equal(attempts[0].outcome, 'retryable')
    assert.equal(attempts[0].attempt_id, outbox.attempt_id)
    assert.ok(attempts[0].finished_at)

    await clock.advance(29_999)
    assert.equal(h.sent.length, 1, '退避未到不重试')
    await clock.advance(1) // 30 秒退避到点，第二次发送成功
    assert.equal(h.sent.length, 2)

    outbox = rows(h.dbPath, 'SELECT * FROM outbox WHERE id = ?', outbox.id)[0]
    assert.equal(outbox.status, 'accepted')
    assert.equal(outbox.attempts, 2)
    assert.ok(outbox.accepted_at)
    assert.equal(outbox.last_error, null)
    assert.equal(outbox.attempt_id, `attempt-${outbox.id}-2`)

    attempts = rows(h.dbPath, 'SELECT * FROM outbox_attempts WHERE outbox_id = ? ORDER BY id', outbox.id)
    assert.deepEqual(attempts.map((row) => row.outcome), ['retryable', 'accepted'])
    assert.deepEqual(attempts.map((row) => row.attempt_no), [1, 2])

    const after = rows(h.dbPath, 'SELECT * FROM notification_decisions WHERE id = ?', decision.id)[0]
    assert.equal(after.delivery_status, 'sent')
    assert.equal(after.delivered_at, outbox.accepted_at)
    assert.equal(after.outbox_id, outbox.id)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM notification_decisions WHERE task_id = 1')[0].c, 1)

    await clock.advance(120_000)
    assert.equal(h.sent.length, 2, 'accepted 后不能再发')
    assert.equal(clock.errors.length, 0)
  } finally {
    await h.close()
  }
})

test('S1 01.2 短窗批次首次失败后重试成功：批次、成员、决定一并结清', async () => {
  const clock = createFakeClock({ start: T0 })
  let calls = 0
  const h = createPluginHarness({
    ...baseConfig,
    notifyRetry: true,
    notifyRetryBaseSeconds: 30,
    notifyRetryMax: 3,
    notifyRetrySweepSeconds: 5,
  }, {
    clock,
    sendResult: () => {
      calls += 1
      return calls === 1 ? { sent: false } : { sent: true }
    },
  })
  try {
    const a = /T-\d{4,}/.exec(h.tools.get('task_create').execute({ title: 'A', body: 'A' }))[0]
    const b = /T-\d{4,}/.exec(h.tools.get('task_create').execute({ title: 'B', body: 'B' }))[0]
    for (const id of [a, b]) {
      const claimed = h.tools.get('task_claim').execute({ id, workerId: 'w' })
      const result = await h.tools.get('task_finish').execute({
        id, claimToken: claimTokenOf(claimed), resultSummary: `${id} 结果`, suggestedLevel: 'soon', userWaiting: true, why: '等待中',
      })
      assert.match(result, /合并推送/)
    }

    await clock.advance(120_000) // 固定窗口到点，首次发送 {sent:false}
    assert.equal(h.sent.length, 1)
    let outbox = rows(h.dbPath, 'SELECT * FROM outbox ORDER BY id DESC LIMIT 1')[0]
    assert.equal(outbox.purpose, 'success_soon')
    assert.equal(outbox.status, 'pending')
    assert.equal(outbox.attempts, 1)

    let batch = rows(h.dbPath, 'SELECT * FROM soon_batches')[0]
    assert.equal(batch.status, 'queued')
    assert.equal(batch.outbox_id, outbox.id)
    let queue = rows(h.dbPath, 'SELECT status, outbox_id FROM soon_queue ORDER BY id')
    assert.deepEqual(queue.map((row) => row.status), ['queued', 'queued'])
    assert.ok(queue.every((row) => row.outbox_id === outbox.id))

    let decisions = rows(h.dbPath, 'SELECT delivery_status, delivered_at, outbox_id FROM notification_decisions ORDER BY id')
    assert.ok(decisions.every((row) => row.delivery_status === 'queued_outbox' && row.delivered_at === null && row.outbox_id === outbox.id))
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM outbox_items WHERE outbox_id = ?', outbox.id)[0].c, 2)

    await clock.advance(30_000) // 退避到点，第二次发送成功
    assert.equal(h.sent.length, 2)
    outbox = rows(h.dbPath, 'SELECT * FROM outbox WHERE id = ?', outbox.id)[0]
    assert.equal(outbox.status, 'accepted')
    assert.equal(outbox.attempts, 2)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM outbox_items WHERE outbox_id = ?', outbox.id)[0].c, 2)

    batch = rows(h.dbPath, 'SELECT * FROM soon_batches')[0]
    assert.equal(batch.status, 'sent')
    assert.equal(batch.delivered_at, outbox.accepted_at)
    queue = rows(h.dbPath, 'SELECT status, delivered_at, outbox_id FROM soon_queue ORDER BY id')
    assert.ok(queue.every((row) => row.status === 'sent' && row.delivered_at === outbox.accepted_at && row.outbox_id === outbox.id))
    decisions = rows(h.dbPath, 'SELECT delivery_status, delivered_at, outbox_id FROM notification_decisions ORDER BY id')
    assert.ok(decisions.every((row) => row.delivery_status === 'sent' && row.delivered_at === outbox.accepted_at && row.outbox_id === outbox.id))
    // 两条成员决定必须指向各自的 decision_id（不是同一个）。
    const memberDecisions = rows(h.dbPath, 'SELECT decision_id FROM outbox_items WHERE outbox_id = ? ORDER BY id', outbox.id)
    assert.deepEqual(memberDecisions.map((row) => row.decision_id), decisions.map((_, index) => index + 1))

    await clock.advance(120_000)
    assert.equal(h.sent.length, 2, '重试成功后的批次也不能重发')
    assert.equal(clock.errors.length, 0)
  } finally {
    await h.close()
  }
})

test('S1 01.2 模拟超时：进入 unknown 冻结，不自动盲重发', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness({
    ...baseConfig,
    notifyRetry: true,
    notifyRetryBaseSeconds: 30,
    notifyRetryMax: 3,
    notifyRetrySweepSeconds: 15,
  }, {
    clock,
    sendResult: () => {
      throw Object.assign(new Error('client timeout'), { code: 'ETIMEDOUT' })
    },
  })
  try {
    const id = createRunningTask(h)
    const finished = await finishNow(h, id)
    assert.match(finished, /待核对/)
    assert.match(finished, /未自动重发/)
    assert.equal(h.sent.length, 1)

    const outbox = rows(h.dbPath, 'SELECT * FROM outbox ORDER BY id DESC LIMIT 1')[0]
    assert.equal(outbox.status, 'unknown')
    assert.equal(outbox.attempts, 1)
    assert.ok(outbox.unknown_at)
    assert.equal(outbox.last_error, 'ETIMEDOUT')
    assert.equal(rows(h.dbPath, 'SELECT outcome FROM outbox_attempts WHERE outbox_id = ?', outbox.id)[0].outcome, 'unknown')
    assert.equal(rows(h.dbPath, 'SELECT delivery_status FROM notification_decisions WHERE task_id = 1')[0].delivery_status, 'unknown')

    await clock.advance(3_600_000)
    assert.equal(h.sent.length, 1, 'unknown 不能被退避定时器再选中')
    const after = rows(h.dbPath, 'SELECT status, attempts FROM outbox WHERE id = ?', outbox.id)[0]
    assert.equal(after.status, 'unknown')
    assert.equal(after.attempts, 1)
    assert.equal(clock.errors.length, 0)
  } finally {
    await h.close()
  }
})

test('S1 01.2 发送中重启：sending 变 unknown，不重置 pending、不重复发送', async () => {
  const clock = createFakeClock({ start: T0 })
  let calls = 0
  const h = createPluginHarness({
    ...baseConfig,
    notifyRetry: true,
    notifyRetryBaseSeconds: 30,
    notifyRetryMax: 3,
    notifyRetrySweepSeconds: 15,
  }, {
    clock,
    sendResult: () => (++calls === 1 ? { sent: false } : { sent: true }),
  })
  try {
    const id = createRunningTask(h)
    await finishNow(h, id)
    const outbox = rows(h.dbPath, 'SELECT * FROM outbox ORDER BY id DESC LIMIT 1')[0]
    assert.equal(outbox.status, 'pending')

    // 模拟进程在 deliver 的 await 中间退出：数据库里留下 sending。
    const db = new DatabaseSync(h.dbPath)
    try {
      db.exec("UPDATE outbox SET status = 'sending'")
    } finally {
      db.close()
    }

    await h.restart()
    const recovered = rows(h.dbPath, 'SELECT status, attempts FROM outbox WHERE id = ?', outbox.id)[0]
    assert.equal(recovered.status, 'unknown')
    assert.equal(recovered.attempts, 1)
    assert.equal(rows(h.dbPath, 'SELECT delivery_status FROM notification_decisions WHERE task_id = 1')[0].delivery_status, 'unknown')

    await clock.advance(3_600_000)
    assert.equal(h.sent.length, 1, '重启后 sending 不能当 pending 重发')
    assert.equal(clock.errors.length, 0)
  } finally {
    await h.close()
  }
})

test('S1 01.2 四类外发都先登记 outbox：成功 now / 失败 / 审批 / 周报（utility）', async () => {
  const h = createPluginHarness(baseConfig)
  try {
    const id = createRunningTask(h, '发布到生产并验证')

    // 审批：会话标题含任务号，session/event 建立映射，approval/request 被插件接住。
    h.defineSession('outbox-approval-session', { title: 'T-0001 审批测试' })
    h.sessionEvent('outbox-approval-session', '进度更新')
    const approvalPromise = h.emit('approval/request', {
      agent: { session: { id: 'outbox-approval-session' } },
      toolName: 'pwsh',
      reason: '测试审批',
    }, () => 'native')[0]
    await waitFor(() => h.sent.length === 1)
    assert.match(h.sent[0].content, /T-0001 请求审批/)
    assert.equal(rows(h.dbPath, "SELECT purpose, status FROM outbox WHERE purpose = 'approval'")[0].status, 'accepted')
    h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve' })
    assert.equal(await approvalPromise, 'allowed-once')

    // 成功 now
    const success = await finishNow(h, id)
    assert.match(success, /即时回推/)
    assert.equal(rows(h.dbPath, "SELECT purpose, status FROM outbox WHERE purpose = 'success_now'")[0].status, 'accepted')

    // 失败
    const failedTask = /T-\d{4,}/.exec(h.tools.get('task_create').execute({ title: '失败任务', body: '模拟失败' }))[0]
    const failedClaim = h.tools.get('task_claim').execute({ id: failedTask, workerId: 'w' })
    assert.match(await h.tools.get('task_fail').execute({ id: failedTask, claimToken: claimTokenOf(failedClaim), error: '模拟失败' }), /已回推微信/)
    assert.equal(rows(h.dbPath, "SELECT purpose, status FROM outbox WHERE purpose = 'failure'")[0].status, 'accepted')

    // 周报 / 人工测试走 wechat_test_notify：purpose=utility，也经过同一发件箱。
    assert.match(await h.tools.get('wechat_test_notify').execute({ textContent: '周报测试内容' }), /测试消息已发送/)
    assert.equal(rows(h.dbPath, "SELECT purpose, status FROM outbox WHERE purpose = 'utility'")[0].status, 'accepted')

    const purposes = rows(h.dbPath, 'SELECT purpose, status FROM outbox ORDER BY id').map((row) => row.purpose)
    assert.deepEqual(purposes, ['approval', 'success_now', 'failure', 'utility'])
    assert.ok(rows(h.dbPath, 'SELECT status FROM outbox').every((row) => row.status === 'accepted'))
  } finally {
    await h.close()
  }
})

test('S1 01.2 指标口径：queued_outbox 不再算“已即时告知”', () => {
  const now = Date.parse('2026-12-30T06:00:00.000Z')
  const report = summarizeInsights({
    decisions: [{
      decided_at: new Date(now - 60_000).toISOString(),
      level: 'now',
      delivery_status: 'queued_outbox',
      factors_json: JSON.stringify({ needsAction: true }),
    }],
    now,
    days: 7,
  })
  assert.equal(report.actionRequired.notifiedImmediate, 0)
  assert.equal(report.immediate.delivered, 0)
  assert.equal(report.immediate.timely, 0)
  assert.equal(report.immediate.queued, 1)
})

test('S1 01.2 摘要首次失败后重试成功：digest 队列与决定也按 outbox 回填', async () => {
  const clock = createFakeClock({ start: T0 })
  let calls = 0
  const h = createPluginHarness({
    memory: false,
    routingPrompt: false,
    dispatch: false,
    stuckWatchdog: false,
    digestNotifications: true,
    digestIntervalMinutes: 0,
    digestSweepSeconds: 1,
    digestQuietStart: '',
    digestQuietEnd: '',
    notifyRetry: true,
    notifyRetryBaseSeconds: 30,
    notifyRetryMax: 3,
    notifyRetrySweepSeconds: 15,
  }, {
    clock,
    sendResult: () => (++calls === 1 ? { sent: false } : { sent: true }),
  })
  try {
    const id = createRunningTask(h, '更新一段帮助文案')
    const result = await h.tools.get('task_finish').execute({
      id, claimToken: h.claimTokens.get(id), resultSummary: '文案已更新，构建通过。', suggestedLevel: 'digest',
    })
    assert.match(result, /加入微信摘要队列/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM digest_queue WHERE task_id = 1')[0].status, 'pending')

    await clock.advance(1_000) // digest 扫描到点，首次发送 {sent:false}
    assert.equal(h.sent.length, 1)
    let outbox = rows(h.dbPath, "SELECT * FROM outbox WHERE purpose = 'success_digest' ORDER BY id DESC LIMIT 1")[0]
    assert.ok(outbox)
    assert.equal(outbox.status, 'pending')
    assert.equal(outbox.attempts, 1)
    assert.equal(rows(h.dbPath, 'SELECT status, outbox_id FROM digest_queue WHERE task_id = 1')[0].status, 'queued')
    assert.equal(rows(h.dbPath, 'SELECT status, outbox_id FROM digest_queue WHERE task_id = 1')[0].outbox_id, outbox.id)
    assert.equal(rows(h.dbPath, 'SELECT delivery_status FROM notification_decisions WHERE task_id = 1')[0].delivery_status, 'queued_outbox')
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM outbox_items WHERE outbox_id = ?', outbox.id)[0].c, 1)

    await clock.advance(44_000) // 下一次 outbox 扫描（45 秒）时退避已到
    assert.equal(h.sent.length, 2)
    outbox = rows(h.dbPath, 'SELECT * FROM outbox WHERE id = ?', outbox.id)[0]
    assert.equal(outbox.status, 'accepted')
    assert.equal(outbox.attempts, 2)
    const digest = rows(h.dbPath, 'SELECT status, delivered_at, outbox_id FROM digest_queue WHERE task_id = 1')[0]
    assert.equal(digest.status, 'sent')
    assert.equal(digest.delivered_at, outbox.accepted_at)
    const decision = rows(h.dbPath, 'SELECT delivery_status, delivered_at, outbox_id FROM notification_decisions WHERE task_id = 1')[0]
    assert.equal(decision.delivery_status, 'sent')
    assert.equal(decision.delivered_at, outbox.accepted_at)
    assert.equal(decision.outbox_id, outbox.id)

    await clock.advance(120_000)
    assert.equal(h.sent.length, 2, '重试成功后的摘要不能重发')
    assert.equal(clock.errors.length, 0)
  } finally {
    await h.close()
  }
})
