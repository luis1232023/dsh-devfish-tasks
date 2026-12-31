import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createControllableSchedule, createPluginHarness, waitFor } from './support/plugin-harness.mjs'

const baseConfig = {
  memory: false, routingPrompt: false, stuckWatchdog: false, notifyRetry: false,
  digestNotifications: false, soonSweepSeconds: 86400,
  dispatch: true, dispatchDelaySeconds: 1, dispatchCwd: 'C:/demo', dispatchPreset: 'standard',
  allowRepoWrites: false,
}
const policy = {
  rules: [
    { when: { kind: 'code' }, provider: 'provider-x', model: 'code-model', reasoningEffort: 'high' },
    { when: { minPriority: 8 }, provider: 'provider-x', model: 'strong-model' },
  ],
  default: { provider: 'provider-x', model: 'default-model' },
}
const rows = (dbPath, sql, ...params) => {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return db.prepare(sql).all(...params) } finally { db.close() }
}

test('modelPolicy：task_create 按 kind/minPriority 自动选模型（无手工参数），先选 Session 模型再投 schedule', async () => {
  const schedule = createControllableSchedule()
  const createdSessions = []
  const selected = []
  const agent = { model: { select(selection) { selected.push(selection) } } }
  const sessionController = {
    async create(request) {
      const sessionId = `sess-auto-${createdSessions.length + 1}`
      createdSessions.push({ sessionId, request })
      return { sessionId }
    },
  }
  const h = createPluginHarness({ ...baseConfig, modelPolicy: policy, schedule }, {
    agents: { get(id) { return id.startsWith('sess-auto-') ? agent : undefined } },
    sessionController,
  })
  try {
    await h.tools.get('task_create').execute({ title: '代码任务', body: 'x', kind: 'code' })
    await h.tools.get('task_create').execute({ title: '高优先级普通任务', body: 'x', kind: 'general', priority: 8 })
    await h.tools.get('task_create').execute({ title: '普通任务', body: 'x', kind: 'general' })
    await waitFor(() => schedule.created.length === 3)

    assert.deepEqual(rows(h.dbPath, 'SELECT task_id, provider, model, reasoning_effort, source FROM assistant_task_models ORDER BY task_id')
      .map((row) => ({ ...row })), [
      { task_id: 1, provider: 'provider-x', model: 'code-model', reasoning_effort: 'high', source: 'rule:1' },
      { task_id: 2, provider: 'provider-x', model: 'strong-model', reasoning_effort: null, source: 'rule:2' },
      { task_id: 3, provider: 'provider-x', model: 'default-model', reasoning_effort: null, source: 'default' },
    ])
    assert.deepEqual(selected, [
      { provider: 'provider-x', model: 'code-model', reasoningEffort: 'high' },
      { provider: 'provider-x', model: 'strong-model' },
      { provider: 'provider-x', model: 'default-model' },
    ])
    assert.equal(createdSessions.length, 3)
    assert.equal(createdSessions[0].request.cwd, 'C:/demo')
    assert.equal(createdSessions[0].request.agentPreset, 'standard')
    assert.deepEqual(schedule.created.map((entry) => entry.target), [
      { kind: 'session', sessionId: 'sess-auto-1' },
      { kind: 'session', sessionId: 'sess-auto-2' },
      { kind: 'session', sessionId: 'sess-auto-3' },
    ])
    assert.ok(schedule.created.every((entry) => !entry.target.create), '提前选模型的 Session 不应再由 schedule 创建')
    const tasks = rows(h.dbPath, 'SELECT id, worker_session_id, dispatch_state FROM tasks ORDER BY id')
    assert.deepEqual(tasks.map((t) => t.worker_session_id), ['sess-auto-1', 'sess-auto-2', 'sess-auto-3'])
    assert.ok(tasks.every((t) => t.dispatch_state === 'requested'))
    const eventKinds = rows(h.dbPath, "SELECT to_status AS type FROM task_events WHERE to_status LIKE 'model-%' ORDER BY id")
    assert.ok(eventKinds.some((e) => e.type === 'model-auto-selected'))
    assert.ok(eventKinds.some((e) => e.type === 'model-auto-applied'))
  } finally {
    await h.close()
  }
})

test('modelPolicy 选中模型但 DSH 无 sessionController：派发失败并记录，不能悄悄用默认模型', async () => {
  const schedule = createControllableSchedule()
  const h = createPluginHarness({ ...baseConfig, modelPolicy: policy, schedule })
  try {
    await h.tools.get('task_create').execute({ title: '缺 sessionController', body: 'x', kind: 'code' })
    await waitFor(() => rows(h.dbPath, 'SELECT dispatch_state FROM tasks WHERE id = 1')[0]?.dispatch_state === 'failed')
    assert.equal(schedule.created.length, 0)
    assert.equal(rows(h.dbPath, 'SELECT count(*) c FROM task_events WHERE task_id = 1 AND to_status = ?', 'dispatch-failed')[0].c, 1)
    assert.ok(rows(h.dbPath, 'SELECT note FROM task_events WHERE task_id = 1 AND to_status = ?', 'dispatch-failed')[0].note.includes('model-policy-unavailable'))
  } finally {
    await h.close()
  }
})
