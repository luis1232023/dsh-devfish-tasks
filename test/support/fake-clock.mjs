/**
 * 测试用假时钟（S0 基线 00.2）。
 *
 * 只替换 setTimeout / setInterval / clearTimeout / clearInterval / Date，
 * 不碰 setImmediate 和文件、网络。时间只在调用方 clock.advance(ms) 时前进，
 * 所以「等 2 分钟短窗到期」不需要真实 sleep 2 分钟。
 *
 *   const clock = createFakeClock({ start: Date.parse('2026-12-30T04:00:00Z') })
 *   clock.install()
 *   try { ... await clock.advance(120_000) ... } finally { clock.uninstall() }
 */

const realSetImmediate = globalThis.setImmediate.bind(globalThis)
const RealDate = globalThis.Date

let activeClock = null

async function flushMicrotasks() {
  // 让 promise 链和 setImmediate 里的回调都跑完，再检查下一个到期定时器。
  for (let i = 0; i < 30; i++) await Promise.resolve()
  await new Promise((resolve) => realSetImmediate(resolve))
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

export function createFakeClock({ start = RealDate.now() } = {}) {
  if (!Number.isFinite(start)) throw new TypeError('start 必须是毫秒时间戳')
  let current = start
  let nextId = 0
  let installed = false
  let saved = null
  const timers = new Map()
  const errors = []

  function addTimer(fn, delay, args, repeat) {
    if (typeof fn !== 'function') throw new TypeError('fake clock timer callback 必须是函数')
    const id = ++nextId
    const ms = Number.isFinite(Number(delay)) && Number(delay) > 0 ? Number(delay) : 0
    const entry = {
      id,
      seq: id,
      delay: ms,
      time: current + ms,
      interval: repeat ? Math.max(1, ms) : null,
      fn,
      args,
    }
    const handle = {
      id,
      unref() { return handle },
      ref() { return handle },
      hasRef() { return false },
      refresh() {
        const live = timers.get(id)
        if (live) live.time = current + live.delay
        return handle
      },
    }
    entry.handle = handle
    timers.set(id, entry)
    return handle
  }

  function clearTimer(handle) {
    const id = handle && typeof handle === 'object' ? handle.id : handle
    timers.delete(id)
  }

  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(current)
      else super(...args)
    }

    static now() { return current }
  }

  const api = {
    get now() { return current },
    errors,
    get installed() { return installed },
    get pending() { return timers.size },

    install() {
      if (installed) return api
      if (activeClock && activeClock !== api) throw new Error('另一个假时钟已经安装，先 uninstall')
      saved = {
        date: globalThis.Date,
        setTimeout: globalThis.setTimeout,
        setInterval: globalThis.setInterval,
        clearTimeout: globalThis.clearTimeout,
        clearInterval: globalThis.clearInterval,
      }
      globalThis.Date = FakeDate
      globalThis.setTimeout = (fn, delay, ...args) => addTimer(fn, delay, args, false)
      globalThis.setInterval = (fn, delay, ...args) => addTimer(fn, delay, args, true)
      globalThis.clearTimeout = clearTimer
      globalThis.clearInterval = clearTimer
      installed = true
      activeClock = api
      return api
    },

    uninstall() {
      if (!installed) return api
      globalThis.Date = saved.date
      globalThis.setTimeout = saved.setTimeout
      globalThis.setInterval = saved.setInterval
      globalThis.clearTimeout = saved.clearTimeout
      globalThis.clearInterval = saved.clearInterval
      installed = false
      saved = null
      if (activeClock === api) activeClock = null
      return api
    },

    /** 等当前已经排队的 promise / setImmediate 跑完（不推进时间）。 */
    async flush() {
      await flushMicrotasks()
      return current
    },

    /**
     * 把时间推进 ms 毫秒，按到期时间顺序执行到期定时器（含 interval 的多次触发）。
     * 每个定时器回调后都 flush 一次 microtask，让 async 回调里的后续 DB 写入完成。
     */
    async advance(ms = 0) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError('advance(ms) 需要非负数字')
      await flushMicrotasks()
      const target = current + ms
      let fired = 0
      for (;;) {
        let next = null
        for (const entry of timers.values()) {
          if (entry.time > target) continue
          if (!next || entry.time < next.time || (entry.time === next.time && entry.seq < next.seq)) next = entry
        }
        if (!next) break
        if (++fired > 500_000) throw new Error('fake clock 定时器过多，疑似死循环')
        current = next.time
        if (next.interval !== null) {
          next.time = current + next.interval
          next.seq = ++nextId
        } else {
          timers.delete(next.id)
        }
        try {
          const result = next.fn(...next.args)
          if (result && typeof result.then === 'function') {
            result.catch((error) => errors.push(error))
          }
        } catch (error) {
          errors.push(error)
        }
        await flushMicrotasks()
      }
      current = target
      await flushMicrotasks()
      return current
    },

    /** 推进到指定的毫秒时间戳。 */
    async advanceTo(timestamp) {
      if (!Number.isFinite(timestamp)) throw new TypeError('advanceTo(timestamp) 需要毫秒时间戳')
      if (timestamp < current) throw new RangeError('不能把假时钟倒退')
      return api.advance(timestamp - current)
    },
  }

  return api
}

export { flushMicrotasks }
