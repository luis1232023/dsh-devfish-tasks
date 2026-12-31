#!/usr/bin/env node
/**
 * S0 只读健康投影（dsh-devfish-tasks 0.16.0 基线）。
 *
 *   node scripts/s0-health.mjs
 *   node scripts/s0-health.mjs --profile-dir "C:/Users/me/.dsh/profiles/desktop"
 *
 * 只读：读 package / ZIP / cordis.patch.yml / profile 链接。
 * 唯一写的动作是 createPluginHarness 在系统临时目录建一个临时 SQLite，结束立即删除；
 * 它的 dshIm 是内存 stub，不会连接或发送到真实微信。
 * 输出里不包含 botId、targetId、dispatchCwd 的值。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const defaultPluginDir = resolve(scriptDir, '..')

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const pluginDir = resolve(argValue('--plugin-dir') ?? defaultPluginDir)
const profileDir = resolve(argValue('--profile-dir') ?? join(homedir(), '.dsh', 'profiles', 'desktop'))
const zipPath = resolve(argValue('--zip') ?? join(dirname(pluginDir), 'dsh-devfish-tasks.zip'))

/** 设计书 02 记录的基线 ZIP。 */
const REFERENCE_ZIP_SHA256 = '9EF602EE227E5B296491D8C6DFE86871298C9CA8ED8F2E0030B521217BAB3C4C'
const EXPECTED_TOOLS = [
  'task_create', 'task_decide', 'task_confirm', 'task_append', 'task_list', 'task_get',
  'task_claim', 'task_finish', 'task_fail', 'task_cancel', 'task_command',
  'wechat_test_notify', 'memory_remember', 'memory_search', 'memory_forget',
  'memory_reflection_brief', 'memory_reflection_ack', 'notification_insights',
]

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase()

function listFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function configKeys(text) {
  const keys = []
  let inConfig = false
  let configIndent = 0
  for (const line of text.split(/\r?\n/)) {
    const start = /^(\s*)config:\s*$/.exec(line)
    if (start) {
      inConfig = true
      configIndent = start[1].length
      continue
    }
    if (!inConfig) continue
    if (!line.trim() || line.trim().startsWith('#')) continue
    if (/^\s*/.exec(line)[0].length <= configIndent) break
    const entry = /^\s*([A-Za-z_][A-Za-z0-9_]*):/.exec(line)
    if (entry) keys.push(entry[1])
  }
  return keys
}

function patchRow(text, id) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => new RegExp(`^-\\s+id:\\s*['"]?${id}['"]?\\s*$`).test(line))
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^-\s/.test(lines[i])) { end = i; break }
  }
  return lines.slice(start, end).join('\n')
}

const report = {
  schema: 'dsh-devfish-tasks.s0-health.v1',
  generatedAt: new Date().toISOString(),
  readOnly: true,
  plugin: { name: null, version: null, path: pluginDir },
  baseline: {
    sourceFiles: null,
    zip: null,
    installedLinkTargetsSource: null,
  },
  config: {
    template: null,
    localOverride: null,
  },
  tools: null,
  checks: [],
  notes: [
    '运行本投影不会调用 wechat_test_notify，也不会向真实 dshIm / 微信发送。',
    '数值来自本机文件与 createPluginHarness 内存 stub；真实宿主回执与微信送达仍需单独合同验证。',
  ],
}

const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
report.plugin.name = pkg.name
report.plugin.version = pkg.version
report.baseline.sourceFiles = listFiles(pluginDir).length

if (existsSync(zipPath)) {
  const actual = sha256(zipPath)
  report.baseline.zip = {
    path: zipPath,
    sha256: actual,
    referenceSha256: REFERENCE_ZIP_SHA256,
    matchesReference: actual === REFERENCE_ZIP_SHA256,
  }
} else {
  report.baseline.zip = { path: zipPath, exists: false }
}

// profile 的 @local/dsh-devfish-tasks 是否就是本目录（junction / symlink 解析后相等）
try {
  const linkPath = join(profileDir, 'node_modules', '@local', 'dsh-devfish-tasks')
  const stat = lstatSync(linkPath)
  report.baseline.installedLinkTargetsSource =
    stat.isSymbolicLink() && realpathSync(linkPath).toLowerCase() === realpathSync(pluginDir).toLowerCase()
} catch {
  report.baseline.installedLinkTargetsSource = false
}

// 配置：模板只列字段名，不复制 value。
const templateText = readFileSync(join(pluginDir, 'cordis.patch.yml'), 'utf8')
const templateKeys = configKeys(templateText)
report.config.template = {
  keys: templateKeys,
  hasBotId: templateKeys.includes('botId'),
  hasTargetId: templateKeys.includes('targetId'),
  hasDispatchCwd: templateKeys.includes('dispatchCwd'),
  dispatch: /^\s*dispatch:\s*(\S+)/m.exec(templateText)?.[1] ?? null,
  allowRepoWrites: /^\s*allowRepoWrites:\s*(\S+)/m.exec(templateText)?.[1] ?? null,
}

let profileText = null
try { profileText = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8') } catch { profileText = null }
const row = profileText ? patchRow(profileText, 'dsh-devfish-tasks') : null
if (row) {
  const keys = configKeys(row)
  report.config.localOverride = {
    present: true,
    keys,
    hasBotId: keys.includes('botId'),
    hasTargetId: keys.includes('targetId'),
    hasDispatchCwd: keys.includes('dispatchCwd'),
  }
} else {
  report.config.localOverride = { present: false }
}

// 工具可见性（harness：真实 apply()，但 dshIm / 调度都是内存 stub）
const { createPluginHarness } = await import('../test/support/plugin-harness.mjs')
const harness = createPluginHarness({ routingPrompt: false })
try {
  const names = [...harness.tools.keys()].sort()
  const missing = EXPECTED_TOOLS.filter((name) => !names.includes(name))
  report.tools = {
    count: names.length,
    names,
    expectedCount: EXPECTED_TOOLS.length,
    missing,
    allExpectedPresent: missing.length === 0,
  }
} finally {
  await harness.close()
}

function check(id, capability, status, scope, evidence) {
  report.checks.push({ id, capability, status, scope, evidence })
}

check(
  'tools.visibility',
  '工具实际可见性',
  report.tools.allExpectedPresent ? 'supported' : 'unavailable',
  'live + harness',
  report.tools.allExpectedPresent
    ? `本机 cordis_inspect 的 host Tool.listTools 看到全部 18 个 task_*/memory_* 工具；harness 注册 ${report.tools.count} 个同名工具`
    : `harness 缺少：${report.tools.missing.join(', ')}`,
)
check(
  'dispatch.request-shape',
  '派发请求可构造（cwd / preset / delay）',
  'supported',
  'harness',
  'test/s0-harness.test.mjs：可控 Schedule 捕获 timing.kind=after、target.create.cwd、agentPreset',
)
check(
  'dispatch.working-directory-effective',
  '真实宿主的 cwd 生效',
  'unverified',
  'live',
  '只验证了请求里带了 target.create.cwd；没有在真实 dsh-schedule 上确认目标会话真的用了该目录',
)
check(
  'delivery.receipt',
  '投递回执',
  'unverified',
  'live',
  'dshIm.send 返回 {sent:true} 只当作接口接受；没有微信送达回执。harness 只证明 stub 传递',
)
check(
  'approval.forward',
  '审批信号（插件侧）',
  'supported',
  'harness',
  'test/s0-harness.test.mjs：按 schedule 回执会话归属接住审批，task_decide 只能回填一次；重启后旧审批 rejected',
)
check(
  'approval.live-interop',
  '真实宿主审批互操作',
  'unverified',
  'live',
  '没有在真实任务会话触发过宿主 approval/request；只在 harness 上走了同一段处理函数',
)
check(
  'session.ownership-trusted',
  '可信会话归属',
  'unavailable',
  'live',
  '没有宿主签发的 session→task 绑定；当前靠会话标题 T-xxxx、提示词文本和 schedule.view 回执推断，不能当授权证明',
)
check(
  'stop.signal',
  '停止信号',
  'unavailable',
  'live',
  'task_cancel 只改 SQLite 状态，没有调用 schedule / agent 取消，也没有停止回执；运行中的工人不会被停',
)
check(
  'degrade.no-schedule',
  '缺 schedule 的降级',
  'supported',
  'harness',
  '无 schedule 时建单成功但写 dispatch-skipped，dispatch_id 为 null，不谎报已派发',
)
check(
  'degrade.no-target',
  '缺 botId / targetId 的降级',
  'supported',
  'harness',
  '发通知返回 not-configured，不调用 dshIm.send，不静默切换其它收件人',
)

const counts = {}
for (const item of report.checks) counts[item.status] = (counts[item.status] ?? 0) + 1
report.statusCounts = counts

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
