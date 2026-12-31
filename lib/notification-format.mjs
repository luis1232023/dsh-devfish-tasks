/** 把任意长度的结果压成适合手机一眼读完的一行/一段。 */
export function clipText(value, maxChars = 160) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim()
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return clean
  if (maxChars <= 1) return maxChars === 1 ? '…' : ''
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

/** 解析 HH:MM 为从零点起的分钟数；无效返回 null。 */
export function parseClockMinutes(value) {
  if (typeof value !== 'string') return null
  const matched = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!matched) return null
  const hours = Number(matched[1])
  const minutes = Number(matched[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null
  return hours * 60 + minutes
}

/** 判断本地时间是否在安静时段（支持跨午夜，如 22:30–08:00）。 */
export function isQuietAt(date, startMinutes, endMinutes) {
  if (!Number.isInteger(startMinutes) || !Number.isInteger(endMinutes) || startMinutes === endMinutes) {
    return false
  }
  const minute = date.getHours() * 60 + date.getMinutes()
  return startMinutes < endMinutes
    ? minute >= startMinutes && minute < endMinutes
    : minute >= startMinutes || minute < endMinutes
}

function localStamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 把一批已完成的成功任务合成一条微信摘要。
 *
 * 只带任务号、短标题、摘要、产物路径；完整结果回查 /task show。
 * 每条摘要独立截断，避免某一项 2000 字把整份摘要变成长文。
 */
export function composeDigest(items, {
  maxSummaryChars = 160,
  maxPathChars = 240,
  now = new Date(),
  remaining = 0,
  heading = '📋 任务摘要',
} = {}) {
  if (!Array.isArray(items) || items.length === 0) return ''
  const lines = [`${heading} · ${localStamp(now)}`]
  items.forEach((item, index) => {
    const code = `T-${String(item.id).padStart(4, '0')}`
    lines.push(`${index + 1}. ${code} · ${clipText(item.title, 48)}`)
    const summary = clipText(item.result_summary, maxSummaryChars)
    if (summary) lines.push(`   ${summary}`)
    if (item.result_path) lines.push(`   产物：${clipText(item.result_path, maxPathChars)}`)
  })
  if (remaining > 0) lines.push(`还有 ${remaining} 项已完成，稍后继续汇总。`)
  lines.push('完整结果：/task show <编号>')
  return lines.join('\n')
}
