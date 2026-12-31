import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))

// loadDefineTool() 的第二个候选是 DSH_INSTALL_DIR/../dsh-tools/lib/index.js。
process.env.DSH_INSTALL_DIR = join(root, 'test', 'support', 'dsh')
const { apply } = await import('../../index.js')

export { createFakeClock } from './fake-clock.mjs'
export { createControllableSchedule } from './controllable-schedule.mjs'

/** 从 task_claim 返回文本里取出 S1 01.4 的 claimToken。 */
export function claimTokenOf(text) {
  const matched = /claimToken=([0-9a-f-]{36})/i.exec(String(text ?? ''))
  if (!matched) throw new Error(`task_claim 返回里没有 claimToken：${String(text ?? '').slice(0, 200)}`)
  return matched[1]
}

// 记下真实的 setTimeout：测试装假时钟后，waitFor/sleep 仍按真实时间轮询，
// 不会因为没人推进假时钟而死等。模拟时间本身用 clock.advance()。
const realSetTimeout = globalThis.setTimeout.bind(globalThis)
const realClearTimeout = globalThis.clearTimeout.bind(globalThis)
const realDateNow = Date.now.bind(Date)
export const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))

export async function waitFor(check, { timeout = 2000, interval = 20 } = {}) {
  const started = realDateNow()
  while (realDateNow() - started <= timeout) {
    const value = await check()
    if (value) return value
    await sleep(interval)
  }
  throw new Error(`waitFor timed out after ${timeout}ms`)
}

/**
 * 用假的 Cordis ctx 跑真实 apply() + 临时 SQLite；dshIm.send 被替换成可观测的 stub。
 * 返回 tools 便于直接调用 task_* 行为；close() 清掉全部定时器/连接/临时目录。
 *
 * S0 00.2 新增（都是可选的，旧用法不变）：
 *   - options.clock：createFakeClock() 返回的假时钟；创建时安装，close 时卸载。
 *   - options.schedule：可控 Schedule（也可继续放 config.schedule）。
 *   - h.restart()：按当前配置重新 apply 同一个临时库，验证旧卸载不删库、数据还在。
 *   - h.restart({ ...configPatch })：重启前覆盖一部分配置。
 *   - h.nextEvent(name, predicate?)：可 await 地等待下一次事件；h.emitAsync() 会等异步监听器。
 *   - h.defineSession(id, { title }) / h.sessionEvent(id, text)：带标题的会话归属测试辅助。
 *   - h.sent 全程只到内存 stub，绝不会触碰真实 dshIm / 微信。
 */
export function createPluginHarness(config = {}, options = {}) {
  const { sendResult = (content, count) => ({ sent: true }), clock = null, keepDir = false, webServer = false, agents = null, sessionController = null, services = {}, fiberEntry = null } = options

  const dir = mkdtempSync(join(tmpdir(), 'dsh-devfish-tasks-test-'))
  const dbPath = join(dir, 'tasks.db')
  const sent = []
  const registered = []
  const disposers = []
  const prompts = []
  const listeners = new Map()
  const waiters = new Map()
  const events = []
  const sessions = new Map()
  const conversations = new Map()
  const webRoutes = new Map()
  let tools = new Map()
  let effectiveConfig = { ...config }
  if (effectiveConfig.schedule === undefined && options.schedule !== undefined) {
    effectiveConfig.schedule = options.schedule
  }

  let installedClockHere = false
  if (clock && !clock.installed) {
    clock.install()
    installedClockHere = true
  }

  const im = {
    async send(botId, targetId, content, options) {
      sent.push({ botId, targetId, content, options })
      return await sendResult(content, sent.length)
    },
    describeConversationSync(sessionId) {
      // 默认把会话视作已绑定的微信主会话，保持旧测试兼容；
      // 要测“未分类会话”可调用 h.setConversation(id, null) 或换一个 channel。
      if (conversations.has(sessionId)) return conversations.get(sessionId)
      return { channel: 'weixin' }
    },
  }
  const webServerStub = {
    register(route) {
      webRoutes.set(route.path, route)
      return () => {
        if (webRoutes.get(route.path) === route) webRoutes.delete(route.path)
      }
    },
  }
  const addCleanup = (dispose) => {
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  }
  const makeScope = (extra = {}) => ({
    dshIm: im,
    systemPrompt: {
      section(definition) {
        prompts.push(definition)
        return () => {}
      },
    },
    effect(factory) {
      return addCleanup(factory())
    },
    ...extra,
  })
  const ctx = {
    tools: {
      register(tool) {
        registered.push(tool)
        return () => {
          const at = registered.indexOf(tool)
          if (at >= 0) registered.splice(at, 1)
        }
      },
    },
    effect(factory) {
      return addCleanup(factory())
    },
    get(name) { return services[name] },
    ...(fiberEntry ? { fiber: { entry: fiberEntry } } : {}),
    on(name, handler) {
      const list = listeners.get(name) ?? []
      list.push(handler)
      listeners.set(name, list)
      const dispose = () => {
        const current = listeners.get(name) ?? []
        listeners.set(name, current.filter((entry) => entry !== handler))
      }
      return addCleanup(dispose)
    },
    inject(dependencies, callback) {
      if (dependencies.includes('webServer') && !webServer) return
      if (dependencies.includes('schedule') && !effectiveConfig.schedule) return
      if (dependencies.includes('agents') && !agents) return
      if (dependencies.includes('sessionController') && !sessionController) return
      const scope = makeScope({
        ...(effectiveConfig.schedule ? { schedule: effectiveConfig.schedule } : {}),
        ...(dependencies.includes('webServer') ? { webServer: webServerStub } : {}),
        ...(dependencies.includes('agents') && agents ? { agents } : {}),
        ...(dependencies.includes('sessionController') && sessionController ? { sessionController } : {}),
      })
      return callback(scope)
    },
  }

  function boot() {
    registered.length = 0
    prompts.length = 0
    listeners.clear()
    apply(ctx, {
      dbPath,
      botId: 'test-bot',
      targetId: 'test-target',
      dispatch: false,
      routingPrompt: false,
      stuckWatchdog: false,
      notifyRetry: false,
      ...effectiveConfig,
    })
    tools = new Map(registered.map((tool) => [tool.name, tool]))
  }

  function disposeAll() {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose() } catch { /* best-effort cleanup */ }
    }
  }

  function takeWaiters(name, args) {
    const list = waiters.get(name) ?? []
    const remaining = []
    for (const waiter of list) {
      let matched = false
      try { matched = waiter.predicate(...args) } catch { matched = false }
      if (matched) waiter.resolve(args.length <= 1 ? args[0] : args)
      else remaining.push(waiter)
    }
    waiters.set(name, remaining)
  }

  const api = {
    dbPath,
    dir,
    sent,
    prompts,
    events,
    sessions,
    webRoutes,
    clock,
    get tools() { return tools },
    get config() { return effectiveConfig },
    get disposed() { return disposers.length === 0 },

    /** S1 01.3：模拟 dsh-im 对会话的绑定分类；null 表示未分类的临时/伪造会话。 */
    setConversation(sessionId, conversation) {
      conversations.set(sessionId, conversation)
      return api
    },

    emit(name, ...args) {
      events.push({ name, args })
      const results = []
      for (const handler of [...(listeners.get(name) ?? [])]) results.push(handler(...args))
      takeWaiters(name, args)
      return results
    },

    async emitAsync(name, ...args) {
      const results = this.emit(name, ...args)
      return Promise.allSettled(results.map((value) => Promise.resolve(value)))
    },

    /** 等下一次 name 事件；predicate 收到 emit 的 ...args。超时用真实计时。 */
    nextEvent(name, predicate = () => true, { timeout = 2000 } = {}) {
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve }
        const list = waiters.get(name) ?? []
        list.push(waiter)
        waiters.set(name, list)
        const timer = realSetTimeout(() => {
          const current = waiters.get(name) ?? []
          waiters.set(name, current.filter((entry) => entry !== waiter))
          reject(new Error(`nextEvent(${name}) timed out after ${timeout}ms`))
        }, timeout)
        if (typeof timer.unref === 'function') timer.unref()
        const originalResolve = waiter.resolve
        waiter.resolve = (value) => {
          realClearTimeout(timer)
          originalResolve(value)
        }
      })
    },

    /** 注册一个带标题的会话对象；会话归属测试用。 */
    defineSession(id, { title = '', ...rest } = {}) {
      const session = { id, title, ...rest }
      sessions.set(id, session)
      return session
    },

    /** 向会话发一条 user/message（与 dsh-im 注入的 session/event 同形）。 */
    sessionEvent(sessionId, text, extra = {}) {
      const session = sessions.get(sessionId) ?? this.defineSession(sessionId)
      const event = {
        type: 'user/message',
        data: { content: [{ type: 'text', text }] },
        ...extra,
      }
      this.emit('session/event', session, event)
      return event
    },

    /** 旧卸载清理后按当前配置重新 apply 同一个临时库（不删目录、不删库）。 */
    async restart(configPatch = null) {
      disposeAll()
      await sleep(0)
      if (configPatch) effectiveConfig = { ...effectiveConfig, ...configPatch }
      boot()
      return api
    },

    async close({ keepDir: keep = keepDir } = {}) {
      disposeAll()
      await sleep(10)
      if (!keep) {
        try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows SQLite handle may linger */ }
      }
      if (installedClockHere && clock && clock.installed) {
        clock.uninstall()
        installedClockHere = false
      }
    },
  }

  boot()
  return api
}
