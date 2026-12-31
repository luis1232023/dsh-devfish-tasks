import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import {
  claimTokenOf,
  createControllableSchedule,
  createFakeClock,
  createPluginHarness,
  waitFor,
} from './support/plugin-harness.mjs'

const T0 = Date.parse('2026-12-30T04:00:00.000Z')

// 短窗：120 秒合并、5 秒扫一次；摘要/看门狗/真实外发全部关掉，只观察 soon 队列。
const clockConfig = {
  memory: false,
  routingPrompt: false,
  dispatch: false,
  stuckWatchdog: false,
  notifyRetry: false,
  digestNotifications: false,
  soonCoalesceSeconds: 120,
  soonSweepSeconds: 5,
}

test('S0 00.1 分发模板只留安全缺省：不含设备值，dispatch / allowRepoWrites 为 false', () => {
  const template = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(template, /^\s*botId\s*:/m)
  assert.doesNotMatch(template, /^\s*targetId\s*:/m)
  assert.doesNotMatch(template, /^\s*dispatchCwd\s*:/m)
  assert.match(template, /^\s*dispatch:\s*false\s*$/m)
  assert.match(template, /^\s*allowRepoWrites:\s*false\s*$/m)
})

function rows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

function claimAndFinishSoon(harness, id = 'T-0001') {
  const created = harness.tools.get('task_create').execute({ title: '假时钟短窗测试', body: '只验证计时' })
  assert.match(created, new RegExp(id))
  const claimed = harness.tools.get('task_claim').execute({ id, workerId: 's0-worker' })
  assert.match(claimed, /\[running\]/)
  return harness.tools.get('task_finish').execute({
    id,
    claimToken: claimTokenOf(claimed),
    resultSummary: '只读排查完成。',
    suggestedLevel: 'soon',
    userWaiting: true,
    why: '用户正在等',
  })
}

test('S0 00.2 假时钟：120 秒短窗只在手动推进后到期，不真实等待', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness(clockConfig, { clock })
  try {
    assert.equal(clock.installed, true)
    assert.equal(Date.now(), T0)
    assert.equal(new Date().toISOString(), '2026-12-30T04:00:00.000Z')

    const finished = await claimAndFinishSoon(h)
    assert.match(finished, /合并推送微信/)
    assert.equal(h.sent.length, 0)
    assert.equal(rows(h.dbPath, 'SELECT status FROM soon_queue WHERE task_id = 1')[0].status, 'pending')

    await clock.advance(119_000)
    assert.equal(h.sent.length, 0, '短窗未到 120 秒不得发送')

    await clock.advance(1_000)
    assert.equal(h.sent.length, 1, '推进到 120 秒应当发出合并进展')
    assert.match(h.sent[0].content, /^⏱ 进展/)
    assert.equal(clock.errors.length, 0)
    assert.equal(clock.now, T0 + 120_000)
  } finally {
    await h.close()
  }
  assert.equal(clock.installed, false)
  assert.equal(clock.pending, 0, 'close 后不应有假时钟定时器残留')
})

test('S0 00.2 模拟重启：旧卸载不删临时库，同一库重新加载后数据与定时器仍在', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness(clockConfig, { clock })
  try {
    assert.equal(h.tools.size, 15, 'S2 02.4 新增 task_ack_input/task_pause/task_resume 后 memory:false 基线 15 个工具（默认开启记忆时 21 个）')
    await claimAndFinishSoon(h)
    await clock.advance(60_000)
    assert.equal(h.sent.length, 0)
    assert.equal(existsSync(h.dbPath), true)

    await h.restart()

    assert.equal(existsSync(h.dbPath), true, '重启不能删掉要重新打开的模拟库')
    const detail = h.tools.get('task_get').execute({ id: 'T-0001' })
    assert.match(detail, /\[done\]/, '重启后同一库里的任务还在')
    assert.equal(h.tools.size, 15)
    assert.equal(h.sent.length, 0)

    await clock.advance(60_000)
    assert.equal(h.sent.length, 1, '重启后短窗定时器按同一库继续工作')
    assert.match(h.sent[0].content, /T-0001/)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM tasks')[0].c, 1)
    assert.equal(clock.errors.length, 0)
  } finally {
    await h.close()
  }
})

test('S0 00.2 可控 Schedule + 会话归属：派发请求带 cwd/preset，回执把会话绑定回任务', async () => {
  const schedule = createControllableSchedule()
  const h = createPluginHarness({
    memory: false,
    routingPrompt: false,
    dispatch: true,
    dispatchCwd: 'D:\\s0-controlled-cwd',
    dispatchPreset: 'standard',
    dispatchDelaySeconds: 2,
    schedule,
  })
  try {
    h.tools.get('task_create').execute({ title: '调度合同测试', body: '只验证请求形状' })
    await waitFor(() => schedule.created.length === 1)
    const request = schedule.created[0]
    assert.equal(request.title, 'T-0001 调度合同测试')
    assert.equal(request.timing.kind, 'after')
    assert.equal(request.timing.after_seconds, 2)
    assert.equal(request.target.kind, 'new')
    assert.equal(request.target.create.cwd, 'D:\\s0-controlled-cwd')
    assert.equal(request.target.create.agentPreset, 'standard')

    const task = rows(h.dbPath, 'SELECT dispatch_id FROM tasks WHERE id = 1')[0]
    assert.equal(task.dispatch_id, request.id)

    // 模拟宿主投递回执：dispatch 的 lastDelivery 指向真实会话 id。
    schedule.bindDelivery(request.id, 'session-worker-1')
    const view = await schedule.view({ id: request.id })
    assert.equal(view.lastDelivery.targetSessionId, 'session-worker-1')
    assert.equal(h.sent.length, 0, 'harness 全程只有内存 stub，没有真实外发')
  } finally {
    await h.close()
  }
})

test('S0 00.3 审批信号：可按 schedule 回执的会话归属转发，task_decide 回填一次；重启后旧审批无效', async () => {
  const clock = createFakeClock({ start: T0 })
  const schedule = createControllableSchedule()
  const h = createPluginHarness({
    memory: false,
    routingPrompt: false,
    dispatch: true,
    dispatchDelaySeconds: 1,
    approvalForward: true,
    approvalTimeoutMinutes: 10,
    digestNotifications: false,
    schedule,
  }, { clock })
  try {
    h.tools.get('task_create').execute({ title: '审批回放', body: '验证会话归属' })
    await waitFor(() => schedule.created.length === 1)
    const dispatch = schedule.created[0]
    schedule.bindDelivery(dispatch.id, 'session-worker-1')
    assert.match(h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 's0-worker' }), /\[running\]/)

    let nextCalled = false
    const resultPromise = h.emit(
      'approval/request',
      { agent: { session: { id: 'session-worker-1' } }, toolName: 'pwsh', reason: '测试审批' },
      () => { nextCalled = true; return 'native' },
    )[0]
    assert.ok(resultPromise && typeof resultPromise.then === 'function')

    await waitFor(() => h.sent.length === 1)
    assert.match(h.sent[0].content, /T-0001 请求审批/)
    assert.equal(nextCalled, false, '任务会话的审批被插件接住，不交给原生链路')

    const decided = h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve' })
    assert.match(decided, /已批准/)
    assert.equal(await resultPromise, 'allowed-once')
    assert.equal(rows(h.dbPath, 'SELECT state FROM tasks WHERE id = 1')[0].state, 'working')

    // 第二次审批：不 decide，重启后旧回复作废。
    const second = h.emit(
      'approval/request',
      { agent: { id: 'session-worker-1' }, toolName: 'pwsh', reason: '重启后应作废' },
      () => 'native',
    )[0]
    await waitFor(() => h.sent.length === 2)
    await h.restart()
    assert.equal(await second, 'rejected', '卸载时旧审批按拒绝结束，不能复活')
    assert.match(h.tools.get('task_decide').execute({ id: 'T-0001', decision: 'approve' }), /没有等待审批的操作/)
    assert.equal(clock.errors.length, 0)
  } finally {
    await h.close()
  }
})

test('S0 00.2 可等待事件：nextEvent 等到匹配事件才 resolve；emit 仍同步通知现有监听器', async () => {
  const h = createPluginHarness({ memory: false, routingPrompt: false })
  try {
    const pending = h.nextEvent('s0/probe', (value) => value === 2)
    let settled = false
    pending.then(() => { settled = true })
    h.emit('s0/probe', 1)
    await Promise.resolve()
    assert.equal(settled, false)
    h.emit('s0/probe', 2)
    assert.equal(await pending, 2)
    assert.deepEqual(h.events.map((entry) => entry.name), ['s0/probe', 's0/probe'])

    // 真事件：unknown watermark 会话的 session/event 可重复 emit；await 它的处理结果不抛。
    const settledResults = await h.emitAsync('session/event', { id: 'probe-session' }, {
      type: 'user/message', data: { content: [{ type: 'text', text: '普通聊天，不触发偏好捕集' }] },
    })
    assert.ok(Array.isArray(settledResults))
    assert.ok(settledResults.every((entry) => entry.status === 'fulfilled'))
  } finally {
    await h.close()
  }
})

test('S0 00.3 缺失能力有明确降级：无 schedule 记 dispatch-skipped；无 botId/targetId 不发送告知 not-configured', async () => {
  const h = createPluginHarness({
    routingPrompt: false,
    memory: false,
    dispatch: true,
    schedule: undefined,
    botId: '',
    targetId: '',
  })
  try {
    const created = h.tools.get('task_create').execute({ title: '无执行器测试', body: '应明确未派发' })
    assert.match(created, /T-0001/)
    await waitFor(() => rows(
      h.dbPath,
      "SELECT note FROM task_events WHERE task_id = 1 AND to_status = 'dispatch-skipped'",
    ).length === 1)
    assert.match(rows(
      h.dbPath,
      "SELECT note FROM task_events WHERE task_id = 1 AND to_status = 'dispatch-skipped'",
    )[0].note, /schedule 服务不可用/)
    assert.equal(rows(h.dbPath, 'SELECT dispatch_id FROM tasks WHERE id = 1')[0].dispatch_id, null)

    const sent = await h.tools.get('wechat_test_notify').execute({ textContent: '不该真的发' })
    assert.match(sent, /未发送：not-configured/)
    assert.equal(h.sent.length, 0)
  } finally {
    await h.close()
  }
})
