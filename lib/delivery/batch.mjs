/**
 * 固定窗口批次（S1 01.1）。
 *
 * 旧实现：每条通知自己算 not_before = 入队时间 + 窗口，扫描只取各自到期的项，
 * 同一短窗的两项可能被一次扫描拆成两条进展。
 *
 * 现在：第一条到达时开窗并把截止时间固定下来；后来的同类项只加入，
 * 不能推迟首项。窗口是左闭右开 [openedAt, closesAt)。到期或容量满即关闭。
 * 所有函数都是纯的：时钟由调用方传入毫秒时间戳，测试用假时钟即可确定重放。
 */

export const DEFAULT_WINDOW_SECONDS = 120
export const DEFAULT_MAX_ITEMS = 5

/** 分桶键必须包含的字段；不同的 target / thread / level / 保密范围不能合批。 */
const BUCKET_FIELDS = ['owner', 'channel', 'account', 'target', 'thread', 'level', 'privacy']

/**
 * 把分桶字段拼成稳定的键。缺省字段补空字符串，不会把不同目标混在一起。
 * 返回 JSON 数组串而不是拼接字符串，避免字段内容里出现分隔符时碰撞。
 */
export function batchKeyOf(fields = {}) {
  return JSON.stringify(BUCKET_FIELDS.map((name) => String(fields[name] ?? '')))
}

/** 以 nowMs 开窗时的固定截止时间（毫秒）。窗口默认 120 秒，允许 0。 */
export function windowClosesAtMs(nowMs, windowSeconds = DEFAULT_WINDOW_SECONDS) {
  const seconds = Number.isFinite(Number(windowSeconds))
    ? Math.max(0, Number(windowSeconds))
    : DEFAULT_WINDOW_SECONDS
  return nowMs + seconds * 1000
}

/** 左闭右开：now < closesAt 且还有容量，才可以加入这个窗口。 */
export function canJoinWindow({ nowMs, closesAtMs, itemCount, maxItems = DEFAULT_MAX_ITEMS }) {
  return itemCount < maxItems && nowMs < closesAtMs
}

/** 到期或容量满，窗口应当关闭。 */
export function isWindowDue({ nowMs, closesAtMs, itemCount = 0, maxItems = DEFAULT_MAX_ITEMS }) {
  return nowMs >= closesAtMs || itemCount >= maxItems
}

/**
 * 为新入队的 soon 项决定：加入已有窗口，还是以它为首项开一个新窗口。
 *
 * @param {object} input
 * @param {number} input.nowMs
 * @param {number} input.windowSeconds
 * @param {number} input.maxItems
 * @param {{id:number|string, closesAtMs:number, itemCount:number}|null} [input.openBatch]
 * @returns {{action:'join'|'open', batchId?:number|string, itemCount:number, closesAtMs:number, closeNow:boolean}}
 */
export function planSoonEntry({ nowMs, windowSeconds, maxItems, openBatch = null }) {
  if (openBatch && canJoinWindow({
    nowMs,
    closesAtMs: openBatch.closesAtMs,
    itemCount: openBatch.itemCount,
    maxItems,
  })) {
    const itemCount = openBatch.itemCount + 1
    return {
      action: 'join',
      batchId: openBatch.id,
      itemCount,
      closesAtMs: openBatch.closesAtMs,
      closeNow: itemCount >= maxItems,
    }
  }
  const closesAtMs = windowClosesAtMs(nowMs, windowSeconds)
  return {
    action: 'open',
    itemCount: 1,
    closesAtMs,
    // 零窗口、或每批上限为 1 时，新窗口当场关闭（下个扫描周期就发）。
    closeNow: closesAtMs <= nowMs || maxItems <= 1,
  }
}
