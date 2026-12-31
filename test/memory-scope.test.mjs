import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createFakeClock, createPluginHarness } from './support/plugin-harness.mjs'

const T0 = Date.parse('2026-12-30T06:00:00.000Z')

const baseConfig = {
  memory: true,
  routingPrompt: true,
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

function remember(h, args) {
  return h.tools.get('memory_remember').execute(args)
}

test('S1 01.3 同 key 跨 scope 并存；遗忘 A 不影响 B，只给 key 时拒绝歧义', async () => {
  const h = createPluginHarness(baseConfig)
  try {
    const a = remember(h, {
      content: 'A 项目的例行成功只归档，不推送。',
      type: 'preference', scope: 'project:A', key: 'test.scope.shared',
      confidence: 'confirmed', quote: 'A 以后例行成功别发', sourceRef: 'event:A-1',
    })
    const b = remember(h, {
      content: 'B 项目的例行成功只进摘要。',
      type: 'preference', scope: 'project:B', key: 'test.scope.shared',
      confidence: 'confirmed', quote: 'B 以后例行成功进摘要', sourceRef: 'event:B-1',
    })
    assert.match(a, /已记住/)
    assert.match(b, /已记住/)

    let active = rows(h.dbPath, "SELECT id, scope, content, confidence FROM memory_items WHERE key = 'test.scope.shared' AND status = 'active' ORDER BY scope")
    assert.deepEqual(active.map((row) => row.scope), ['project:A', 'project:B'])
    assert.match(active[0].content, /A 项目/)
    assert.match(active[1].content, /B 项目/)

    const searchA = h.tools.get('memory_search').execute({ query: '例行成功', scope: 'project:A' })
    const searchB = h.tools.get('memory_search').execute({ query: '例行成功', scope: 'project:B' })
    assert.match(searchA, /A 项目/)
    assert.doesNotMatch(searchA, /B 项目/)
    assert.match(searchB, /B 项目/)
    assert.doesNotMatch(searchB, /A 项目/)

    // 只给 key 有两个作用域命中 → 拒绝，不随便删除一条。
    const ambiguous = h.tools.get('memory_forget').execute({ key: 'test.scope.shared', reason: '测试歧义' })
    assert.match(ambiguous, /同一个 key 在 2 个作用域/)
    assert.equal(rows(h.dbPath, "SELECT COUNT(*) AS c FROM memory_items WHERE key = 'test.scope.shared' AND status = 'active'")[0].c, 2)

    // 带 scope 只忘 A。
    const forgotA = h.tools.get('memory_forget').execute({
      key: 'test.scope.shared', scope: 'project:A', type: 'preference', reason: '忘掉 A',
    })
    assert.match(forgotA, /已忘掉记忆/)
    active = rows(h.dbPath, "SELECT scope, status FROM memory_items WHERE key = 'test.scope.shared' ORDER BY id")
    assert.equal(active.filter((row) => row.status === 'active').length, 1)
    assert.equal(active.filter((row) => row.status === 'active')[0].scope, 'project:B')
    assert.equal(active.find((row) => row.scope === 'project:A').status, 'deprecated')
    assert.match(h.tools.get('memory_search').execute({ query: '例行成功', scope: 'project:B' }), /B 项目/)

    // 只读/全局种子没有因这次作用域修复被覆盖。
    assert.ok(rows(h.dbPath, "SELECT COUNT(*) AS c FROM memory_items WHERE owner_id = 'local' AND status = 'active'")[0].c >= 4)
  } finally {
    await h.close()
  }
})

test('S1 01.3 替换与证据同事务：证据插入失败回滚，旧 active 仍在', async () => {
  const h = createPluginHarness(baseConfig)
  try {
    remember(h, {
      content: '旧规则：例行成功归档。', type: 'preference', scope: 'project:tx', key: 'tx.key',
      confidence: 'confirmed', quote: '旧证据', sourceRef: 'tx-event-1',
    })
    const oldRows = rows(h.dbPath, "SELECT id, content, status FROM memory_items WHERE key = 'tx.key' AND status = 'active'")
    assert.equal(oldRows.length, 1)
    const oldId = oldRows[0].id
    const evidenceBefore = rows(h.dbPath, 'SELECT COUNT(*) AS c FROM memory_evidence WHERE memory_id = ?', oldId)[0].c

    const db = new DatabaseSync(h.dbPath)
    try {
      db.exec("CREATE TRIGGER block_memory_evidence BEFORE INSERT ON memory_evidence BEGIN SELECT RAISE(ABORT, 'evidence-boom'); END")
    } finally {
      db.close()
    }

    assert.throws(() => remember(h, {
      content: '新规则：例行成功只进摘要。', type: 'preference', scope: 'project:tx', key: 'tx.key',
      confidence: 'confirmed', quote: '新证据', sourceRef: 'tx-event-2',
    }), /evidence-boom/)

    const afterFail = rows(h.dbPath, "SELECT id, content, status FROM memory_items WHERE key = 'tx.key' ORDER BY id")
    assert.equal(afterFail.length, 1, '失败的替换不能留下半截新行')
    assert.equal(afterFail[0].id, oldId)
    assert.equal(afterFail[0].status, 'active')
    assert.match(afterFail[0].content, /旧规则/)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM memory_evidence WHERE memory_id = ?', oldId)[0].c, evidenceBefore)

    const db2 = new DatabaseSync(h.dbPath)
    try { db2.exec('DROP TRIGGER block_memory_evidence') } finally { db2.close() }
    const replaced = remember(h, {
      content: '新规则：例行成功只进摘要。', type: 'preference', scope: 'project:tx', key: 'tx.key',
      confidence: 'confirmed', quote: '新证据', sourceRef: 'tx-event-2',
    })
    assert.match(replaced, /旧偏好已被替代/)
    const afterOk = rows(h.dbPath, "SELECT id, status FROM memory_items WHERE key = 'tx.key' ORDER BY id")
    assert.deepEqual(afterOk.map((row) => row.status), ['superseded', 'active'])
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM memory_evidence WHERE memory_id = ?', oldId)[0].c, evidenceBefore)
  } finally {
    await h.close()
  }
})

test('S1 01.3 未分类/假身份会话不采集偏好候选；与提示注入同一会话判定', async () => {
  const h = createPluginHarness(baseConfig)
  try {
    h.setConversation('unknown-session', null)
    h.setConversation('web-session', { channel: 'web' })
    h.defineSession('unknown-session', { title: '' })
    h.defineSession('web-session', { title: '' })
    h.sessionEvent('unknown-session', '以后周报只要摘要，别即时提醒')
    h.sessionEvent('web-session', '以后周报只要摘要，别即时提醒')

    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM feedback_candidates')[0].c, 0, '未分类会话不能产生候选')
    assert.equal(h.prompts[0].text({ session: { id: 'unknown-session' } }), '')
    assert.equal(h.prompts[0].text({ session: { id: 'web-session' } }), '')

    h.setConversation('main-wechat-session', { channel: 'weixin' })
    h.defineSession('main-wechat-session', { title: '微信主会话' })
    h.sessionEvent('main-wechat-session', '以后周报只要摘要，别即时提醒')
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM feedback_candidates')[0].c, 1)
    assert.match(h.prompts[0].text({ session: { id: 'main-wechat-session' } }), /已学到的协作偏好/)

    // 已绑定 worker 会话（title 带任务号）即使 channel 同 weixin 也不采集。
    h.setConversation('worker-ish', { channel: 'weixin' })
    h.defineSession('worker-ish', { title: 'T-0001 某任务' })
    h.sessionEvent('worker-ish', '以后这种别推')
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM feedback_candidates')[0].c, 1)

    // 另一个 channel 即使有内容也不是个人偏好。
    h.setConversation('telegram-ish', { channel: 'telegram' })
    h.defineSession('telegram-ish', { title: '' })
    h.sessionEvent('telegram-ish', '以后每次只发摘要')
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) AS c FROM feedback_candidates')[0].c, 1)
  } finally {
    await h.close()
  }
})

test('S1 01.3 反思只建议：强制 hypothesis、不覆盖确认项；同事件重放不算第二次确认', async () => {
  const clock = createFakeClock({ start: T0 })
  const h = createPluginHarness(baseConfig, { clock })
  try {
    // 同一个来源事件重复投递/重放：证据只记一次，confirmed 不会升 habit。
    const args = {
      content: '以后例行巡检成功（非生产）只归档。', type: 'preference', scope: 'project:replay',
      key: 'replay.key', confidence: 'confirmed', quote: '以后这种例行巡检别推', sourceRef: 'event-1',
    }
    const first = remember(h, args)
    assert.match(first, /confirmed/)
    let ev = rows(h.dbPath, 'SELECT COUNT(*) AS c FROM memory_evidence e JOIN memory_items m ON m.id = e.memory_id WHERE m.key = ?', 'replay.key')[0].c
    assert.equal(ev, 1)
    let row = rows(h.dbPath, "SELECT confidence FROM memory_items WHERE key = 'replay.key' AND status = 'active'")[0]
    assert.equal(row.confidence, 'confirmed')

    await clock.advance(86_400_000)
    remember(h, args)
    ev = rows(h.dbPath, 'SELECT COUNT(*) AS c FROM memory_evidence e JOIN memory_items m ON m.id = e.memory_id WHERE m.key = ?', 'replay.key')[0].c
    assert.equal(ev, 1, '同一 sourceRef 的事件重放不能新增证据')
    row = rows(h.dbPath, "SELECT confidence FROM memory_items WHERE key = 'replay.key' AND status = 'active'")[0]
    assert.equal(row.confidence, 'confirmed', '同事件重放不能变成第二次确认')

    // 夜间反思哪怕模型填 confirmed，也只能是 hypothesis 建议。
    const reflectionNew = remember(h, {
      content: '以后周报只发我摘要。', type: 'preference', scope: 'project:replay',
      key: 'reflection.new', confidence: 'confirmed', quote: '以后周报只要摘要',
      sourceRef: 'reflection:2026-12-30',
    })
    assert.match(reflectionNew, /hypothesis/)
    row = rows(h.dbPath, "SELECT confidence FROM memory_items WHERE key = 'reflection.new' AND status = 'active'")[0]
    assert.equal(row.confidence, 'hypothesis')

    await clock.advance(86_400_000)
    remember(h, {
      content: '以后周报只发我摘要。', type: 'preference', scope: 'project:replay',
      key: 'reflection.new', confidence: 'confirmed', quote: '以后周报只要摘要',
      sourceRef: 'reflection:2026-12-31',
    })
    row = rows(h.dbPath, "SELECT confidence FROM memory_items WHERE key = 'reflection.new' AND status = 'active'")[0]
    assert.equal(row.confidence, 'hypothesis', '反思跨天重放也不能升成 confirmed/habit')

    // 反思不能覆盖/二次确认已有的 confirmed 项，也不增加证据。
    const reflectionConflict = remember(h, {
      content: '以后例行巡检成功改只发摘要。', type: 'preference', scope: 'project:replay',
      key: 'replay.key', confidence: 'confirmed', quote: '以后这种例行巡检只发摘要',
      sourceRef: 'reflection:2026-12-31',
    })
    assert.match(reflectionConflict, /仅为建议，未改动已确认记忆/)
    row = rows(h.dbPath, "SELECT content, confidence FROM memory_items WHERE key = 'replay.key' AND status = 'active'")[0]
    assert.match(row.content, /只归档/)
    assert.equal(row.confidence, 'confirmed')
    ev = rows(h.dbPath, 'SELECT COUNT(*) AS c FROM memory_evidence e JOIN memory_items m ON m.id = e.memory_id WHERE m.key = ?', 'replay.key')[0].c
    assert.equal(ev, 1, '反思冲突建议不能新增确认证据')
  } finally {
    await h.close()
  }
})
