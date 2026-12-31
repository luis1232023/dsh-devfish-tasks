import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { claimTokenOf, createPluginHarness, sleep, waitFor } from './support/plugin-harness.mjs'

const digestFast = {
  digestIntervalMinutes: 0,
  digestSweepSeconds: 0.05,
  digestQuietStart: '',
  digestQuietEnd: '',
}

function codeOf(text) {
  const matched = /T-\d{4,}/.exec(text)
  assert.ok(matched, `未找到任务编号：${text}`)
  return matched[0]
}

function createAndClaim(harness, title, summary = '已完成并验证。', resultPath = null) {
  const created = harness.tools.get('task_create').execute({ title, body: `执行 ${title}` })
  const id = codeOf(created)
  const claimed = harness.tools.get('task_claim').execute({ workerId: `worker-${id}`, id })
  assert.match(claimed, /\[running\]/)
  return { id, summary, resultPath, claimToken: claimTokenOf(claimed) }
}

async function finish(harness, item) {
  return harness.tools.get('task_finish').execute({
    id: item.id,
    resultSummary: item.summary,
    claimToken: item.claimToken,
    ...(item.resultPath ? { resultPath: item.resultPath } : {}),
  })
}

function readRows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

test('默认 apply：不注册 task_propose，注入的分流规则是“直接回答/直接建”新版', async () => {
  const h = createPluginHarness({ routingPrompt: true })
  try {
    assert.equal(h.tools.has('task_propose'), false)
    assert.equal(h.tools.has('task_confirm'), true)
    assert.equal(h.prompts.length, 1)
    assert.equal(h.prompts[0].name, 'dsh-devfish-tasks:routing')
    const prompt = h.prompts[0].text({ session: { id: 'test-session' } })
    assert.match(prompt, /默认直接回答。不要自动拟建草稿/)
    assert.match(prompt, /才视为后台任务并直接调用 `task_create`/)
    assert.doesNotMatch(prompt, /先调用 `task_propose` 存草稿/)
  } finally {
    await h.close()
  }
})

test('兼容模式显式开启才暴露 task_propose，且过期草稿静默取消', async () => {
  const h = createPluginHarness({
    triageRequireConfirm: true,
    proposalTtlMinutes: 0.001,
    proposalSweepSeconds: 0.05,
  })
  try {
    assert.equal(h.tools.has('task_propose'), true)
    const proposed = h.tools.get('task_propose').execute({
      title: '兼容草稿测试',
      body: '只验证过期行为',
    })
    assert.match(proposed, /^拟建 T-0001/)
    let row = readRows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0]
    assert.equal(row.status, 'proposed')
    await waitFor(() => readRows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0].status === 'cancelled')
    row = readRows(h.dbPath, 'SELECT status FROM tasks WHERE id = 1')[0]
    assert.equal(row.status, 'cancelled')
    const cancelled = readRows(
      h.dbPath,
      "SELECT note FROM task_events WHERE task_id = 1 AND to_status = 'cancelled' ORDER BY id DESC LIMIT 1",
    )[0]
    assert.match(cancelled.note, /超过 0\.001 分钟未确认，自动过期/)
    assert.equal(h.sent.length, 0)
  } finally {
    await h.close()
  }
})

test('task_finish 默认只入摘要队列；多个成功结果合并成一条，不即时外发', async () => {
  const h = createPluginHarness(digestFast)
  try {
    const a = createAndClaim(h, '修复登录', '登录恢复正常，已跑回归。', 'C:\\reports\\login.md')
    const b = createAndClaim(h, '补单元测试', '新增 3 条测试，全绿。')
    const c = createAndClaim(h, '清理旧文档', '已归档旧方案。')
    const r1 = await finish(h, a)
    assert.match(r1, /加入微信摘要队列/)
    await finish(h, b)
    await finish(h, c)
    assert.equal(h.sent.length, 0, 'task_finish 返回时不应立即发送成功消息')

    await waitFor(() => h.sent.length === 1)
    const text = h.sent[0].content
    assert.match(text, /^📋 任务摘要 · /)
    assert.equal((text.match(/^1\. T-0001/gm) ?? []).length, 1)
    assert.match(text, /2\. T-0002 · 补单元测试/)
    assert.match(text, /3\. T-0003 · 清理旧文档/)
    assert.match(text, /产物：C:\\reports\\login\.md/)
    assert.match(text, /完整结果：\/task show <编号>/)
    assert.equal(h.sent[0].botId, 'test-bot')
    assert.equal(h.sent[0].targetId, 'test-target')

    const rows = readRows(h.dbPath, 'SELECT task_id, status, delivered_at, outbox_id FROM digest_queue ORDER BY task_id')
    assert.equal(rows.length, 3)
    assert.ok(rows.every((row) => row.status === 'sent' && row.delivered_at && row.outbox_id === null))
    // 成功摘要发出后再等两个扫描周期，不应重复推送。
    await sleep(150)
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('摘要中的长结果被截到配置上限，产物路径保留、全文仍在 tasks', async () => {
  const h = createPluginHarness({ ...digestFast, digestSummaryChars: 24, digestMaxItems: 1 })
  try {
    const long = createAndClaim(h, '长报告', '甲'.repeat(500), 'C:\\artifacts\\report.html')
    const second = createAndClaim(h, '第二份报告', '短结果')
    await finish(h, long)
    await finish(h, second)
    await waitFor(() => h.sent.length >= 1)
    const first = h.sent[0].content
    assert.match(first, /^📋 任务摘要/)
    assert.match(first, /T-0001/)
    assert.doesNotMatch(first, /T-0002/)
    assert.match(first, /还有 1 项已完成，稍后继续汇总/)
    assert.match(first, /产物：C:\\artifacts\\report\.html/)
    const line = first.split('\n').find((entry) => entry.startsWith('   甲'))
    assert.equal(Array.from(line.trim()).length, 24)
    const full = readRows(h.dbPath, 'SELECT result_summary FROM tasks WHERE id = 1')[0].result_summary
    assert.equal(full.length, 500)

    // 剩余的一项在下一轮扫描发送第二条摘要。
    await waitFor(() => h.sent.length === 2)
    assert.match(h.sent[1].content, /T-0002/)
    await sleep(120)
    assert.equal(h.sent.length, 2)
  } finally {
    await h.close()
  }
})

test('digestNotifications=false 保留旧行为：完成即发完整结果', async () => {
  const h = createPluginHarness({ digestNotifications: false })
  try {
    const item = createAndClaim(h, '旧模式任务', '旧行为结果')
    const result = await finish(h, item)
    assert.match(result, /已完成，结果已回推微信/)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].content, /^✅ \[T-0001\] 完成/)
    assert.match(h.sent[0].content, /旧行为结果/)
    assert.equal(readRows(h.dbPath, 'SELECT COUNT(*) AS c FROM digest_queue')[0].c, 0)
  } finally {
    await h.close()
  }
})

test('摘要发送失败会交给 outbox 持久化，摘要项标记 queued 且不会从摘要队列重复发送', async () => {
  const h = createPluginHarness(
    { ...digestFast, notifyRetry: true },
    { sendResult: () => ({ sent: false }) },
  )
  try {
    const item = createAndClaim(h, '会暂时发送失败的任务', '已成功，但微信通道暂时拒绝')
    await finish(h, item)
    await waitFor(() => readRows(h.dbPath, 'SELECT status FROM digest_queue WHERE task_id = 1')[0]?.status === 'queued')
    const digest = readRows(h.dbPath, 'SELECT status, outbox_id FROM digest_queue WHERE task_id = 1')[0]
    assert.ok(Number.isInteger(digest.outbox_id))
    const outbox = readRows(h.dbPath, 'SELECT status, text, task_id FROM outbox WHERE id = ?', digest.outbox_id)[0]
    assert.equal(outbox.status, 'pending')
    assert.equal(outbox.task_id, null)
    assert.match(outbox.text, /^📋 任务摘要/)
    assert.match(outbox.text, /T-0001/)
    assert.equal(h.sent.length, 1, '摘要只尝试一次；失败后的重试交给 outbox')
    await sleep(150)
    assert.equal(h.sent.length, 1, 'queued 摘要不应被摘要定时器再次整条重发')
  } finally {
    await h.close()
  }
})

test('失败仍即时推、wechat_test_notify 仍直发，不受摘要延迟影响', async () => {
  const h = createPluginHarness({ ...digestFast, digestIntervalMinutes: 120 })
  try {
    const item = createAndClaim(h, '会失败的任务', '')
    const failed = await h.tools.get('task_fail').execute({ id: item.id, claimToken: item.claimToken, error: '缺少凭证，未执行。' })
    assert.match(failed, /已标记失败/)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].content, /^❌ \[T-0001\] 失败/)
    const direct = await h.tools.get('wechat_test_notify').execute({ textContent: '链路测试' })
    assert.match(direct, /测试消息已发送/)
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].content, '链路测试')
    assert.equal(readRows(h.dbPath, 'SELECT COUNT(*) AS c FROM digest_queue')[0].c, 0)
  } finally {
    await h.close()
  }
})
