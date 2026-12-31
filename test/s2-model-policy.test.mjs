import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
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
}
const rows = (dbPath, sql, ...params) => {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return db.prepare(sql).all(...params) } finally { db.close() }
}

function callRoute(h, method, path, payload) {
  const route = h.webRoutes.get(path)
  assert.ok(route, `missing web route ${path}`)
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = method; req.url = path; req.destroy = () => {}
    const res = {
      status: 0,
      writeHead(status) { this.status = status },
      end(text) { try { resolve({ status: this.status, body: JSON.parse(text) }) } catch (e) { reject(e) } },
    }
    try { route.handler(req, res) } catch (e) { reject(e); return }
    if (method === 'POST') {
      queueMicrotask(() => {
        if (payload !== undefined) req.emit('data', Buffer.from(JSON.stringify(payload)))
        req.emit('end')
      })
    }
  })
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
    ])
    assert.deepEqual(selected, [
      { provider: 'provider-x', model: 'code-model', reasoningEffort: 'high' },
      { provider: 'provider-x', model: 'strong-model' },
    ])
    assert.equal(createdSessions.length, 2)
    assert.equal(createdSessions[0].request.cwd, 'C:/demo')
    assert.equal(createdSessions[0].request.agentPreset, 'standard')
    assert.deepEqual(schedule.created.map((entry) => entry.target), [
      { kind: 'session', sessionId: 'sess-auto-1' },
      { kind: 'session', sessionId: 'sess-auto-2' },
      { kind: 'new', create: { cwd: 'C:/demo', agentPreset: 'standard' } },
    ])
    assert.ok(schedule.created.slice(0, 2).every((entry) => !entry.target.create), '提前选模型的 Session 不应再由 schedule 创建')
    const tasks = rows(h.dbPath, 'SELECT id, worker_session_id, dispatch_state FROM tasks ORDER BY id')
    assert.deepEqual(tasks.map((t) => t.worker_session_id), ['sess-auto-1', 'sess-auto-2', null])
    assert.equal(rows(h.dbPath, 'SELECT count(*) c FROM assistant_task_models WHERE task_id = 3')[0].c, 0, '无规则/分类不清楚回退 DSH 默认模型')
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

test('modelPolicy 配置界面接口：模型下拉来自 DSH llm 目录，configEditor 保存规则；不提供 default 覆盖', async () => {
  let savedConfig = { ...baseConfig, dispatch: false, modelPolicy: null, keepMe: 'yes' }
  const entry = { config: savedConfig }
  const configEditor = {
    async edit(target, change) {
      assert.equal(target, entry)
      const next = change(savedConfig)
      savedConfig = next
      entry.config = next
    },
  }
  const services = {
    llm: {
      async listProviders() { return [{ id: 'provider-x', name: 'Provider X' }] },
      async listModels(provider) {
        assert.equal(provider, 'provider-x')
        return [{ id: 'model-a', name: 'Model A', description: 'fast' }, { id: 'model-b', name: 'model-b' }]
      },
    },
    configEditor,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-x', model: 'model-b', reasoningEffort: 'medium' }) },
  }
  const h = createPluginHarness(
    { ...baseConfig, dispatch: false, modelPolicy: null },
    { webServer: true, services, fiberEntry: entry },
  )
  try {
    let result = await callRoute(h, 'GET', '/api/wechat-tasks/model-policy')
    assert.equal(result.status, 200)
    assert.equal(result.body.policy, null)
    assert.deepEqual(result.body.dshDefault, { provider: 'provider-x', model: 'model-b', reasoningEffort: 'medium' })
    assert.deepEqual(result.body.models, [
      { provider: 'provider-x', providerName: 'Provider X', id: 'model-a', name: 'Model A', description: 'fast' },
      { provider: 'provider-x', providerName: 'Provider X', id: 'model-b', name: 'model-b', description: null },
    ])
    result = await callRoute(h, 'POST', '/api/wechat-tasks/model-policy', {
      modelPolicy: { rules: [{ when: { kind: ['code', 'research'], minPriority: 5 }, provider: 'provider-x', model: 'model-a' }] },
    })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.deepEqual(savedConfig.modelPolicy, {
      rules: [{ when: { kind: ['code', 'research'], minPriority: 5 }, provider: 'provider-x', model: 'model-a' }],
    })
    assert.equal(savedConfig.keepMe, 'yes', 'edit 时保留 config 的其它字段')

    result = await callRoute(h, 'POST', '/api/wechat-tasks/model-policy', {
      modelPolicy: { rules: [], default: { provider: 'provider-x', model: 'model-a' } },
    })
    assert.equal(result.status, 400)
    assert.match(result.body.error, /默认模型由 DSH 管理/)
    assert.equal(savedConfig.modelPolicy.rules.length, 1, '校验失败不写入配置')
  } finally {
    await h.close()
  }
})
