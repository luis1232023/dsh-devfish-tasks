import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { claimTokenOf, createPluginHarness, waitFor } from './support/plugin-harness.mjs'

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

async function setupWithApproval(h, codeSession = 'sess-approval-1') {
  h.tools.get('task_create').execute({ title: '审批任务', body: 'x' })
  const claimed = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' })
  const token = claimTokenOf(claimed)
  h.defineSession(codeSession, { title: 'T-0001 审批任务' })
  h.sessionEvent(codeSession, '进度')
  const promise = h.emit('approval/request', {
    agent: { session: { id: codeSession } }, toolName: 'pwsh', reason: '需要用户批准',
  }, () => 'native')[0]
  await waitFor(() => h.sent.some((entry) => /请求审批/.test(entry.content)))
  const message = [...h.sent].reverse().find((entry) => /请求审批/.test(entry.content)).content
  const matched = /审批码\s+([0-9A-F]{4})/.exec(message)
  assert.ok(matched, message)
  return { token, promise, code: matched[1], message }
}

test('S2 02.4 审批绑定 Run/revision：错码/旧码不作用于新请求，正确码只消费一次', async () => {
  const h = createPluginHarness({
    ...baseConfig, approvalForward: true, approvalTimeoutMinutes: 10,
  })
  try {
    const first = await setupWithApproval(h)
    let approvals = rows(h.dbPath, 'SELECT * FROM assistant_approvals ORDER BY created_at')
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].state, 'pending')
    assert.equal(approvals[0].task_id, 1)
    assert.equal(approvals[0].run_id, 'run-1-1')
    assert.equal(approvals[0].epoch, 1)
    assert.equal(approvals[0].revision, 1)
    assert.equal(approvals[0].code, first.code)
    assert.equal(approvals[0].tool_name, 'pwsh')
    assert.ok(approvals[0].expires_at_ms > Date.parse(approvals[0].created_at))

    // 错码：不做任何决定，原审批还 pending。
    const wrong = h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve', code: '0000' })
    assert.match(wrong, /不匹配/)
    assert.equal(rows(h.dbPath, "SELECT state FROM assistant_approvals WHERE request_id = ?", approvals[0].request_id)[0].state, 'pending')
    assert.equal(rows(h.dbPath, "SELECT state FROM tasks WHERE id = 1")[0].state, 'waiting-approval')

    // 正确码：一次性批准后 resolve allowed-once，DB state=approved。
    const ok = h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve', code: first.code })
    assert.match(ok, /已批准/)
    assert.equal(await first.promise, 'allowed-once')
    approvals = rows(h.dbPath, 'SELECT state, decision_source FROM assistant_approvals')
    assert.equal(approvals[0].state, 'approved')
    assert.equal(approvals[0].decision_source, 'wechat')
    assert.match(h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve', code: first.code }), /没有等待审批/)

    // 第二条新审批：第一条的码/不带码的旧式回复都不能作用到它。
    const secondPromise = h.emit('approval/request', {
      agent: { session: { id: 'sess-approval-1' } }, toolName: 'pwsh', reason: '第二次审批',
    }, () => 'native')[0]
    await waitFor(() => h.sent.filter((entry) => /请求审批/.test(entry.content)).length === 2)
    const secondMessage = [...h.sent].reverse().find((entry) => /请求审批/.test(entry.content)).content
    const second = { promise: secondPromise, code: /审批码\s+([0-9A-F]{4})/.exec(secondMessage)[1] }
    let secondApprovals = rows(h.dbPath, "SELECT * FROM assistant_approvals WHERE state = 'pending'")
    assert.equal(secondApprovals.length, 1)
    assert.equal(secondApprovals[0].request_id === approvals[0].request_id, false)
    const stale = h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve', code: first.code })
    assert.match(stale, /不匹配/)
    const noCode = h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve' })
    assert.match(noCode, /请带上本次审批码/)
    assert.equal(rows(h.dbPath, "SELECT state FROM assistant_approvals WHERE request_id = ?", secondApprovals[0].request_id)[0].state, 'pending')
    // 第二条只能用第二条的码。
    assert.match(h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve', code: second.code }), /已批准/)
    assert.equal(await second.promise, 'allowed-once')
  } finally {
    await h.close()
  }
})

test('S2 02.4 改口产生 seq 并使旧审批失效；未确认输入前 task_finish 被拦，ack 后才可完成', async () => {
  const h = createPluginHarness({
    ...baseConfig, approvalForward: true, approvalTimeoutMinutes: 10,
  })
  try {
    const pending = await setupWithApproval(h)
    const added = h.tools.get('task_append').execute({ id: 'T-0001', note: '先别改配置，只查日志' })
    assert.match(added, /补充输入 #1/)
    assert.equal(await pending.promise, 'rejected')
    let approval = rows(h.dbPath, 'SELECT state, decision_source FROM assistant_approvals')[0]
    assert.equal(approval.state, 'invalidated')
    assert.equal(approval.decision_source, 'invalidated')
    assert.match(h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve', code: pending.code }), /没有等待审批/)

    const inputs = rows(h.dbPath, 'SELECT * FROM assistant_run_inputs WHERE task_id = 1')
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].seq, 1)
    assert.equal(inputs[0].status, 'pending')
    assert.equal(inputs[0].run_id, 'run-1-1')
    const ctrl = rows(h.dbPath, 'SELECT last_input_seq, revision FROM assistant_task_control WHERE task_id = 1')[0]
    assert.equal(ctrl.last_input_seq, 1)
    assert.equal(ctrl.revision, 2)
    assert.match(h.tools.get('task_get').execute({ id: 'T-0001' }), /未处理的补充输入：.*#1.*只查日志/)

    // 当前 claimToken 有效，但新要求还没确认消费 → finish 被拦、状态仍 running。
    const blocked = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: pending.token, resultSummary: '旧要求的结果',
      suggestedLevel: 'silent', why: 'test',
    })
    assert.match(blocked, /补充输入未确认消费/)
    assert.match(blocked, /task_ack_input/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0].status, 'running')
    assert.equal(rows(h.dbPath, 'SELECT consumed_seq FROM assistant_runs WHERE run_id = ?', 'run-1-1')[0].consumed_seq, 0)

    const acked = h.tools.get('task_ack_input').execute({ id: 'T-0001', claimToken: pending.token, upToSeq: 1 })
    assert.match(acked, /已确认.*到 #1/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM assistant_run_inputs WHERE task_id = 1 AND seq = 1')[0].status, 'consumed')
    assert.equal(rows(h.dbPath, 'SELECT consumed_seq FROM assistant_runs WHERE run_id = ?', 'run-1-1')[0].consumed_seq, 1)

    const finished = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: pending.token, resultSummary: '按新要求只查了日志',
      suggestedLevel: 'silent', why: 'test',
    })
    assert.match(finished, /已完成/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0].status, 'done')
  } finally {
    await h.close()
  }
})

test('S2 02.4 审批后候选 head 变化：批准请求失效，不能放行旧动作', async () => {
  const h = createPluginHarness({
    ...baseConfig, approvalForward: true, approvalTimeoutMinutes: 10,
  })
  try {
    const pending = await setupWithApproval(h)
    const db = new DatabaseSync(h.dbPath)
    try {
      db.prepare("UPDATE assistant_runs SET head_sha = 'changed-after-approval' WHERE task_id = 1").run()
    } finally { db.close() }
    const result = h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve', code: pending.code })
    assert.match(result, /审批请求已失效/)
    assert.equal(await pending.promise, 'rejected')
    assert.equal(rows(h.dbPath, 'SELECT state FROM assistant_approvals')[0].state, 'invalidated')
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'working')
  } finally {
    await h.close()
  }
})

test('S2 02.4 暂停撤销待决审批并阻止认领/完成；继续后可完成', async () => {
  const h = createPluginHarness({
    ...baseConfig, approvalForward: true, approvalTimeoutMinutes: 10,
  })
  try {
    const pending = await setupWithApproval(h)
    const paused = h.tools.get('task_pause').execute({ id: 'T-0001', reason: '先停一下' })
    assert.match(paused, /已暂停/)
    assert.equal(await pending.promise, 'rejected')
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'paused')
    assert.equal(rows(h.dbPath, 'SELECT state FROM assistant_approvals')[0].state, 'invalidated')

    assert.match(h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'w2' }), /已暂停/)
    assert.equal(rows(h.dbPath, 'SELECT status, worker_id FROM tasks WHERE id = 1')[0].status, 'running')
    assert.equal(rows(h.dbPath, 'SELECT worker_id FROM tasks WHERE id = 1')[0].worker_id, 'worker-a')

    const blocked = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: pending.token, resultSummary: '暂停时旧结果',
      suggestedLevel: 'silent', why: 'test',
    })
    assert.match(blocked, /已暂停/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0].status, 'running')

    assert.match(h.tools.get('task_resume').execute({ id: 'T-0001' }), /已继续/)
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'working')
    const finished = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: pending.token, resultSummary: '恢复后完成',
      suggestedLevel: 'silent', why: 'test',
    })
    assert.match(finished, /已完成/)
  } finally {
    await h.close()
  }
})

test('S2 尾项 /task pause / resume 命令入口与工具一致（中文语义由 routing prompt 引导）', async () => {
  const h = createPluginHarness({ ...baseConfig, approvalForward: false })
  try {
    h.tools.get('task_create').execute({ title: '命令暂停', body: 'x' })
    const token = claimTokenOf(h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' }))
    const paused = h.tools.get('task_command').execute({ text: '/task pause T-0001 先停一下' })
    assert.match(paused, /已暂停/)
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'paused')
    const resumed = h.tools.get('task_command').execute({ text: '/task resume T-0001' })
    assert.match(resumed, /已继续/)
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'working')
    const usage = h.tools.get('task_command').execute({ text: '/task help' })
    assert.match(usage, /\/task pause T-0007/)
    assert.match(usage, /\/task resume T-0007/)
    const finished = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: token, resultSummary: '完成', suggestedLevel: 'silent', why: 'test',
    })
    assert.match(finished, /已完成/)
  } finally {
    await h.close()
  }
})
