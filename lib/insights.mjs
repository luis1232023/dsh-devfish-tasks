/**
 * 通知运行指标（纯函数，便于测试和回放）。
 * 数据来自 notification_decisions / digest_queue / soon_queue / memory_items / feedback_candidates。
 * 口径要诚实：无法自动观测的“该推没推”单独用用户反馈候选里带投诉措辞的条数表示，不冒充全量漏报。
 */
export function summarizeInsights({
  decisions = [],
  memories = [],
  feedback = [],
  digestBatches = 0,
  soonBatches = 0,
  now = Date.now(),
  days = 7,
  immediateTimelySeconds = 300,
} = {}) {
  const since = now - days * 86_400_000
  const inWindow = (iso) => {
    const time = Date.parse(iso ?? '')
    return Number.isFinite(time) && time >= since && time <= now + 60_000
  }
  const rows = decisions.filter((row) => inWindow(row.decided_at))
  const byLevel = { now: 0, soon: 0, digest: 0, silent: 0 }
  const byStatus = {}
  for (const row of rows) {
    if (row.level in byLevel) byLevel[row.level] += 1
    const status = row.delivery_status ?? 'unknown'
    byStatus[status] = (byStatus[status] ?? 0) + 1
  }

  const immediateRows = rows.filter((row) => row.level === 'now')
  const immediateSent = immediateRows.filter((row) => row.delivery_status === 'sent')
  const immediateLatencies = immediateSent
    .map((row) => (Date.parse(row.delivered_at ?? '') - Date.parse(row.decided_at ?? '')) / 1000)
    .filter((seconds) => Number.isFinite(seconds) && seconds >= 0)
  const timely = immediateLatencies.filter((seconds) => seconds <= immediateTimelySeconds).length

  let actionRequired = 0
  let actionImmediate = 0
  let uncertain = 0
  let customerOrProduction = 0
  for (const row of rows) {
    let factors = {}
    try {
      factors = typeof row.factors_json === 'string' ? JSON.parse(row.factors_json) : (row.factors_json ?? {})
    } catch {
      factors = {}
    }
    if (factors.needsAction === true) {
      actionRequired += 1
      // 只有平台已受理（sent）才算已即时告知；queued_outbox 只是入队重试，不能再冒充已告知。
      if (row.level === 'now' && row.delivery_status === 'sent') actionImmediate += 1
    }
    if (factors.uncertain === true) uncertain += 1
    if (['customer', 'production', 'money', 'data', 'security'].includes(factors.impact)) customerOrProduction += 1
  }

  const activeMemories = memories.filter((row) => row.status === 'active')
  const newMemories = activeMemories.filter((row) => inWindow(row.created_at)).length
  const reinforcedMemories = activeMemories.filter((row) => !inWindow(row.created_at) && inWindow(row.updated_at)).length
  const habitMemories = activeMemories.filter((row) => row.confidence === 'habit').length
  const feedbackRows = feedback.filter((row) => inWindow(row.at))
  const complaintRe = /(漏发|漏推|没推|没发|没通知|没告诉|怎么没|为什么没|该推没推|没收到)/
  const missedComplaints = feedbackRows.filter((row) => complaintRe.test(String(row.text ?? '')))

  const digestMessages = Number.isFinite(digestBatches) ? digestBatches : 0
  const soonMessages = Number.isFinite(soonBatches) ? soonBatches : 0
  const immediateDelivered = immediateSent.length
  return {
    days,
    window: { since: new Date(since).toISOString(), until: new Date(now).toISOString() },
    decisionsTotal: rows.length,
    byLevel,
    byStatus,
    immediate: {
      total: immediateRows.length,
      delivered: immediateDelivered,
      queued: immediateRows.filter((row) => row.delivery_status === 'queued_outbox').length,
      failed: immediateRows.filter((row) => row.delivery_status === 'failed').length,
      timely,
      timelyThresholdSeconds: immediateTimelySeconds,
      avgLatencySeconds: immediateLatencies.length
        ? Number((immediateLatencies.reduce((sum, value) => sum + value, 0) / immediateLatencies.length).toFixed(1))
        : null,
    },
    actionRequired: { total: actionRequired, notifiedImmediate: actionImmediate },
    uncertain: { total: uncertain },
    highImpact: { total: customerOrProduction },
    soon: { items: byLevel.soon, messages: soonMessages },
    digest: {
      items: byLevel.digest,
      messages: digestMessages,
      deliveredItems: rows.filter((row) => row.level === 'digest' && row.delivery_status === 'sent').length,
    },
    silent: { archived: rows.filter((row) => row.level === 'silent' && row.delivery_status === 'archived').length },
    messagesTotal: immediateDelivered + digestMessages + soonMessages,
    interruptionsImmediate: immediateDelivered,
    feedback: { candidates: feedbackRows.length, missedComplaints: missedComplaints.length },
    memory: {
      active: activeMemories.length,
      newThisWindow: newMemories,
      reinforcedThisWindow: reinforcedMemories,
      habits: habitMemories,
    },
  }
}

/** 给微信/工具看的紧凑文本版指标。 */
export function formatInsights(report) {
  const r = report
  const levels = r.byLevel
  const lines = [
    `📊 通知与记忆运行指标 · 最近 ${r.days} 天`,
    `任务结果判断：${r.decisionsTotal} 条｜即时 now ${levels.now}、短窗 soon ${levels.soon}、摘要 digest ${levels.digest}、归档 silent ${levels.silent}`,
    `即时通知：已送达 ${r.immediate.delivered}/${r.immediate.total}，${r.immediate.timelyThresholdSeconds / 60} 分钟内送达 ${r.immediate.timely} 条，平均耗时 ${r.immediate.avgLatencySeconds ?? '—'} 秒；入队重试 ${r.immediate.queued}，失败 ${r.immediate.failed}`,
    `需要用户行动：${r.actionRequired.total} 条，其中已即时告知 ${r.actionRequired.notifiedImmediate} 条`,
    `高影响信号（生产/客户/资金/数据/安全）：${r.highImpact.total} 条；结果不确定：${r.uncertain.total} 条`,
    `短窗合并：${r.soon.items} 项 → ${r.soon.messages} 条进展；摘要：${r.digest.items} 项 → ${r.digest.messages} 条摘要（已送达项 ${r.digest.deliveredItems}）；归档：${r.silent.archived} 条`,
    `实际发出消息约 ${r.messagesTotal} 条，其中即时打断 ${r.interruptionsImmediate} 条`,
    `用户反馈候选：${r.feedback.candidates} 条；其中疑似“该推没推/漏发”措辞：${r.feedback.missedComplaints} 条（仅措辞计数，不等于已确认漏报）`,
    `记忆：生效 ${r.memory.active} 条｜本周期新增 ${r.memory.newThisWindow}、再次确认 ${r.memory.reinforcedThisWindow}、稳定习惯 ${r.memory.habits}`,
  ]
  return lines.join('\n')
}
