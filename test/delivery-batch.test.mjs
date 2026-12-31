import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  batchKeyOf,
  canJoinWindow,
  isWindowDue,
  planSoonEntry,
  windowClosesAtMs,
} from '../lib/delivery/batch.mjs'
import { claimTokenOf, createFakeClock, createPluginHarness } from './support/plugin-harness.mjs'

const T0 = Date.parse('2026-12-30T05:00:00.000Z')

const baseConfig = {
  memory: false,
  routingPrompt: false,
  dispatch: false,
  stuckWatchdog: false,
  notifyRetry: false,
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

function makeTasks(h, titles) {
  h.claimTokens = h.claimTokens ?? new Map()
  return titles.map((title) => {
    const created = h.tools.get('task_create').execute({ title, body: `执行 ${title}` })
    const id = /T-\d{4,}/.exec(created)[0]
    const claimed = h.tools.get('task_claim').execute({ id, workerId: `w-${id}` })
    assert.match(claimed, /\[running\]/)
    h.claimTokens.set(id, claimTokenOf(claimed))
    return id
  })
}

async function finishSoon(h, id, resultSummary = '已确认。') {
  const out = await h.tools.get('task_finish').execute({
    id,
    claimToken: h.claimTokens.get(id),
    resultSummary,
    suggestedLevel: 'soon',
    userWaiting: true,
    why: '用户正在等这轮检查',
  })
  assert.match(out, /合并推送微信/)
  return out
}

test('S1 01.1 纯函数：左闭右开、首项固定截止时间、容量与分桶键', () => {
  assert.equal(windowClosesAtMs(0, 120), 120_000)
  assert.equal(canJoinWindow({ nowMs: 119_999, closesAtMs: 120_000, itemCount: 1, maxItems: 5 }), true)
  assert.equal(canJoinWindow({ nowMs: 120_000, closesAtMs: 120_000, itemCount: 1, maxItems: 5 }), false)
  assert.equal(canJoinWindow({ nowMs: 1, closesAtMs: 120_000, itemCount: 5, maxItems: 5 }), false)
  assert.equal(isWindowDue({ nowMs: 120_000, closesAtMs: 120_000 }), true)

  const opened = planSoonEntry({ nowMs: 0, windowSeconds: 120, maxItems: 5, openBatch: null })
  assert.equal(opened.action, 'open')
  assert.equal(opened.closesAtMs, 120_000)
  assert.equal(opened.itemCount, 1)
  assert.equal(opened.closeNow, false)

  const joined = planSoonEntry({
    nowMs: 119_000, windowSeconds: 120, maxItems: 5,
    openBatch: { id: 7, itemCount: 1, closesAtMs: 120_000 },
  })
  assert.equal(joined.action, 'join')
  assert.equal(joined.batchId, 7)
  assert.equal(joined.closesAtMs, 120_000, '后来项不能推迟首项定下的截止时间')
  assert.equal(joined.itemCount, 2)

  const atBoundary = planSoonEntry({
    nowMs: 120_000, windowSeconds: 120, maxItems: 5,
    openBatch: { id: 7, itemCount: 2, closesAtMs: 120_000 },
  })
  assert.equal(atBoundary.action, 'open', '120 秒整属于下一个窗口（左闭右开）')
  assert.equal(atBoundary.closesAtMs, 240_000)

  const zero = planSoonEntry({ nowMs: 0, windowSeconds: 0, maxItems: 5, openBatch: null })
  assert.equal(zero.closeNow, true)
  assert.equal(zero.closesAtMs, 0)

  const cap = planSoonEntry({
    nowMs: 1, windowSeconds: 120, maxItems: 5,
    openBatch: { id: 8, itemCount: 4, closesAtMs: 120_000 },
  })
  assert.equal(cap.action, 'join')
  assert.equal(cap.closeNow, true)
  assert.equal(cap.itemCount, 5)

  const base = { owner: 'local', channel: 'weixin', account: 'bot', thread: 'th', level: 'soon', privacy: 'normal' }
  const key = batchKeyOf({ ...base, target: 'target-a' })
  assert.equal(key, batchKeyOf({ ...base, target: 'target-a' }))
  assert.notEqual(key, batchKeyOf({ ...base, target: 'target-b' }), '不同收件人不能合批')
  assert.notEqual(key, batchKeyOf({ ...base, target: 'target-a', thread: 'other' }))
})

test('S1 01.1 固定窗口回放：0/119 同窗，120 开新窗，125 重启，240 只发第二窗', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness(baseConfig, { clock })
  try {
    const [a, b, c, d] = makeTasks(h, ['A 任务', 'B 任务', 'C 任务', 'D 任务'])

    await finishSoon(h, a, 'A 的结果')
    let batches = rows(h.dbPath, 'SELECT * FROM soon_batches ORDER BY id')
    assert.equal(batches.length, 1)
    const b1 = batches[0]
    assert.equal(b1.status, 'open')
    assert.equal(b1.item_count, 1)
    assert.equal(b1.closes_at, new Date(T0 + 120_000).toISOString())

    await clock.advance(119_000)
    assert.equal(h.sent.length, 0)
    await finishSoon(h, b, 'B 的结果')
    batches = rows(h.dbPath, 'SELECT * FROM soon_batches ORDER BY id')
    assert.equal(batches.length, 1, '119 秒的 B 必须并入 B1')
    assert.equal(batches[0].id, b1.id)
    assert.equal(batches[0].closes_at, b1.closes_at, 'B 不能推迟 B1 的截止时间')
    assert.equal(batches[0].item_count, 2)

    // 120 秒整：扫描关闭并发出 B1，只含 A、B。
    await clock.advance(1_000)
    assert.equal(clock.now, T0 + 120_000)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].content, /^⏱ 进展/)
    assert.match(h.sent[0].content, /T-0001/)
    assert.match(h.sent[0].content, /T-0002/)
    assert.doesNotMatch(h.sent[0].content, /T-0003/)
    batches = rows(h.dbPath, 'SELECT * FROM soon_batches ORDER BY id')
    assert.equal(batches[0].status, 'sent')
    const firstDeliveredAt = batches[0].delivered_at
    assert.ok(firstDeliveredAt)

    // 120 秒整的 C 必须开 B2 的窗口。
    await finishSoon(h, c, 'C 的结果')
    batches = rows(h.dbPath, 'SELECT * FROM soon_batches ORDER BY id')
    assert.equal(batches.length, 2)
    const b2 = batches[1]
    assert.equal(b2.status, 'open')
    assert.equal(b2.item_count, 1)
    assert.equal(b2.closes_at, new Date(T0 + 240_000).toISOString())

    await clock.advance(5_000)
    await finishSoon(h, d, 'D 的结果')
    batches = rows(h.dbPath, 'SELECT * FROM soon_batches ORDER BY id')
    assert.equal(batches.length, 2)
    assert.equal(batches[1].id, b2.id)
    assert.equal(batches[1].closes_at, b2.closes_at)
    assert.equal(batches[1].item_count, 2)
    assert.equal(h.sent.length, 1)

    // 125 秒重启：B2 的截止时间、C/D 成员都还在，B1 不会再发。
    await h.restart()
    batches = rows(h.dbPath, 'SELECT * FROM soon_batches ORDER BY id')
    assert.equal(batches.length, 2)
    assert.equal(batches[1].closes_at, b2.closes_at)
    assert.equal(batches[1].item_count, 2)
    assert.equal(h.sent.length, 1)

    await clock.advance(115_000)
    assert.equal(clock.now, T0 + 240_000)
    assert.equal(h.sent.length, 2, '240 秒只应补发 B2 一条')
    assert.match(h.sent[1].content, /T-0003/)
    assert.match(h.sent[1].content, /T-0004/)
    assert.doesNotMatch(h.sent[1].content, /T-0001/)
    assert.doesNotMatch(h.sent[1].content, /T-0002/)

    // 同一批逐项关联同一回执。
    const queue = rows(h.dbPath, 'SELECT task_id, status, delivered_at FROM soon_queue WHERE task_id IN (1,2) ORDER BY task_id')
    assert.ok(queue.every((row) => row.status === 'sent' && row.delivered_at === firstDeliveredAt))
    const decisions = rows(h.dbPath, 'SELECT task_id, delivery_status, delivered_at FROM notification_decisions WHERE task_id IN (1,2) ORDER BY task_id')
    assert.ok(decisions.every((row) => row.delivery_status === 'sent' && row.delivered_at === firstDeliveredAt))

    await clock.advance(5_000)
    assert.equal(h.sent.length, 2, '已关闭批次不能重发')
    assert.equal(clock.errors.length, 0)
  } finally {
    await h.close()
  }
})

test('S1 01.1 扫描延迟：晚到 10 秒也只能发 B1 的 A/B，C 属于新窗', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness({ ...baseConfig, soonSweepSeconds: 130 }, { clock })
  try {
    const [a, b, c] = makeTasks(h, ['A', 'B', 'C'])
    await finishSoon(h, a)
    await clock.advance(119_000)
    await finishSoon(h, b)
    await clock.advance(1_000) // 120 秒，但扫描要 130 秒才来
    assert.equal(h.sent.length, 0)
    await finishSoon(h, c) // 120 秒整 → 新窗口

    let batches = rows(h.dbPath, 'SELECT id, status, closes_at, item_count FROM soon_batches ORDER BY id')
    assert.equal(batches.length, 2)
    assert.equal(batches[0].closes_at, new Date(T0 + 120_000).toISOString())
    assert.equal(batches[0].item_count, 2)
    assert.equal(batches[1].closes_at, new Date(T0 + 240_000).toISOString())
    assert.equal(batches[1].item_count, 1)

    await clock.advance(10_000) // 130 秒，扫描迟到
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].content, /T-0001/)
    assert.match(h.sent[0].content, /T-0002/)
    assert.doesNotMatch(h.sent[0].content, /T-0003/, '迟到的扫描不能把 C 拼进已关闭的 B1')

    // 该配置扫描周期就是 130 秒：下一次扫描在 260 秒；B2 的截止仍是 240 秒。
    await clock.advance(130_000)
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1].content, /T-0003/)
    assert.doesNotMatch(h.sent[1].content, /T-0001/)
  } finally {
    await h.close()
  }
})

test('S1 01.1 原偶发场景：相隔 234ms、窗口 500ms 的两条结果确定合成一条', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness({
    ...baseConfig,
    soonCoalesceSeconds: 0.5,
    soonSweepSeconds: 0.05,
  }, { clock })
  try {
    const [a, b] = makeTasks(h, ['先完成', '234ms 后完成'])
    await finishSoon(h, a, '先到的结果')
    await clock.advance(234)
    await finishSoon(h, b, '后到的结果')
    await clock.advance(266)
    assert.equal(clock.now, T0 + 500)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].content, /T-0001/)
    assert.match(h.sent[0].content, /T-0002/)

    await clock.advance(500)
    assert.equal(h.sent.length, 1)
    assert.equal(clock.errors.length, 0)
  } finally {
    await h.close()
  }
})

test('S1 01.1 零窗口：窗口立即关闭，下一扫描发出且不重复', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness({ ...baseConfig, soonCoalesceSeconds: 0 }, { clock })
  try {
    const [a] = makeTasks(h, ['零窗口'])
    await finishSoon(h, a)
    let batches = rows(h.dbPath, 'SELECT status, opened_at, closes_at, closed_at, item_count FROM soon_batches')
    assert.equal(batches.length, 1)
    assert.equal(batches[0].status, 'closed')
    assert.equal(batches[0].closes_at, batches[0].opened_at)
    assert.ok(batches[0].closed_at)
    assert.equal(batches[0].item_count, 1)

    await clock.advance(4_999)
    assert.equal(h.sent.length, 0)
    await clock.advance(1)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].content, /T-0001/)
    batches = rows(h.dbPath, 'SELECT status FROM soon_batches')
    assert.equal(batches[0].status, 'sent')

    await clock.advance(10_000)
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('S1 01.1 满 5 条：第 5 条关窗发前 5 条，第 6 条进新窗口', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness(baseConfig, { clock })
  try {
    const ids = makeTasks(h, ['1', '2', '3', '4', '5', '6'])
    for (const id of ids) await finishSoon(h, id)

    let batches = rows(h.dbPath, 'SELECT id, status, item_count, closes_at FROM soon_batches ORDER BY id')
    assert.equal(batches.length, 2)
    assert.equal(batches[0].status, 'closed')
    assert.equal(batches[0].item_count, 5)
    assert.equal(batches[1].status, 'open')
    assert.equal(batches[1].item_count, 1)

    await clock.advance(5_000)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].content, /T-0001/)
    assert.match(h.sent[0].content, /T-0005/)
    assert.doesNotMatch(h.sent[0].content, /T-0006/)

    await clock.advance(115_000)
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1].content, /T-0006/)
    assert.doesNotMatch(h.sent[1].content, /T-0001/)

    batches = rows(h.dbPath, 'SELECT status, item_count FROM soon_batches ORDER BY id')
    assert.deepEqual(batches.map((row) => row.status), ['sent', 'sent'])
  } finally {
    await h.close()
  }
})

test('S1 01.1 旧库迁移：遗留 pending soon 行补进批次，重启后能发；sent 历史不重发', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness(baseConfig, { clock })
  try {
    const [a, b] = makeTasks(h, ['旧 pending', '新任务'])
    await finishSoon(h, a)
    // 把「新逻辑写出的 batch」退化成旧版遗留 pending（batch_id NULL、无 soon_batches 行）。
    const db = new DatabaseSync(h.dbPath)
    try {
      db.exec('DELETE FROM soon_batches')
      db.exec('UPDATE soon_queue SET batch_id = NULL')
    } finally {
      db.close()
    }

    await h.restart()
    let batches = rows(h.dbPath, 'SELECT id, status, item_count, closes_at FROM soon_batches')
    assert.equal(batches.length, 1)
    assert.equal(batches[0].item_count, 1)
    assert.equal(batches[0].closes_at, new Date(T0 + 120_000).toISOString())
    assert.equal(rows(h.dbPath, 'SELECT batch_id FROM soon_queue WHERE task_id = 1')[0].batch_id, batches[0].id)

    await clock.advance(120_000)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].content, /T-0001/)

    // 新的任务仍正常进新批次；已 sent 的旧行（batch_id 已设）不会重发。
    await finishSoon(h, b)
    await clock.advance(120_000)
    assert.equal(h.sent.length, 2)
    batches = rows(h.dbPath, 'SELECT status FROM soon_batches ORDER BY id')
    assert.deepEqual(batches.map((row) => row.status), ['sent', 'sent'])
  } finally {
    await h.close()
  }
})
