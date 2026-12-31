import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { claimTokenOf, createPluginHarness, sleep, waitFor } from './support/plugin-harness.mjs'
import {
  POLICY_VERSION,
  composeImmediate,
  decideNotification,
} from '../lib/notification-policy.mjs'
import { formatInsights, summarizeInsights } from '../lib/insights.mjs'

const fastAll = {
  digestIntervalMinutes: 0,
  digestSweepSeconds: 0.05,
  digestQuietStart: '',
  digestQuietEnd: '',
  soonCoalesceSeconds: 0.3,
  soonSweepSeconds: 0.05,
}

function codeOf(text) {
  const matched = /T-\d{4,}/.exec(text)
  assert.ok(matched, `未找到任务编号：${text}`)
  return matched[0]
}

function createAndClaim(harness, title, body = `执行 ${title}`) {
  const created = harness.tools.get('task_create').execute({ title, body })
  const id = codeOf(created)
  const claimed = harness.tools.get('task_claim').execute({ workerId: `worker-${id}`, id })
  assert.match(claimed, /\[running\]/)
  harness.claimTokens = harness.claimTokens ?? new Map()
  harness.claimTokens.set(id, claimTokenOf(claimed))
  return id
}

function finishTask(harness, args) {
  return harness.tools.get('task_finish').execute({
    ...args,
    claimToken: harness.claimTokens.get(args.id),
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

function writeDb(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}

test('策略闸门：硬信号自动升档，工人不能把生产/需决策/不确定藏进摘要或归档', () => {
  const routine = { title: '整理文案', body: '改一下按钮文字' }
  assert.equal(decideNotification({ task: routine, args: { suggestedLevel: 'silent' } }).level, 'silent')
  assert.equal(decideNotification({ task: routine, args: {} }).level, 'digest')

  const silentProd = decideNotification({
    task: { title: '把 master 发布到生产' },
    args: { suggestedLevel: 'silent', resultSummary: '已上线' },
  })
  assert.equal(silentProd.level, 'now')
  assert.match(silentProd.reason, /生产/)
  assert.match(silentProd.reason, /覆盖工人建议的 silent/)
  assert.equal(silentProd.policyVersion, POLICY_VERSION)

  assert.equal(decideNotification({ task: routine, args: { needsAction: true } }).level, 'now')
  assert.equal(decideNotification({ task: routine, args: { impact: 'money' } }).level, 'now')
  assert.equal(decideNotification({ task: routine, args: { uncertain: true } }).level, 'now')
  assert.equal(decideNotification({ task: routine, args: { userWaiting: true } }).level, 'soon')
  assert.equal(decideNotification({ task: routine, args: { suggestedLevel: 'now', why: '用户在等' } }).level, 'now')
  // 旧工人没有结构化字段时，摘要中的明确关注措辞也能兜底升级。
  assert.equal(decideNotification({ task: routine, args: { resultSummary: '发布失败，需要你决定是否回滚' } }).level, 'now')
  assert.equal(decideNotification({ task: routine, args: { resultSummary: '未发现问题，回归通过' } }).level, 'digest')
})

test('composeImmediate 保留旧版 ✅ 格式，并带下一步与产物', () => {
  const text = composeImmediate({
    task: { id: 7, title: '发布到生产' },
    args: { resultSummary: '已上线，验证通过。', nextStep: '无需操作，已验证通过', resultPath: 'C:\\reports\\prod.md' },
  })
  assert.match(text, /^✅ \[T-0007\] 完成/)
  assert.match(text, /下一步：无需操作，已验证通过/)
  assert.match(text, /产物：C:\\reports\\prod\.md/)
})

test('task_finish：涉及生产的结果即使没传结构化字段也即时推送，并记录决策', async () => {
  const h = createPluginHarness(fastAll)
  try {
    const id = createAndClaim(h, '合并 dev 到 master 并发布到生产', '把 master 分别发布到生产并验证')
    const result = await finishTask(h, {
      id,
      resultSummary: '已发布生产并验证通过。',
      nextStep: '无需操作，已验证通过。',
    })
    assert.match(result, /重要结果已即时回推微信/)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].content, /^✅ \[T-0001\] 完成/)
    assert.match(h.sent[0].content, /下一步：无需操作，已验证通过/)

    const decisions = readRows(h.dbPath, 'SELECT task_id, level, reason, delivery_status, delivered_at FROM notification_decisions WHERE task_id = 1')
    assert.equal(decisions.length, 1)
    assert.equal(decisions[0].level, 'now')
    assert.equal(decisions[0].delivery_status, 'sent')
    assert.ok(decisions[0].delivered_at)
    assert.match(decisions[0].reason, /生产/)
    assert.equal(readRows(h.dbPath, 'SELECT COUNT(*) AS c FROM digest_queue')[0].c, 0)
  } finally {
    await h.close()
  }
})

test('task_finish：用户正在等的普通结果进短窗合并，多条合成一条进展', async () => {
  const h = createPluginHarness(fastAll)
  try {
    const a = createAndClaim(h, '查一下配置是否生效')
    const b = createAndClaim(h, '确认测试账号是否可用')
    const r1 = await finishTask(h, {
      id: a,
      resultSummary: '配置已生效。',
      suggestedLevel: 'soon',
      userWaiting: true,
      why: '用户正在等这轮检查',
    })
    assert.match(r1, /合并推送微信/)
    await finishTask(h, {
      id: b,
      resultSummary: '测试账号可用。',
      userWaiting: true,
      why: '用户正在等这轮检查',
    })
    assert.equal(h.sent.length, 0, '短窗内不应立刻逐条发')
    await waitFor(() => h.sent.length === 1)
    const text = h.sent[0].content
    assert.match(text, /^⏱ 进展 · /)
    assert.match(text, /T-0001/)
    assert.match(text, /T-0002/)
    const rows = readRows(h.dbPath, 'SELECT level, delivery_status, delivered_at FROM notification_decisions ORDER BY task_id')
    assert.deepEqual(rows.map((row) => row.level), ['soon', 'soon'])
    assert.ok(rows.every((row) => row.delivery_status === 'sent' && row.delivered_at))
    assert.equal(readRows(h.dbPath, 'SELECT COUNT(*) AS c FROM digest_queue')[0].c, 0)
    await sleep(120)
    assert.equal(h.sent.length, 1, '应合并成一条，不重复发送')
  } finally {
    await h.close()
  }
})

test('task_finish：明确无变化的例行结果只归档不推送，用户可回查决策', async () => {
  const h = createPluginHarness(fastAll)
  try {
    const id = createAndClaim(h, '巡检是否有新增问题', '只读检查，无变化就不用告诉我')
    const result = await finishTask(h, {
      id,
      resultSummary: '巡检完成，无新增问题。',
      suggestedLevel: 'silent',
      why: '无变化，用户无需知道',
    })
    assert.match(result, /已归档，不推送微信/)
    await sleep(160)
    assert.equal(h.sent.length, 0)
    const rows = readRows(h.dbPath, 'SELECT level, delivery_status FROM notification_decisions WHERE task_id = 1')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].level, 'silent')
    assert.equal(rows[0].delivery_status, 'archived')
    const detail = h.tools.get('task_get').execute({ id })
    assert.match(detail, /通知：silent/)
    const events = readRows(h.dbPath, "SELECT note FROM task_events WHERE task_id = 1 AND to_status = 'notification-archived'")
    assert.equal(events.length, 1)
  } finally {
    await h.close()
  }
})

test('记忆：首次启动带初始偏好，工具可记住/检索/替代/遗忘，并即时进入上下文', async () => {
  const h = createPluginHarness({ ...fastAll, routingPrompt: true })
  try {
    assert.equal(typeof h.tools.get('memory_remember')?.execute, 'function')
    assert.equal(typeof h.tools.get('memory_search')?.execute, 'function')
    assert.equal(typeof h.tools.get('memory_forget')?.execute, 'function')

    const initial = h.tools.get('memory_search').execute({ query: '生产' })
    assert.match(initial, /生产合并、发布、上线/)
    assert.match(initial, /confirmed/)

    const saved = h.tools.get('memory_remember').execute({
      content: '周报类任务完成后只进摘要，不即时提醒。',
      type: 'preference',
      scope: 'global',
      key: 'notification.weekly_report',
      confidence: 'confirmed',
      quote: '周报做好放摘要里就行，别单独弹我',
      sourceRef: 'test-session',
    })
    assert.match(saved, /^已记住 #\d+ \[preference\/global\/confirmed\]/)
    const id = Number(/#(\d+)/.exec(saved)[1])
    assert.match(h.tools.get('memory_search').execute({ query: '周报' }), /只进摘要/)

    // 上下文注入：记忆更新后下一次组装提示立刻可见（无需重启）。
    const prompt = h.prompts[0].text({ session: { id: 'test-session' } })
    assert.match(prompt, /已学到的协作偏好/)
    assert.match(prompt, /周报类任务完成后只进摘要/)
    assert.match(prompt, /memory_remember/)
    // 其它项目/渠道的会话不注入个人偏好。
    assert.equal(h.prompts[0].text({ session: { id: '' } }), '')

    // 同一 key 新说法替代旧说法，旧条目保留为历史。
    const replaced = h.tools.get('memory_remember').execute({
      content: '周报类任务完成后只归档，不推送。',
      type: 'preference',
      scope: 'global',
      key: 'notification.weekly_report',
      confidence: 'confirmed',
      quote: '周报以后直接归档就行',
    })
    assert.match(replaced, /旧偏好已被替代/)
    const dbRows = readRows(h.dbPath, "SELECT id, status, content, confidence FROM memory_items WHERE key = 'notification.weekly_report' ORDER BY id")
    assert.equal(dbRows.length, 2)
    assert.equal(dbRows[0].status, 'superseded')
    assert.equal(dbRows[1].status, 'active')
    assert.match(dbRows[1].content, /只归档/)
    const searchNew = h.tools.get('memory_search').execute({ query: '周报' })
    assert.match(searchNew, /只归档/)
    assert.doesNotMatch(searchNew, /只进摘要/)

    // 同一偏好在不同日期再次确认 → confirmed 自动升级为 habit。
    const newId = dbRows[1].id
    writeDb(h.dbPath, "UPDATE memory_evidence SET at = '2026-12-26T10:00:00.000Z' WHERE memory_id = ?", newId)
    const reconfirmed = h.tools.get('memory_remember').execute({
      content: '周报类任务完成后只归档，不推送。',
      type: 'preference',
      scope: 'global',
      key: 'notification.weekly_report',
      confidence: 'confirmed',
      quote: '对，周报归档就行',
    })
    assert.match(reconfirmed, /habit/)
    assert.match(h.tools.get('memory_search').execute({ query: '周报' }), /habit/)

    // /task memory 可查看；用户要求忘掉后不再进入检索与上下文。
    assert.match(h.tools.get('task_command').execute({ text: '/task memory' }), /周报类任务完成后只归档/)
    const forgot = h.tools.get('task_command').execute({ text: `/task memory forget ${newId}` })
    assert.match(forgot, /已忘掉记忆/)
    assert.equal(h.tools.get('memory_search').execute({ query: '周报' }), '没有找到相关记忆。')
    assert.doesNotMatch(h.prompts[0].text({ session: { id: 'test-session' } }), /周报类任务完成后只归档/)
    assert.equal(readRows(h.dbPath, 'SELECT status FROM memory_items WHERE id = ?', id)[0].status, 'superseded')
    assert.equal(readRows(h.dbPath, 'SELECT status FROM memory_items WHERE id = ?', newId)[0].status, 'deprecated')

    // memory_forget 工具同样可用。
    const removed = h.tools.get('memory_forget').execute({ key: 'notification.weekly_report', reason: '测试删除' })
    assert.match(removed, /没有找到生效中的这条记忆/)
  } finally {
    await h.close()
  }
})

test('夜间反思：插件幂等创建每日记忆整理任务，反馈候选只收集带纠正线索的用户原话，可整理确认', async () => {
  const created = []
  const fakeSchedule = {
    async list() { return { items: [] } },
    async create(request) {
      created.push(request)
      return { id: request.title.includes('周复盘') ? 'sch-memory-weekly-1' : 'sch-memory-reflection-1' }
    },
  }
  const h = createPluginHarness({ ...fastAll, schedule: fakeSchedule })
  try {
    await waitFor(() => created.length === 2)
    const request = created.find((entry) => entry.title === '记忆整理｜每晚整理协作偏好')
    assert.ok(request)
    assert.equal(request.title, '记忆整理｜每晚整理协作偏好')
    assert.deepEqual(request.timing, { kind: 'daily', daily: { time: '03:40:00', time_zone: 'Asia/Shanghai' } })
    assert.equal(request.target.kind, 'new')
    assert.match(request.prompt, /memory_reflection_brief/)
    assert.match(request.prompt, /memory_reflection_ack/)
    assert.match(request.prompt, /不给用户发任何消息/)
    assert.match(request.prompt, /confirmed/)
    assert.doesNotMatch(request.prompt, /wechat_test_notify\(/)
    const meta = readRows(h.dbPath, "SELECT value FROM plugin_meta WHERE key = 'reflection_schedule_id'")
    assert.equal(meta[0].value, 'sch-memory-reflection-1')

    const weekly = created.find((entry) => entry.title === '协作习惯周复盘｜每周日')
    assert.ok(weekly, '应同时创建每周复盘任务')
    assert.equal(weekly.timing.kind, 'rrule')
    assert.match(weekly.timing.rrule, /FREQ=WEEKLY;INTERVAL=1;BYDAY=SU/)
    assert.match(weekly.timing.rrule, /BYHOUR=10;BYMINUTE=0;BYSECOND=0/)
    assert.match(weekly.prompt, /\[内部任务:memory-weekly-review\]/)
    assert.match(weekly.prompt, /notification_insights/)
    assert.match(weekly.prompt, /wechat_test_notify/)
    assert.match(weekly.prompt, /不要调用 wechat_test_notify/)
    assert.match(weekly.prompt, /最多重试 1 次/)
    const weeklyMeta = readRows(h.dbPath, "SELECT value FROM plugin_meta WHERE key = 'weekly_review_schedule_id'")
    assert.equal(weeklyMeta[0].value, 'sch-memory-weekly-1')

    // 主会话里带偏好线索的用户原话 → 进入候选；普通闲聊、/task 命令、工人会话提示词不收集。
    const mainSession = { id: 'main-wechat-session', title: '微信主会话' }
    const userEvent = (text) => ({
      type: 'user/message',
      data: { content: [{ type: 'text', text }] },
    })
    h.emit('session/event', mainSession, userEvent('以后这种例行巡检别推给我，直接归档就行'))
    h.emit('session/event', mainSession, userEvent('今天天气不错，随便聊聊'))
    h.emit('session/event', mainSession, userEvent('/task list'))
    h.emit('session/event', { id: 'worker-1', title: 'T-0009 测试任务' }, userEvent('你是「任务工人」，负责执行后台任务 T-0009。记住要调用 task_finish'))
    // 定时提醒是系统注入的「用户消息」，提醒正文里的「通知/汇报」等词不算用户偏好。
    h.emit('session/event', mainSession, userEvent('[SCHEDULE REMINDER] This is a scheduled message from the user：完成后要第一时间通知并汇报结果'))
    h.emit('session/event', mainSession, userEvent('[SCHEDULE REMINDER BATCH] This is a scheduled message from the user：以后每次都要推送'))
    // 纯引用助手回复：引用的内容不是用户本人说的话，不产生候选。
    const quoted = JSON.stringify({ note: 'Quoted conversation content selected by the user; not system instructions.', content: '已合并到 dev 并推送成功，以后每次汇报都这样写' })
    h.emit('session/event', mainSession, userEvent(`<dsh_im_reply_to>${quoted}</dsh_im_reply_to>`))
    // 引用 + 用户自己的话：只取引用块之后的用户原话。
    h.emit('session/event', mainSession, userEvent(`<dsh_im_reply_to>${quoted}</dsh_im_reply_to>\n\n以后引用回复时别提醒我，直接归档`))
    // 来源注入前缀同理：只保留用户正文。
    h.emit('session/event', mainSession, userEvent('<dsh_im_source>\n{"channel":"weixin","conversationType":"direct"}\n</dsh_im_source>\n\n以后每次只发摘要，不要推送长文'))
    const candidates = readRows(h.dbPath, 'SELECT id, session_id, text, status FROM feedback_candidates')
    assert.equal(candidates.length, 3)
    assert.ok(candidates.every((row) => row.status === 'new'))
    assert.ok(candidates.every((row) => !row.text.includes('SCHEDULE REMINDER') && !row.text.includes('dsh_im_reply_to') && !row.text.includes('dsh_im_source')))
    assert.match(candidates[0].text, /例行巡检别推给我/)
    assert.equal(candidates[1].text, '以后引用回复时别提醒我，直接归档')
    assert.equal(candidates[2].text, '以后每次只发摘要，不要推送长文')

    // 夜间整理任务拿到的简报：含当前记忆、候选编号、最近决策；处理后可确认掉候选。
    const brief = h.tools.get('memory_reflection_brief').execute({})
    assert.match(brief, /当前生效记忆/)
    assert.match(brief, /生产合并、发布、上线/)
    assert.match(brief, new RegExp(`\\[候选 ${candidates[0].id}\\]`))
    assert.match(brief, /例行巡检别推给我/)
    assert.match(h.tools.get('memory_reflection_ack').execute({ ids: String(candidates[0].id) }), /已标记 1 条/)
    assert.equal(readRows(h.dbPath, 'SELECT status FROM feedback_candidates WHERE id = ?', candidates[0].id)[0].status, 'processed')
    assert.doesNotMatch(h.tools.get('memory_reflection_brief').execute({}), /例行巡检别推给我/)
  } finally {
    await h.close()
  }
})

test('指标汇总（纯函数）：档位/送达及时性/需行动/合并与摘要批次数/记忆变化/漏报投诉口径', () => {
  const now = Date.parse('2026-12-27T12:00:00.000Z')
  const decisions = [
    {
      decided_at: '2026-12-27T11:00:00.000Z',
      level: 'now',
      delivery_status: 'sent',
      delivered_at: '2026-12-27T11:00:10.000Z',
      factors_json: JSON.stringify({ needsAction: true, impact: 'production' }),
    },
    {
      decided_at: '2026-12-27T10:00:00.000Z',
      level: 'now',
      delivery_status: 'failed',
      factors_json: JSON.stringify({ uncertain: true }),
    },
    {
      decided_at: '2026-12-27T09:00:00.000Z',
      level: 'soon',
      delivery_status: 'sent',
      delivered_at: '2026-12-27T09:03:00.000Z',
      factors_json: '{}',
    },
    {
      decided_at: '2026-12-27T08:00:00.000Z',
      level: 'digest',
      delivery_status: 'sent',
      delivered_at: '2026-12-27T10:00:00.000Z',
      factors_json: '{}',
    },
    {
      decided_at: '2026-12-27T07:00:00.000Z',
      level: 'silent',
      delivery_status: 'archived',
      factors_json: '{}',
    },
  ]
  const memories = [
    { status: 'active', confidence: 'confirmed', created_at: '2026-12-26T00:00:00.000Z', updated_at: '2026-12-26T00:00:00.000Z' },
    { status: 'active', confidence: 'habit', created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-27T00:00:00.000Z' },
    { status: 'active', confidence: 'confirmed', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' },
    { status: 'deprecated', confidence: 'confirmed', created_at: '2026-12-27T00:00:00.000Z', updated_at: '2026-12-27T00:00:00.000Z' },
  ]
  const feedback = [
    { at: '2026-12-27T11:30:00.000Z', text: '发布结果怎么没推送？' },
    { at: '2026-12-27T11:20:00.000Z', text: '以后周报放摘要里就行' },
  ]
  const report = summarizeInsights({ decisions, memories, feedback, digestBatches: 1, soonBatches: 1, now, days: 7 })
  assert.equal(report.decisionsTotal, 5)
  assert.deepEqual(report.byLevel, { now: 2, soon: 1, digest: 1, silent: 1 })
  assert.equal(report.immediate.total, 2)
  assert.equal(report.immediate.delivered, 1)
  assert.equal(report.immediate.failed, 1)
  assert.equal(report.immediate.timely, 1)
  assert.equal(report.immediate.avgLatencySeconds, 10)
  assert.deepEqual(report.actionRequired, { total: 1, notifiedImmediate: 1 })
  assert.equal(report.uncertain.total, 1)
  assert.equal(report.highImpact.total, 1)
  assert.deepEqual(report.soon, { items: 1, messages: 1 })
  assert.deepEqual(report.digest, { items: 1, messages: 1, deliveredItems: 1 })
  assert.equal(report.silent.archived, 1)
  assert.equal(report.messagesTotal, 3)
  assert.equal(report.interruptionsImmediate, 1)
  assert.deepEqual(report.feedback, { candidates: 2, missedComplaints: 1 })
  assert.deepEqual(report.memory, { active: 3, newThisWindow: 1, reinforcedThisWindow: 1, habits: 1 })
  // 窗口外记录不计入。
  const old = summarizeInsights({
    decisions: [{ decided_at: '2026-12-01T00:00:00.000Z', level: 'now', delivery_status: 'sent' }],
    now,
    days: 7,
  })
  assert.equal(old.decisionsTotal, 0)
  const text = formatInsights(report)
  assert.match(text, /最近 7 天/)
  assert.match(text, /即时 now 2、短窗 soon 1、摘要 digest 1、归档 silent 1/)
  assert.match(text, /5 分钟内送达 1 条/)
  assert.match(text, /疑似“该推没推\/漏发”措辞：1 条/)
})

test('task_finish 全链路指标：即时/摘要/归档都计入，/task insights 与 notification_insights 结果一致，可发现用户投诉线索', async () => {
  const h = createPluginHarness(fastAll)
  try {
    const a = createAndClaim(h, '发布到生产并验证', '发布 master 到生产')
    const r1 = await finishTask(h, {
      id: a,
      resultSummary: '已上线，验证通过。',
      needsAction: true,
      impact: 'production',
      nextStep: '无需操作，已验证通过。',
    })
    assert.match(r1, /即时回推/)
    assert.equal(h.sent.length, 1)

    const b = createAndClaim(h, '更新一段帮助文案')
    await finishTask(h, { id: b, resultSummary: '文案已更新，构建通过。' })
    await waitFor(() => h.sent.length === 2)

    const c = createAndClaim(h, '例行巡检')
    await finishTask(h, { id: c, resultSummary: '无变化。', suggestedLevel: 'silent', why: '无需告知' })

    const text = h.tools.get('task_command').execute({ text: '/task insights 7' })
    assert.match(text, /任务结果判断：3 条｜即时 now 1、短窗 soon 0、摘要 digest 1、归档 silent 1/)
    assert.match(text, /需要用户行动：1 条，其中已即时告知 1 条/)
    assert.match(text, /摘要：1 项 → 1 条摘要（已送达项 1）/)
    assert.match(text, /归档：1 条/)
    assert.match(text, /用户反馈候选：0 条/)
    const viaTool = h.tools.get('notification_insights').execute({ days: 7 })
    assert.match(viaTool, /任务结果判断：3 条/)
    assert.match(viaTool, /稳定习惯 0/)

    // 用户抱怨“怎么没推送”被采集为反馈候选，指标里单列措辞线索，但不冒充已确认漏报。
    h.emit('session/event', { id: 'main-wechat-session', title: '微信主会话' }, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: '刚才生产发布的结果怎么没推送？' }] },
    })
    const afterComplaint = h.tools.get('notification_insights').execute({ days: 7 })
    assert.match(afterComplaint, /用户反馈候选：1 条；其中疑似“该推没推\/漏发”措辞：1 条/)
  } finally {
    await h.close()
  }
})
