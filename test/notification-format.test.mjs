import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clipText,
  composeDigest,
  isQuietAt,
  parseClockMinutes,
} from '../lib/notification-format.mjs'
import { buildRoutingPrompt } from '../lib/routing.mjs'

test('clipText 压缩空白并按字符截断（不会切断 emoji）', () => {
  assert.equal(clipText('  第一行\n\n  第二行\t结束  ', 100), '第一行 第二行 结束')
  assert.equal(clipText('abcdefghij', 5), 'abcd…')
  assert.equal(Array.from(clipText('😀😀😀😀😀', 3)).length, 3)
  assert.equal(clipText('abc', 3), 'abc')
  assert.equal(clipText(null), '')
})

test('parseClockMinutes 只接受合法 HH:MM', () => {
  assert.equal(parseClockMinutes('22:30'), 1350)
  assert.equal(parseClockMinutes('08:00'), 480)
  assert.equal(parseClockMinutes('8:05'), 485)
  assert.equal(parseClockMinutes('24:00'), null)
  assert.equal(parseClockMinutes('12:60'), null)
  assert.equal(parseClockMinutes('noon'), null)
  assert.equal(parseClockMinutes(undefined), null)
})

test('isQuietAt 支持跨午夜与当天窗口', () => {
  const at = (h, m) => new Date(2026, 11, 25, h, m)
  assert.equal(isQuietAt(at(23, 0), 22 * 60 + 30, 8 * 60), true)
  assert.equal(isQuietAt(at(7, 59), 22 * 60 + 30, 8 * 60), true)
  assert.equal(isQuietAt(at(8, 0), 22 * 60 + 30, 8 * 60), false)
  assert.equal(isQuietAt(at(14, 0), 22 * 60 + 30, 8 * 60), false)
  assert.equal(isQuietAt(at(10, 0), 9 * 60, 17 * 60), true)
  assert.equal(isQuietAt(at(17, 0), 9 * 60, 17 * 60), false)
  assert.equal(isQuietAt(at(10, 0), 600, 600), false)
})

test('composeDigest 每条摘要截断，保留任务号/产物/剩余条数提示', () => {
  const text = composeDigest([
    {
      id: 153,
      title: '推送 cq-agent-merchant 本地 dev 并发布 fat、完成 fat 验证',
      result_summary: '长结论'.repeat(100),
      result_path: 'C:\\work\\reports\\final.md',
    },
  ], { maxSummaryChars: 20, now: new Date(2026, 11, 25, 16, 0), remaining: 2 })
  assert.match(text, /^📋 任务摘要 · 12-25 16:00/)
  assert.match(text, /T-0153/)
  assert.match(text, /长结论/)
  assert.match(text, /…/)
  assert.match(text, /产物：C:\\work\\reports\\final\.md/)
  assert.match(text, /还有 2 项已完成，稍后继续汇总/)
  assert.match(text, /\/task show <编号>/)
  // 20 字上限 + 省略号，不能被 300 字的原摘要撑成长消息
  const summaryLine = text.split('\n').find((line) => line.startsWith('   长结论'))
  assert.equal(Array.from(summaryLine.trim()).length, 20)
})

test('composeDigest 空列表返回空串；多个任务按编号编号', () => {
  assert.equal(composeDigest([]), '')
  const text = composeDigest([
    { id: 1, title: '一', result_summary: 'A', result_path: null },
    { id: 2, title: '二', result_summary: 'B', result_path: null },
  ])
  assert.match(text, /1\. T-0001 · 一/)
  assert.match(text, /2\. T-0002 · 二/)
  assert.doesNotMatch(text, /还有/)
})

test('默认分流：普通问题直接回答，不再要求先拟建', () => {
  const prompt = buildRoutingPrompt(false)
  assert.match(prompt, /默认直接回答。不要自动拟建草稿/)
  assert.match(prompt, /纯问题、解释、方案\/架构讨论、只读分析/)
  assert.match(prompt, /最多在正文最后附一句/)
  assert.match(prompt, /才视为后台任务并直接调用 `task_create`/)
  assert.doesNotMatch(prompt, /先调用 `task_propose` 存草稿/)
  assert.doesNotMatch(prompt, /回复「建」确认创建/)
  assert.match(prompt, /只回最短回执/)
})

test('兼容分流只在显式 requireConfirm=true 时提及 task_propose', () => {
  const prompt = buildRoutingPrompt(true)
  assert.match(prompt, /兼容模式（triageRequireConfirm=true）/)
  assert.match(prompt, /才调用 `task_propose` 存一个草稿/)
  assert.match(prompt, /普通消息、只读分析、单次问答不要拟建/)
})

test('S2 语义控制：自然语言“必须暂停 T-0007 任务”也路由到 task_pause，而不是只认 /task 命令', () => {
  const prompt = buildRoutingPrompt(false)
  assert.match(prompt, /必须暂停 T-0007 任务/)
  assert.match(prompt, /`task_pause`/)
  assert.match(prompt, /`task_resume`/)
  assert.match(prompt, /`task_cancel`/)
  assert.match(prompt, /`task_append`/)
  assert.match(prompt, /`task_decide`.*code.*一次性审批码/)
  assert.match(prompt, /不要误改任务/)
})
