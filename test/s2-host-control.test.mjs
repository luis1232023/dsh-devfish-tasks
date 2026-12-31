import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { claimTokenOf, createPluginHarness, sleep, waitFor } from './support/plugin-harness.mjs'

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

function createFakeAgents(sessionId = 'sess-A') {
  const state = { steers: [], cancels: [], followups: [] }
  let releaseIdle
  const idle = new Promise((resolve) => { releaseIdle = resolve })
  const agent = {
    steer(message) { state.steers.push(message) },
    cancel(cause, options) { state.cancels.push({ cause, options }) },
    followup(message) { state.followups.push(message) },
    whenIdle() { return idle },
  }
  return { agents: { get(id) { return id === sessionId ? agent : undefined } }, state, releaseIdle, agent }
}

async function bindRunningTask(h, token) {
  h.defineSession('sess-A', { title: 'T-0001 宿主控制' })
  h.sessionEvent('sess-A', '进度')
  const run = rows(h.dbPath, 'SELECT session_id FROM assistant_runs WHERE task_id = 1')[0]
  assert.equal(run.session_id, 'sess-A')
  return token
}

test('S2 02.4 输入真实送入宿主：task_append → agent.steer → delivered → ack → finish', async () => {
  const fake = createFakeAgents()
  const h = createPluginHarness({ ...baseConfig, approvalForward: false }, { agents: fake.agents })
  try {
    h.tools.get('task_create').execute({ title: '宿主输入', body: 'x' })
    const token = claimTokenOf(h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' }))
    await bindRunningTask(h)

    const added = h.tools.get('task_append').execute({ id: 'T-0001', note: '先别改配置，只查日志' })
    assert.match(added, /补充输入 #1/)
    assert.equal(fake.state.steers.length, 1)
    const message = fake.state.steers[0]
    assert.equal(message.role, 'user', 'dsch UserMessage 必须带 role，否则模型请求 422')
    assert.match(message.content[0].text, /\[任务 T-0001 补充输入 #1\]/)
    assert.match(message.content[0].text, /只查日志/)
    assert.equal(message.source.kind, 'dsh-devfish-tasks')
    assert.equal(rows(h.dbPath, 'SELECT status FROM assistant_run_inputs WHERE task_id = 1')[0].status, 'delivered')
    assert.equal(rows(h.dbPath, 'SELECT consumed_seq FROM assistant_runs WHERE run_id = ?', 'run-1-1')[0].consumed_seq, 0)
    assert.ok(rows(h.dbPath, "SELECT 1 FROM task_events WHERE task_id = 1 AND to_status = 'input-delivered'").length === 1)

    // delivered 仍需执行者确认；ack 后 consumed_seq 推进，finish 才过。
    const blocked = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: token, resultSummary: '旧结果', suggestedLevel: 'silent', why: 'test',
    })
    assert.match(blocked, /补充输入未确认消费/)
    assert.match(h.tools.get('task_ack_input').execute({ id: 'T-0001', claimToken: token }), /已确认/)
    assert.equal(rows(h.dbPath, 'SELECT status FROM assistant_run_inputs WHERE task_id = 1')[0].status, 'consumed')
    const done = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: token, resultSummary: '按补充要求只查了日志', suggestedLevel: 'silent', why: 'test',
    })
    assert.match(done, /已完成/)
  } finally {
    await h.close()
  }
})

test('S2 02.4 取消经宿主 stop：stopping 期间不冒充已取消，whenIdle 后才 cancelled', async () => {
  const fake = createFakeAgents()
  const h = createPluginHarness({ ...baseConfig, approvalForward: false }, { agents: fake.agents })
  try {
    h.tools.get('task_create').execute({ title: '宿主停止', body: 'x' })
    const token = claimTokenOf(h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' }))
    await bindRunningTask(h)

    const requested = h.tools.get('task_cancel').execute({ id: 'T-0001', reason: '用户不要了' })
    assert.match(requested, /正在停止/)
    assert.match(requested, /尚未取消/)
    assert.equal(fake.state.cancels.length, 1)
    assert.deepEqual(fake.state.cancels[0].cause, { kind: 'user' })
    assert.equal(fake.state.cancels[0].options.keepInbox, false)
    let task = rows(h.dbPath, 'SELECT status, state FROM tasks WHERE id = 1')[0]
    assert.equal(task.status, 'running')
    assert.equal(task.state, 'stopping')
    assert.equal(rows(h.dbPath, 'SELECT state FROM assistant_runs WHERE run_id = ?', 'run-1-1')[0].state, 'stopping')
    assert.ok(rows(h.dbPath, "SELECT 1 FROM task_events WHERE task_id = 1 AND to_status = 'stop-requested'").length === 1)

    // 停止未证明前：不显示 cancelled，不再接受完成/认领/再次停止请求。
    assert.match(await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: token, resultSummary: '停下前的旧结果', suggestedLevel: 'silent', why: 'test',
    }), /正在停止/)
    assert.match(h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-b' }), /正在停止/)
    assert.match(h.tools.get('task_cancel').execute({ id: 'T-0001', reason: '再次点取消' }), /正在停止/)
    assert.equal(fake.state.cancels.length, 1, 'stopping 中重复取消不能重复调用宿主 cancel')
    assert.equal(rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0].status, 'running')

    // 宿主 whenIdle resolve → 才确认 cancelled。
    fake.releaseIdle()
    await waitFor(() => rows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0].status === 'cancelled')
    task = rows(h.dbPath, 'SELECT status, state, claim_token FROM tasks WHERE id = 1')[0]
    assert.equal(task.status, 'cancelled')
    assert.equal(task.state, null)
    assert.equal(task.claim_token, null)
    assert.equal(rows(h.dbPath, 'SELECT state FROM assistant_runs WHERE run_id = ?', 'run-1-1')[0].state, 'cancelled')
    assert.ok(rows(h.dbPath, "SELECT 1 FROM task_events WHERE task_id = 1 AND to_status = 'stop-confirmed'").length === 1)
  } finally {
    await h.close()
  }
})

test('S2 02.4 暂停经宿主 cancel(keepInbox)；恢复经 followup 唤醒执行会话', async () => {
  const fake = createFakeAgents()
  const h = createPluginHarness({ ...baseConfig, approvalForward: false }, { agents: fake.agents })
  try {
    h.tools.get('task_create').execute({ title: '宿主暂停', body: 'x' })
    const token = claimTokenOf(h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-a' }))
    await bindRunningTask(h)
    assert.match(h.tools.get('task_pause').execute({ id: 'T-0001', reason: '先停' }), /已暂停/)
    assert.equal(fake.state.cancels.length, 1)
    assert.deepEqual(fake.state.cancels[0].cause, { kind: 'user' })
    assert.equal(fake.state.cancels[0].options.keepInbox, true)
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'paused')
    assert.ok(rows(h.dbPath, "SELECT 1 FROM task_events WHERE task_id = 1 AND to_status = 'pause-requested'").length === 1)

    fake.releaseIdle()
    await waitFor(() => rows(h.dbPath, "SELECT 1 FROM task_events WHERE task_id = 1 AND to_status = 'pause-confirmed'").length === 1)
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'paused')

    assert.match(h.tools.get('task_resume').execute({ id: 'T-0001' }), /已继续/)
    assert.equal(fake.state.followups.length, 1)
    assert.equal(fake.state.followups[0].role, 'user')
    assert.match(fake.state.followups[0].content[0].text, /\[任务 T-0001 恢复\]/)
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'working')
    assert.ok(rows(h.dbPath, "SELECT 1 FROM task_events WHERE task_id = 1 AND to_status = 'resume-sent'").length === 1)

    const done = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: token, resultSummary: '恢复后完成', suggestedLevel: 'silent', why: 'test',
    })
    assert.match(done, /已完成/)
  } finally {
    await h.close()
  }
})
