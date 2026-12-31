import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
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
  stuckWatchdog: false,
  notifyRetry: false,
  digestNotifications: false,
  soonSweepSeconds: 86400,
  digestSweepSeconds: 86400,
}

function rows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

/** 调一个用 harness.webServer 注册的假 route；返回 { status, body }。 */
function callRoute(h, path, { method = 'GET', payload = null } = {}) {
  const url = new URL(path, 'http://127.0.0.1')
  const route = h.webRoutes.get(url.pathname)
  assert.ok(route, `未注册路由：${url.pathname}`)
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = method
    req.url = url.pathname + url.search
    req.destroy = () => {}
    const res = { status: 0, body: null, headers: null }
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
    res.end = (body) => {
      try {
        res.body = JSON.parse(body)
        resolve(res)
      } catch (error) { reject(error) }
    }
    let result
    try {
      result = route.handler(req, res)
    } catch (error) { reject(error); return }
    if (result && typeof result.catch === 'function') result.catch(reject)
    if (method === 'POST') {
      req.emit('data', Buffer.from(JSON.stringify(payload ?? {})))
      req.emit('end')
    }
  })
}

test('S1 01.5 列表只读本地投影：不再逐条 schedule.view；本地 session 映射优先', async () => {
  const schedule = createControllableSchedule()
  const h = createPluginHarness({
    ...baseConfig,
    dispatch: true,
    dispatchDelaySeconds: 1,
    dispatchCwd: 'D:\\s1-05-cwd',
    dispatchLookupSeconds: 99_999,
    schedule,
  }, { webServer: true })
  try {
    const created = await h.tools.get('task_create').execute({ title: '投影任务', body: 'x' })
    const id = /T-\d{4,}/.exec(created)[0]
    await waitFor(() => schedule.created.length === 1)
    const dispatchRequest = schedule.created[0]

    // 25 条历史 done 任务也有 dispatch_id；旧实现会每次列表逐条查看。
    const db = new DatabaseSync(h.dbPath)
    try {
      const insert = db.prepare(
        'INSERT INTO tasks (created_at, updated_at, title, status, dispatch_id) VALUES (?, ?, ?, ?, ?)',
      )
      const at = new Date().toISOString()
      for (let i = 0; i < 25; i++) insert.run(at, at, `历史任务 ${i}`, 'done', `sch-old-${i}`)
    } finally { db.close() }

    const beforeView = schedule.calls.view
    const res = await callRoute(h, '/api/wechat-tasks/tasks?limit=200')
    assert.equal(res.status, 200)
    assert.equal(res.body.tasks.length, 26)
    assert.equal(schedule.calls.view, beforeView, '列表不应读取任何 schedule.view')

    const task = res.body.tasks.find((item) => item.id === id)
    assert.ok(task)
    assert.equal(task.sessionId, null)
    assert.equal(task.dispatchState, 'requested')
    assert.match(task.dispatchLabel, /已提交调度/)
    assert.ok(task.availableActions.includes('cancel'))
    assert.ok(!task.availableActions.includes('retry'))
    assert.equal(task.deliveryState, null)
    // 历史 done 行没有本地派发状态，不能误报“已提交调度/等待绑定”。
    assert.ok(res.body.tasks.filter((item) => item.status === 'done').every((item) => item.dispatchState === null))
    assert.equal(schedule.calls.view, beforeView)

    // 本地 session 映射写回以后，列表直接读 worker_session_id，仍不调 schedule.view。
    h.defineSession('sess-projection', { title: `${id} 投影任务` })
    h.sessionEvent('sess-projection', '进度更新')
    const mapped = rows(h.dbPath, 'SELECT worker_session_id, dispatch_state FROM tasks WHERE id = 1')[0]
    assert.equal(mapped.worker_session_id, 'sess-projection')
    assert.equal(mapped.dispatch_state, 'bound')

    const res2 = await callRoute(h, '/api/wechat-tasks/tasks?limit=200')
    const task2 = res2.body.tasks.find((item) => item.id === id)
    assert.equal(task2.sessionId, 'sess-projection')
    assert.equal(task2.dispatchState, 'bound')
    assert.equal(task2.dispatchLabel, '已派发')
    assert.equal(schedule.calls.view, beforeView)
    assert.equal(dispatchRequest.id, task2.dispatchId)
  } finally {
    await h.close()
  }
})

test('S1 01.5 后台补查未绑定活跃任务；绑定后不再查', async () => {
  const schedule = createControllableSchedule()
  const h = createPluginHarness({
    ...baseConfig,
    dispatch: true,
    dispatchDelaySeconds: 1,
    dispatchLookupSeconds: 0.05,
    dispatchLookupLimit: 5,
    schedule,
  }, { webServer: true })
  try {
    await h.tools.get('task_create').execute({ title: '后台补查任务', body: 'x' })
    await waitFor(() => schedule.created.length === 1)
    const dispatchId = schedule.created[0].id

    // 本地还没有 session；仅 schedule 的投递回执知道实际会话。
    schedule.bindDelivery(dispatchId, 'sess-bg-1')
    await waitFor(() => rows(h.dbPath, 'SELECT worker_session_id FROM tasks WHERE id = 1')[0].worker_session_id === 'sess-bg-1')
    assert.ok(schedule.calls.view >= 1, '后台补查应调用过 schedule.view')

    const viewedAfterBind = schedule.calls.view
    const res = await callRoute(h, '/api/wechat-tasks/tasks?limit=50')
    const task = res.body.tasks[0]
    assert.equal(task.sessionId, 'sess-bg-1')
    assert.equal(task.dispatchState, 'bound')
    assert.equal(task.dispatchLabel, '已派发')
    assert.equal(schedule.calls.view, viewedAfterBind, '列表读本地映射，不再调用 schedule.view')

    await sleep(180)
    assert.equal(schedule.calls.view, viewedAfterBind, '已绑定任务不会被后台反复查询')
  } finally {
    await h.close()
  }
})

test('S1 01.5 执行器不可用：微信回复、task_get、列表投影都显示未派发', async () => {
  const h = createPluginHarness({ ...baseConfig, dispatch: true }, { webServer: true })
  try {
    const reply = await h.tools.get('task_create').execute({ title: '无执行器任务', body: 'x' })
    assert.match(reply, /未派发/)
    assert.match(reply, /执行器不可用/)
    assert.equal(rows(h.dbPath, 'SELECT dispatch_state FROM tasks WHERE id = 1')[0].dispatch_state, 'unavailable')

    const res = await callRoute(h, '/api/wechat-tasks/tasks?limit=20')
    const task = res.body.tasks[0]
    assert.equal(task.dispatchState, 'unavailable')
    assert.match(task.dispatchLabel, /未派发（执行器不可用）/)
    assert.ok(task.availableActions.includes('cancel'))
    assert.match(h.tools.get('task_get').execute({ id: 'T-0001' }), /派发：未派发（执行器不可用）/)

    const events = rows(h.dbPath, "SELECT to_status FROM task_events WHERE task_id = 1 AND to_status = 'dispatch-skipped'")
    assert.equal(events.length, 1)
  } finally {
    await h.close()
  }
})

test('S1 01.5 自动派发关闭 + 通知状态投影：availableActions / deliveryState 明示', async () => {
  const h = createPluginHarness({ ...baseConfig, dispatch: false }, { webServer: true })
  try {
    await h.tools.get('task_create').execute({ title: '通知状态投影', body: 'x' })

    let res = await callRoute(h, '/api/wechat-tasks/tasks?limit=20')
    let task = res.body.tasks[0]
    assert.equal(task.dispatchState, 'disabled')
    assert.match(task.dispatchLabel, /未派发（自动派发已关闭）/)
    assert.deepEqual(task.availableActions, ['cancel'])
    assert.equal(task.deliveryState, null)

    const claimed = h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'projection-worker' })
    const finished = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: claimTokenOf(claimed), resultSummary: '完成',
      suggestedLevel: 'silent', why: '测试无需通知',
    })
    assert.match(finished, /已完成/)

    res = await callRoute(h, '/api/wechat-tasks/tasks?limit=20')
    task = res.body.tasks[0]
    assert.equal(task.status, 'done')
    assert.equal(task.deliveryState, 'archived')
    assert.equal(task.deliveryLabel, '已归档')
    assert.deepEqual(task.availableActions, [])
  } finally {
    await h.close()
  }
})

test('S2 尾项：历史任务会话映射后台回填，列表仍带 sessionId（保留打开工人会话的按钮数据）', async () => {
  const schedule = createControllableSchedule()
  const h = createPluginHarness({
    ...baseConfig,
    dispatch: true,
    dispatchDelaySeconds: 1,
    dispatchCwd: 'D:\\s2-history-cwd',
    dispatchLookupSeconds: 99_999,
    schedule,
  }, { webServer: true })
  try {
    await h.tools.get('task_create').execute({ title: '历史按钮任务', body: 'x' })
    await waitFor(() => schedule.created.length === 1)
    const dispatchId = schedule.created[0].id
    const db = new DatabaseSync(h.dbPath)
    try {
      db.exec('UPDATE tasks SET worker_session_id = NULL, dispatch_state = NULL, dispatch_checked_at = NULL WHERE id = 1')
    } finally { db.close() }
    schedule.bindDelivery(dispatchId, 'sess-history')
    await h.restart()
    await waitFor(() => rows(h.dbPath, 'SELECT worker_session_id FROM tasks WHERE id = 1')[0].worker_session_id === 'sess-history')
    assert.equal(rows(h.dbPath, 'SELECT dispatch_state FROM tasks WHERE id = 1')[0].dispatch_state, 'bound')

    const viewCount = schedule.calls.view
    const res = await callRoute(h, '/api/wechat-tasks/tasks?limit=20')
    const task = res.body.tasks.find((item) => item.id === 'T-0001')
    assert.equal(task.sessionId, 'sess-history')
    assert.equal(schedule.calls.view, viewCount, '回填后列表只读本地映射，不再调用 schedule.view')
    assert.equal(schedule.created.length, 1, '回填不重派/不新建调度')
  } finally {
    await h.close()
  }
})

test('S2 尾项：Web action 的 commandId 幂等：重放同结果不重复取消；同 id 不同 action 拒绝', async () => {
  const h = createPluginHarness({ ...baseConfig, dispatch: false }, { webServer: true })
  try {
    await h.tools.get('task_create').execute({ title: 'Web 命令幂等', body: 'x' })
    const payload = { id: 'T-0001', action: 'cancel', commandId: 'web-cmd-1' }
    const first = await callRoute(h, '/api/wechat-tasks/action', { method: 'POST', payload })
    assert.equal(first.status, 200)
    assert.equal(first.body.ok, true)
    const again = await callRoute(h, '/api/wechat-tasks/action', { method: 'POST', payload })
    assert.equal(again.status, 200)
    assert.deepEqual(again.body, first.body)
    assert.equal(
      rows(h.dbPath, "SELECT COUNT(*) AS c FROM task_events WHERE task_id = 1 AND to_status = 'cancelled'")[0].c,
      1,
      '重放不能再次执行取消',
    )
    const changed = await callRoute(h, '/api/wechat-tasks/action', {
      method: 'POST', payload: { ...payload, action: 'retry' },
    })
    assert.equal(changed.status, 400)
    assert.match(changed.body.error, /commandId/)
  } finally {
    await h.close()
  }
})
