/**
 * 发件箱状态机（S1 01.2）。
 *
 * 纯函数：只负责把“发送调用返回了什么”归类成 outbox 的结果，以及算退避时间。
 * 数据库读写留在 index.js，便于用同一个假时钟 / 临时库做确定性回放。
 *
 * 原则：只有平台明确回 { sent: true } 才算 accepted；明确的“未受理”才有限重试；
 * 超时、调用抛错但原因不明、进程在 sending 中间退出 → unknown，冻结不盲重发。
 */

export const OUTBOX_STATUS = Object.freeze({
  PENDING: 'pending',
  SENDING: 'sending',
  ACCEPTED: 'accepted',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
  BLOCKED: 'blocked',
})

export const OUTBOX_OUTCOME = Object.freeze({
  ACCEPTED: 'accepted',
  RETRYABLE: 'retryable',
  UNKNOWN: 'unknown',
  BLOCKED: 'blocked',
})

/** 明确可以恢复的“未受理/暂不可用”错误。 */
const RETRYABLE_ERROR_CODES = new Set([
  'bot-not-connected',
  'offline',
  'rate-limit',
  'rate_limited',
  'rate-limited',
  'busy',
  'temporarily-unavailable',
])

/** 配置 / 目标问题：重试没有意义，标记 blocked 等修复。 */
const BLOCKED_ERROR_CODES = new Set([
  'im-unavailable',
  'not-configured',
  'invalid-target',
  'target-rejected',
  'session-sync-unavailable',
  'unsupported-channel',
])

/**
 * 把 dshIm.send 的返回值归类：
 *  - { sent: true } → accepted（平台已受理，不等于已读）
 *  - { sent: false } → 明确未受理，可有限重试；带 blocked 原因时 blocked
 *  - 其它/空值 → unknown（不知道发没发出去）
 */
export function classifyDeliveryResult(result) {
  if (result?.sent === true) return OUTBOX_OUTCOME.ACCEPTED
  if (result?.sent === false) {
    const code = result.code ?? result.reason ?? result.error ?? ''
    if (BLOCKED_ERROR_CODES.has(code)) return OUTBOX_OUTCOME.BLOCKED
    return OUTBOX_OUTCOME.RETRYABLE
  }
  return OUTBOX_OUTCOME.UNKNOWN
}

/**
 * 把 deliver() 抛出的异常归类。dsh-im 文档里的 delivery-failed 是“网络、平台或
 * 无法安全细分的失败”，不能证明平台没收到 → 默认 unknown，不自动重试。
 */
export function classifyDeliveryError(error) {
  const code = typeof error === 'string' ? error : (error?.code ?? error?.name ?? '')
  if (BLOCKED_ERROR_CODES.has(code)) return OUTBOX_OUTCOME.BLOCKED
  if (RETRYABLE_ERROR_CODES.has(code)) return OUTBOX_OUTCOME.RETRYABLE
  return OUTBOX_OUTCOME.UNKNOWN
}

/** 第 attempt 次失败后的退避秒数：base、2×base、4×base…… */
export function retryDelaySeconds(attempt, baseSeconds = 30) {
  const safeAttempt = Number.isInteger(attempt) && attempt > 0 ? attempt : 1
  return baseSeconds * 2 ** (safeAttempt - 1)
}

/** 业务幂等键：事件/决定 + 收件目标 + 通道 + 用途 + 内容版本；重试次数不在键里。 */
export function outboxIdempotencyKey({
  eventId = '',
  target = '',
  channel = 'weixin',
  purpose = 'utility',
  contentVersion = 1,
} = {}) {
  return JSON.stringify([eventId, target, channel, purpose, contentVersion])
}
