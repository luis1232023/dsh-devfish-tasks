import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { createPluginHarness } from './support/plugin-harness.mjs'

const baseConfig = {
  routingPrompt: false, dispatch: false, stuckWatchdog: false, notifyRetry: false, memory: false,
  digestSweepSeconds: 86400, soonSweepSeconds: 86400,
}
function readRows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return db.prepare(sql).all(...params) } finally { db.close() }
}
function callRoute(h, path) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter(); req.method = 'GET'; req.url = path; req.destroy = () => {}
    const res = { status: 0, writeHead(status) { this.status = status }, end(text) { try { resolve({ status: this.status, body: JSON.parse(text) }) } catch (e) { reject(e) } } }
    try { h.webRoutes.get(path.split('?')[0]).handler(req, res) } catch (e) { reject(e) }
  })
}

test('通道来源：dsh-im 当前会话是飞书时，任务来源快照存 feishu 与对话元数据，不是写死 wechat', async () => {
  const sessionId = 'main-feishu-session'
  const h = createPluginHarness({ ...baseConfig }, {
    webServer: true,
    agents: { currentInitiator() { return { id: sessionId } }, get() { return undefined } },
  })
  try {
    h.setConversation(sessionId, {
      channel: 'feishu', botId: 'bot-feishu', conversationKey: 'p2p:ou_abc', chatType: 'dm',
      chatId: 'ou_abc', threadId: 'th-9', senderId: 'ou_abc', senderName: '张三', senderUsername: 'zhangsan', senderIsBot: false,
    })
    h.tools.get('task_create').execute({ title: '飞书来源的任务', body: 'x', rawText: '来自飞书的要求' })
    const source = readRows(h.dbPath, 'SELECT * FROM assistant_task_sources WHERE task_id = 1')[0]
    assert.equal(source.channel, 'feishu')
    assert.equal(source.bot_id, 'bot-feishu')
    assert.equal(source.conversation_key, 'p2p:ou_abc')
    assert.equal(source.chat_type, 'dm')
    assert.equal(source.thread_id, 'th-9')
    assert.equal(source.sender_id, 'ou_abc')
    assert.equal(source.sender_name, '张三')
    assert.equal(source.source_session_id, sessionId)
    assert.equal(source.source_kind, 'dsh-im')
    assert.equal(source.reply_target_id, null)
    assert.equal(readRows(h.dbPath, 'SELECT channel FROM messages WHERE task_id = 1')[0].channel, 'feishu')
    const api = await callRoute(h, '/api/wechat-tasks/tasks?limit=20')
    assert.equal(api.body.tasks[0].sourceChannel, 'feishu')
    assert.equal(api.body.tasks[0].source.sessionId, sessionId)
    assert.equal(api.body.tasks[0].source.chatType, 'dm')
  } finally {
    await h.close()
  }
})

test('通道来源：没有当前会话元数据时回退 rawText 的 dsh_im_source；再没有则按当前微信主通道存 weixin', async () => {
  const h = createPluginHarness({ ...baseConfig }, { webServer: true })
  try {
    h.tools.get('task_create').execute({
      title: '带来源头的任务', body: 'x',
      rawText: '<dsh_im_source>{"channel":"lark"}</dsh_im_source>\n\n帮我确认一下',
    })
    h.tools.get('task_create').execute({ title: '没有来源信息的任务', body: 'x', rawText: '普通文字消息' })
    const sources = readRows(h.dbPath, 'SELECT task_id, channel, source_kind FROM assistant_task_sources ORDER BY task_id')
    assert.deepEqual(sources.map((s) => ({ ...s })), [
      { task_id: 1, channel: 'feishu', source_kind: 'raw-text' },
      { task_id: 2, channel: 'weixin', source_kind: 'default' },
    ])
    const channels = readRows(h.dbPath, 'SELECT channel FROM messages ORDER BY id')
    assert.deepEqual(channels.map((row) => row.channel), ['feishu', 'weixin'])
  } finally {
    await h.close()
  }
})
