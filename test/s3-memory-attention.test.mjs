import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { claimTokenOf, createPluginHarness } from './support/plugin-harness.mjs'

const baseConfig = {
  routingPrompt: false, dispatch: false, stuckWatchdog: false, notifyRetry: false,
  digestSweepSeconds: 86400, soonSweepSeconds: 86400, digestNotifications: true,
}

function readRows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return db.prepare(sql).all(...params) } finally { db.close() }
}
function writeDb(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath)
  try { db.prepare(sql).run(...params) } finally { db.close() }
}
function callRoute(h, method, path, payload) {
  const route = h.webRoutes.get(path.split('?')[0])
  assert.ok(route)
  return new Promise((resolve, reject) => {
    const req = new EventEmitter(); req.method = method; req.url = path; req.destroy = () => {}
    const res = {
      status: 0,
      writeHead(status) { this.status = status },
      end(text) { try { resolve({ status: this.status, body: JSON.parse(text) }) } catch (e) { reject(e) } },
    }
    try { route.handler(req, res) } catch (e) { reject(e); return }
    if (method === 'POST') queueMicrotask(() => { req.emit('data', Buffer.from(JSON.stringify(payload ?? {}))); req.emit('end') })
  })
}
function createClaim(h, title, body, extra = {}) {
  const created = h.tools.get('task_create').execute({ title, body, ...extra })
  const id = /T-\d+/.exec(created)[0]
  const numeric = Number(id.slice(2))
  const claimed = h.tools.get('task_claim').execute({ workerId: `worker-${numeric}`, id })
  return { id, numeric, token: claimTokenOf(claimed) }
}
function attachProject(h, taskId, repoPath, repoId) {
  writeDb(h.dbPath,
    `INSERT INTO assistant_task_control (task_id, revision, epoch, phase, repo_id, repo_path, updated_at)
     VALUES (?, 1, 0, 'pending', ?, ?, ?)
     ON CONFLICT(task_id) DO UPDATE SET repo_id = excluded.repo_id, repo_path = excluded.repo_path`,
    taskId, repoId, repoPath, new Date().toISOString())
}
function finishRoutine(h, task, extra = {}) {
  return h.tools.get('task_finish').execute({
    id: task.id, claimToken: task.token, resultSummary: '已调整按钮文案并核对通过', suggestedLevel: 'digest',
    needsAction: false, impact: 'none', uncertain: false, userWaiting: false, why: '例行成功', ...extra,
  })
}

test('S3 记忆规则实测：项目 A 的已确认「例行成功只归档」让 A 静默；B 仍按默认；硬信号不被覆盖；撤销后恢复', async () => {
  const h = createPluginHarness({ ...baseConfig })
  try {
    const remembered = h.tools.get('memory_remember').execute({
      key: 'notification.routine_success', type: 'preference', scope: 'project:demo-a', confidence: 'confirmed',
      content: 'demo-a 项目的例行成功只归档，不推送微信。', quote: 'A 项目以后例行成功别发', sourceRef: 'S3-test-1',
    })
    const ruleId = Number(/#(\d+)/.exec(remembered)[1])

    const taskA = createClaim(h, '调整 A 项目按钮文案', '只改按钮文案')
    attachProject(h, taskA.numeric, 'C:/work/demo-a', 'repo-demo-a')
    await finishRoutine(h, taskA)
    let decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskA.numeric)[0]
    assert.equal(decision.level, 'silent')
    assert.equal(decision.baseline_level, 'digest', '记录降档前的默认档位用于解释')
    assert.equal(decision.memory_rule_id, ruleId)
    assert.equal(decision.memory_revision, ruleId)
    assert.match(decision.reason, /命中记忆规则/)
    assert.match(decision.reason_codes, /notification\.routine_success/)

    const taskB = createClaim(h, '调整 B 项目按钮文案', '只改按钮文案')
    attachProject(h, taskB.numeric, 'C:/work/demo-b', 'repo-demo-b')
    await finishRoutine(h, taskB)
    decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskB.numeric)[0]
    assert.equal(decision.level, 'digest', '项目 B 不被项目 A 的记忆影响')
    assert.notEqual(decision.memory_rule_id, ruleId)

    const taskHard = createClaim(h, 'A 项目需要用户拍板', '需要用户确认')
    attachProject(h, taskHard.numeric, 'C:/work/demo-a', 'repo-demo-a')
    await finishRoutine(h, taskHard, { needsAction: true, why: '需要用户确认方案' })
    decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskHard.numeric)[0]
    assert.equal(decision.level, 'now', '硬信号不能被记忆静默')

    const taskWaiting = createClaim(h, 'A 项目用户正在等', '用户正在等这次结果')
    attachProject(h, taskWaiting.numeric, 'C:/work/demo-a', 'repo-demo-a')
    await finishRoutine(h, taskWaiting, { userWaiting: true })
    decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskWaiting.numeric)[0]
    assert.equal(decision.level, 'soon', '用户正在等待不能被记忆静默')

    const forgotten = h.tools.get('memory_forget').execute({ id: ruleId, reason: '测试撤销' })
    assert.match(forgotten, /已忘掉/)
    const taskAfter = createClaim(h, '撤销后调整 A 项目文案', '只改按钮文案')
    attachProject(h, taskAfter.numeric, 'C:/work/demo-a', 'repo-demo-a')
    await finishRoutine(h, taskAfter)
    decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskAfter.numeric)[0]
    assert.equal(decision.level, 'digest', '撤销后恢复默认摘要')
    assert.notEqual(decision.memory_rule_id, ruleId)
  } finally {
    await h.close()
  }
})

test('S3 一键「以后这个项目例行成功只归档」：从任务项目 scope 写已确认记忆，下一次完成即静默', async () => {
  const h = createPluginHarness({ ...baseConfig }, { webServer: true })
  try {
    const task = createClaim(h, '整理 demo-q 项目文案', '只改按钮文案')
    attachProject(h, task.numeric, 'C:/work/demo-q', 'repo-demo-q')
    let list = await callRoute(h, 'GET', '/api/wechat-tasks/tasks?limit=20')
    assert.equal(list.status, 200)
    assert.equal(list.body.tasks.find((t) => t.id === task.id).projectScope, 'project:demo-q')

    const saved = await callRoute(h, 'POST', '/api/wechat-tasks/memory', {
      action: 'remember_routine_success', taskId: task.id,
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    assert.equal(saved.body.scope, 'project:demo-q')
    assert.equal(saved.body.confidence, 'confirmed')
    const memory = readRows(h.dbPath, 'SELECT * FROM memory_items WHERE id = ?', saved.body.id)[0]
    assert.equal(memory.key, 'notification.routine_success')
    assert.match(memory.content, /只归档/)

    await finishRoutine(h, task)
    const decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', task.numeric)[0]
    assert.equal(decision.baseline_level, 'digest')
    assert.equal(decision.level, 'silent')
    assert.equal(decision.memory_rule_id, saved.body.id)
  } finally {
    await h.close()
  }
})

test('S3 临时专注模式：开启后普通摘要只归档，结束恢复；硬信号和用户等待仍正常通知', async () => {
  const h = createPluginHarness({ ...baseConfig }, { webServer: true })
  try {
    let result = await callRoute(h, 'GET', '/api/wechat-tasks/attention')
    assert.equal(result.status, 200)
    assert.equal(result.body.active.length, 0)
    result = await callRoute(h, 'POST', '/api/wechat-tasks/attention', {
      action: 'focus', minutes: 60, scope: 'global', reason: 'S3 test',
    })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    const focusId = result.body.id

    const t1 = createClaim(h, '专注时调整按钮文案', '只改按钮文案')
    await finishRoutine(h, t1)
    let decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', t1.numeric)[0]
    assert.equal(decision.baseline_level, 'digest')
    assert.equal(decision.level, 'silent')
    assert.match(decision.reason, /临时专注模式/)
    assert.match(decision.reason_codes, /focus_mode/)

    const hard = createClaim(h, '专注时需要用户决定', '需要用户决定')
    await finishRoutine(h, hard, { needsAction: true })
    decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', hard.numeric)[0]
    assert.equal(decision.level, 'now', '专注模式不能压硬信号')

    result = await callRoute(h, 'GET', '/api/wechat-tasks/attention')
    assert.equal(result.body.active.length, 1)
    assert.ok(result.body.stats.downgraded >= 1)
    result = await callRoute(h, 'POST', '/api/wechat-tasks/attention', { action: 'clear', id: focusId })
    assert.equal(result.status, 200)

    const t2 = createClaim(h, '专注结束后调整按钮文案', '只改按钮文案')
    await finishRoutine(h, t2)
    decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', t2.numeric)[0]
    assert.equal(decision.level, 'digest', '结束专注后恢复默认摘要')
  } finally {
    await h.close()
  }
})

test('S3 记忆界面接口：四类视图可读、证据可展开、POST revoke 后进入已撤销', async () => {
  const h = createPluginHarness({ ...baseConfig }, { webServer: true })
  try {
    h.tools.get('memory_remember').execute({
      key: 'notification.routine_success', type: 'preference', scope: 'project:demo-a', confidence: 'confirmed',
      content: 'demo-a 项目的例行成功只归档，不推送微信。', quote: 'A 项目以后例行成功别发', sourceRef: 'S3-test-2',
    })
    h.tools.get('memory_remember').execute({
      key: 'user.style', type: 'preference', scope: 'global', confidence: 'hypothesis',
      content: '用户可能喜欢先看结论。', quote: '先看结论', sourceRef: 'S3-test-2h',
    })
    let result = await callRoute(h, 'GET', '/api/wechat-tasks/memory?view=active')
    assert.equal(result.status, 200)
    assert.ok(result.body.memories.some((m) => m.scope === 'project:demo-a' && m.evidenceCount >= 1 && m.evidence.length >= 1))
    assert.equal(result.body.counts.active, result.body.memories.length)
    assert.ok(result.body.counts.reference >= 1)
    result = await callRoute(h, 'GET', '/api/wechat-tasks/memory?view=reference')
    assert.ok(result.body.memories.every((m) => m.confidence === 'hypothesis'))
    assert.ok(result.body.memories.some((m) => m.content.includes('先看结论')))
    result = await callRoute(h, 'GET', '/api/wechat-tasks/memory?view=pending')
    assert.equal(result.status, 200)
    assert.ok(Array.isArray(result.body.candidates))
    const activeRule = (await callRoute(h, 'GET', '/api/wechat-tasks/memory?view=active')).body.memories
      .find((m) => m.scope === 'project:demo-a')
    result = await callRoute(h, 'POST', '/api/wechat-tasks/memory', { action: 'revoke', id: activeRule.id })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    result = await callRoute(h, 'GET', '/api/wechat-tasks/memory?view=revoked')
    assert.ok(result.body.memories.some((m) => m.id === activeRule.id && m.status === 'deprecated'))
    assert.ok(result.body.counts.revoked >= 1)
  } finally {
    await h.close()
  }
})

test('默认分类汇报：开发任务合并摘要；调研/确认/命令完成后即时；任务明确说不用告诉我才静默', async () => {
  const h = createPluginHarness({ ...baseConfig })
  try {
    const codeTask = createClaim(h, '改一个按钮文案', '只改按钮文字，完成后说一下', { kind: 'code' })
    await h.tools.get('task_finish').execute({
      id: codeTask.id, claimToken: codeTask.token, resultSummary: '按钮文案已修改并核对',
      suggestedLevel: 'silent', needsAction: false, impact: 'none', uncertain: false, userWaiting: false, why: '例行成功',
    })
    let decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', codeTask.numeric)[0]
    assert.equal(decision.level, 'digest', '有分类的开发任务默认给完成摘要')
    assert.match(decision.reason_codes, /kind-default:batch/)
    assert.match(decision.reason, /默认合并为完成摘要/)

    const researchNormal = createClaim(h, '调研旧接口的返回规则', '只读核对接口并给出结论', { kind: 'research' })
    await h.tools.get('task_finish').execute({
      id: researchNormal.id, claimToken: researchNormal.token, resultSummary: '接口规则已核对清楚',
      suggestedLevel: 'silent', needsAction: false, impact: 'none', uncertain: false, userWaiting: false, why: '例行成功',
    })
    decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', researchNormal.numeric)[0]
    assert.equal(decision.level, 'now', '调研任务完成后默认即时汇报')
    assert.match(decision.reason_codes, /kind-default:immediate/)

    const researchTask = createClaim(h, '只读核对一个旧接口', '只读检查，无变化就不用告诉我', { kind: 'research' })
    await h.tools.get('task_finish').execute({
      id: researchTask.id, claimToken: researchTask.token, resultSummary: '核对完成，无变化',
      suggestedLevel: 'silent', needsAction: false, impact: 'none', uncertain: false, userWaiting: false, why: '用户明确不用告诉',
    })
    decision = readRows(h.dbPath, 'SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1', researchTask.numeric)[0]
    assert.equal(decision.level, 'silent', '任务正文明确说不用告诉我，仍可静默')
  } finally {
    await h.close()
  }
})
