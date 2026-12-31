/**
 * 测试用可控 Schedule（S0 基线 00.2）。
 *
 * 形状对齐插件实际调用的三个方法：
 *   - create(request) → { id }
 *   - list({ limit }) → { items: [{ id, title, status, ... }] }
 *   - view({ id }) → { id, title, status, lastDelivery?: { targetSessionId } }
 *
 * 不连真实调度、不建真实会话。`bindDelivery(id, sessionId)` 用来模拟
 * 「派发回执里给出了实际会话 id」，供审批按会话归属的测试使用。
 */
export function createControllableSchedule({ prefix = 'sch', firstId = 1 } = {}) {
  let counter = firstId - 1
  let failNext = null
  const created = []
  const items = new Map()
  const calls = { create: 0, list: 0, view: 0 }

  const copy = (value) => JSON.parse(JSON.stringify(value))

  function seed(item) {
    const id = item.id ?? `${prefix}-${++counter}`
    const full = {
      ...copy(item),
      id,
      status: item.status ?? 'active',
      title: item.title ?? id,
    }
    items.set(id, full)
    return full
  }

  const api = {
    created,
    items,
    calls,
    seed,

    async create(request) {
      calls.create += 1
      if (failNext) {
        const error = failNext
        failNext = null
        throw error
      }
      const id = `${prefix}-${++counter}`
      const item = {
        ...copy(request),
        id,
        status: 'active',
        lastDelivery: null,
      }
      items.set(id, item)
      created.push(copy(item))
      return copy(item)
    },

    async list({ limit = 200 } = {}) {
      calls.list += 1
      return { items: [...items.values()].slice(0, limit).map(copy) }
    },

    async view({ id }) {
      calls.view += 1
      const item = items.get(id)
      if (!item) throw new Error(`schedule 不存在：${id}`)
      return copy(item)
    },

    /** 模拟投递回执：schedule id 的 lastDelivery 指向真实工人会话 id。 */
    bindDelivery(scheduleId, sessionId) {
      const item = items.get(scheduleId)
      if (!item) throw new Error(`schedule 不存在：${scheduleId}`)
      item.lastDelivery = { ...(item.lastDelivery ?? {}), targetSessionId: sessionId }
      return item
    },

    setStatus(scheduleId, status) {
      const item = items.get(scheduleId)
      if (!item) throw new Error(`schedule 不存在：${scheduleId}`)
      item.status = status
      return item
    },

    failNextCreate(error) {
      failNext = error
    },
  }

  return api
}
