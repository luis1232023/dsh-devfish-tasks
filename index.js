/**
 * @local/dsh-devfish-tasks
 *
 * 把微信当成「任务信箱」而不是对话窗口：
 *   - 任务与原始消息落在本机 SQLite（node:sqlite，零原生依赖）
 *   - 对外只暴露 task_* 工具，供登记员 / 工人会话使用
 *   - 成功完成进摘要队列定时汇总；失败/审批/看门狗经 @xmanrui/dsh-im 即时提醒
 *
 * 本文件不修改 dsh-im；只消费它的公开服务 ctx.dshIm.send()。
 */
import { basename, dirname, join } from 'node:path'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { randomBytes, randomUUID } from 'node:crypto'
import { buildRoutingPrompt } from './lib/routing.mjs'
import {
  clipText,
  composeDigest,
  isQuietAt,
  parseClockMinutes,
} from './lib/notification-format.mjs'
import { createMemoryStore, MEMORY_SCHEMA } from './lib/memory-store.mjs'
import {
  POLICY_VERSION,
  composeImmediate,
  decideNotification,
} from './lib/notification-policy.mjs'
import { formatInsights, summarizeInsights } from './lib/insights.mjs'
import { batchKeyOf, planSoonEntry } from './lib/delivery/batch.mjs'
import {
  OUTBOX_OUTCOME,
  OUTBOX_STATUS,
  classifyDeliveryError,
  classifyDeliveryResult,
  retryDelaySeconds,
} from './lib/delivery/outbox.mjs'
import {
  captureRunCandidate,
  prepareRunWorktree,
  resolveRepositoryBase,
} from './lib/execution/git-workspaces.mjs'

/**
 * 解析 dsh 自带的 @deepseek-ai/dsh-tools。
 *
 * 链接安装的插件不在 dsh 安装目录内，Node 的常规向上查找找不到它；
 * 先试裸模块名（profile 内安装时可用），失败则按 DSH 安装布局回退。
 */
async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools')
    if (typeof mod.defineTool === 'function') return mod.defineTool
  } catch {
    // 继续尝试安装目录
  }
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(join(process.env.DSH_INSTALL_DIR, '..', 'dsh-tools', 'lib', 'index.js'))
  }
  const resourcesPath = process.resourcesPath ?? join(dirname(process.execPath), 'resources')
  candidates.push(join(
    resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js',
  ))

  for (const candidate of candidates) {
    try {
      const mod = await import(pathToFileURL(candidate).href)
      if (typeof mod.defineTool === 'function') return mod.defineTool
    } catch {
      // 换下一个候选
    }
  }
  throw new Error(
    '[@local/dsh-devfish-tasks] 无法加载 @deepseek-ai/dsh-tools；'
    + `已尝试裸模块名与：${candidates.join(' | ')}`,
  )
}

const defineTool = await loadDefineTool()

/** tools 是硬依赖；dshIm 为可选，缺失时插件仍可管理任务，只是不发微信通知。 */
export const inject = ['tools']

/** dsh-im 中微信通道的 adapter channel 标识。 */
const WECHAT_CHANNEL = 'weixin'

/** 任务状态；唯一的合法取值集合。 */
const STATUS = Object.freeze({
  proposed: 'proposed', // 自动分拣出的草稿，等用户确认；不派发
  pending: 'pending',
  running: 'running',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
})

const VALID_STATUS = new Set(Object.values(STATUS))

/**
 * 所有工具都以字符串为规范输出：模型看到的是可读文本，UI 层后续直接查库，
 * 不依赖工具输出的结构化形状。
 */
const STRING_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

/** 构造一个字符串输出的工具定义。 */
function stringTool(spec) {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: STRING_OUTPUT,
    execute: spec.execute,
  })
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT    NOT NULL,
  channel     TEXT,
  session_id  TEXT,
  thread_key  TEXT,
  sender      TEXT,
  raw_text    TEXT,
  task_id     INTEGER,
  event_id    TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_at ON messages(at);

CREATE TABLE IF NOT EXISTS tasks (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at        TEXT    NOT NULL,
  updated_at        TEXT    NOT NULL,
  thread_key        TEXT,
  origin_message_id INTEGER,
  title             TEXT    NOT NULL,
  body              TEXT,
  kind              TEXT,
  priority          INTEGER NOT NULL DEFAULT 0,
  status            TEXT    NOT NULL DEFAULT 'pending',
  -- 比 status 更细的运行时状态：working / waiting-approval；可空
  state             TEXT,
  heartbeat_at      TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  lease_until       TEXT,
  worker_id         TEXT,
  parent_id         INTEGER,
  context_json      TEXT,
  result_summary    TEXT,
  result_path       TEXT,
  error             TEXT,
  dispatch_id       TEXT,
  attachments_json  TEXT,
  claim_token       TEXT,
  worker_session_id TEXT,
  dispatch_state    TEXT,
  dispatch_checked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority DESC, id);

CREATE TABLE IF NOT EXISTS task_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     INTEGER NOT NULL,
  at          TEXT    NOT NULL,
  from_status TEXT,
  to_status   TEXT    NOT NULL,
  note        TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, id);

-- S1 01.4：无法证明来自当前执行者的完成/失败回报只记待核对，不推进任务状态。
CREATE TABLE IF NOT EXISTS task_pending_reports (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL,
  at           TEXT    NOT NULL,
  kind         TEXT    NOT NULL,
  reason       TEXT    NOT NULL,
  payload_json TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_pending_reports_task ON task_pending_reports(task_id, id);

-- ---- S2 02.1：执行权内核（Task 可多次 Run；Run 有 revision/epoch/租约） ----
CREATE TABLE IF NOT EXISTS assistant_task_control (
  task_id       INTEGER PRIMARY KEY,
  revision      INTEGER NOT NULL DEFAULT 1,
  epoch         INTEGER NOT NULL DEFAULT 0,
  phase         TEXT    NOT NULL DEFAULT 'pending',
  last_input_seq INTEGER NOT NULL DEFAULT 0,
  repo_id       TEXT,
  repo_path     TEXT,
  target_ref    TEXT,
  base_sha      TEXT,
  updated_at    TEXT    NOT NULL
);

-- 按插件配置 modelPolicy 在任务创建时自动选中的模型快照（之后改配置不影响已有任务）。
CREATE TABLE IF NOT EXISTS assistant_task_models (
  task_id           INTEGER PRIMARY KEY,
  provider          TEXT    NOT NULL,
  model             TEXT    NOT NULL,
  reasoning_effort  TEXT,
  source            TEXT    NOT NULL,
  selected_at       TEXT    NOT NULL
);

-- 任务来源快照（通道中立）：task_origin 只记录「从哪来」；回复目标 target id 留给后续多通道投递接线。
CREATE TABLE IF NOT EXISTS assistant_task_sources (
  task_id           INTEGER PRIMARY KEY,
  channel           TEXT    NOT NULL,          -- canonical: weixin / feishu / ...
  bot_id            TEXT,
  conversation_key  TEXT,
  chat_type         TEXT,
  chat_id           TEXT,
  thread_id         TEXT,
  sender_id         TEXT,
  sender_name       TEXT,
  source_session_id TEXT,
  reply_target_id   TEXT,                      -- 预留：后续 dsh-im 主动投递 target alias
  source_kind       TEXT    NOT NULL DEFAULT 'captured', -- dsh-im / raw-text / legacy / default
  captured_at       TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_task_sources_channel ON assistant_task_sources(channel);

-- S4：任务交付的验证记录（基线/候选补丁/检查/未覆盖项；同任务保留历次）
CREATE TABLE IF NOT EXISTS assistant_task_verifications (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id               INTEGER NOT NULL,
  run_id                TEXT,
  verification_status   TEXT    NOT NULL DEFAULT 'unverified',
  summary               TEXT,
  checks_json           TEXT    NOT NULL DEFAULT '[]',
  uncovered_json        TEXT    NOT NULL DEFAULT '[]',
  baseline_failure      TEXT,
  base_sha              TEXT,
  head_sha              TEXT,
  branch_ref            TEXT,
  worktree_path         TEXT,
  created_at            TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_verification_task ON assistant_task_verifications(task_id, id);

-- S4：跨天承诺与回访（工作完成与按约通知分别结算）
CREATE TABLE IF NOT EXISTS assistant_commitments (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id           INTEGER,
  title             TEXT    NOT NULL,
  detail            TEXT,
  owner_id          TEXT    NOT NULL DEFAULT 'local',
  due_at            TEXT    NOT NULL,
  timezone          TEXT    NOT NULL DEFAULT 'Asia/Shanghai',
  check_at          TEXT,
  fallback_channel  TEXT,
  state             TEXT    NOT NULL DEFAULT 'pending',
  outbox_id         INTEGER,
  notified_at       TEXT,
  fulfilled_at      TEXT,
  created_at        TEXT    NOT NULL,
  updated_at        TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_commitments_due ON assistant_commitments(state, due_at);

CREATE TABLE IF NOT EXISTS assistant_runs (
  run_id        TEXT    PRIMARY KEY,
  task_id       INTEGER NOT NULL,
  revision      INTEGER NOT NULL DEFAULT 1,
  epoch         INTEGER NOT NULL,
  state         TEXT    NOT NULL,
  claim_token   TEXT,
  session_id    TEXT,
  schedule_id   TEXT,
  repo_id       TEXT,
  target_ref    TEXT,
  base_sha      TEXT,
  branch_ref    TEXT,
  worktree_path TEXT,
  head_sha      TEXT,
  diff_digest   TEXT,
  lease_until_ms INTEGER,
  consumed_seq  INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL,
  finished_at   TEXT,
  UNIQUE(task_id, epoch)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_assistant_single_active_run
  ON assistant_runs(task_id) WHERE state IN ('reserved','bound','active','stopping','verifying');
CREATE INDEX IF NOT EXISTS idx_assistant_runs_task ON assistant_runs(task_id, epoch);
CREATE INDEX IF NOT EXISTS idx_assistant_runs_session ON assistant_runs(session_id);

CREATE TABLE IF NOT EXISTS assistant_resource_leases (
  resource_key  TEXT    PRIMARY KEY,
  owner_run_id  TEXT    NOT NULL,
  task_id       INTEGER,
  epoch         INTEGER,
  expires_at_ms INTEGER NOT NULL,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_leases_expiry ON assistant_resource_leases(expires_at_ms);

CREATE TABLE IF NOT EXISTS assistant_run_inputs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL,
  run_id       TEXT,
  seq          INTEGER NOT NULL,
  text         TEXT    NOT NULL,
  source       TEXT,
  status       TEXT    NOT NULL DEFAULT 'pending',
  created_at   TEXT    NOT NULL,
  consumed_at  TEXT,
  UNIQUE(task_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_assistant_run_inputs_run ON assistant_run_inputs(run_id, seq);

-- S2：从 DSH Session 的 assistant/message.usage 逐条投影，按 (session_id, event_seq) 幂等去重。
CREATE TABLE IF NOT EXISTS assistant_run_usage_events (
  session_id          TEXT    NOT NULL,
  event_seq           INTEGER NOT NULL,
  run_id              TEXT,
  task_id             INTEGER,
  at                  TEXT,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens    INTEGER NOT NULL DEFAULT 0,
  total_tokens        INTEGER NOT NULL DEFAULT 0,
  provider            TEXT,
  model               TEXT,
  captured_at         TEXT NOT NULL,
  PRIMARY KEY (session_id, event_seq)
);
CREATE INDEX IF NOT EXISTS idx_assistant_usage_task ON assistant_run_usage_events(task_id);
CREATE INDEX IF NOT EXISTS idx_assistant_usage_run ON assistant_run_usage_events(run_id);

CREATE TABLE IF NOT EXISTS assistant_commands (
  command_id   TEXT    PRIMARY KEY,
  task_id      INTEGER,
  payload_json TEXT,
  result_json  TEXT,
  created_at   TEXT    NOT NULL
);

-- ---- S2 02.3：Git 仓库注册、分支/worktree 与集成合并队列 ----
CREATE TABLE IF NOT EXISTS assistant_repositories (
  repo_id                 TEXT    PRIMARY KEY,
  root_path               TEXT    NOT NULL,
  common_git_dir          TEXT    NOT NULL,
  integration_ref         TEXT,
  allowed_integration_refs TEXT   NOT NULL DEFAULT '[]',
  protected_refs          TEXT    NOT NULL DEFAULT '[]',
  branch_prefix           TEXT    NOT NULL DEFAULT 'assistant/',
  integration_mode        TEXT    NOT NULL DEFAULT 'merge',
  push_policy             TEXT    NOT NULL DEFAULT 'confirm',
  enabled                 INTEGER NOT NULL DEFAULT 1,
  created_at              TEXT    NOT NULL,
  updated_at              TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS assistant_integration_queue (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id        TEXT    NOT NULL,
  target_ref     TEXT    NOT NULL,
  task_id        INTEGER,
  run_id         TEXT,
  source_ref     TEXT    NOT NULL,
  base_sha       TEXT,
  head_sha       TEXT,
  diff_digest    TEXT,
  state          TEXT    NOT NULL DEFAULT 'pending',
  merged_head_sha TEXT,
  error          TEXT,
  artifact_path  TEXT,
  created_at     TEXT    NOT NULL,
  updated_at     TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_integration_queue_target
  ON assistant_integration_queue(repo_id, target_ref, state, id);
CREATE TABLE IF NOT EXISTS assistant_integration_approvals (
  queue_id   INTEGER PRIMARY KEY,
  code       TEXT NOT NULL UNIQUE,
  state      TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  used_at    TEXT
);

-- S2 02.4：一次性审批，绑定当前 Run/epoch/revision 与代码基线/候选头/diff。
CREATE TABLE IF NOT EXISTS assistant_approvals (
  request_id      TEXT PRIMARY KEY,
  code            TEXT NOT NULL UNIQUE,
  task_id         INTEGER NOT NULL,
  run_id          TEXT,
  epoch           INTEGER,
  revision        INTEGER,
  tool_name       TEXT,
  reason          TEXT,
  branch_ref      TEXT,
  base_sha        TEXT,
  head_sha        TEXT,
  diff_digest     TEXT,
  state           TEXT NOT NULL DEFAULT 'pending',
  created_at      TEXT NOT NULL,
  expires_at_ms   INTEGER NOT NULL,
  decided_at      TEXT,
  decision_source TEXT
);
CREATE INDEX IF NOT EXISTS idx_assistant_approvals_task ON assistant_approvals(task_id, state);

-- 统一发件箱（S1 01.2）：每次外发先登记一条 intent，再领取发送、回填结果。
-- status: pending(待发/待重试) → sending → accepted | failed | unknown | blocked
CREATE TABLE IF NOT EXISTS outbox (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     INTEGER,
  text        TEXT    NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_at     TEXT    NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'pending',
  last_error  TEXT,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  purpose     TEXT    NOT NULL DEFAULT 'legacy',
  idempotency_key TEXT,
  attempt_id  TEXT,
  accepted_at TEXT,
  unknown_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(status, next_at);

-- 批次成员：一次外发可能对应多条 notification_decisions / 队列行，回填按决定 ID 精确进行。
CREATE TABLE IF NOT EXISTS outbox_items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  outbox_id   INTEGER NOT NULL,
  task_id     INTEGER,
  decision_id INTEGER,
  queue_kind  TEXT,
  queue_id    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbox_items_outbox ON outbox_items(outbox_id);
CREATE INDEX IF NOT EXISTS idx_outbox_items_decision ON outbox_items(decision_id);

-- 每次领取发送都登记一次 attempt；超时/中断的 attempt 记为 unknown，不重发。
CREATE TABLE IF NOT EXISTS outbox_attempts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id  TEXT    NOT NULL UNIQUE,
  outbox_id   INTEGER NOT NULL,
  attempt_no  INTEGER NOT NULL,
  started_at  TEXT    NOT NULL,
  finished_at TEXT,
  outcome     TEXT,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_attempts_outbox ON outbox_attempts(outbox_id);

-- 成功完成摘要队列：不再每完成一个任务就打断微信；定时合成后一次发送
CREATE TABLE IF NOT EXISTS digest_queue (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL UNIQUE,
  created_at   TEXT    NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'pending',
  delivered_at TEXT,
  outbox_id    INTEGER,
  decision_id  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_digest_due ON digest_queue(status, created_at);

-- 短窗合并队列：用户正在等的普通结果，几分钟内合并成一条进展，不逐条刷屏。
-- S1 01.1 起按固定窗口批次发送：batch_id 指向 soon_batches（旧库由迁移补列）。
CREATE TABLE IF NOT EXISTS soon_queue (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL UNIQUE,
  created_at   TEXT    NOT NULL,
  not_before   TEXT    NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'pending',
  delivered_at TEXT,
  outbox_id    INTEGER,
  batch_id     INTEGER,
  decision_id  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_soon_due ON soon_queue(status, not_before);

-- S1 01.1 固定窗口批次：首项到达开窗，后来同类项只加入，不推迟 closes_at。
-- status: open（可加入）→ closed（到期/满批，待发）→ sent | queued
CREATE TABLE IF NOT EXISTS soon_batches (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_key    TEXT    NOT NULL,
  opened_at    TEXT    NOT NULL,
  closes_at    TEXT    NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'open',
  item_count   INTEGER NOT NULL DEFAULT 0,
  closed_at    TEXT,
  delivered_at TEXT,
  outbox_id    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_soon_batches_open ON soon_batches(batch_key, status, closes_at);
CREATE INDEX IF NOT EXISTS idx_soon_batches_due ON soon_batches(status, closes_at);
`

function nowIso() {
  return new Date().toISOString()
}

function plusMinutesIso(minutes) {
  return new Date(Date.now() + minutes * 60_000).toISOString()
}

function plusSecondsIso(seconds) {
  return new Date(Date.now() + seconds * 1000).toISOString()
}

/** T-0007 形式的对外编号。 */
function codeOf(id) {
  return `T-${String(id).padStart(4, '0')}`
}

/** 接受 T-7 / T-0007 / 7，返回数据库整数 id；非法返回 null。 */
function idOf(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw
  if (typeof raw !== 'string') return null
  const digits = raw.trim().replace(/^T-?/i, '')
  if (!/^\d+$/.test(digits)) return null
  const id = Number(digits)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function normalizeModelSelection(raw) {
  if (!raw || typeof raw !== 'object') return null
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (!provider || !model) return null
  const selection = { provider, model }
  if (typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()) {
    selection.reasoningEffort = raw.reasoningEffort.trim()
  }
  return selection
}

/** 按插件配置 modelPolicy.rules 顺序匹配任务 kind / priority；没匹配上返回 null（继承 DSH 默认模型）。 */
function resolveTaskModelSelection(policy, { kind = null, priority = 0 } = {}) {
  if (!policy || typeof policy !== 'object') return null
  const taskKind = typeof kind === 'string' ? kind.trim().toLowerCase() : ''
  const taskPriority = Number.isFinite(Number(priority)) ? Number(priority) : 0
  const rules = Array.isArray(policy.rules) ? policy.rules : []
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    if (!rule || typeof rule !== 'object') continue
    const when = rule.when && typeof rule.when === 'object' ? rule.when : {}
    const wantedKinds = typeof when.kind === 'string' ? [when.kind] : (Array.isArray(when.kind) ? when.kind : [])
    if (wantedKinds.length > 0) {
      const normalizedKinds = wantedKinds.filter((item) => typeof item === 'string').map((item) => item.trim().toLowerCase())
      if (!taskKind || !normalizedKinds.includes(taskKind)) continue
    }
    if (when.minPriority !== undefined) {
      const min = Number(when.minPriority)
      if (!Number.isFinite(min) || taskPriority < min) continue
    }
    const selection = normalizeModelSelection(rule)
    if (selection) return { ...selection, source: `rule:${index + 1}` }
  }
  return null
}

/** 校验并规整 modelPolicy 配置（供 Config 页面保存用）。 */
function normalizeModelPolicy(raw) {
  if (raw === null || raw === undefined) return { ok: true, policy: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'modelPolicy 必须是对象或 null' }
  const rules = []
  const rawRules = Array.isArray(raw.rules) ? raw.rules : []
  if (rawRules.length > 50) return { ok: false, error: 'modelPolicy.rules 最多 50 条' }
  for (let index = 0; index < rawRules.length; index += 1) {
    const rawRule = rawRules[index]
    if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
      return { ok: false, error: `规则 ${index + 1} 必须是对象` }
    }
    const selection = normalizeModelSelection(rawRule)
    if (!selection) return { ok: false, error: `规则 ${index + 1} 缺 provider 或 model` }
    const rawWhen = rawRule.when && typeof rawRule.when === 'object' && !Array.isArray(rawRule.when) ? rawRule.when : {}
    const when = {}
    if (rawWhen.kind !== undefined) {
      const values = Array.isArray(rawWhen.kind) ? rawWhen.kind : [rawWhen.kind]
      const kinds = [...new Set(values
        .filter((value) => typeof value === 'string')
        .map((value) => value.trim().toLowerCase()).filter(Boolean))]
      if (values.some((value) => typeof value !== 'string') || values.length === 0 || kinds.length === 0) {
        return { ok: false, error: `规则 ${index + 1} 的 when.kind 必须是非空字符串或字符串数组` }
      }
      when.kind = kinds.length === 1 ? kinds[0] : kinds
    }
    if (rawWhen.minPriority !== undefined) {
      const minPriority = Number(rawWhen.minPriority)
      if (!Number.isFinite(minPriority)) return { ok: false, error: `规则 ${index + 1} 的 when.minPriority 必须是数字` }
      when.minPriority = minPriority
    }
    if (Object.keys(when).length === 0) {
      return { ok: false, error: `规则 ${index + 1} 至少要设置 kind 或 minPriority` }
    }
    rules.push({ when, ...selection })
  }
  if (raw.default !== null && raw.default !== undefined) {
    return { ok: false, error: '默认模型由 DSH 管理，modelPolicy 不需要配置 default' }
  }
  if (rules.length === 0) return { ok: true, policy: null }
  return { ok: true, policy: { rules } }
}

const VERIFICATION_STATUSES = new Set(['passed', 'failed', 'partial', 'unverified'])

/** 默认分类路由：开发类合并成完成摘要；调研/确认/命令等完成后即时汇报（硬信号优先）。 */
const DEFAULT_BATCH_TASK_KINDS = new Set(['code', 'test', 'refactor', 'design', 'git', 'update', 'release', 'dev', 'development'])
const DEFAULT_IMMEDIATE_TASK_KINDS = new Set(['research', 'analysis', 'command', 'confirm', 'confirmation', 'check', 'verify', 'review', 'ops'])

/** S4：规整 task_finish 的验证证据；未提供时返回 null（旧任务保持兼容）。 */
function normalizeVerificationArgs(args = {}) {
  if (args.verificationStatus === undefined && args.verificationSummary === undefined
    && args.verificationChecks === undefined && args.baselineFailure === undefined) return null
  const requested = typeof args.verificationStatus === 'string' ? args.verificationStatus.trim().toLowerCase() : ''
  const status = VERIFICATION_STATUSES.has(requested) ? requested : 'unverified'
  const checks = []
  if (Array.isArray(args.verificationChecks)) {
    for (const raw of args.verificationChecks.slice(0, 50)) {
      if (!raw || typeof raw !== 'object') continue
      const text = (key, max = 200) => (raw[key] === undefined || raw[key] === null ? null : String(raw[key]).slice(0, max))
      const int = (key) => (Number.isInteger(raw[key]) ? raw[key] : (Number.isFinite(Number(raw[key])) && raw[key] !== '' && raw[key] !== null ? Math.trunc(Number(raw[key])) : null))
      checks.push({
        name: text('name', 120) ?? '检查', status: text('status', 32) ?? null,
        command: text('command', 300), exitCode: int('exitCode'),
        passed: int('passed'), failed: int('failed'), skipped: int('skipped'),
        durationMs: Number.isFinite(Number(raw.durationMs)) ? Number(raw.durationMs) : null,
        note: text('note', 500),
      })
    }
  }
  const uncovered = Array.isArray(args.verificationUncovered)
    ? args.verificationUncovered.filter((item) => typeof item === 'string' && item.trim()).slice(0, 30).map((item) => item.trim().slice(0, 300))
    : []
  return {
    status,
    summary: typeof args.verificationSummary === 'string' ? args.verificationSummary.trim().slice(0, 1000) : null,
    checks,
    uncovered,
    baselineFailure: typeof args.baselineFailure === 'string' ? args.baselineFailure.trim().slice(0, 1000) : null,
  }
}

function resolveDshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function apply(ctx, config = {}) {
  const dbPath = config.dbPath || join(resolveDshHome(), 'integrations', 'dsh-tasks', 'tasks.db')
  const botId = typeof config.botId === 'string' ? config.botId.trim() : ''
  const targetId = typeof config.targetId === 'string' ? config.targetId.trim() : ''
  const defaultLeaseMinutes = Number.isFinite(config.leaseMinutes) && config.leaseMinutes > 0
    ? config.leaseMinutes
    : 30
  // 工人会话 id：卡片上「看工人会话」按钮跳转用；不知道就留空，按钮不显示。
  const workerSessionId = typeof config.workerSessionId === 'string' ? config.workerSessionId.trim() : ''

  // ---- 任务派发：每个新任务开一个独立会话（1 任务 = 1 会话，天然并行） ----
  const dispatchEnabled = config.dispatch !== false
  const dispatchDelaySeconds = Number.isInteger(config.dispatchDelaySeconds) && config.dispatchDelaySeconds >= 1
    ? config.dispatchDelaySeconds
    : 2
  const dispatchPreset = typeof config.dispatchPreset === 'string' && config.dispatchPreset.trim()
    ? config.dispatchPreset.trim()
    : 'standard'
  const dispatchCwd = typeof config.dispatchCwd === 'string' && config.dispatchCwd.trim()
    ? config.dispatchCwd.trim()
    : ''
  // 任务级自动模型策略：只在 task_create 时按 kind / priority 选一次并快照；不提供手工选择。
  const taskModelPolicy = config.modelPolicy && typeof config.modelPolicy === 'object' ? config.modelPolicy : null
  // S1 01.5：后台只查“未绑定会话”的活跃任务，列表请求不再逐条问调度。
  const dispatchLookupSeconds = Number.isFinite(config.dispatchLookupSeconds) && config.dispatchLookupSeconds >= 0.05
    ? config.dispatchLookupSeconds
    : 30
  const dispatchLookupLimit = Number.isInteger(config.dispatchLookupLimit) && config.dispatchLookupLimit > 0
    ? config.dispatchLookupLimit
    : 5
  // 每 Run worktree 根目录；仓库由任务的 repoPath 目录在运行时识别，不读插件级仓库注册表。
  const worktreesRoot = typeof config.worktreesRoot === 'string' && config.worktreesRoot.trim()
    ? config.worktreesRoot.trim()
    : join(resolveDshHome(), 'worktrees', 'dsh-devfish-tasks')

  // 是否允许工人修改 myprojects 下的仓库代码（默认只读）。开启后仍须守 dev 分支流与 master 合并规则（仅在用户明确指定时合并并 push）。
  const allowRepoWrites = config.allowRepoWrites === true

  // P0：投递重试。失败进 outbox，按 30s/60s/120s 退避，最多 3 次。
  const notifyRetryEnabled = config.notifyRetry !== false
  const notifyRetryMax = Number.isInteger(config.notifyRetryMax) && config.notifyRetryMax > 0
    ? config.notifyRetryMax
    : 3
  const notifyRetryBaseSeconds = Number.isInteger(config.notifyRetryBaseSeconds) && config.notifyRetryBaseSeconds >= 5
    ? config.notifyRetryBaseSeconds
    : 30
  const notifyRetrySweepSeconds = Number.isInteger(config.notifyRetrySweepSeconds) && config.notifyRetrySweepSeconds >= 1
    ? config.notifyRetrySweepSeconds
    : 15
  const commitmentSweepSeconds = Number.isFinite(config.commitmentSweepSeconds) && config.commitmentSweepSeconds >= 1
    ? Math.floor(config.commitmentSweepSeconds)
    : 30

  // 默认直接回答 / 明确执行请求直接建任务；只有显式 triageRequireConfirm:true 才保留兼容的拟建确认。
  const triageConfirmEnabled = config.triageRequireConfirm === true
  const proposalTtlMinutes = Number.isFinite(config.proposalTtlMinutes) && config.proposalTtlMinutes > 0
    ? config.proposalTtlMinutes
    : 120
  const proposalSweepSeconds = Number.isFinite(config.proposalSweepSeconds) && config.proposalSweepSeconds >= 0.05
    ? config.proposalSweepSeconds
    : 60

  // 成功完成默认进入摘要队列（约 2 小时汇总一次，夜间安静）。失败/审批/看门狗仍即时提醒。
  const digestEnabled = config.digestNotifications !== false
  const digestIntervalMinutes = Number.isFinite(config.digestIntervalMinutes) && config.digestIntervalMinutes >= 0
    ? config.digestIntervalMinutes
    : 120
  const digestSweepSeconds = Number.isFinite(config.digestSweepSeconds) && config.digestSweepSeconds >= 0.05
    ? config.digestSweepSeconds
    : 30
  const digestMaxItems = Number.isInteger(config.digestMaxItems) && config.digestMaxItems > 0
    ? config.digestMaxItems
    : 5
  const digestSummaryChars = Number.isInteger(config.digestSummaryChars) && config.digestSummaryChars > 0
    ? config.digestSummaryChars
    : 160
  const quietBoundary = (raw, fallback) => {
    if (raw === '' || raw === false || raw === null) return null
    const parsed = parseClockMinutes(raw)
    return parsed === null ? fallback : parsed
  }
  const digestQuietStart = quietBoundary(config.digestQuietStart, 22 * 60 + 30)
  const digestQuietEnd = quietBoundary(config.digestQuietEnd, 8 * 60)
  const digestQuietEnabled = digestQuietStart !== null && digestQuietEnd !== null
    && digestQuietStart !== digestQuietEnd

  // 通知策略闸门：例行成功默认进摘要；需要用户行动/生产影响/不确定 → 即时；
  // 用户正在等的普通结果 → 短窗合并；明确无变化 → 归档不推送。
  const soonCoalesceSeconds = Number.isFinite(config.soonCoalesceSeconds) && config.soonCoalesceSeconds >= 0
    ? config.soonCoalesceSeconds
    : 120
  const soonSweepSeconds = Number.isFinite(config.soonSweepSeconds) && config.soonSweepSeconds >= 0.05
    ? config.soonSweepSeconds
    : 5
  const soonMaxItems = Number.isInteger(config.soonMaxItems) && config.soonMaxItems > 0
    ? config.soonMaxItems
    : 5
  const soonQuietStart = quietBoundary(config.digestQuietStart, 22 * 60 + 30)
  const soonQuietEnd = quietBoundary(config.digestQuietEnd, 8 * 60)
  const soonQuietEnabled = soonQuietStart !== null && soonQuietEnd !== null
    && soonQuietStart !== soonQuietEnd

  // P1：同标题未完成任务去重，避免连发同一个命令建出一堆任务。
  const dedupeEnabled = config.dedupe !== false
  const dedupeWindowMinutes = Number.isInteger(config.dedupeWindowMinutes) && config.dedupeWindowMinutes > 0
    ? config.dedupeWindowMinutes
    : 10

  // 附件暂存目录：必须落在工人会话的工作区内，否则工人读不到（越界会触发审批）。
  const attachmentsRoot = typeof config.attachmentsRoot === 'string' && config.attachmentsRoot.trim()
    ? config.attachmentsRoot.trim()
    : join(dispatchCwd || dirname(dbPath), '.tmp', 'wechat-tasks')

  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(SCHEMA)
  db.exec(MEMORY_SCHEMA)
  const assistantRunColumns = db.prepare('PRAGMA table_info(assistant_runs)').all().map((column) => column.name)
  for (const [column, definition] of [
    ['head_sha', 'TEXT'],
    ['diff_digest', 'TEXT'],
  ]) {
    if (!assistantRunColumns.includes(column)) db.exec(`ALTER TABLE assistant_runs ADD COLUMN ${column} ${definition}`)
  }
  const taskControlColumns = db.prepare('PRAGMA table_info(assistant_task_control)').all().map((column) => column.name)
  if (!taskControlColumns.includes('repo_path')) db.exec('ALTER TABLE assistant_task_control ADD COLUMN repo_path TEXT')
  const integrationQueueColumns = db.prepare('PRAGMA table_info(assistant_integration_queue)').all().map((column) => column.name)
  if (!integrationQueueColumns.includes('artifact_path')) {
    db.exec('ALTER TABLE assistant_integration_queue ADD COLUMN artifact_path TEXT')
  }
  // 迁移：早期库没有 event_id，用 ALTER 补齐后再建唯一索引（幂等）。
  const messageColumns = db.prepare('PRAGMA table_info(messages)').all().map((column) => column.name)
  if (!messageColumns.includes('event_id')) {
    db.exec('ALTER TABLE messages ADD COLUMN event_id TEXT')
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_event ON messages(event_id)')
  const taskColumns = db.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name)
  if (!taskColumns.includes('dispatch_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN dispatch_id TEXT')
  }
  if (!taskColumns.includes('attachments_json')) {
    db.exec('ALTER TABLE tasks ADD COLUMN attachments_json TEXT')
  }
  if (!taskColumns.includes('state')) {
    db.exec('ALTER TABLE tasks ADD COLUMN state TEXT')
  }
  if (!taskColumns.includes('heartbeat_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN heartbeat_at TEXT')
  }
  if (!taskColumns.includes('claim_token')) {
    db.exec('ALTER TABLE tasks ADD COLUMN claim_token TEXT')
  }
  // S1 01.5：持久化真实会话映射和派发状态，列表只读本地投影。
  for (const [column, definition] of [
    ['worker_session_id', 'TEXT'],
    ['dispatch_state', 'TEXT'],
    ['dispatch_checked_at', 'TEXT'],
  ]) {
    if (!taskColumns.includes(column)) db.exec(`ALTER TABLE tasks ADD COLUMN ${column} ${definition}`)
  }
  // S1 01.1：旧库的 soon_queue 没有 batch_id，补列；旧 pending 行归入固定窗口批次。
  // 已 sent / queued 的历史行保持原样，不重发。
  const soonColumns = db.prepare('PRAGMA table_info(soon_queue)').all().map((column) => column.name)
  if (!soonColumns.includes('batch_id')) {
    db.exec('ALTER TABLE soon_queue ADD COLUMN batch_id INTEGER')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_soon_queue_batch ON soon_queue(batch_id, status)')
  migrateLegacySoonQueue()
  // S1 01.2：按决定 ID 精确回填需要的列，以及发件箱新增字段（旧库幂等补列）。
  const soonColumnsS12 = db.prepare('PRAGMA table_info(soon_queue)').all().map((column) => column.name)
  if (!soonColumnsS12.includes('decision_id')) {
    db.exec('ALTER TABLE soon_queue ADD COLUMN decision_id INTEGER')
  }
  const digestColumns = db.prepare('PRAGMA table_info(digest_queue)').all().map((column) => column.name)
  if (!digestColumns.includes('decision_id')) {
    db.exec('ALTER TABLE digest_queue ADD COLUMN decision_id INTEGER')
  }
  const outboxColumns = db.prepare('PRAGMA table_info(outbox)').all().map((column) => column.name)
  const outboxNewColumns = [
    ['purpose', "TEXT NOT NULL DEFAULT 'legacy'"],
    ['idempotency_key', 'TEXT'],
    ['attempt_id', 'TEXT'],
    ['accepted_at', 'TEXT'],
    ['unknown_at', 'TEXT'],
  ]
  for (const [name, definition] of outboxNewColumns) {
    if (!outboxColumns.includes(name)) db.exec(`ALTER TABLE outbox ADD COLUMN ${name} ${definition}`)
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_idem ON outbox(idempotency_key) WHERE idempotency_key IS NOT NULL')

  // S1 01.3：记忆按 owner + scope + type + key 定位；旧唯一索引只按 key，会把别的项目错误 supersede。
  const memoryColumns = db.prepare('PRAGMA table_info(memory_items)').all().map((column) => column.name)
  if (!memoryColumns.includes('owner_id')) {
    db.exec("ALTER TABLE memory_items ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'local'")
  }
  db.exec('DROP INDEX IF EXISTS idx_memory_active_key')
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_active_scope_key
           ON memory_items(owner_id, scope, type, key) WHERE status = 'active'`)
  const evidenceColumns = db.prepare('PRAGMA table_info(memory_evidence)').all().map((column) => column.name)
  if (!evidenceColumns.includes('evidence_key')) {
    db.exec('ALTER TABLE memory_evidence ADD COLUMN evidence_key TEXT')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_evidence_key ON memory_evidence(memory_id, evidence_key)')
  db.exec(`UPDATE memory_evidence SET evidence_key = 'ref:' || source_ref
           WHERE evidence_key IS NULL AND source_ref IS NOT NULL AND source_ref <> ''`)
  // S3：通知决策记录命中的记忆规则与可回放原因（旧库幂等补列）。
  const decisionColumnsS3 = db.prepare('PRAGMA table_info(notification_decisions)').all().map((column) => column.name)
  for (const [name, definition] of [
    ['memory_rule_id', 'INTEGER'],
    ['memory_revision', 'INTEGER'],
    ['reason_codes', 'TEXT'],
    ['baseline_level', 'TEXT'],
  ]) {
    if (!decisionColumnsS3.includes(name)) db.exec(`ALTER TABLE notification_decisions ADD COLUMN ${name} ${definition}`)
  }
  // S4/S5 通道中性来源：旧的 'wechat' 统一为 dsh-im 的 'weixin'；历史任务从来源消息回填任务来源快照。
  db.exec("UPDATE messages SET channel = 'weixin' WHERE lower(coalesce(channel, '')) = 'wechat'")
  db.exec(`
    INSERT OR IGNORE INTO assistant_task_sources
      (task_id, channel, source_session_id, source_kind, captured_at)
    SELECT t.id,
           CASE lower(coalesce(m.channel, ''))
             WHEN 'wechat' THEN 'weixin'
             WHEN '' THEN 'weixin'
             ELSE lower(m.channel)
           END,
           m.session_id, 'legacy', t.created_at
      FROM tasks t LEFT JOIN messages m ON m.id = t.origin_message_id
  `)

  ctx.effect(() => () => {
    try {
      db.close()
    } catch {
      // 关闭失败不影响卸载
    }
  }, 'dsh-devfish-tasks: sqlite')

  const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-devfish-tasks') : null

  // ---- 个人助手记忆（v1）：显式反馈立即记 + 核心偏好常驻上下文 + 证据可追溯 ----
  const memoryEnabled = config.memory !== false
  const memory = memoryEnabled ? createMemoryStore(db) : null

  /** 记忆作用域：项目 + 渠道 比 single scope 更具体；无法判定的绝不伪装成 global 以外的范围。 */
  function taskMemoryScopes(row) {
    const scopes = []
    const ctrl = db.prepare('SELECT repo_id, repo_path FROM assistant_task_control WHERE task_id = ?').get(row.id)
    if (ctrl?.repo_id) scopes.push(`project:${ctrl.repo_id}`)
    if (typeof ctrl?.repo_path === 'string' && ctrl.repo_path) {
      const name = basename(ctrl.repo_path)
      if (name) scopes.push(`project:${name}`, `project:${name.toLowerCase()}`)
    }
    if (row.origin_message_id) {
      const message = db.prepare('SELECT channel FROM messages WHERE id = ?').get(row.origin_message_id)
      if (message?.channel === 'wechat') scopes.push('channel:weixin')
      else if (message?.channel) scopes.push(`channel:${message.channel}`)
    }
    scopes.push('global')
    return scopes
  }

  /** 只有已确认/习惯级记忆会编码为注意力规则；hypothesis 只供参考，不会改变通知。 */
  function taskRoutineSuccessRule(row) {
    if (!memory) return null
    return memory.matchNotificationRule('notification.routine_success', taskMemoryScopes(row))
  }

  /** 明示的临时专注模式：只压 digest 档；不碰 now / userWaiting soon / 执行者建议 soon。 */
  function activeFocusForTask(row, now = nowIso()) {
    const scopes = taskMemoryScopes(row)
    for (const scope of scopes) {
      const window = db.prepare(
        `SELECT * FROM attention_focus_windows
          WHERE owner_id = 'local' AND scope = ? AND revoked_at IS NULL AND starts_at <= ? AND ends_at > ?
          ORDER BY id DESC LIMIT 1`,
      ).get(scope, now, now)
      if (window) return window
    }
    return null
  }

  /** 给界面一键「以后这类结果只归档」用的主项目 scope（优先目录名，与用户口语的项目名一致）。 */
  function projectScopeForTask(row) {
    const ctrl = db.prepare('SELECT repo_id, repo_path FROM assistant_task_control WHERE task_id = ?').get(row.id)
    if (typeof ctrl?.repo_path === 'string' && ctrl.repo_path) {
      const name = basename(ctrl.repo_path)
      if (name) return `project:${name.toLowerCase()}`
    }
    if (ctrl?.repo_id) return `project:${ctrl.repo_id}`
    return null
  }

  /** 把 dsh-im 的通道名归一为稳定小写值（wechat → weixin）。 */
  function normalizeChannelName(raw) {
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (!value) return ''
    if (value === 'wechat' || value === 'weixin' || value === '微信') return 'weixin'
    if (value === 'lark' || value === 'feishu' || value === '飞书') return 'feishu'
    return value.slice(0, 40)
  }

  /** 用当前发起者的会话元数据（dsh-im describeConversationSync）取真实来源；读不到才留空。 */
  function currentSourceContext() {
    let sessionId = null
    try {
      const initiator = agentsApi && typeof agentsApi.currentInitiator === 'function' ? agentsApi.currentInitiator() : null
      if (initiator && typeof initiator.id === 'string' && initiator.id) sessionId = initiator.id
    } catch { /* 无发起者上下文时继续用来源文本兜底 */ }
    let conversation = null
    try {
      if (sessionId && dshImApi && typeof dshImApi.describeConversationSync === 'function') {
        conversation = dshImApi.describeConversationSync(sessionId)
      }
    } catch { conversation = null }
    let channel = normalizeChannelName(conversation?.channel)
    let sourceKind = conversation ? 'dsh-im' : ''
    return {
      channel, sessionId, conversation: conversation ?? null, sourceKind,
      botId: conversation?.botId ?? null, conversationKey: conversation?.conversationKey ?? null,
      chatType: conversation?.chatType ?? null, chatId: conversation?.chatId ?? null,
      threadId: conversation?.threadId ?? null, senderId: conversation?.senderId ?? null,
      senderName: conversation?.senderName ?? null,
    }
  }

  /** 在 task_create 登记时跟任务一起落来源快照；旧任务由迁移从 messages 间接回填。 */
  function recordTaskSource(taskId, rawText = '') {
    const context = currentSourceContext()
    let channel = context.channel
    let sourceKind = context.sourceKind
    if (!channel && typeof rawText === 'string') {
      const match = /<dsh_im_source>\s*([\s\S]*?)<\/dsh_im_source>/i.exec(rawText)
      if (match) {
        try {
          channel = normalizeChannelName(JSON.parse(match[1]).channel)
          if (channel) sourceKind = 'raw-text'
        } catch { /* ignore */ }
      }
    }
    if (!channel) { channel = 'weixin'; sourceKind = sourceKind || 'default' }
    const clip = (value, max) => (value === null || value === undefined || value === '' ? null : String(value).slice(0, max))
    db.prepare(
      `INSERT INTO assistant_task_sources
        (task_id, channel, bot_id, conversation_key, chat_type, chat_id, thread_id, sender_id, sender_name,
         source_session_id, reply_target_id, source_kind, captured_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET channel = excluded.channel, bot_id = excluded.bot_id,
         conversation_key = excluded.conversation_key, chat_type = excluded.chat_type, chat_id = excluded.chat_id,
         thread_id = excluded.thread_id, sender_id = excluded.sender_id, sender_name = excluded.sender_name,
         source_session_id = excluded.source_session_id, source_kind = excluded.source_kind, captured_at = excluded.captured_at`,
    ).run(
      taskId, channel, clip(context.botId, 160), clip(context.conversationKey, 300), clip(context.chatType, 40),
      clip(context.chatId, 300), clip(context.threadId, 300), clip(context.senderId, 200), clip(context.senderName, 200),
      clip(context.sessionId, 200), sourceKind || 'captured', nowIso(),
    )
    return { channel, sessionId: context.sessionId, sourceKind: sourceKind || 'captured' }
  }
  const memoryReflectionEnabled = config.memoryReflection !== false
  const reflectionTimeMatch = typeof config.reflectionTime === 'string'
    ? /^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$/.exec(config.reflectionTime.trim())
    : null
  const reflectionTime = reflectionTimeMatch && Number(reflectionTimeMatch[1]) <= 23
    ? `${reflectionTimeMatch[1].padStart(2, '0')}:${reflectionTimeMatch[2]}:${reflectionTimeMatch[3] ?? '00'}`
    : '03:40:00'
  const reflectionTitle = '记忆整理｜每晚整理协作偏好'
  const reflectionScheduleMetaKey = 'reflection_schedule_id'
  const weeklyReviewEnabled = config.memoryWeeklyReview !== false
  const weeklyTimeMatch = typeof config.weeklyReviewTime === 'string'
    ? /^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$/.exec(config.weeklyReviewTime.trim())
    : null
  const weeklyTime = weeklyTimeMatch && Number(weeklyTimeMatch[1]) <= 23
    ? `${weeklyTimeMatch[1].padStart(2, '0')}:${weeklyTimeMatch[2]}:${weeklyTimeMatch[3] ?? '00'}`
    : '10:00:00'
  const [weeklyHour, weeklyMinute, weeklySecond] = weeklyTime.split(':').map(Number)
  // 2026-12-27 是周日；RRULE 会从过去或未来的 DTSTART 计算下一次发生时间。
  const weeklyReviewRrule = `DTSTART;TZID=Asia/Shanghai:20261227T${weeklyHour >= 10 ? '' : '0'}${weeklyHour}${String(weeklyMinute).padStart(2, '0')}${String(weeklySecond).padStart(2, '0')}\nRRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SU;BYHOUR=${weeklyHour};BYMINUTE=${weeklyMinute};BYSECOND=${weeklySecond}`
  const weeklyReviewTitle = '协作习惯周复盘｜每周日'
  const weeklyReviewScheduleMetaKey = 'weekly_review_schedule_id'
  const insightsTimelySeconds = Number.isFinite(config.insightsTimelySeconds) && config.insightsTimelySeconds > 0
    ? config.insightsTimelySeconds
    : 300
  if (memory && !memory.getMeta('memory_seed_v1')) {
    // 2026-12-27 用户明确纠正并确认的初始偏好，带原话证据；之后由用户反馈继续修正。
    const seeds = [
      {
        key: 'notification.production_release',
        content: '生产合并、发布、上线及验证结果是用户在等的重要事项：完成后立刻告诉用户；成功也要说清已上线、验证了什么、还需不需要用户操作；失败或异常第一时间告知。',
        quote: '重要的事情要及时通知；该打扰的时候打扰，不该打扰的时候不打扰。',
      },
      {
        key: 'notification.routine_success',
        content: '普通文案调整、只读排查等确定的例行成功：进摘要或归档，不即时打扰；除非查出重要问题、需要用户决定或用户正在等待。',
        quote: '比较确定的简单的事情，然后可能说摘掉；重要的事情汇报，不重要的事情不汇报。',
      },
      {
        key: 'notification.quiet_hours',
        content: '22:30–08:00 安静时段不推送例行摘要；涉及线上、资金、客户事故或需要用户决定的事项仍即时通知。',
        quote: '好的，开始执行你的计划（同意上述通知习惯机制与初始规则）。',
      },
    ]
    for (const seed of seeds) {
      try {
        memory.remember({
          ...seed,
          type: 'preference',
          scope: 'global',
          confidence: 'confirmed',
          source: 'explicit',
          sourceRef: 'conversation:2026-12-27',
        })
      } catch (error) {
        logger?.warn?.(`[dsh-devfish-tasks] 初始偏好写入失败：${error?.message ?? error}`)
      }
    }
    memory.setMeta('memory_seed_v1', nowIso())
  }

  // ---- 投递（可选能力：没有 IM 插件时插件仍可跑任务，只是不发通知） ----
  let deliver = null
  let dshImApi = null
  ctx.inject(['dshIm'], (scoped) => {
    scoped.effect(() => {
      dshImApi = scoped.dshIm
      deliver = (content) => scoped.dshIm.send(botId, targetId, content, { format: 'plain' })
      return () => {
        deliver = null
        dshImApi = null
      }
    }, 'dsh-devfish-tasks: delivery')
  })

  // S2 02.4：用宿主 agents 服务把补充输入送进正在运行的会话 / 请求取消并等 whenIdle 证明。
  let agentsApi = null
  ctx.inject(['agents'], (scoped) => {
    scoped.effect(() => {
      agentsApi = scoped.agents ?? null
      return () => { agentsApi = null }
    }, 'dsh-devfish-tasks: agents')
  })

  // 自动模型策略需要先建空 worker Session、选模型，再把 prompt 投到这个 Session；避免改全局默认模型。
  let sessionControllerApi = null
  ctx.inject(['sessionController'], (scoped) => {
    scoped.effect(() => {
      sessionControllerApi = scoped.sessionController ?? null
      return () => { sessionControllerApi = null }
    }, 'dsh-devfish-tasks: session-controller')
  })

  /**
   * 会话分类（S1 01.3）：与系统提示注入同一判定，只有 dsh-im 明确绑定的微信会话才
   * 算已分类主会话；未分类会话、Web/临时会话不采集个人偏好候选。
   */
  function isClassifiedWeChatSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return false
    if (!dshImApi || typeof dshImApi.describeConversationSync !== 'function') return false
    try {
      return dshImApi.describeConversationSync(sessionId)?.channel === WECHAT_CHANNEL
    } catch {
      return false
    }
  }

  // ---- 派发能力（可选）：DSH 的 schedule 服务，用来给每个任务开独立会话 ----
  let scheduleApi = null
  ctx.inject(['schedule'], (scoped) => {
    scoped.effect(() => {
      scheduleApi = scoped.schedule
      // 给历史任务找回「看工人会话」的映射；延后到 apply 完成，之后后台一次性补查，不在列表刷新路径上。
      queueMicrotask(() => { void runHistoricalSessionBackfill().catch(() => {}) })
      ensureReflectionSchedule().catch((error) => {
        logger?.warn?.(`[dsh-devfish-tasks] 夜间记忆整理任务创建失败：${error?.message ?? error}`)
        try {
          memory?.setMeta('reflection_last_error', String(error?.message ?? error))
        } catch {
          // 诊断信息写入失败不影响主流程
        }
      })
      ensureWeeklyReviewSchedule().catch((error) => {
        logger?.warn?.(`[dsh-devfish-tasks] 每周复盘任务创建失败：${error?.message ?? error}`)
        try {
          memory?.setMeta('weekly_review_last_error', String(error?.message ?? error))
        } catch {
          // 诊断信息写入失败不影响主流程
        }
      })
      return () => {
        scheduleApi = null
      }
    }, 'dsh-devfish-tasks: schedule')
  })

  /** 会话标题用「任务编号 + 摘要」，DSH 会再自动追加启动时间。 */
  function dispatchTitleOf(task) {
    const summary = String(task.title ?? '').replace(/\s+/g, ' ').trim()
    const short = summary.length > 24 ? `${summary.slice(0, 24)}…` : summary
    return short ? `${codeOf(task.id)} ${short}` : codeOf(task.id)
  }

  /** 工人会话的提示词：自包含，因为新会话看不到微信聊天。 */
  function buildWorkerPrompt(task) {
    const attachments = parseAttachmentList(task.attachments_json)
    const workRun = db.prepare(
      `SELECT * FROM assistant_runs WHERE task_id = ?
         AND state IN ('reserved', 'bound', 'active', 'stopping', 'verifying')
        ORDER BY epoch DESC LIMIT 1`,
    ).get(task.id)
    return [
      `你是「任务工人」，负责执行后台任务 ${codeOf(task.id)}。不要聊天、不要解释。`,
      '',
      '步骤：',
      `1. 调用 task_claim，workerId 传 "task-${task.id}"，id 传 "${codeOf(task.id)}"，leaseMinutes 传 30。`,
      '   如果认领失败（比如任务已被取消），直接结束，不要做任何事。',
      '   认领成功会返回 claimToken；之后调用 task_finish / task_fail 必须原样传入 claimToken。',
      '   没有 claimToken 或传错，回报只会记为待核对，不会改变任务状态。',
      '2. 按任务要求执行；需要跑命令、读写文件、查资料都可以用你的工具。',
      '   如果看到「未处理的补充输入」（#seq），先按新的要求执行，再调用 task_ack_input（id + claimToken）确认已读；有未确认输入时 task_finish 会被拦。',
      '3. 执行完成后调用 task_finish：id 用任务编号，claimToken 用刚才 claim 的返回值；resultSummary 写简洁结论（建议不超过 160 字，用户手机上一眼能懂），',
      '   有产物文件时把路径传给 resultPath。同时按实际结果补充通知判断（不是可选项，请逐项想清楚）：',
      '   - needsAction：是否需要用户拍板、审批或亲自操作（true/false）；',
      '   - impact：影响面，production / customer / money / data / security / none；',
      '   - uncertain：结果是否异常、偏离预期或还没验证（true/false）；',
      '   - userWaiting：用户是否明确在等这次结果（true/false）；',
      '   - suggestedLevel：你建议的档位 now（立刻）/ soon（几分钟内合并）/ digest（摘要）/ silent（只归档）；',
      '   - why：一句话说明为什么；nextStep：需要用户做什么，例如“无需操作，已验证通过”或“请回复是否回滚”。',
      '   判断原则：生产发布/上线/主分支合并、资金/客户/数据/安全影响、需要用户决定或结果不确定 → now；',
      '   用户正在等的普通结果 → soon；确定的例行成功 → digest；无变化、纯查询、用户不需要知道 → silent。',
      '   不要为讨好用户把例行任务标 now，也不要把失败、风险或需要用户决定的事藏进摘要或 silent。',
      '   有任务分类的完成任务默认要给出完成摘要：开发类用 digest 合并汇报，调研/确认/命令类由系统默认即时汇报；不要用 silent 省略汇报，除非任务明确要求不汇报/只归档，或已生效的记忆、专注模式。',
      '   - S4 验证证据（实际做过才填）：verificationStatus=passed/failed/partial/unverified；verificationSummary；verificationChecks=[{name,status,command,exitCode,passed,failed,skipped,durationMs,note}]；verificationUncovered；baselineFailure。环境缺失/只跑了一部分就如实传 partial/unverified，不能把部分验证写成 passed；failed 会被拒并保持 running。',
      '4. 执行失败调用 task_fail：id 用任务编号，claimToken 用刚才 claim 的返回值，error 写清失败原因。',
      '',
      `任务标题：${task.title}`,
      task.body ? `任务要求：${task.body}` : '',
      task.context_json ? `上下文：${task.context_json}` : '',
      ...(workRun?.worktree_path
        ? ['', '独立工作区（只在这里写）：', `- 路径：${workRun.worktree_path}`,
          `- 分支：${workRun.branch_ref}；固定基线：${workRun.base_sha}；起始 ref：${workRun.target_ref}；Run：${workRun.run_id}`]
        : []),
      ...(attachments.length > 0
        ? ['', `附件（${attachments.length} 个，路径可直接读取；图片用 read_image 查看）：`,
          ...attachments.map((item) => `- ${item}`)]
        : []),
      '',
      ...(workRun?.worktree_path
        ? [
          '约束（独立 worktree 写模式）：',
          '- 只可在上面的独立 worktree/分支里改；不要修改主工作区或其他分支，不要切换分支。',
          `- 分支名已与任务号关联（task/${codeOf(task.id)}*）。若按项目规则要建 PR/MR，标题必须包含 ${codeOf(task.id)}，并使用项目自己的 gh/glab/脚本流程。`,
          '- 不要自行合并到 dev/main/master；是否合并、推送、开 PR 由用户当次授权与项目规则决定。',
          '- 可在自己的隔离分支留下候选提交；不得改写共享历史、强推或改 .env/密钥/证书/锁文件/CI。',
          '- 缺关键信息时如实说明，不要凭空假设。',
        ]
        : allowRepoWrites
        ? [
          '约束（改代码时必须守住）：',
          '- 未经用户当次明确授权，不允许任何自动 Git 写操作：不自动暂存、提交、合并或新建/切换分支。',
          '- 默认只在隔离副本里改，把 diff/补丁和验证结果交给用户；是否提交、合并、推送由用户决定。',
          '- master 不能直接修改；只有用户当次明确指定合并时，才可按该授权操作；不得变基、拣选提交、改写历史或强推。',
          '- 推送必须先停下来报告并等用户确认；禁止强推。',
          '- 不改 .env/密钥/证书/锁文件/CI。',
          '- 缺关键信息时如实说明，不要凭空假设。',
        ]
        : ['约束：不要修改 myprojects 仓库的代码（只读）；缺关键信息时如实说明，不要凭空假设。']),
    ].filter(Boolean).join('\n')
  }

  /**
   * 为一个新任务派发独立会话。
   *
   * 只对新任务调用：任务表里已有 dispatch_id 的不再派发，因此不会重复开会话。
   * 失败只记事件、不抛错——任务仍在库里，可以重试。
   */
  async function dispatchTask(row) {
    if (!dispatchEnabled) {
      db.prepare("UPDATE tasks SET dispatch_state = 'disabled' WHERE id = ? AND dispatch_state IS NULL").run(row.id)
      return null
    }
    // 只有确认过的任务才派发：草稿（proposed）必须等用户确认。
    if (row.status !== STATUS.pending) return null
    if (!scheduleApi || typeof scheduleApi.create !== 'function') {
      recordEvent(row.id, row.status, 'dispatch-skipped', '派发跳过：schedule 服务不可用')
      db.prepare("UPDATE tasks SET dispatch_state = 'unavailable' WHERE id = ?").run(row.id)
      return null
    }
    // 发出 create 之前先落“dispatching”；宿主在回执前退出会留下它，启动时只标记待核对、不自动重派。
    db.prepare("UPDATE tasks SET dispatch_state = 'dispatching' WHERE id = ? AND status = 'pending'").run(row.id)
    let precreatedSessionId = null
    try {
      const modelRow = db.prepare('SELECT * FROM assistant_task_models WHERE task_id = ?').get(row.id) ?? null
      if (modelRow) {
        if (!sessionControllerApi || typeof sessionControllerApi.create !== 'function') {
          throw new Error('model-policy-unavailable: sessionController.create 不可用')
        }
        const modelSelection = {
          provider: modelRow.provider,
          model: modelRow.model,
          ...(modelRow.reasoning_effort ? { reasoningEffort: modelRow.reasoning_effort } : {}),
        }
        const llmApi = typeof ctx.get === 'function' ? ctx.get('llm') : null
        if (llmApi && typeof llmApi.resolveCallConfig === 'function') await llmApi.resolveCallConfig(modelSelection)
        const session = await sessionControllerApi.create({
          ...(dispatchCwd ? { cwd: dispatchCwd } : {}),
          ...(dispatchPreset ? { agentPreset: dispatchPreset } : {}),
        })
        precreatedSessionId = session?.sessionId ?? null
        if (!precreatedSessionId) throw new Error('model-policy-unavailable: 没有创建 worker Session')
        let modelAgent = agentsApi && typeof agentsApi.get === 'function' ? agentsApi.get(precreatedSessionId) : null
        if (!modelAgent && typeof sessionControllerApi.resolveAgent === 'function') {
          modelAgent = (await sessionControllerApi.resolveAgent(precreatedSessionId))?.agent ?? null
        }
        if (!modelAgent || typeof modelAgent.model?.select !== 'function') {
          throw new Error('model-policy-unavailable: Agent model.select 不可用')
        }
        modelAgent.model.select(modelSelection)
        db.prepare('UPDATE tasks SET worker_session_id = ?, updated_at = ? WHERE id = ?')
          .run(precreatedSessionId, nowIso(), row.id)
        recordEvent(row.id, row.status, 'model-auto-applied',
          `自动模型已应用：${modelRow.provider}/${modelRow.model}（${modelRow.source}）`)
      }
      const target = precreatedSessionId ? { kind: 'session', sessionId: precreatedSessionId } : { kind: 'new' }
      if (!precreatedSessionId && (dispatchCwd || dispatchPreset)) {
        target.create = {}
        if (dispatchCwd) target.create.cwd = dispatchCwd
        if (dispatchPreset) target.create.agentPreset = dispatchPreset
      }
      const created = await scheduleApi.create({
        title: dispatchTitleOf(row),
        prompt: buildWorkerPrompt(row),
        timing: { kind: 'after', after_seconds: dispatchDelaySeconds },
        target,
      })
      const dispatchId = created?.id ?? null
      db.prepare('UPDATE tasks SET dispatch_id = ?, dispatch_state = ?, updated_at = ? WHERE id = ?')
        .run(dispatchId, dispatchId ? 'requested' : 'failed', nowIso(), row.id)
      recordEvent(row.id, row.status, 'dispatched', `已派发独立会话：${dispatchId ?? 'unknown'}`)
      return dispatchId
    } catch (error) {
      const reason = error?.code ?? error?.message ?? 'dispatch-failed'
      recordEvent(row.id, row.status, 'dispatch-failed', `派发失败：${reason}`)
      db.prepare("UPDATE tasks SET dispatch_state = 'failed' WHERE id = ?").run(row.id)
      if (precreatedSessionId) {
        db.prepare('UPDATE tasks SET worker_session_id = NULL WHERE id = ? AND worker_session_id = ?')
          .run(row.id, precreatedSessionId)
      }
      logger?.warn?.(`[dsh-devfish-tasks] 派发失败：${reason}`)
      return null
    }
  }

  function repairInterruptedDispatches() {
    const rows = db.prepare(
      "SELECT id, status FROM tasks WHERE status = 'pending' AND dispatch_state = 'dispatching'",
    ).all()
    for (const row of rows) {
      const info = db.prepare(
        "UPDATE tasks SET dispatch_state = 'unknown', updated_at = ? WHERE id = ? AND dispatch_state = 'dispatching'",
      ).run(nowIso(), row.id)
      if (info.changes > 0) {
        recordEvent(row.id, row.status, 'dispatch-uncertain',
          '派发请求已发出但未获得确认（宿主中断）；等待核对，不自动重派')
      }
    }
    return rows.length
  }
  // ---- 记忆学习：反馈候选采集 + 夜间反思任务（LLM 整理，不直接打扰用户） ----
  const FEEDBACK_CUE_RE = /(以后|今后|下次|每次|不要再?|别(?:再)?(?:推|发|提醒|打扰|告诉|催)|只(?:要|需)?(?:摘要|归档)|直接(?:发|推|告诉|归档)|立刻|马上|第一时间|及时通知|重要.{0,8}(?:通知|汇报|告诉)|不重要.{0,8}(?:不|别)|记住|记一下|你记得|忘掉|安静时段|该打扰|不该打扰|汇报|推送|漏发|漏推|没推|没发|没通知|没告诉|怎么没|为什么没|该推没推|没收到)/i

// dsh-im 会在用户消息开头注入 <dsh_im_source>/<dsh_im_source_guidance>/<dsh_im_reply_to> 块；
// 这些和定时任务注入的 [SCHEDULE REMINDER] 都不是用户本人表达，不能当成偏好候选。
const INJECTED_IM_CONTEXT_RE = /^<(dsh_im_source|dsh_im_source_guidance|dsh_im_reply_to)>[\s\S]*?<\/\1>/

function stripInjectedImContext(raw) {
  let rest = raw
  for (;;) {
    const matched = INJECTED_IM_CONTEXT_RE.exec(rest)
    if (!matched) return rest.trim()
    rest = rest.slice(matched[0].length)
    if (rest.startsWith('\n\n')) rest = rest.slice(2)
    else if (rest) return rest.trim()
  }
}

/** 只收集带偏好/纠正线索的用户原话，交给夜间反思整理；不存全量聊天流水。 */
function captureFeedbackCandidate(session, event) {
  if (!memory || event?.type !== 'user/message') return
  const sessionId = session?.id
  if (typeof sessionId !== 'string' || !sessionId) return
  if (sessionTaskIds.has(sessionId)) return
  if (!isClassifiedWeChatSession(sessionId)) return
  const raw = stripInjectedImContext(textOfContent(event?.data?.content).trim())
  if (!raw || raw.startsWith('/task') || raw.length > 1200) return
  if (raw.startsWith('[SCHEDULE REMINDER')) return
  if (raw.includes('[内部任务:memory-reflection]') || raw.startsWith('你是「')) return
  if (!FEEDBACK_CUE_RE.test(raw)) return
    const text = clipText(raw, 600)
    const duplicate = db.prepare(
      "SELECT id FROM feedback_candidates WHERE session_id = ? AND text = ? AND status = 'new' LIMIT 1",
    ).get(sessionId, text)
    if (duplicate) return
    try {
      db.prepare(
        "INSERT INTO feedback_candidates (at, session_id, text, status) VALUES (?, ?, ?, 'new')",
      ).run(nowIso(), sessionId, text)
    } catch (error) {
      logger?.warn?.(`[dsh-devfish-tasks] 反馈候选写入失败：${error?.message ?? error}`)
    }
  }

  function buildReflectionPrompt() {
    return [
      '[内部任务:memory-reflection]',
      '你是「记忆整理员」，只在后台整理个人助手的协作偏好，不给用户发任何消息（不要调用 wechat_test_notify），不执行业务任务，不改代码。',
      '目标：让助手逐渐学会用户的习惯（何时打扰、何时摘要、何时只归档、怎么汇报），而不是把一次偶发当成长期偏好。',
      '',
      '步骤：',
      '1. 调用 memory_search，query 留空，查看当前生效的记忆与置信度（hypothesis 假设 / confirmed 已确认 / habit 稳定习惯）。',
      '2. 调用 memory_reflection_brief，读取最近 24 小时的通知决策、任务结果，以及待整理的用户反馈候选。',
      '3. 只根据 brief 中的用户原话/明确行为提出建议；**本阶段夜间整理临时只建议，不确认**：',
      '   - 新偏好：memory_remember，type=preference，scope=global，confidence=hypothesis，key 用稳定的英文语义键（如 notification.weekly_report），quote 保留原话，sourceRef 填 "reflection:YYYY-MM-DD"。',
      '   - 不要填 confirmed 或 habit；不得把已有确认当第二次确认，也不要用同一 key 覆盖已有 confirmed/habit 记忆。',
      '   - 与已有偏好同义时不要累加确认次数；同一 key 的新说法只在新作用域无确认项时才记 hypothesis 建议。',
      '   - 只是一次性要求、语气不确定或仅出现一次暗示：不记，或 confidence=hypothesis。',
      '   - 系统默认/初始规则、你自己的推断、助手的总结都不是用户新偏好，不要重复写入或改坏。',
      '   - 不记录密码、token、密钥、客户隐私等敏感信息；业务事实不写入个人偏好。',
      '4. 如果用户要求忘记某条：只在 brief 中有明确原话时调用 memory_forget（给 id，或 key+scope+type）；不要用新建议替换确认项。',
      '5. 处理完后调用 memory_reflection_ack，ids 传你在 brief 中看到的候选编号（逗号分隔）；没有候选就传空字符串。',
      '6. 最终只输出简短内部日志：本次提议/忽略各几条，以及关键变化。不要发给用户，不要调用 present。',
    ].join('\n')
  }

  async function ensureReflectionSchedule() {
    if (!memory || !memoryReflectionEnabled) return null
    if (!scheduleApi || typeof scheduleApi.create !== 'function') return null
    if (memory.getMeta(reflectionScheduleMetaKey)) return null
    let existing = null
    if (typeof scheduleApi.list === 'function') {
      try {
        const listed = await scheduleApi.list({ limit: 200 })
        existing = (listed?.items ?? []).find((item) => item?.title === reflectionTitle && item?.status !== 'ended') ?? null
      } catch {
        existing = null
      }
    }
    let created = existing
    if (!created) {
      const target = { kind: 'new' }
      if (dispatchCwd || dispatchPreset) {
        target.create = {}
        if (dispatchCwd) target.create.cwd = dispatchCwd
        if (dispatchPreset) target.create.agentPreset = dispatchPreset
      }
      created = await scheduleApi.create({
        title: reflectionTitle,
        prompt: buildReflectionPrompt(),
        timing: { kind: 'daily', daily: { time: reflectionTime, time_zone: 'Asia/Shanghai' } },
        target,
      })
    }
    const id = created?.id ?? 'unknown'
    memory.setMeta(reflectionScheduleMetaKey, id)
    memory.setMeta('reflection_last_error', '')
    logger?.info?.(`[dsh-devfish-tasks] 夜间记忆整理已排期：每天 ${reflectionTime}（${id}）`)
    return id
  }

  function buildWeeklyReviewPrompt() {
    return [
      '[内部任务:memory-weekly-review]',
      '你是「协作习惯周复盘」助手，只在后台生成一份给用户的每周简报（中文纯文本，适合手机一眼读完）。不要执行业务任务，不改代码，不改记忆（记忆由每晚整理负责）。',
      '目标：让用户看见这周助手学到了哪些习惯、通知运行得怎么样，并邀请用户纠正。',
      '',
      '步骤：',
      '1. 调用 notification_insights，days 传 7，拿到最近 7 天的确定性统计。数字必须原样采用工具结果，不要自己估算或编造。',
      '2. 调用 memory_search（query 留空）和 memory_reflection_brief（hours 传 168），了解当前生效偏好、最近更新日期、待处理反馈候选和最近任务。',
      '3. 如果最近 7 天没有任务结果通知记录（decisionsTotal=0），且没有新增/再次确认的记忆，且没有反馈候选：最终只输出「本周没有新的通知记录或记忆变化，不发送周报。」，不要调用 wechat_test_notify。',
      '4. 否则把以下内容写成简洁周报（约 300–600 字，纯文本，不要 Markdown #、**、表格、代码块、本机文件路径、任务内部字段名）：',
      '   标题：协作习惯周复盘｜M月D日–M月D日',
      '   这周我学到的：最多 3 条；优先写本周期新增/再次确认/升级为稳定习惯的偏好，没有变化就如实说「这周没有新确认的偏好」。不要泄露密码、token、客户隐私。',
      '   通知运行：用大白话给关键数字，例如完成了几件事、哪几件即时告知、几条合并进展、几条摘要、几条归档，需要你决定的事有没有及时说。若疑似“该推没推/漏发”反馈候选大于 0，如实提醒并说清只是你的原话线索。',
      '   需要你确认：如果哪条学偏了，或哪件事该推没推、不该推却打扰了，回我一句就改。',
      '5. 定稿后必须调用 wechat_test_notify，把周报原文完整传入 textContent。只发这一条，不要调用其它外发工具；返回明确成功才算送达，失败或结果不明确最多重试 1 次。',
      '6. 发送成功后最终只回一行确认（例如「已通过微信发送本周协作习惯复盘」）；仍失败时最终回复如实写「微信未送达：原因」。不要调用 task_finish / task_create / present。',
    ].join('\n')
  }

  async function ensureWeeklyReviewSchedule() {
    if (!memory || !weeklyReviewEnabled) return null
    if (!scheduleApi || typeof scheduleApi.create !== 'function') return null
    if (memory.getMeta(weeklyReviewScheduleMetaKey)) return null
    let existing = null
    if (typeof scheduleApi.list === 'function') {
      try {
        const listed = await scheduleApi.list({ limit: 200 })
        existing = (listed?.items ?? []).find((item) => item?.title === weeklyReviewTitle && item?.status !== 'ended') ?? null
      } catch {
        existing = null
      }
    }
    let created = existing
    if (!created) {
      const target = { kind: 'new' }
      if (dispatchCwd || dispatchPreset) {
        target.create = {}
        if (dispatchCwd) target.create.cwd = dispatchCwd
        if (dispatchPreset) target.create.agentPreset = dispatchPreset
      }
      created = await scheduleApi.create({
        title: weeklyReviewTitle,
        prompt: buildWeeklyReviewPrompt(),
        timing: { kind: 'rrule', rrule: weeklyReviewRrule },
        target,
      })
    }
    const id = created?.id ?? 'unknown'
    memory.setMeta(weeklyReviewScheduleMetaKey, id)
    memory.setMeta('weekly_review_last_error', '')
    logger?.info?.(`[dsh-devfish-tasks] 每周协作习惯复盘已排期：每周日 ${weeklyTime}（${id}）`)
    return id
  }

  function computeNotificationInsights(days = 7) {
    const requested = Number(days)
    const safeDays = Number.isInteger(requested) && requested >= 1 ? Math.min(requested, 90) : 7
    const now = Date.now()
    const since = new Date(now - safeDays * 86_400_000).toISOString()
    const decisions = db.prepare(
      `SELECT decided_at, level, delivery_status, delivered_at, factors_json
         FROM notification_decisions WHERE decided_at >= ? ORDER BY id`,
    ).all(since)
    const digestBatches = db.prepare(
      `SELECT COUNT(DISTINCT q.delivered_at) AS c FROM digest_queue q
        WHERE q.status = 'sent' AND q.delivered_at >= ?
          AND EXISTS (SELECT 1 FROM notification_decisions nd WHERE nd.task_id = q.task_id AND nd.level = 'digest')`,
    ).get(since).c
    const soonBatches = db.prepare(
      `SELECT COUNT(DISTINCT q.delivered_at) AS c FROM soon_queue q
        WHERE q.status = 'sent' AND q.delivered_at >= ?
          AND EXISTS (SELECT 1 FROM notification_decisions nd WHERE nd.task_id = q.task_id AND nd.level = 'soon')`,
    ).get(since).c
    const memories = memory ? db.prepare("SELECT * FROM memory_items WHERE status = 'active'").all() : []
    const feedback = db.prepare('SELECT at, text, status FROM feedback_candidates WHERE at >= ?').all(since)
    return summarizeInsights({
      decisions,
      memories,
      feedback,
      digestBatches,
      soonBatches,
      now,
      days: safeDays,
      immediateTimelySeconds: insightsTimelySeconds,
    })
  }

  function reflectionBrief({ hours = 24 } = {}) {
    if (!memory) return '记忆功能未启用。'
    const requestedHours = Number(hours)
    const windowHours = Number.isFinite(requestedHours) && requestedHours >= 1 ? Math.min(requestedHours, 168) : 24
    const since = new Date(Date.now() - windowHours * 3600_000).toISOString()
    const decisions = db.prepare(
      `SELECT d.id, d.task_id, d.decided_at, d.level, d.reason, d.delivery_status,
              t.title, t.result_summary
         FROM notification_decisions d JOIN tasks t ON t.id = d.task_id
        WHERE d.decided_at >= ? ORDER BY d.id DESC LIMIT 80`,
    ).all(since)
    const candidates = db.prepare(
      "SELECT id, at, session_id, text FROM feedback_candidates WHERE status = 'new' ORDER BY id DESC LIMIT 40",
    ).all()
    const memories = memory.list({ limit: 80 })
    const lines = [`# 记忆整理简报（最近 ${windowHours} 小时，生成于 ${nowIso()}）`]
    lines.push('', `## 当前生效记忆（${memories.length} 条）`)
    for (const row of memories) lines.push(memory.formatItem(row))
    if (memories.length === 0) lines.push('（暂无）')
    lines.push('', `## 待处理用户反馈候选（${candidates.length} 条，带编号）`)
    for (const row of candidates) lines.push(`[候选 ${row.id}] ${row.at} session=${row.session_id ?? '?'}：${clipText(row.text, 500)}`)
    if (candidates.length === 0) lines.push('（暂无）')
    lines.push('', `## 最近通知决策（${decisions.length} 条）`)
    for (const row of decisions) {
      lines.push(`T-${String(row.task_id).padStart(4, '0')} [${row.level}/${row.delivery_status}] ${clipText(row.title, 40)} — ${clipText(row.result_summary, 80)}｜理由：${clipText(row.reason, 100)}`)
    }
    if (decisions.length === 0) lines.push('（最近 24 小时没有任务完成通知记录）')
    return lines.join('\n')
  }

  function ackReflectionCandidates(ids) {
    const list = String(ids ?? '').split(/[\s,，]+/).map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0)
    if (list.length === 0) return '没有提供候选编号，未标记任何候选。'
    const at = nowIso()
    let marked = 0
    const update = db.prepare("UPDATE feedback_candidates SET status = 'processed', processed_at = ? WHERE id = ? AND status = 'new'")
    for (const id of list) marked += update.run(at, id).changes
    return `已标记 ${marked} 条反馈候选为已整理。`
  }

  // ---- 统一发件箱（S1 01.2） ----
  // 登记 intent（outbox + outbox_items） → claim 成 sending 并登记 attempt → 调 deliver
  // → accepted | pending(有限退避) | failed | unknown(冻结) | blocked。
  // 回填按 outbox_items.decision_id 精确更新成员，不再猜“任务最新决定”。

  function outboxItemsOf(outboxId) {
    return db.prepare('SELECT * FROM outbox_items WHERE outbox_id = ? ORDER BY id').all(outboxId)
  }

  function soonBatchIdsOf(outboxId) {
    return db.prepare(
      `SELECT DISTINCT q.batch_id AS id
         FROM outbox_items i JOIN soon_queue q ON q.id = i.queue_id
        WHERE i.outbox_id = ? AND i.queue_kind = 'soon' AND q.batch_id IS NOT NULL`,
    ).all(outboxId).map((row) => row.id)
  }

  function createOutboxIntent({
    content,
    taskId = null,
    purpose = 'utility',
    items = [],
    idempotencyKey = null,
  }) {
    if (idempotencyKey) {
      const existing = db.prepare('SELECT id FROM outbox WHERE idempotency_key = ?').get(idempotencyKey)
      if (existing) return Number(existing.id)
    }
    const at = nowIso()
    const info = db.prepare(
      `INSERT INTO outbox (task_id, text, attempts, next_at, status, last_error, created_at, updated_at, purpose, idempotency_key)
       VALUES (?, ?, 0, ?, 'pending', NULL, ?, ?, ?, ?)`,
    ).run(taskId, content, at, at, at, purpose, idempotencyKey)
    const outboxId = Number(info.lastInsertRowid)
    const insertItem = db.prepare(
      'INSERT INTO outbox_items (outbox_id, task_id, decision_id, queue_kind, queue_id) VALUES (?, ?, ?, ?, ?)',
    )
    for (const item of items) {
      insertItem.run(outboxId, item.taskId ?? null, item.decisionId ?? null, item.queueKind ?? null, item.queueId ?? null)
    }
    return outboxId
  }

  function outboxResultOf(row) {
    if (!row) return { sent: false, reason: 'missing-outbox' }
    if (row.status === OUTBOX_STATUS.ACCEPTED || row.status === 'sent') {
      return { sent: true, outboxId: row.id, attempts: row.attempts }
    }
    if (row.status === OUTBOX_STATUS.PENDING) {
      return { sent: false, queued: true, outboxId: row.id, reason: row.last_error ?? 'retry-wait' }
    }
    if (row.status === OUTBOX_STATUS.UNKNOWN) {
      return { sent: false, unknown: true, outboxId: row.id, reason: row.last_error ?? 'unknown' }
    }
    if (row.status === OUTBOX_STATUS.SENDING) {
      return { sent: false, sending: true, outboxId: row.id, reason: 'sending' }
    }
    return { sent: false, reason: row.last_error ?? row.status, outboxId: row.id }
  }

  /** 平台已受理：同一事务更新 outbox、成员决定、soon/digest 队列和 soon 批次，逐项同一回执。 */
  function settleOutboxAccepted(outboxId, deliveredAt) {
    db.prepare(
      "UPDATE outbox SET status = ?, accepted_at = ?, last_error = NULL, updated_at = ? WHERE id = ?",
    ).run(OUTBOX_STATUS.ACCEPTED, deliveredAt, deliveredAt, outboxId)
    const updateDecision = db.prepare(
      `UPDATE notification_decisions
          SET delivery_status = 'sent', delivered_at = COALESCE(delivered_at, ?),
              outbox_id = COALESCE(outbox_id, ?)
        WHERE id = ?`,
    )
    const updateSoon = db.prepare("UPDATE soon_queue SET status = 'sent', delivered_at = ? WHERE id = ?")
    const updateDigest = db.prepare("UPDATE digest_queue SET status = 'sent', delivered_at = ? WHERE id = ?")
    for (const item of outboxItemsOf(outboxId)) {
      if (item.decision_id != null) updateDecision.run(deliveredAt, outboxId, item.decision_id)
      if (item.queue_kind === 'soon' && item.queue_id != null) updateSoon.run(deliveredAt, item.queue_id)
      if (item.queue_kind === 'digest' && item.queue_id != null) updateDigest.run(deliveredAt, item.queue_id)
    }
    for (const batchId of soonBatchIdsOf(outboxId)) {
      db.prepare("UPDATE soon_batches SET status = 'sent', delivered_at = ? WHERE id = ?").run(deliveredAt, batchId)
    }
  }

  /** 明确未受理、还可有限重试：回退 pending 并安排下一次，成员显示已排队。 */
  function settleOutboxRetry(outboxId, nextAt, reason) {
    const at = nowIso()
    db.prepare(
      'UPDATE outbox SET status = ?, next_at = ?, last_error = ?, updated_at = ? WHERE id = ?',
    ).run(OUTBOX_STATUS.PENDING, nextAt, reason, at, outboxId)
    const decision = db.prepare(
      `UPDATE notification_decisions
          SET delivery_status = 'queued_outbox', outbox_id = COALESCE(outbox_id, ?)
        WHERE id = ?`,
    )
    for (const item of outboxItemsOf(outboxId)) {
      if (item.decision_id != null) decision.run(outboxId, item.decision_id)
      if (item.queue_kind === 'soon' && item.queue_id != null) {
        db.prepare("UPDATE soon_queue SET status = 'queued', outbox_id = COALESCE(outbox_id, ?) WHERE id = ?")
          .run(outboxId, item.queue_id)
      }
      if (item.queue_kind === 'digest' && item.queue_id != null) {
        db.prepare("UPDATE digest_queue SET status = 'queued', outbox_id = COALESCE(outbox_id, ?) WHERE id = ?")
          .run(outboxId, item.queue_id)
      }
    }
    for (const batchId of soonBatchIdsOf(outboxId)) {
      db.prepare("UPDATE soon_batches SET status = 'queued', outbox_id = COALESCE(outbox_id, ?) WHERE id = ?")
        .run(outboxId, batchId)
    }
  }

  /** 明确失败 / blocked：不重试；成员与队列投影一起结清。 */
  function settleOutboxFailed(outboxId, reason, status = OUTBOX_STATUS.FAILED) {
    const at = nowIso()
    db.prepare('UPDATE outbox SET status = ?, last_error = ?, updated_at = ? WHERE id = ?')
      .run(status, reason, at, outboxId)
    const decision = db.prepare("UPDATE notification_decisions SET delivery_status = 'failed' WHERE id = ?")
    for (const item of outboxItemsOf(outboxId)) {
      if (item.decision_id != null) decision.run(item.decision_id)
      if (item.queue_kind === 'soon' && item.queue_id != null) {
        db.prepare("UPDATE soon_queue SET status = 'failed' WHERE id = ?").run(item.queue_id)
      }
      if (item.queue_kind === 'digest' && item.queue_id != null) {
        db.prepare("UPDATE digest_queue SET status = 'failed' WHERE id = ?").run(item.queue_id)
      }
    }
    for (const batchId of soonBatchIdsOf(outboxId)) {
      db.prepare("UPDATE soon_batches SET status = 'failed' WHERE id = ?").run(batchId)
    }
  }

  /** 结果不明（超时 / 中断 / 不可安全细分）：冻结 unknown，不自动重发，等人工核对。 */
  function settleOutboxUnknown(outboxId, reason) {
    const at = nowIso()
    db.prepare(
      'UPDATE outbox SET status = ?, unknown_at = ?, last_error = ?, updated_at = ? WHERE id = ?',
    ).run(OUTBOX_STATUS.UNKNOWN, at, reason, at, outboxId)
    const decision = db.prepare("UPDATE notification_decisions SET delivery_status = 'unknown' WHERE id = ?")
    for (const item of outboxItemsOf(outboxId)) {
      if (item.decision_id != null) decision.run(item.decision_id)
      if (item.queue_kind === 'soon' && item.queue_id != null) {
        db.prepare("UPDATE soon_queue SET status = 'unknown' WHERE id = ?").run(item.queue_id)
      }
      if (item.queue_kind === 'digest' && item.queue_id != null) {
        db.prepare("UPDATE digest_queue SET status = 'unknown' WHERE id = ?").run(item.queue_id)
      }
    }
    for (const batchId of soonBatchIdsOf(outboxId)) {
      db.prepare("UPDATE soon_batches SET status = 'unknown' WHERE id = ?").run(batchId)
    }
  }

  /**
   * 领取并发送一条 outbox 意图。CAS（status=pending 且 attempts 未变）抢到才发送。
   * 异常 / 空返回值按 classify 分类；unknown 与 failed 都不可被定时器再次选中。
   */
  async function attemptOutboxRow(outboxId) {
    const before = db.prepare('SELECT * FROM outbox WHERE id = ?').get(outboxId)
    if (!before) return { sent: false, reason: 'missing-outbox' }
    if (before.status !== OUTBOX_STATUS.PENDING) return outboxResultOf(before)

    const attemptNo = before.attempts + 1
    const attemptId = `attempt-${outboxId}-${attemptNo}`
    const at = nowIso()
    const claimed = db.prepare(
      `UPDATE outbox SET status = ?, attempts = ?, attempt_id = ?, updated_at = ?
        WHERE id = ? AND status = ? AND attempts = ?`,
    ).run(
      OUTBOX_STATUS.SENDING, attemptNo, attemptId, at,
      outboxId, OUTBOX_STATUS.PENDING, before.attempts,
    )
    if (claimed.changes !== 1) return outboxResultOf(db.prepare('SELECT * FROM outbox WHERE id = ?').get(outboxId))
    db.prepare(
      'INSERT INTO outbox_attempts (attempt_id, outbox_id, attempt_no, started_at) VALUES (?, ?, ?, ?)',
    ).run(attemptId, outboxId, attemptNo, at)

    let outcome
    let errorText = ''
    try {
      const result = await deliver(before.text)
      outcome = classifyDeliveryResult(result)
      if (outcome !== OUTBOX_OUTCOME.ACCEPTED) {
        errorText = result?.code ?? result?.reason ?? result?.error ?? 'not-accepted'
      }
    } catch (error) {
      outcome = classifyDeliveryError(error)
      errorText = error?.code ?? error?.message ?? 'send-error'
      logger?.warn?.(`[dsh-devfish-tasks] 通知发送异常（${outcome}）：${errorText}`)
    }

    const finishedAt = nowIso()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        'UPDATE outbox_attempts SET finished_at = ?, outcome = ?, error = ? WHERE attempt_id = ?',
      ).run(finishedAt, outcome, errorText || null, attemptId)
      if (outcome === OUTBOX_OUTCOME.ACCEPTED) {
        settleOutboxAccepted(outboxId, finishedAt)
        if (before.task_id && attemptNo > 1) {
          recordEvent(before.task_id, null, 'notify-sent', `重试后送达（第 ${attemptNo} 次）`)
        }
      } else if (outcome === OUTBOX_OUTCOME.RETRYABLE && notifyRetryEnabled && attemptNo < notifyRetryMax) {
        const nextAt = new Date(Date.parse(finishedAt) + retryDelaySeconds(attemptNo, notifyRetryBaseSeconds) * 1000).toISOString()
        settleOutboxRetry(outboxId, nextAt, errorText || 'retryable')
        if (before.task_id) recordEvent(before.task_id, null, 'notify-queued', `通知入队重试：${errorText || 'retryable'}`)
      } else if (outcome === OUTBOX_OUTCOME.BLOCKED) {
        settleOutboxFailed(outboxId, errorText || 'blocked', OUTBOX_STATUS.BLOCKED)
        if (before.task_id) recordEvent(before.task_id, null, 'notify-failed', `通知未送达：${errorText || 'blocked'}`)
      } else if (outcome === OUTBOX_OUTCOME.RETRYABLE) {
        // 明确失败且没有重试次数（notifyRetry=false 或已达 notifyRetryMax）。
        settleOutboxFailed(outboxId, errorText || 'retry-exhausted')
        if (before.task_id) recordEvent(before.task_id, null, 'notify-failed', `通知未送达：${errorText || 'retry-exhausted'}`)
      } else {
        settleOutboxUnknown(outboxId, errorText || 'unknown')
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return outboxResultOf(db.prepare('SELECT * FROM outbox WHERE id = ?').get(outboxId))
  }

  /** 进程在 sending 中间退出：一律 unknown，不能把 sending 重置成 pending 后重发。 */
  function recoverOutboxAfterRestart() {
    const stuck = db.prepare('SELECT id FROM outbox WHERE status = ?').all(OUTBOX_STATUS.SENDING)
    for (const row of stuck) {
      const at = nowIso()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare(
          `UPDATE outbox_attempts
              SET finished_at = COALESCE(finished_at, ?), outcome = COALESCE(outcome, 'unknown'),
                  error = COALESCE(error, 'interrupted-while-sending')
            WHERE outbox_id = ? AND finished_at IS NULL`,
        ).run(at, row.id)
        settleOutboxUnknown(row.id, 'interrupted-while-sending')
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
  }

  /**
   * 登记后发送：所有外发先写 outbox intent（含成员），再尝试第一次。
   * 返回 {sent:true} / {sent:false,queued:true,outboxId} / {sent:false,unknown:true,outboxId} 等。
   */
  async function notify(content, taskId = null, { purpose = 'utility', items = null, idempotencyKey = null } = {}) {
    const members = Array.isArray(items) ? items : (taskId == null ? [] : [{ taskId }])
    const outboxId = createOutboxIntent({ content, taskId, purpose, items: members, idempotencyKey })
    if (!deliver || !botId || !targetId) {
      const reason = !deliver ? 'im-unavailable' : 'not-configured'
      db.exec('BEGIN IMMEDIATE')
      try {
        settleOutboxFailed(outboxId, reason, OUTBOX_STATUS.BLOCKED)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      if (taskId) recordEvent(taskId, null, 'notify-failed', `通知未送达：${reason}`)
      return { sent: false, reason, blocked: true, outboxId }
    }
    return await attemptOutboxRow(outboxId)
  }

  /** 取出到期的待发/待重试意图，每次最多 5 条；unknown/failed/accepted 不会被选中。 */
  let outboxDraining = false
  async function drainOutbox() {
    if (!deliver || !botId || !targetId || outboxDraining) return
    outboxDraining = true
    try {
      const due = db.prepare(
        'SELECT id FROM outbox WHERE status = ? AND next_at <= ? ORDER BY id LIMIT 5',
      ).all(OUTBOX_STATUS.PENDING, nowIso())
      for (const row of due) await attemptOutboxRow(row.id)
    } finally {
      outboxDraining = false
    }
  }

  recoverOutboxAfterRestart()

  // 后台重试定时器（15 秒扫一次，到期的才发）
  if (notifyRetryEnabled) {
    ctx.effect(() => {
      const timer = setInterval(() => {
        drainOutbox().catch(() => {})
      }, notifyRetrySweepSeconds * 1000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    }, 'dsh-devfish-tasks: outbox retry')
  }

  // ---- 存储原语 ----
  const insertTask = db.prepare(
    `INSERT INTO tasks (created_at, updated_at, thread_key, origin_message_id, title, body, kind, priority, status, parent_id, context_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectTask = db.prepare('SELECT * FROM tasks WHERE id = ?')
  const insertEvent = db.prepare(
    'INSERT INTO task_events (task_id, at, from_status, to_status, note) VALUES (?, ?, ?, ?, ?)',
  )
  // 只在派活时记录一条原始消息，不把整段对话流水账化。
  const insertMessage = db.prepare(
    `INSERT INTO messages (at, channel, session_id, thread_key, sender, raw_text)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )

  // ---- 成功完成：先入摘要队列，由定时器成批发送；不再一项完成就打断一次 ----
  let digestFlushing = false

  function enqueueDigestItem(taskId, decisionId = null) {
    if (!digestEnabled) return false
    const info = db.prepare(
      "INSERT OR IGNORE INTO digest_queue (task_id, created_at, status, decision_id) VALUES (?, ?, 'pending', ?)",
    ).run(taskId, nowIso(), decisionId)
    if (info.changes > 0) recordEvent(taskId, null, 'digest-queued', '成功结果加入微信摘要队列')
    return info.changes > 0
  }

  async function flushDigest() {
    if (!digestEnabled || !deliver || digestFlushing) return { sent: false, reason: 'not-ready' }
    digestFlushing = true
    try {
      const pending = db.prepare(
        `SELECT d.id AS digest_id, d.created_at AS queued_at, d.decision_id AS decision_id,
                t.id, t.title, t.result_summary, t.result_path
           FROM digest_queue d JOIN tasks t ON t.id = d.task_id
          WHERE d.status = 'pending'
          ORDER BY d.id`,
      ).all()
      if (pending.length === 0) return { sent: false, reason: 'empty' }
      const now = new Date()
      const oldest = Date.parse(pending[0].queued_at)
      if (Number.isFinite(oldest) && digestIntervalMinutes > 0
        && now.getTime() - oldest < digestIntervalMinutes * 60_000) {
        return { sent: false, reason: 'not-due' }
      }
      if (digestQuietEnabled && isQuietAt(now, digestQuietStart, digestQuietEnd)) {
        return { sent: false, reason: 'quiet-hours' }
      }
      const batch = pending.slice(0, digestMaxItems)
      const text = composeDigest(batch, {
        maxSummaryChars: digestSummaryChars,
        now,
        remaining: pending.length - batch.length,
      })
      const result = await notify(text, null, {
        purpose: 'success_digest',
        items: batch.map((item) => ({
          taskId: item.id,
          decisionId: item.decision_id ?? null,
          queueKind: 'digest',
          queueId: item.digest_id,
        })),
        idempotencyKey: `digest:${batch.map((item) => item.digest_id).join(',')}`,
      })
      if (!result.sent && !result.queued && !result.unknown) {
        logger?.warn?.(`[dsh-devfish-tasks] 摘要未发送：${result.reason}`)
      }
      return { ...result, count: batch.length, text }
    } catch (error) {
      logger?.warn?.(`[dsh-devfish-tasks] 摘要发送异常，保留待下次重试：${error?.message ?? error}`)
      return { sent: false, reason: 'exception' }
    } finally {
      digestFlushing = false
    }
  }

  if (digestEnabled) {
    ctx.effect(() => {
      let stopped = false
      const tick = () => {
        if (!stopped) flushDigest().catch(() => {})
      }
      const timer = setInterval(tick, digestSweepSeconds * 1000)
      if (typeof timer.unref === 'function') timer.unref()
      // 重载后若已有到期摘要（例如静默时段结束），尽快补发。
      tick()
      return () => {
        stopped = true
        clearInterval(timer)
      }
    }, 'dsh-devfish-tasks: digest delivery')
  }

  // ---- 短窗合并：用户正在等的普通结果，几秒到几分钟内合并成一条「进展」 ----
  // S1 01.1：固定窗口批次。首项开窗并固定 closes_at，同桶后来项只加入、不推迟；
  // 到期或满批才关闭，整批一条消息、同一回执。旧的逐项 not_before 到点逻辑已废弃。
  let soonFlushing = false

  function soonBucketKeyOf(task) {
    return batchKeyOf({
      owner: 'local',
      channel: WECHAT_CHANNEL,
      account: botId,
      target: targetId,
      thread: task?.thread_key ?? '',
      level: 'soon',
      privacy: 'normal',
    })
  }

  /**
   * 升级前遗留的 pending soon_queue 行没有 batch_id：按它们原来的 created_at
   * 补进固定窗口批次（只迁移 pending；sent/queued 行保持原样，绝不重发）。
   * 这条路径只用于旧库升级，新入队走 enqueueSoonItem。
   */
  function migrateLegacySoonQueue() {
    const legacy = db.prepare(
      "SELECT id, task_id, created_at FROM soon_queue WHERE status = 'pending' AND batch_id IS NULL ORDER BY id",
    ).all()
    for (const row of legacy) {
      const task = db.prepare('SELECT thread_key FROM tasks WHERE id = ?').get(row.task_id) ?? { thread_key: '' }
      const key = soonBucketKeyOf(task)
      const createdMs = Date.parse(row.created_at)
      const anchorMs = Number.isFinite(createdMs) ? createdMs : Date.now()
      let batch = db.prepare(
        "SELECT * FROM soon_batches WHERE batch_key = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
      ).get(key)
      if (batch && !(anchorMs < Date.parse(batch.closes_at) && batch.item_count < soonMaxItems)) batch = null
      if (!batch) {
        const closesAt = new Date(anchorMs + soonCoalesceSeconds * 1000).toISOString()
        const inserted = db.prepare(
          "INSERT INTO soon_batches (batch_key, opened_at, closes_at, status, item_count) VALUES (?, ?, ?, 'open', 0)",
        ).run(key, row.created_at ?? new Date(anchorMs).toISOString(), closesAt)
        batch = db.prepare('SELECT * FROM soon_batches WHERE id = ?').get(Number(inserted.lastInsertRowid))
      }
      db.prepare('UPDATE soon_batches SET item_count = item_count + 1 WHERE id = ?').run(batch.id)
      if (batch.item_count + 1 >= soonMaxItems) {
        db.prepare(
          "UPDATE soon_batches SET status = 'closed', closed_at = COALESCE(closed_at, ?) WHERE id = ?",
        ).run(row.created_at ?? null, batch.id)
      }
      db.prepare('UPDATE soon_queue SET batch_id = ?, not_before = ? WHERE id = ?').run(batch.id, batch.closes_at, row.id)
    }
  }

  function enqueueSoonItem(taskId, decisionId = null) {
    if (db.prepare('SELECT 1 AS hit FROM soon_queue WHERE task_id = ?').get(taskId)) return false
    const at = nowIso()
    const nowMs = Date.parse(at)
    const task = db.prepare('SELECT thread_key FROM tasks WHERE id = ?').get(taskId) ?? { thread_key: '' }
    const key = soonBucketKeyOf(task)
    const openRow = db.prepare(
      "SELECT * FROM soon_batches WHERE batch_key = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
    ).get(key)
    const plan = planSoonEntry({
      nowMs,
      windowSeconds: soonCoalesceSeconds,
      maxItems: soonMaxItems,
      openBatch: openRow ? {
        id: openRow.id,
        itemCount: openRow.item_count,
        closesAtMs: Date.parse(openRow.closes_at),
      } : null,
    })
    const closesAt = new Date(plan.closesAtMs).toISOString()
    let batchId
    if (plan.action === 'join') {
      batchId = plan.batchId
    } else {
      // openRow 若存在但已不能加入（到期/满批），先显式关闭旧窗，再为这一项开新窗。
      if (openRow) {
        db.prepare(
          "UPDATE soon_batches SET status = 'closed', closed_at = COALESCE(closed_at, ?) WHERE id = ?",
        ).run(at, openRow.id)
      }
      const info = db.prepare(
        "INSERT INTO soon_batches (batch_key, opened_at, closes_at, status, item_count) VALUES (?, ?, ?, ?, 0)",
      ).run(key, at, closesAt, plan.closeNow ? 'closed' : 'open')
      batchId = Number(info.lastInsertRowid)
      if (plan.closeNow) db.prepare('UPDATE soon_batches SET closed_at = ? WHERE id = ?').run(at, batchId)
    }
    const info = db.prepare(
      "INSERT OR IGNORE INTO soon_queue (task_id, created_at, not_before, status, batch_id, decision_id) VALUES (?, ?, ?, 'pending', ?, ?)",
    ).run(taskId, at, closesAt, batchId, decisionId)
    if (info.changes === 0) return false
    db.prepare('UPDATE soon_batches SET item_count = item_count + 1 WHERE id = ?').run(batchId)
    if (plan.closeNow && plan.action === 'join') {
      db.prepare(
        "UPDATE soon_batches SET status = 'closed', closed_at = COALESCE(closed_at, ?) WHERE id = ?",
      ).run(at, batchId)
    }
    recordEvent(taskId, null, 'soon-queued', `结果将在约 ${Math.round(soonCoalesceSeconds)} 秒内合并告知`)
    return true
  }

  async function flushSoon() {
    if (!deliver || soonFlushing) return { sent: false, reason: 'not-ready' }
    soonFlushing = true
    try {
      const dueAt = nowIso()
      // 到期窗口先关窗；即使扫描迟到，截止时间仍是首项定下的 closes_at。
      db.prepare(
        "UPDATE soon_batches SET status = 'closed', closed_at = COALESCE(closed_at, ?) WHERE status = 'open' AND closes_at <= ?",
      ).run(dueAt, dueAt)
      const closedBatches = db.prepare(
        "SELECT * FROM soon_batches WHERE status = 'closed' ORDER BY id",
      ).all()
      if (closedBatches.length === 0) return { sent: false, reason: 'empty' }
      let last = { sent: false, reason: 'empty' }
      for (const batch of closedBatches) {
        const pending = db.prepare(
          `SELECT s.id AS soon_id, s.created_at AS queued_at, s.decision_id AS decision_id,
                  t.id, t.title, t.result_summary, t.result_path
             FROM soon_queue s JOIN tasks t ON t.id = s.task_id
            WHERE s.batch_id = ? AND s.status = 'pending'
            ORDER BY s.id`,
        ).all(batch.id)
        if (pending.length === 0) {
          // 空批次只清理状态，不产生外发。
          db.prepare(
            "UPDATE soon_batches SET status = 'sent', delivered_at = COALESCE(delivered_at, ?) WHERE id = ?",
          ).run(nowIso(), batch.id)
          continue
        }
        const now = new Date()
        const text = composeDigest(pending, {
          heading: '⏱ 进展',
          maxSummaryChars: digestSummaryChars,
          now,
          remaining: 0,
        })
        const result = await notify(text, null, {
          purpose: 'success_soon',
          items: pending.map((item) => ({
            taskId: item.id,
            decisionId: item.decision_id ?? null,
            queueKind: 'soon',
            queueId: item.soon_id,
          })),
          idempotencyKey: `soon-batch:${batch.id}`,
        })
        last = { ...result, count: pending.length, text, batchId: batch.id }
        if (!result.sent && !result.queued && !result.unknown) {
          logger?.warn?.(`[dsh-devfish-tasks] 短窗进展未发送：${result.reason}`)
        }
      }
      return last
    } catch (error) {
      logger?.warn?.(`[dsh-devfish-tasks] 短窗进展发送异常，保留待下次重试：${error?.message ?? error}`)
      return { sent: false, reason: 'exception' }
    } finally {
      soonFlushing = false
    }
  }

  ctx.effect(() => {
    let stopped = false
    const tick = () => {
      if (!stopped) flushSoon().catch(() => {})
    }
    const timer = setInterval(tick, soonSweepSeconds * 1000)
    if (typeof timer.unref === 'function') timer.unref()
    tick()
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, 'dsh-devfish-tasks: soon delivery')

  // ---- 通知决策日志：每次 task_finish 的判断与送达结果都留痕，可回放调策略 ----
  function recordDecision(taskId, decision, args = {}) {
    const at = nowIso()
    const hint = {}
    for (const key of ['suggestedLevel', 'needsAction', 'impact', 'uncertain', 'userWaiting', 'why', 'nextStep']) {
      if (args[key] !== undefined) hint[key] = args[key]
    }
    const info = db.prepare(
      `INSERT INTO notification_decisions
        (task_id, decided_at, level, reason, factors_json, worker_hint_json, policy_version, delivery_status,
         memory_rule_id, memory_revision, reason_codes, baseline_level)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    ).run(
      taskId, at, decision.level, decision.reason, JSON.stringify(decision.factors), JSON.stringify(hint),
      decision.policyVersion, decision.matchedRuleId ?? null, decision.memoryRevision ?? null,
      JSON.stringify(decision.reasonCodes ?? []), decision.baselineLevel ?? null,
    )
    return Number(info.lastInsertRowid)
  }

  /** 按决定 ID（不是“任务最新决定”）精确回填；旧版按 task 最新行回填会串代。 */
  function markDecisionDelivery(decisionId, status, { deliveredAt = null, outboxId = null, digestId = null } = {}) {
    if (decisionId == null) return
    try {
      db.prepare(
        `UPDATE notification_decisions
            SET delivery_status = ?, delivered_at = COALESCE(?, delivered_at),
                outbox_id = COALESCE(?, outbox_id), digest_id = COALESCE(?, digest_id)
          WHERE id = ?`,
      ).run(status, deliveredAt, outboxId, digestId, decisionId)
    } catch (error) {
      logger?.warn?.(`[dsh-devfish-tasks] 通知决策回写失败：${error?.message ?? error}`)
    }
  }

  function latestDecisionNote(taskId) {
    const row = db.prepare('SELECT * FROM notification_decisions WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(taskId)
    if (!row) return null
    return `通知：${row.level}（${row.reason ?? ''}${row.delivery_status ? `；${row.delivery_status}` : ''}）`
  }

  /** S4：把本次 Run 的基线/候选/检查写入验证证据表。 */
  function recordTaskVerification(taskId, run, args = {}) {
    if (!run) return null
    if (run.worktree_path) {
      try { captureRunCandidate(db, { runId: run.run_id }) } catch { /* git 不可用也记录已有字段 */ }
    }
    const latestRun = db.prepare('SELECT * FROM assistant_runs WHERE run_id = ?').get(run.run_id) ?? run
    const normalized = normalizeVerificationArgs(args)
    const v = normalized ?? { status: 'unverified', summary: null, checks: [], uncovered: [], baselineFailure: null }
    const at = nowIso()
    const info = db.prepare(
      `INSERT INTO assistant_task_verifications
        (task_id, run_id, verification_status, summary, checks_json, uncovered_json, baseline_failure,
         base_sha, head_sha, branch_ref, worktree_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      taskId, run.run_id, v.status, v.summary, JSON.stringify(v.checks), JSON.stringify(v.uncovered), v.baselineFailure,
      latestRun.base_sha ?? null, latestRun.head_sha ?? null, latestRun.branch_ref ?? null, latestRun.worktree_path ?? null, at,
    )
    return { id: Number(info.lastInsertRowid), ...v, baseSha: latestRun.base_sha ?? null, headSha: latestRun.head_sha ?? null }
  }

  /** S4：跨天承诺。回访提醒由后台扫到期项发出；工作完成只改 task，不自动改承诺。 */
  function commitmentView(row) {
    return {
      id: row.id, taskId: row.task_id === null || row.task_id === undefined ? null : codeOf(row.task_id),
      title: row.title, detail: row.detail, dueAt: row.due_at, timezone: row.timezone,
      checkAt: row.check_at, fallbackChannel: row.fallback_channel, state: row.state,
      outboxId: row.outbox_id, notifiedAt: row.notified_at, fulfilledAt: row.fulfilled_at,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  function createCommitment(args = {}) {
    const title = typeof args.title === 'string' ? args.title.trim().slice(0, 300) : ''
    if (!title) throw new Error('承诺标题不能为空')
    const dueAtMs = Date.parse(args.dueAt ?? '')
    if (!Number.isFinite(dueAtMs)) throw new Error('dueAt 必须是可解析的 ISO 时间，例如 2027-01-02T09:00:00+08:00')
    const taskId = args.taskId === undefined || args.taskId === null || args.taskId === '' ? null : idOf(args.taskId)
    if (args.taskId !== undefined && args.taskId !== null && args.taskId !== '' && taskId === null) throw new Error('无法识别关联任务编号')
    if (taskId !== null && !selectTask.get(taskId)) throw new Error(`任务不存在：${codeOf(taskId)}`)
    const at = nowIso()
    const dueAt = new Date(dueAtMs).toISOString()
    const info = db.prepare(
      `INSERT INTO assistant_commitments
         (task_id, title, detail, owner_id, due_at, timezone, check_at, fallback_channel, state, created_at, updated_at)
       VALUES (?, ?, ?, 'local', ?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(
      taskId, title,
      typeof args.detail === 'string' ? args.detail.trim().slice(0, 2000) : null,
      dueAt,
      typeof args.timezone === 'string' && args.timezone.trim() ? args.timezone.trim().slice(0, 80) : 'Asia/Shanghai',
      typeof args.checkAt === 'string' && Number.isFinite(Date.parse(args.checkAt)) ? new Date(args.checkAt).toISOString() : null,
      typeof args.fallbackChannel === 'string' ? args.fallbackChannel.trim().slice(0, 80) : null,
      at, at,
    )
    return db.prepare('SELECT * FROM assistant_commitments WHERE id = ?').get(Number(info.lastInsertRowid))
  }

  function updateCommitment(id, action, args = {}) {
    const row = db.prepare('SELECT * FROM assistant_commitments WHERE id = ?').get(id)
    if (!row) throw new Error(`承诺不存在：${id}`)
    const at = nowIso()
    if (action === 'fulfill' || action === 'cancel' || action === 'reopen') {
      const state = action === 'fulfill' ? 'fulfilled' : action === 'cancel' ? 'cancelled' : 'pending'
      db.prepare('UPDATE assistant_commitments SET state = ?, fulfilled_at = ?, updated_at = ? WHERE id = ?')
        .run(state, state === 'fulfilled' ? at : null, at, id)
      return db.prepare('SELECT * FROM assistant_commitments WHERE id = ?').get(id)
    }
    if (action === 'reschedule') {
      const dueAtMs = Date.parse(args.dueAt ?? '')
      if (!Number.isFinite(dueAtMs)) throw new Error('reschedule 需要有效的 dueAt')
      db.prepare("UPDATE assistant_commitments SET due_at = ?, state = 'pending', notified_at = NULL, updated_at = ? WHERE id = ?")
        .run(new Date(dueAtMs).toISOString(), at, id)
      return db.prepare('SELECT * FROM assistant_commitments WHERE id = ?').get(id)
    }
    throw new Error('不支持的承诺操作')
  }

  let commitmentSweepBusy = false
  async function sweepCommitments() {
    if (commitmentSweepBusy) return 0
    commitmentSweepBusy = true
    let processed = 0
    try {
      const due = db.prepare(
        "SELECT * FROM assistant_commitments WHERE state = 'pending' AND due_at <= ? ORDER BY due_at, id LIMIT 20",
      ).all(nowIso())
      for (const row of due) {
        try {
          const lines = [`⏰ 约定回访 #${row.id}：${row.title}`]
          if (row.detail) lines.push('', row.detail)
          if (row.task_id !== null && row.task_id !== undefined) lines.push('', `关联任务：${codeOf(row.task_id)}`)
          lines.push('', `约定时间：${row.due_at}${row.timezone ? `（${row.timezone}）` : ''}`,
            '到点了，请核对结果。工作是否完成与这次按约回访分开结算。')
          const sent = await notify(lines.join('\n'), null, {
            purpose: 'commitment-due', idempotencyKey: `commitment:${row.id}:due`,
          })
          const at = nowIso()
          if (sent.sent) {
            db.prepare("UPDATE assistant_commitments SET state = 'notified', notified_at = ?, outbox_id = COALESCE(?, outbox_id), updated_at = ? WHERE id = ?")
              .run(at, sent.outboxId ?? null, at, row.id)
          } else if (sent.queued || sent.unknown || sent.sending) {
            db.prepare("UPDATE assistant_commitments SET state = 'notifying', outbox_id = COALESCE(?, outbox_id), updated_at = ? WHERE id = ? AND state = 'pending'")
              .run(sent.outboxId ?? null, at, row.id)
          } else {
            db.prepare("UPDATE assistant_commitments SET state = 'blocked', outbox_id = COALESCE(?, outbox_id), updated_at = ? WHERE id = ? AND state = 'pending'")
              .run(sent.outboxId ?? null, at, row.id)
          }
          processed += 1
        } catch (error) {
          logger?.warn?.(`[dsh-devfish-tasks] 承诺回访 #${row.id} 发送失败：${error?.message ?? error}`)
        }
      }
      return processed
    } finally {
      commitmentSweepBusy = false
    }
  }

  function recordEvent(id, fromStatus, toStatus, note) {
    insertEvent.run(id, nowIso(), fromStatus ?? null, toStatus, note ?? null)
  }

  /** 唯一的状态迁移入口：写状态、写 updated_at、写流转记录。 */
  function transition(id, next, extra = {}, note = null) {
    const row = selectTask.get(id)
    if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
    const sets = ['updated_at = ?', 'status = ?']
    const params = [nowIso(), next]
    for (const [column, value] of Object.entries(extra)) {
      sets.push(`${column} = ?`)
      params.push(value)
    }
    params.push(id)
    db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params)
    recordEvent(id, row.status, next, note)
    return selectTask.get(id)
  }

  // ---- 审批转发：任务会话卡在审批时发到微信，用户回复「批准 T-xxxx」由 task_decide 回填 ----
  // 不修改 @xmanrui/dsh-im：它自己注册在 approval/request 上，任务会话没有会话绑定时
  // 会 next() 让出决定权（modern-harness-api.mjs 的 #requestApproval），这里接住即可。
  const approvalForwardEnabled = config.approvalForward !== false
  const approvalTimeoutMinutes = Number.isFinite(config.approvalTimeoutMinutes) && config.approvalTimeoutMinutes > 0
    ? config.approvalTimeoutMinutes
    : 10
  // 空集合 = 所有工具都转发；配置后只转发列表里的工具名。
  const approvalTools = new Set(
    (Array.isArray(config.approvalTools) ? config.approvalTools : [])
      .map((name) => String(name).trim())
      .filter(Boolean),
  )

  /** 工人会话 id → 任务号。派发只拿到 schedule id，会话 id 靠 session/event 补。 */
  const sessionTaskIds = new Map()
  /** 任务号 → 待决审批；同一任务同时只允许一条，避免串号。 */
  const pendingApprovals = new Map()

  function textOfContent(content) {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .join('')
  }

  /** 会话标题形如「T-0039 摘要」，派发时由 dispatchTitleOf 写入。 */
  function bindTaskSession(taskId, sessionId) {
    if (!Number.isInteger(taskId) || typeof sessionId !== 'string' || !sessionId) return false
    try {
      const at = nowIso()
      // 同一个真实 session 不能同时属于两个活跃 Run；属于别的任务的直接拒绝。
      if (db.prepare(
        `SELECT 1 FROM assistant_runs WHERE session_id = ? AND task_id <> ?
           AND state IN ('reserved', 'bound', 'active', 'stopping', 'verifying') LIMIT 1`,
      ).get(sessionId, taskId)) return false
      const activeRun = db.prepare(
        `SELECT * FROM assistant_runs WHERE task_id = ?
           AND state IN ('reserved', 'bound', 'active', 'stopping', 'verifying')
          ORDER BY epoch DESC LIMIT 1`,
      ).get(taskId)
      if (activeRun) {
        if (activeRun.session_id && activeRun.session_id !== sessionId) return false
        if (!activeRun.session_id) {
          // 这个 session 属于过本任务的旧尝试（旧 epoch）：不能拿它给新 Run 续命/报告。
          if (db.prepare(
            'SELECT 1 FROM assistant_runs WHERE task_id = ? AND run_id <> ? AND session_id = ? LIMIT 1',
          ).get(taskId, activeRun.run_id, sessionId)) return false
          db.prepare(
            `UPDATE assistant_runs SET session_id = ?, updated_at = ?
              WHERE run_id = ? AND state IN ('reserved', 'bound', 'active', 'stopping', 'verifying')
                AND (session_id IS NULL OR session_id = '')`,
          ).run(sessionId, at, activeRun.run_id)
        }
      }
      const info = db.prepare(
        `UPDATE tasks SET worker_session_id = ?, dispatch_state = 'bound', dispatch_checked_at = ?
          WHERE id = ? AND (worker_session_id IS NULL OR worker_session_id <> ?)`,
      ).run(sessionId, at, taskId, sessionId)
      return info.changes > 0 || Boolean(activeRun)
    } catch (error) {
      logger?.warn?.(`[dsh-devfish-tasks] 会话映射写入失败：${error?.message ?? error}`)
      return false
    }
  }

  function rememberWorkerSession(session) {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || !sessionId || sessionTaskIds.has(sessionId)) return
    const matched = /(^|\s)(T-\d{4,})(?=\s|$)/.exec(String(session?.title ?? ''))
    if (!matched) return
    const id = idOf(matched[2])
    if (id !== null) {
      sessionTaskIds.set(sessionId, id)
      bindTaskSession(id, sessionId)
    }
  }

  /** 标题没赶上时，从工人提示词「你是「任务工人」，负责执行后台任务 T-00xx」反查。 */
  function rememberWorkerSessionFromEvent(session, event) {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || !sessionId || sessionTaskIds.has(sessionId)) return
    if (event?.type !== 'user/message') return
    const matched = /执行后台任务\s*(T-\d{4,})/.exec(textOfContent(event?.data?.content))
    if (!matched) return
    const id = idOf(matched[1])
    if (id !== null) {
      sessionTaskIds.set(sessionId, id)
      bindTaskSession(id, sessionId)
    }
  }

  /** 审批快照：当前 active Run + 当前 revision + 分支/base/head/diff。 */
  function approvalSnapshotOf(taskId) {
    let run = db.prepare(
      "SELECT * FROM assistant_runs WHERE task_id = ? AND state = 'active' ORDER BY epoch DESC LIMIT 1",
    ).get(taskId) ?? null
    if (run?.worktree_path) {
      try {
        captureRunCandidate(db, { runId: run.run_id })
        run = db.prepare('SELECT * FROM assistant_runs WHERE run_id = ?').get(run.run_id) ?? run
      } catch { /* 没 git 环境也允许普通任务审批，只是基线字段为空 */ }
    }
    const revision = db.prepare('SELECT revision FROM assistant_task_control WHERE task_id = ?').get(taskId)?.revision ?? 1
    return {
      run_id: run?.run_id ?? null,
      epoch: run?.epoch ?? null,
      revision,
      branch_ref: run?.branch_ref ?? null,
      base_sha: run?.base_sha ?? null,
      head_sha: run?.head_sha ?? null,
      diff_digest: run?.diff_digest ?? null,
    }
  }

  const APPROVAL_BINDING_FIELDS = ['run_id', 'epoch', 'revision', 'branch_ref', 'base_sha', 'head_sha', 'diff_digest']

  function approvalBindingMatches(approval, snapshot) {
    return APPROVAL_BINDING_FIELDS.every((field) => (approval[field] ?? null) === (snapshot[field] ?? null))
  }

  /** 建一条持久化的一次性审批请求（code 是一次性口令）。 */
  function createApprovalRequest(taskId, toolName, reason) {
    const requestId = randomUUID()
    let code = null
    for (let i = 0; i < 8; i++) {
      const candidate = randomBytes(2).toString('hex').toUpperCase()
      if (!db.prepare('SELECT 1 FROM assistant_approvals WHERE code = ?').get(candidate)) { code = candidate; break }
    }
    if (!code) throw new Error('无法生成唯一审批码')
    const snapshot = approvalSnapshotOf(taskId)
    const createdAt = nowIso()
    const expiresAtMs = Date.now() + approvalTimeoutMinutes * 60_000
    db.prepare(
      `INSERT INTO assistant_approvals
         (request_id, code, task_id, run_id, epoch, revision, tool_name, reason,
          branch_ref, base_sha, head_sha, diff_digest, state, created_at, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(
      requestId, code, taskId, snapshot.run_id, snapshot.epoch, snapshot.revision,
      toolName, reason || null, snapshot.branch_ref, snapshot.base_sha,
      snapshot.head_sha, snapshot.diff_digest, createdAt, expiresAtMs,
    )
    return { requestId, code, expiresAtMs, snapshot }
  }

  function finishPending(taskId, decision, source = 'wechat') {
    const pending = pendingApprovals.get(taskId)
    if (!pending) return false
    pendingApprovals.delete(taskId)
    clearTimeout(pending.timer)
    const state = source === 'timeout' ? 'expired'
      : ['unload', 'cancelled', 'invalidated'].includes(source) ? 'invalidated'
        : decision === 'approve' ? 'approved' : 'rejected'
    try {
      db.prepare(
        `UPDATE assistant_approvals SET state = ?, decided_at = ?, decision_source = ?
          WHERE request_id = ? AND state = 'pending'`,
      ).run(state, nowIso(), source, pending.requestId)
    } catch { /* 审批表异常不能阻断原 Promise 收尾 */ }
    pending.resolve(source === 'timeout' ? 'timeout' : decision)
    setTaskState(taskId, 'working')
    return true
  }

  /** 插件重启/重载后，上次内存里的 pending 审批一律失效（旧批准不能复活）。 */
  function invalidateStaleApprovals() {
    const stale = db.prepare("SELECT request_id, task_id FROM assistant_approvals WHERE state = 'pending'").all()
    for (const approval of stale) {
      db.prepare(
        "UPDATE assistant_approvals SET state = 'invalidated', decided_at = ?, decision_source = 'restart' WHERE request_id = ? AND state = 'pending'",
      ).run(nowIso(), approval.request_id)
      if (approval.task_id) recordEvent(approval.task_id, null, 'approval-invalidated', '插件重启/重载：旧审批失效')
    }
    return stale.length
  }

  /**
   * 会话 → 任务号：先用 session/event 记下的缓存；插件重载后缓存为空，
   * 退回查 schedule 记录的投递会话（与侧边栏「看工人会话」同一来源）。
   */
  async function resolveTaskIdBySession(sessionId) {
    const cached = sessionTaskIds.get(sessionId)
    if (cached) return cached
    if (!scheduleApi || typeof scheduleApi.view !== 'function') return null
    const rows = db.prepare(
      "SELECT id, dispatch_id FROM tasks WHERE dispatch_id IS NOT NULL AND status IN ('pending', 'running') ORDER BY id DESC LIMIT 200",
    ).all()
    for (const row of rows) {
      try {
        const view = await scheduleApi.view({ id: row.dispatch_id })
        // `new` 目标不写 involvedSessionIds，真实会话在投递回执里。
        const target = view?.lastDelivery?.targetSessionId ?? view?.involvedSessionIds?.[0] ?? null
        if (target === sessionId) {
          sessionTaskIds.set(sessionId, row.id)
          bindTaskSession(row.id, sessionId)
          return row.id
        }
      } catch {
        // 调度可能已结束或被删，忽略
      }
    }
    return null
  }

  // ---- S1 01.5：任务投影（本地状态）与后台会话补查 ----
  const DISPATCH_LABELS = {
    bound: '已派发',
    requested: '已提交调度，等待绑定会话',
    dispatching: '正在派发（未确认）',
    pending: '待派发',
    unavailable: '未派发（执行器不可用）',
    disabled: '未派发（自动派发已关闭）',
    failed: '派发失败',
    unknown: '派发状态待核对',
  }
  const DELIVERY_LABELS = {
    sent: '已受理',
    queued_outbox: '已排队重试',
    soon_queued: '已排队（短窗）',
    digest_queued: '已排队（摘要）',
    pending: '待发送',
    unknown: '待核对',
    failed: '发送失败',
    archived: '已归档',
    cancelled: '已取消',
  }

  function dispatchStateOf(row) {
    if (row.worker_session_id) return 'bound'
    if (row.dispatch_state) return row.dispatch_state
    if (row.dispatch_id && (row.status === STATUS.pending || row.status === STATUS.running)) return 'requested'
    if (row.status === STATUS.pending) {
      if (!dispatchEnabled) return 'disabled'
      if (!scheduleApi || typeof scheduleApi.create !== 'function') return 'unavailable'
      return 'pending'
    }
    return null
  }

  function dispatchLabelOf(row) {
    const state = dispatchStateOf(row)
    return state ? (DISPATCH_LABELS[state] ?? state) : null
  }

  function availableActionsOf(row) {
    if (row.status === STATUS.proposed) return ['confirm', 'cancel']
    const actions = []
    if ([STATUS.pending, STATUS.running, STATUS.failed].includes(row.status)) actions.push('cancel')
    if ([STATUS.failed, STATUS.cancelled].includes(row.status)) actions.push('retry')
    return actions
  }

  /** 列表/详情空窗提示：执行器不可用或自动派发关闭时，微信回复直接说未派发。 */
  function dispatchStartNote() {
    if (!dispatchEnabled) return '未派发（自动派发已关闭）'
    if (!scheduleApi || typeof scheduleApi.create !== 'function') return '未派发（执行器不可用）'
    return '已请求派发（实际派发状态见任务页）'
  }

  let dispatchLookupRunning = false
  /**
   * 后台只补查未绑定会话的活跃任务：读 schedule.view 的投递回执并写回本地映射。
   * 列表请求完全不等待它；已 bound / 已终态 / 未派发的历史任务不会逐条查询。
   */
  async function lookupUnboundTaskSessions(limit = dispatchLookupLimit) {
    if (dispatchLookupRunning) return { checked: 0, bound: 0 }
    if (!scheduleApi || typeof scheduleApi.view !== 'function') return { checked: 0, bound: 0 }
    const rows = db.prepare(
      `SELECT id, dispatch_id FROM tasks
        WHERE dispatch_id IS NOT NULL AND (worker_session_id IS NULL OR worker_session_id = '')
          AND status IN ('pending', 'running')
        ORDER BY id DESC LIMIT ?`,
    ).all(limit)
    if (rows.length === 0) return { checked: 0, bound: 0 }
    dispatchLookupRunning = true
    let checked = 0
    let bound = 0
    try {
      for (const row of rows) {
        let sessionId = null
        try {
          const view = await scheduleApi.view({ id: row.dispatch_id })
          checked += 1
          sessionId = view?.lastDelivery?.targetSessionId ?? view?.involvedSessionIds?.[0] ?? null
        } catch {
          // 调度可能已结束或被删；保持未绑定，稍后再查，不把它当失败。
        }
        try { db.prepare('UPDATE tasks SET dispatch_checked_at = ? WHERE id = ?').run(nowIso(), row.id) } catch { /* ignore */ }
        if (sessionId && bindTaskSession(row.id, sessionId)) bound += 1
      }
      return { checked, bound }
    } finally {
      dispatchLookupRunning = false
    }
  }

  // 一次性/分批修复 S1 01.5 以前的历史任务：旧库 worker_session_id 为空，但 schedule 回执还认得会话。
  // 只补本地映射（给「看工人会话」按钮用）；不重派、不改任务状态、不在列表请求里逐条 view。
  const historicalBackfillAttempted = new Set()
  let historicalBackfillRunning = false
  async function backfillHistoricalTaskSessions(limit = 25) {
    if (historicalBackfillRunning || !scheduleApi || typeof scheduleApi.view !== 'function') return { checked: 0, bound: 0, attempted: 0 }
    const rows = db.prepare(
      `SELECT id, dispatch_id FROM tasks
        WHERE dispatch_id IS NOT NULL AND dispatch_id <> ''
          AND (worker_session_id IS NULL OR worker_session_id = '')
        ORDER BY CASE WHEN dispatch_checked_at IS NULL THEN 0 ELSE 1 END, id DESC LIMIT ?`,
    ).all(limit).filter((row) => !historicalBackfillAttempted.has(row.id))
    if (rows.length === 0) return { checked: 0, bound: 0, attempted: 0 }
    historicalBackfillRunning = true
    let checked = 0
    let bound = 0
    let attempted = 0
    try {
      for (const row of rows) {
        historicalBackfillAttempted.add(row.id)
        attempted += 1
        let sessionId = null
        try {
          const view = await scheduleApi.view({ id: row.dispatch_id })
          checked += 1
          sessionId = view?.lastDelivery?.targetSessionId ?? view?.involvedSessionIds?.[0] ?? null
        } catch { /* 调度可能已结束或被删；查不到就维持无按钮 */ }
        try { db.prepare('UPDATE tasks SET dispatch_checked_at = ? WHERE id = ?').run(nowIso(), row.id) } catch { /* ignore */ }
        if (sessionId && bindTaskSession(row.id, sessionId)) bound += 1
      }
      return { checked, bound, attempted }
    } finally {
      historicalBackfillRunning = false
    }
  }

  async function runHistoricalSessionBackfill() {
    for (let round = 0; round < 20; round += 1) {
      const result = await backfillHistoricalTaskSessions(25)
      if (result.attempted === 0) break
      if (historicalBackfillAttempted.size === 0) break
    }
  }

  if (dispatchEnabled) {
    ctx.effect(() => {
      const timer = setInterval(() => {
        lookupUnboundTaskSessions().catch(() => {})
      }, dispatchLookupSeconds * 1000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    }, 'dsh-devfish-tasks: unbound session lookup')
  }

  // ---- 租约续期：worker 一直在动就滑动续期，避免 30 分钟到期被第二个 worker 抢走重跑 ----
  const leaseRenewMinSeconds = Number.isFinite(config.leaseRenewMinSeconds) && config.leaseRenewMinSeconds >= 5
    ? config.leaseRenewMinSeconds
    : 60
  /** 任务号 → 上次续期时间（毫秒），防止每条事件都写库。 */
  const lastRenewedAt = new Map()

  /**
   * 只续当前 active Run 的租约；必须来自绑定到这个 Run 的真实 session。
   * 旧 epoch 的 session 即使还持有旧 claimToken 也不能续新 Run。
   */
  function renewLease(taskId, minutes = defaultLeaseMinutes, sessionId = null) {
    const row = selectTask.get(taskId)
    if (!row || row.status !== STATUS.running) {
      lastRenewedAt.delete(taskId)
      return false
    }
    const run = db.prepare(
      "SELECT * FROM assistant_runs WHERE task_id = ? AND state = 'active' ORDER BY epoch DESC LIMIT 1",
    ).get(taskId)
    if (!run) return false
    if (sessionId !== null && run.session_id !== sessionId) return false
    const at = nowIso()
    const leaseUntilIso = plusMinutesIso(Math.max(defaultLeaseMinutes, minutes))
    const info = db.prepare(
      `UPDATE tasks SET lease_until = ?, heartbeat_at = ?, updated_at = ?
        WHERE id = ? AND status = 'running' AND claim_token = ?`,
    ).run(leaseUntilIso, at, at, taskId, run.claim_token)
    if (info.changes === 0) return false
    const runInfo = db.prepare(
      `UPDATE assistant_runs SET lease_until_ms = ?, updated_at = ?
        WHERE run_id = ? AND epoch = ? AND state = 'active' AND claim_token = ?`,
    ).run(Date.parse(leaseUntilIso), at, run.run_id, run.epoch, run.claim_token)
    return runInfo.changes > 0
  }

  /** 只改运行时状态，不动 status；终态任务忽略。 */
  function setTaskState(taskId, state) {
    const row = selectTask.get(taskId)
    if (!row || row.status !== STATUS.running) return false
    db.prepare('UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?').run(state, nowIso(), taskId)
    return true
  }

  /** 会话每有动静就续一次，按 leaseRenewMinSeconds 限流。 */
  function touchLeaseFromActivity(taskId, sessionId = null) {
    const now = Date.now()
    const last = lastRenewedAt.get(taskId) ?? 0
    if (now - last < leaseRenewMinSeconds * 1000) return
    if (renewLease(taskId, defaultLeaseMinutes, sessionId)) lastRenewedAt.set(taskId, now)
  }

  /**
   * 每一条"放行"都必须留痕，否则下次又只能猜。
   * 已映射到任务的跳过原因同时写进 task_events，卡片和 /task show 都能看到；
   * 非任务会话（主微信会话等）只是走不到我们，不算异常，不写库。
   */
  function noteApprovalSkip(reason, detail, taskId = null) {
    logger?.warn?.(`[dsh-devfish-tasks] 审批未转发：${reason}${detail ? ` ${detail}` : ''}`)
    if (taskId != null) {
      try {
        recordEvent(taskId, null, 'approval-skipped', `${reason}${detail ? ` ${detail}` : ''}`)
      } catch {
        // 诊断写入失败不能影响审批主链路
      }
    }
  }

  async function handleTaskApproval(request, next) {
    // 发不出微信就没有意义，交回原生处理，别让工具白等。
    if (!deliver) {
      noteApprovalSkip('no-deliver')
      return next()
    }
    // Agent.id 本身就是 SessionId；会话对象不可用时退回 agent.id。
    const sessionId = request?.agent?.session?.id ?? request?.agent?.id
    if (typeof sessionId !== 'string') {
      noteApprovalSkip('no-session-id')
      return next()
    }
    const taskId = await resolveTaskIdBySession(sessionId)
    if (!taskId) {
      noteApprovalSkip('unmapped-session', `session=${sessionId} tool=${request?.toolName ?? '?'}`)
      return next()
    }
    const toolName = String(request?.toolName ?? 'unknown')
    if (approvalTools.size > 0 && !approvalTools.has(toolName)) {
      noteApprovalSkip('tool-filtered', `task=${codeOf(taskId)} tool=${toolName}`, taskId)
      return next()
    }
    // 同任务已有待决审批：交给原生链路，避免两条审批共用一个回复编号。
    if (pendingApprovals.has(taskId)) {
      noteApprovalSkip('already-pending', `task=${codeOf(taskId)}`, taskId)
      return next()
    }
    const row = selectTask.get(taskId)
    if (!row || row.status === STATUS.done || row.status === STATUS.cancelled
      || row.state === 'paused' || row.state === 'stopping') {
      noteApprovalSkip('not-running', `task=${codeOf(taskId)} status=${row?.status ?? 'missing'}`, taskId)
      return next()
    }

    const taskCode = codeOf(taskId)
    const reason = typeof request?.reason === 'string' && request.reason.trim() ? request.reason.trim() : ''
    let approvalInfo
    try {
      approvalInfo = createApprovalRequest(taskId, toolName, reason)
    } catch (error) {
      noteApprovalSkip('approval-store-failed', `task=${taskCode} ${error?.message ?? error}`, taskId)
      return next()
    }
    const { requestId, code: approvalCode } = approvalInfo
    const text = [
      `⚠️ ${taskCode} 请求审批（审批码 ${approvalCode}）`,
      `工具：${toolName}`,
      reason ? `原因：${reason.slice(0, 180)}` : null,
      `回复「批准 ${taskCode} ${approvalCode}」或「拒绝 ${taskCode} ${approvalCode}」，${approvalTimeoutMinutes} 分钟内有效；超时按拒绝处理。`,
      '审批码只对这一次请求有效；任务改口、新提交或重启都会让它失效。',
    ].filter(Boolean).join('\n')

    const decision = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        finishPending(taskId, 'rejected', 'timeout')
      }, approvalTimeoutMinutes * 60_000)
      if (typeof timer.unref === 'function') timer.unref()
      pendingApprovals.set(taskId, {
        resolve, timer, code: approvalCode, requestId, toolName, createdAt: nowIso(),
        expiresAtMs: approvalInfo.expiresAtMs,
      })
      // 等审批期间会话不动，靠事件续期会失效，这里直接按审批时长补足租约。
      renewLease(taskId, approvalTimeoutMinutes + 5, sessionId)
      setTaskState(taskId, 'waiting-approval')
      recordEvent(taskId, row.status, 'approval-requested', `${toolName} 等待微信审批`)
      notify(text, taskId, { purpose: 'approval' }).catch(() => {})
    })

    if (decision === 'timeout') {
      recordEvent(taskId, null, 'approval-timeout', '审批超时，按拒绝处理')
      await notify(`${taskCode} 审批超时（审批码 ${approvalCode}），已按拒绝处理；任务保持可重试。`, taskId, { purpose: 'approval' }).catch(() => {})
      return 'rejected'
    }
    return decision === 'approve' ? 'allowed-once' : 'rejected'
  }

  // 会话事件：记录「工人会话 → 任务号」，顺便做滑动续租（与审批开关无关，始终生效）。
  if (typeof ctx.on === 'function') {
    ctx.effect(() => {
      const disposers = [
        ctx.on('session/event', (session, event) => {
          rememberWorkerSession(session)
          rememberWorkerSessionFromEvent(session, event)
          captureFeedbackCandidate(session, event)
          recordUsageFromSessionEvent(session, event)
          const taskId = sessionTaskIds.get(session?.id)
          if (taskId) touchLeaseFromActivity(taskId, session?.id ?? null)
        }, { global: true }),
      ]
      if (approvalForwardEnabled) {
        // 必须是 waterfall 链最外层：dsh-im 与 api-remotes（Web 客户端审批）都比本插件先注册，
        // 它们挂在等着 GUI/IM 回复的 Promise 上时不会调用 next()，审批就永远到不了这里。
        // 先由本插件判断会话是否属于任务：是任务就发微信等「批准/拒绝 T-xxxx」，
        // 不是任务（主微信会话等）再 next() 交回原链路。
        disposers.push(ctx.on(
          'approval/request',
          (request, next) => handleTaskApproval(request, next),
          { global: true, prepend: true },
        ))
      }
      return () => {
        for (const dispose of disposers) {
          try {
            dispose?.()
          } catch {
            // 卸载失败不影响其他插件
          }
        }
        for (const taskId of [...pendingApprovals.keys()]) {
          finishPending(taskId, 'rejected', 'unload')
        }
      }
    }, 'dsh-devfish-tasks: approval forward')
  }

  // ---- 看门狗：不依赖审批事件，靠心跳识别卡住的任务 ----
  // 审批可能根本没走到 approval/request（工具卡死、沙箱拒绝、事件没发），
  // 这条纯靠库里的 heartbeat_at 兜底，什么原因都能兜住。
  const stuckWatchdogEnabled = config.stuckWatchdog !== false
  const stuckAfterMinutes = Number.isFinite(config.stuckAfterMinutes) && config.stuckAfterMinutes > 0
    ? config.stuckAfterMinutes
    : 5
  const stuckSweepSeconds = Number.isInteger(config.stuckSweepSeconds) && config.stuckSweepSeconds >= 1
    ? config.stuckSweepSeconds
    : 60
  const stuckRenotifyMinutes = Number.isFinite(config.stuckRenotifyMinutes) && config.stuckRenotifyMinutes > 0
    ? config.stuckRenotifyMinutes
    : 30
  /** 任务号 → 上次提醒时间，避免同一个卡住的任务每分钟刷一条。 */
  const stuckNotifiedAt = new Map()

  /** 把分钟数写成 42 分钟 / 3 小时 这种人话。 */
  function humanizeMinutes(minutes) {
    if (!Number.isFinite(minutes) || minutes < 1) return '不到 1 分钟'
    if (minutes < 60) return `${Math.round(minutes)} 分钟`
    const hours = minutes / 60
    return hours < 24 ? `${hours.toFixed(1)} 小时` : `${(hours / 24).toFixed(1)} 天`
  }

  async function sweepStuckTasks() {
    if (!deliver) return
    const now = Date.now()
    const rows = db.prepare("SELECT * FROM tasks WHERE status = 'running'").all()
    const alive = new Set(rows.map((row) => row.id))
    for (const taskId of [...stuckNotifiedAt.keys()]) {
      if (!alive.has(taskId)) stuckNotifiedAt.delete(taskId)
    }
    for (const row of rows) {
      const last = Date.parse(row.heartbeat_at ?? row.updated_at ?? row.created_at ?? '')
      if (!Number.isFinite(last)) continue
      const idleMinutes = (now - last) / 60_000
      if (idleMinutes < stuckAfterMinutes) continue
      const notifiedAt = stuckNotifiedAt.get(row.id) ?? 0
      if (now - notifiedAt < stuckRenotifyMinutes * 60_000) continue
      stuckNotifiedAt.set(row.id, now)
      const code = codeOf(row.id)
      const waiting = row.state === 'waiting-approval'
      const idle = humanizeMinutes(idleMinutes)
      recordEvent(row.id, row.status, 'stuck', `${idle}${waiting ? '等待审批' : '无进展'}`)
      await notify([
        `⚠️ ${code} 已${idle}${waiting ? '卡在审批' : '没有进展'}`,
        row.title,
        waiting
          ? `回复「批准 ${code}」或「拒绝 ${code}」继续。`
          : `可能卡在工具或模型；可等它恢复，或用 /task cancel ${code} 取消。`,
      ].filter(Boolean).join('\n'), row.id, { purpose: 'watchdog' })
    }
  }

  if (stuckWatchdogEnabled) {
    ctx.effect(() => {
      const timer = setInterval(() => {
        sweepStuckTasks().catch(() => {})
      }, stuckSweepSeconds * 1000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    }, 'dsh-devfish-tasks: stuck watchdog')
  }

  /** 统一的行摘要文本，用于工具结果。 */
  function lineOf(row) {
    return `${codeOf(row.id)} [${row.status}] ${row.title}`
  }

  // ---- 共用行操作：工具与 /task 命令走同一套语义，避免两套实现漂移 ----

  /** 解析任务行里的附件列表。 */
  function parseAttachmentList(json) {
    if (typeof json !== 'string' || !json) return []
    try {
      const value = JSON.parse(json)
      return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
    } catch {
      return []
    }
  }

  /**
   * 把消息附件复制进工人可读的工作区目录。
   *
   * 入站附件在 IM 工作区（~/.dsh/im），工人会话的工作区是 dispatchCwd，
   * 不复制过去工人读不到，读越界还会触发审批。原文件保持不动。
   */
  function stageAttachments(code, paths) {
    const list = Array.isArray(paths) ? paths.filter((item) => typeof item === 'string' && item.trim()) : []
    if (list.length === 0) return []
    const staged = []
    for (const source of list) {
      try {
        if (!existsSync(source)) {
          logger?.warn?.(`[dsh-devfish-tasks] 附件不存在：${source}`)
          continue
        }
        mkdirSync(attachmentsRoot, { recursive: true })
        const target = join(attachmentsRoot, `${code}-${basename(source)}`)
        copyFileSync(source, target)
        staged.push(target)
      } catch (error) {
        logger?.warn?.(`[dsh-devfish-tasks] 附件复制失败：${source} ${error?.message ?? error}`)
      }
    }
    return staged
  }

  /** 建一条任务；rawText 非空时同时写一条来源消息。返回新行。 */
  function createTaskRow({
    title, body, rawText, kind, priority, threadKey, context, parentId, attachments,
    status = STATUS.pending, repoPath = null, baseRef = null,
  }) {
    const parent = parentId ? idOf(parentId) : null
    if (parentId && parent === null) throw new Error(`无法识别的任务编号：${parentId}`)
    if (parent !== null && !selectTask.get(parent)) throw new Error(`任务不存在：${codeOf(parent)}`)
    const cleanTitle = String(title ?? '').trim()
    if (!cleanTitle) throw new Error('任务标题不能为空')
    if (!VALID_STATUS.has(status)) throw new Error(`非法任务状态：${status}`)
    let resolvedBase = null
    if (repoPath) {
      if (typeof repoPath !== 'string' || !repoPath.trim()) throw new Error('repoPath 必须是本机 Git 仓库目录')
      try { resolvedBase = resolveRepositoryBase(repoPath, baseRef || null) } catch (error) {
        throw new Error(`无法识别仓库目录 ${repoPath}：${error?.message ?? error}`)
      }
      if (!resolvedBase.ok) throw new Error(`无法解析仓库起始分支（${resolvedBase.reason}）`)
    } else if (baseRef) {
      throw new Error('指定 baseRef 时必须同时传 repoPath')
    }
    // P1：同一标题 + 未完成 + 窗口内 → 不重复建，直接告知已有任务号。
    if (dedupeEnabled && (status === STATUS.pending || status === STATUS.proposed)) {
      const since = new Date(Date.now() - dedupeWindowMinutes * 60_000).toISOString()
      const existing = db.prepare(
        `SELECT * FROM tasks
          WHERE title = ? AND status IN (?, ?) AND created_at >= ? AND parent_id IS NULL
          ORDER BY id DESC LIMIT 1`,
      ).get(cleanTitle, STATUS.pending, STATUS.running, since)
      if (existing) {
        throw new Error(`${codeOf(existing.id)} 已在进行中（同一任务），未重复创建。`)
      }
    }
    const at = nowIso()
    const source = typeof rawText === 'string' ? rawText.trim() : ''
    const originMessageId = source
      ? Number(insertMessage.run(at, 'weixin', null, threadKey ?? null, null, source).lastInsertRowid)
      : null
    const info = insertTask.run(
      at,
      at,
      threadKey ?? null,
      originMessageId,
      cleanTitle,
      body ?? null,
      kind ?? null,
      Number.isInteger(priority) ? priority : 0,
      status,
      parent,
      context ?? null,
    )
    const id = Number(info.lastInsertRowid)
    recordEvent(id, null, status, parent === null ? '登记' : `追加到 ${codeOf(parent)}`)
    const taskSource = recordTaskSource(id, source)
    if (originMessageId && taskSource?.channel) {
      db.prepare('UPDATE messages SET channel = ?, task_id = ? WHERE id = ?').run(taskSource.channel, id, originMessageId)
    }
    const modelSelection = resolveTaskModelSelection(taskModelPolicy, { kind, priority })
    if (modelSelection) {
      db.prepare(
        `INSERT INTO assistant_task_models (task_id, provider, model, reasoning_effort, source, selected_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET provider = excluded.provider, model = excluded.model,
           reasoning_effort = excluded.reasoning_effort, source = excluded.source, selected_at = excluded.selected_at`,
      ).run(id, modelSelection.provider, modelSelection.model, modelSelection.reasoningEffort ?? null, modelSelection.source, nowIso())
      recordEvent(id, null, 'model-auto-selected',
        `自动模型：${modelSelection.provider}/${modelSelection.model}（${modelSelection.source}）`)
    }
    const staged = stageAttachments(codeOf(id), attachments)
    if (staged.length > 0) {
      db.prepare('UPDATE tasks SET attachments_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(staged), nowIso(), id)
      recordEvent(id, status, 'attachments', `附件 ${staged.length} 个已就绪`)
    }
    let worktreeBlocked = false
    if (repoPath && resolvedBase?.ok && status === STATUS.pending) {
      const atNow = nowIso()
      db.prepare(
        `INSERT INTO assistant_task_control
           (task_id, revision, epoch, phase, repo_id, repo_path, target_ref, base_sha, updated_at)
         VALUES (?, 1, 0, 'pending', ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           repo_id = excluded.repo_id, repo_path = excluded.repo_path, target_ref = excluded.target_ref,
           base_sha = excluded.base_sha, updated_at = excluded.updated_at`,
      ).run(id, resolvedBase.repoId, resolvedBase.repoRoot, resolvedBase.baseRef, resolvedBase.baseSha, atNow)
      const prepared = reserveRepoRun(selectTask.get(id))
      if (!prepared?.ok) {
        worktreeBlocked = true
        recordEvent(id, status, 'worktree-blocked',
          `独立工作区准备失败：${prepared?.reason ?? 'unknown'}${prepared?.error ? `：${prepared.error}` : ''}`)
        db.prepare("UPDATE assistant_task_control SET phase = 'blocked', updated_at = ? WHERE task_id = ?")
          .run(nowIso(), id)
      }
    }
    const row = selectTask.get(id)
    // 只有确认过的任务才派发；草稿等 task_confirm。worktree 准备失败不派发。
    if (status === STATUS.pending && !worktreeBlocked) dispatchTask(row).catch(() => {})
    return row
  }

  /** 把一条 run input 通过宿主 agent.steer 送进当前 active 会话；失败留下 pending 等人读。 */
  function deliverRunInput(taskId, seq, text) {
    if (!agentsApi || typeof agentsApi.get !== 'function') return false
    const run = db.prepare(
      "SELECT * FROM assistant_runs WHERE task_id = ? AND state = 'active' ORDER BY epoch DESC LIMIT 1",
    ).get(taskId)
    if (!run?.session_id) return false
    let agent
    try { agent = agentsApi.get(run.session_id) } catch { return false }
    if (!agent || typeof agent.steer !== 'function') return false
    try {
      agent.steer({
        role: 'user',
        content: [{ type: 'text', text: `[任务 ${codeOf(taskId)} 补充输入 #${seq}] ${text}` }],
        source: { kind: 'dsh-devfish-tasks' },
      })
      db.prepare(
        "UPDATE assistant_run_inputs SET status = 'delivered' WHERE task_id = ? AND seq = ? AND status = 'pending'",
      ).run(taskId, seq)
      recordEvent(taskId, selectTask.get(taskId)?.status ?? null, 'input-delivered',
        `补充输入 #${seq} 已通过 agent.steer 送入执行会话`)
      return true
    } catch (error) {
      recordEvent(taskId, selectTask.get(taskId)?.status ?? null, 'input-delivery-failed',
        `补充输入 #${seq} 送入失败（保留未读）：${error?.message ?? error}`)
      return false
    }
  }

  /** DSH Session 的 assistant/message 带 usage：按 seq 幂等写入，供任务统计汇总。 */
  function recordUsageFromSessionEvent(session, event) {
    if (event?.type !== 'assistant/message' || !event?.data?.usage) return false
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || !sessionId || !Number.isInteger(event.seq)) return false
    const run = db.prepare(
      'SELECT run_id, task_id FROM assistant_runs WHERE session_id = ? ORDER BY epoch DESC LIMIT 1',
    ).get(sessionId)
    if (!run) return false
    const usage = event.data.usage
    const num = (key) => (Number.isFinite(Number(usage[key])) ? Math.max(0, Math.round(Number(usage[key]))) : 0)
    const at = Number.isFinite(event.time) ? new Date(event.time).toISOString() : nowIso()
    try {
      const info = db.prepare(
        `INSERT OR IGNORE INTO assistant_run_usage_events
           (session_id, event_seq, run_id, task_id, at, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
            provider, model, captured_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        sessionId, event.seq, run.run_id, run.task_id, at,
        num('inputTokens'), num('outputTokens'), num('cacheReadTokens'),
        num('cacheWriteTokens'), num('reasoningTokens'), num('totalTokens'),
        event.data.message?.source?.provider ?? null, event.data.message?.source?.model ?? null, nowIso(),
      )
      return info.changes > 0
    } catch (error) {
      logger?.warn?.(`[dsh-devfish-tasks] usage 投影写入失败：${error?.message ?? error}`)
      return false
    }
  }

  /** 追加说明；已完成或已取消的任务拒绝。返回更新后的行。 */
  function appendTaskNote(id, note) {
    const row = selectTask.get(id)
    if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
    if (row.status === STATUS.done || row.status === STATUS.cancelled) {
      throw new Error(`任务 ${codeOf(id)} 已 ${row.status}，不能再追加`)
    }
    const text = String(note ?? '').trim()
    if (!text) throw new Error('补充内容不能为空')
    const at = nowIso()
    const body = row.body ? `${row.body}\n\n[追加 ${at}] ${text}` : `[追加 ${at}] ${text}`
    db.prepare('UPDATE tasks SET body = ?, updated_at = ? WHERE id = ?').run(body, at, id)
    recordEvent(id, row.status, row.status, '追加说明')
    // S2 02.4：改口/补充输入按 seq 持久化，revision 递增；旧审批立即失效。
    db.prepare(
      `INSERT INTO assistant_task_control (task_id, revision, epoch, phase, last_input_seq, updated_at)
       VALUES (?, 1, 0, ?, 0, ?) ON CONFLICT(task_id) DO NOTHING`,
    ).run(id, row.status, at)
    const ctrl = db.prepare('SELECT last_input_seq FROM assistant_task_control WHERE task_id = ?').get(id)
    const seq = (ctrl?.last_input_seq ?? 0) + 1
    const activeRun = db.prepare(
      `SELECT run_id FROM assistant_runs WHERE task_id = ?
         AND state IN ('reserved', 'bound', 'active', 'stopping', 'verifying')
        ORDER BY epoch DESC LIMIT 1`,
    ).get(id)
    db.prepare(
      `INSERT INTO assistant_run_inputs (task_id, run_id, seq, text, source, status, created_at)
       VALUES (?, ?, ?, ?, 'task_append', 'pending', ?)`,
    ).run(id, activeRun?.run_id ?? null, seq, text, at)
    db.prepare(
      'UPDATE assistant_task_control SET last_input_seq = ?, revision = revision + 1, updated_at = ? WHERE task_id = ?',
    ).run(seq, at, id)
    if (pendingApprovals.has(id)) {
      finishPending(id, 'reject', 'invalidated')
      recordEvent(id, null, 'approval-invalidated', '追加输入改变要求：旧审批请求失效')
    }
    recordEvent(id, row.status, 'input-appended', `补充输入 #${seq} 已记录，需当前执行者确认已读`)
    try { deliverRunInput(id, seq, text) } catch { /* 投递失败保留未读，不阻断追加 */ }
    return selectTask.get(id)
  }

  /** S1 01.4：取消时作废还没发出的通知/审批卡；已受理的发送不撤销。 */
  function withdrawTaskDeliveries(taskId) {
    const at = nowIso()
    let changed = 0
    changed += db.prepare(
      `UPDATE notification_decisions SET delivery_status = 'cancelled'
        WHERE task_id = ? AND delivery_status IN ('pending', 'queued_outbox', 'soon_queued', 'digest_queued')`,
    ).run(taskId).changes
    changed += db.prepare(
      "UPDATE soon_queue SET status = 'cancelled' WHERE task_id = ? AND status IN ('pending', 'queued')",
    ).run(taskId).changes
    changed += db.prepare(
      "UPDATE digest_queue SET status = 'cancelled' WHERE task_id = ? AND status IN ('pending', 'queued')",
    ).run(taskId).changes
    const pendingRows = db.prepare(
      `SELECT DISTINCT o.id FROM outbox o
        WHERE o.status = 'pending'
          AND (o.task_id = ? OR EXISTS (
            SELECT 1 FROM outbox_items i WHERE i.outbox_id = o.id AND i.task_id = ?
          ))`,
    ).all(taskId, taskId)
    for (const entry of pendingRows) {
      changed += db.prepare(
        "UPDATE outbox SET status = 'cancelled', last_error = 'task-cancelled', updated_at = ? WHERE id = ? AND status = 'pending'",
      ).run(at, entry.id).changes
    }
    if (changed > 0) recordEvent(taskId, null, 'notify-cancelled', '任务取消：未发出的通知/审批卡片已作废')
    return changed
  }

  /** 取消任务。取消请求立即撤销审批/未发卡片；有真实活动会话时先 stopping，宿主 whenIdle 后才 cancelled。 */
  function cancelTaskRow(id, reason) {
    const row = selectTask.get(id)
    if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
    if (row.status === STATUS.done) throw new Error(`任务 ${codeOf(id)} 已完成，无法取消`)
    if (row.state === 'stopping') return row
    const approvalInvalidated = pendingApprovals.has(id) ? finishPending(id, 'rejected', 'cancelled') : false
    withdrawTaskDeliveries(id)
    if (approvalInvalidated) {
      recordEvent(id, null, 'approval-cancelled', '任务取消：等待中的审批立即拒绝，晚到的批准/拒绝无效')
    }
    const activeRun = db.prepare(
      "SELECT * FROM assistant_runs WHERE task_id = ? AND state = 'active' ORDER BY epoch DESC LIMIT 1",
    ).get(id)
    const sessionId = activeRun?.session_id ?? row.worker_session_id ?? null
    let agent = null
    if (agentsApi && typeof agentsApi.get === 'function' && sessionId) {
      try { agent = agentsApi.get(sessionId) } catch { agent = null }
    }
    if (agent && typeof agent.cancel === 'function' && activeRun) {
      // 有真实活动会话：不能直接说已取消；先请求 cancel，等 whenIdle 的停止证明。
      const at = nowIso()
      db.prepare("UPDATE tasks SET state = 'stopping', updated_at = ? WHERE id = ?").run(at, id)
      db.prepare("UPDATE assistant_task_control SET phase = 'stopping', updated_at = ? WHERE task_id = ?").run(at, id)
      db.prepare("UPDATE assistant_runs SET state = 'stopping', updated_at = ? WHERE run_id = ? AND state = 'active'")
        .run(at, activeRun.run_id)
      recordEvent(id, row.status, 'stop-requested', `请求宿主停止执行：${reason ?? '用户取消'}`)
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: false })
      } catch (error) {
        recordEvent(id, null, 'stop-unknown', `请求停止失败：${error?.message ?? error}`)
        return selectTask.get(id)
      }
      const waiting = typeof agent.whenIdle === 'function' ? agent.whenIdle() : Promise.resolve()
      Promise.resolve(waiting).then(() => {
        const current = selectTask.get(id)
        if (!current || current.state !== 'stopping') return
        transition(id, STATUS.cancelled, {
          lease_until: null,
          state: null,
          heartbeat_at: null,
          claim_token: null,
        }, reason ?? null)
        closeActiveRun(id, 'cancelled', 'cancelled')
        recordEvent(id, null, 'stop-confirmed', '宿主已确认执行停止（whenIdle）')
      }).catch((error) => {
        recordEvent(id, null, 'stop-unknown', `等待宿主停止确认失败：${error?.message ?? error}`)
      })
      return selectTask.get(id)
    }
    // 没有可停止的宿主 agent（旧任务/未绑定会话）：沿用 S1 的立即取消语义。
    transition(id, STATUS.cancelled, {
      lease_until: null,
      state: null,
      heartbeat_at: null,
      claim_token: null,
    }, reason ?? null)
    closeActiveRun(id, 'cancelled', 'cancelled')
    return selectTask.get(id)
  }

  /** 兼容模式下的待确认草稿会过期：超时静默丢弃，不再长期占用卡片/任务号。 */
  function pauseTaskRow(id, reason) {
    const row = selectTask.get(id)
    if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
    if (row.status !== STATUS.pending && row.status !== STATUS.running) {
      throw new Error(`任务 ${codeOf(id)} 当前是 ${row.status}，不能暂停`)
    }
    if (pendingApprovals.has(id)) finishPending(id, 'reject', 'invalidated')
    const at = nowIso()
    db.prepare("UPDATE tasks SET state = 'paused', updated_at = ? WHERE id = ?").run(at, id)
    db.prepare("UPDATE assistant_task_control SET phase = 'paused', updated_at = ? WHERE task_id = ?").run(at, id)
    recordEvent(id, row.status, 'task-paused', reason ? `任务暂停：${reason}` : '任务暂停')
    const activeRun = db.prepare(
      "SELECT * FROM assistant_runs WHERE task_id = ? AND state = 'active' ORDER BY epoch DESC LIMIT 1",
    ).get(id)
    const sessionId = activeRun?.session_id ?? row.worker_session_id ?? null
    let agent = null
    if (agentsApi && typeof agentsApi.get === 'function' && sessionId) {
      try { agent = agentsApi.get(sessionId) } catch { agent = null }
    }
    if (agent && typeof agent.cancel === 'function' && activeRun) {
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        recordEvent(id, row.status, 'pause-requested', '已请求宿主中止当前回合（keepInbox，不丢待处理输入）')
        const waiting = typeof agent.whenIdle === 'function' ? agent.whenIdle() : Promise.resolve()
        Promise.resolve(waiting).then(() => {
          recordEvent(id, null, 'pause-confirmed', '宿主 whenIdle 已确认当前回合暂停')
        }).catch(() => {})
      } catch (error) {
        recordEvent(id, null, 'pause-request-failed', `请求宿主暂停失败：${error?.message ?? error}`)
      }
    }
    return selectTask.get(id)
  }

  function resumeTaskRow(id) {
    const row = selectTask.get(id)
    if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
    if (row.state !== 'paused') throw new Error(`任务 ${codeOf(id)} 当前没有暂停`)
    const at = nowIso()
    if (row.status === STATUS.running) {
      const lease = plusMinutesIso(defaultLeaseMinutes)
      db.prepare("UPDATE tasks SET state = 'working', lease_until = ?, heartbeat_at = ?, updated_at = ? WHERE id = ?")
        .run(lease, at, at, id)
      const run = db.prepare(
        "SELECT * FROM assistant_runs WHERE task_id = ? AND state = 'active' ORDER BY epoch DESC LIMIT 1",
      ).get(id)
      if (run) {
        db.prepare('UPDATE assistant_runs SET lease_until_ms = ?, updated_at = ? WHERE run_id = ?')
          .run(Date.parse(lease), at, run.run_id)
        lastRenewedAt.delete(id)
        if (run.session_id && agentsApi && typeof agentsApi.get === 'function') {
          try {
            const agent = agentsApi.get(run.session_id)
            if (agent && typeof agent.followup === 'function') {
              agent.followup({
                role: 'user',
                content: [{ type: 'text', text: `[任务 ${codeOf(id)} 恢复] 用户已恢复任务，请先 task_get 查看状态与补充输入后继续。` }],
                source: { kind: 'dsh-devfish-tasks' },
              })
              recordEvent(id, row.status, 'resume-sent', '已通过宿主 followup 唤醒执行会话')
            }
          } catch (error) {
            recordEvent(id, null, 'resume-send-failed', `恢复输入送入失败：${error?.message ?? error}`)
          }
        }
      }
    } else {
      db.prepare('UPDATE tasks SET state = NULL, updated_at = ? WHERE id = ?').run(at, id)
    }
    db.prepare('UPDATE assistant_task_control SET phase = ?, updated_at = ? WHERE task_id = ?')
      .run(row.status === STATUS.running ? 'running' : 'pending', at, id)
    recordEvent(id, row.status, 'task-resumed', '任务继续')
    return selectTask.get(id)
  }

  /** 兼容模式下的待确认草稿会过期：超时静默丢弃，不再长期占用卡片/任务号。 */
  function expireOldProposals() {
    const cutoff = new Date(Date.now() - proposalTtlMinutes * 60_000).toISOString()
    const stale = db.prepare(
      "SELECT id FROM tasks WHERE status = 'proposed' AND created_at <= ? ORDER BY id",
    ).all(cutoff)
    let expired = 0
    for (const row of stale) {
      try {
        cancelTaskRow(row.id, `拟建草稿超过 ${proposalTtlMinutes} 分钟未确认，自动过期`)
        expired += 1
      } catch (error) {
        logger?.warn?.(`[dsh-devfish-tasks] 草稿 ${codeOf(row.id)} 过期失败：${error?.message ?? error}`)
      }
    }
    if (expired > 0) logger?.info?.(`[dsh-devfish-tasks] 已自动过期 ${expired} 条拟建草稿`)
    return expired
  }

  ctx.effect(() => {
    const sweep = () => {
      try {
        expireOldProposals()
      } catch (error) {
        logger?.warn?.(`[dsh-devfish-tasks] 草稿过期扫描失败：${error?.message ?? error}`)
      }
    }
    const timer = setInterval(sweep, proposalSweepSeconds * 1000)
    if (typeof timer.unref === 'function') timer.unref()
    sweep()
    return () => clearInterval(timer)
  }, 'dsh-devfish-tasks: proposal expiry')

  /** 查询任务行；status 省略且 all=false 时返回未完成。 */
  function queryTasks({ status, limit, all } = {}) {
    const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 20
    if (status) {
      if (!VALID_STATUS.has(status)) throw new Error(`非法状态：${status}`)
      return db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, id LIMIT ?')
        .all(status, size)
    }
    if (all) {
      return db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?').all(size)
    }
    return db.prepare(
      "SELECT * FROM tasks WHERE status IN ('pending','running') ORDER BY priority DESC, id LIMIT ?",
    ).all(size)
  }

  const STATUS_LABEL = Object.freeze({
    proposed: '待确认',
    pending: '待处理',
    running: '运行中',
    done: '完成',
    failed: '失败',
    cancelled: '取消',
  })

  /** 命令里用的短时间：今天 HH:MM / 昨天 HH:MM / MM-DD HH:MM。 */
  function shortTime(iso) {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return ''
    const pad = (value) => String(value).padStart(2, '0')
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
    const now = new Date()
    if (date.toDateString() === now.toDateString()) return `今天 ${clock}`
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000)
    if (date.toDateString() === yesterday.toDateString()) return `昨天 ${clock}`
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`
  }

  const COMMAND_USAGE = [
    '用法：',
    '/task <描述>              建任务（直接执行）',
    '/task list               列未完成',
    '/task list all           连已完成（最近 20）',
    '/task show T-0007        任务详情',
    '/task add T-0007 <补充>  追加说明',
    '/task cancel T-0007 <原因>  取消任务',
    '/task pause T-0007 [原因]  暂停任务（保留任务号，撤销待决审批）',
    '/task resume T-0007       继续已暂停的任务',
    '/task drafts             列待确认草稿',
    '/task confirm T-0007     确认草稿并派发',
    '/task discard T-0007     丢弃草稿',
    '/task memory             查看我记住的协作偏好',
    '/task memory forget <编号>  忘掉某条记忆',
    '/task insights [天数]    查看通知与记忆运行指标（默认 7 天，最多 90 天）',
    '/task help               查看用法',
  ].join('\n')

  /**
   * 命令入口：业务错误一律转成人话返回，不让它变成工具异常。
   * 命令是给人用的，报错也应该像一句回复。
   */
  function runTaskCommand(raw, attachments) {
    try {
      return executeTaskCommand(raw, attachments)
    } catch (error) {
      return String(error?.message ?? error)
    }
  }

  /** 通用字符串命令幂等：同 commandId + 同 payload 只执行一次，返回第一次的文本。 */
  function runCommandWithId(commandId, payload, fn) {
    const cid = typeof commandId === 'string' && commandId.trim() ? commandId.trim().slice(0, 200) : null
    if (!cid) return fn()
    const payloadJson = JSON.stringify(payload)
    const seen = db.prepare('SELECT payload_json, result_json FROM assistant_commands WHERE command_id = ?').get(cid)
    if (seen) {
      if (seen.payload_json !== payloadJson) throw new Error(`commandId ${cid} 已用于不同命令参数`)
      return JSON.parse(seen.result_json).reply
    }
    const reply = fn()
    db.prepare(
      'INSERT INTO assistant_commands (command_id, task_id, payload_json, result_json, created_at) VALUES (?, NULL, ?, ?, ?)',
    ).run(cid, payloadJson, JSON.stringify({ reply }), nowIso())
    return reply
  }

  /**
   * 确定性解析 /task 命令。
   *
   * 之所以把解析放在代码里：/task 是以普通文本到达模型的，让模型自己解析会把
   * "/task cancel T-0007" 误读成建任务。模型只负责转发原文。
   */
  function executeTaskCommand(raw, attachments) {
    const text = String(raw ?? '').trim()
    const list = Array.isArray(attachments)
      ? attachments.filter((item) => typeof item === 'string' && item.trim())
      : []
    const matched = /^\/task(?:\s+([\s\S]*))?$/i.exec(text)
    if (!matched) return COMMAND_USAGE
    const rest = (matched[1] ?? '').trim()
    // 只有附件没有文字时仍然建任务；两者都没有才给用法。
    if (!rest && list.length === 0) return COMMAND_USAGE

    const [head, ...headRest] = rest.split(/\s+/)
    const sub = head.toLowerCase()
    const tail = headRest.join(' ').trim()

    if (sub === 'help' || sub === '?') return COMMAND_USAGE

    if (sub === 'insights' || sub === 'stats' || sub === '指标') {
      const days = Number.parseInt(tail.trim(), 10)
      return formatInsights(computeNotificationInsights(Number.isInteger(days) ? days : 7))
    }

    if (sub === 'memory' || sub === 'remember' || sub === 'memories') {
      if (!memory) return '记忆功能当前未启用（config.memory=false）。'
      const [action, ...actionRest] = tail.split(/\s+/).filter(Boolean)
      if (action && ['forget', 'delete', 'remove', '忘记', '删掉'].includes(action.toLowerCase())) {
        const target = actionRest[0]
        if (!/^\d+$/.test(target ?? '')) return '请给出记忆编号，例如 /task memory forget 2（编号用 /task memory 查看）'
        const removed = memory.forget({ id: Number(target), reason: '用户通过 /task memory forget 删除' })
        if (!removed) return `没有找到生效中的记忆 #${target}。`
        return `已忘掉记忆 #${removed.id}：${clipText(removed.content, 60)}`
      }
      const rows = memory.list({ limit: 50 })
      if (rows.length === 0) return '我还没有记住你的协作偏好。'
      const lines = [`我记住的协作偏好（${rows.length} 条，活跃中）`]
      for (const row of rows) lines.push(memory.formatItem(row))
      lines.push('纠正我：直接说“以后这种…/别推…”，我会立刻更新；删除：/task memory forget <编号>')
      return lines.join('\n')
    }

    if (sub === 'list' || sub === 'ls') {
      const all = tail.toLowerCase() === 'all'
      const rows = queryTasks({ all })
      if (rows.length === 0) return all ? '还没有任何任务。' : '没有未完成的任务。'
      const lines = [all ? `最近 ${rows.length} 条任务` : `未完成 ${rows.length} 条`]
      for (const row of rows) {
        lines.push(
          `${codeOf(row.id)}  ${STATUS_LABEL[row.status] ?? row.status}  ${row.title}  ${shortTime(row.created_at)}`,
        )
      }
      if (!all) {
        const draftCount = db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE status = ?').get(STATUS.proposed).c
        if (draftCount > 0) lines.push(`另有 ${draftCount} 条待确认，用 /task drafts 查看`)
      }
      return lines.join('\n')
    }

    if (sub === 'drafts' || sub === 'draft') {
      const rows = db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY id DESC LIMIT 20').all(STATUS.proposed)
      if (rows.length === 0) return '没有待确认的草稿。'
      const lines = [`待确认 ${rows.length} 条`]
      for (const row of rows) {
        lines.push(`${codeOf(row.id)}  ${row.title}  ${shortTime(row.created_at)}`)
      }
      lines.push('回复「建」确认，或 /task discard <编号> 丢弃。')
      return lines.join('\n')
    }

    if (sub === 'show' || sub === 'get') {
      const [idToken] = tail.split(/\s+/)
      const id = idOf(idToken ?? '')
      if (id === null) return `请给出任务编号，例如 /task show T-0007\n\n${COMMAND_USAGE}`
      const row = selectTask.get(id)
      if (!row) return `任务不存在：${codeOf(id)}`
      const events = db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id').all(id)
      return [
        `${codeOf(row.id)} [${row.status}] ${row.title}`,
        row.body ? `要求：${row.body}` : null,
        row.context_json ? `上下文：${row.context_json}` : null,
        row.result_summary ? `结果：${row.result_summary}` : null,
        row.result_path ? `产物：${row.result_path}` : null,
        row.error ? `错误：${row.error}` : null,
        row.worker_id ? `执行者：${row.worker_id}（第 ${row.attempts} 次）` : null,
        latestDecisionNote(row.id),
        `创建：${shortTime(row.created_at)}`,
        `流转：${events.map((entry) => `${shortTime(entry.at)} ${entry.to_status}`).join(' → ')}`,
      ].filter(Boolean).join('\n')
    }

    if (sub === 'add' || sub === 'append') {
      const [idToken, ...noteTokens] = tail.split(/\s+/)
      const id = idOf(idToken ?? '')
      if (id === null) return `请给出任务编号，例如 /task add T-0007 补充一句\n\n${COMMAND_USAGE}`
      const note = noteTokens.join(' ').trim()
      if (!note) return '请补充要追加的内容。'
      appendTaskNote(id, note)
      const seq = db.prepare('SELECT last_input_seq FROM assistant_task_control WHERE task_id = ?').get(id)?.last_input_seq ?? 0
      return `已追加到 ${codeOf(id)}（补充输入 #${seq}；需当前执行者 task_ack_input 确认已读）`
    }

    if (sub === 'cancel' || sub === 'drop') {
      const [idToken, ...reasonTokens] = tail.split(/\s+/)
      const id = idOf(idToken ?? '')
      if (id === null) return `请给出任务编号，例如 /task cancel T-0007 不做了\n\n${COMMAND_USAGE}`
      const row = selectTask.get(id)
      if (!row) return `任务不存在：${codeOf(id)}`
      const wasProposed = row.status === STATUS.proposed
      const updated = cancelTaskRow(id, reasonTokens.join(' ').trim() || null)
      if (updated?.state === 'stopping') return `${codeOf(id)} 正在停止，等待宿主确认停止（尚未取消）。`
      return wasProposed ? `${codeOf(id)} 已丢弃（草稿未创建）。` : `${codeOf(id)} 已取消。`
    }

    if (sub === 'pause') {
      const [idToken, ...reasonTokens] = tail.split(/\s+/)
      const id = idOf(idToken ?? '')
      if (id === null) return `请给出任务编号，例如 /task pause T-0007 先停一下\n\n${COMMAND_USAGE}`
      const row = pauseTaskRow(id, reasonTokens.join(' ').trim() || '')
      return `任务 ${codeOf(id)} 已暂停（${row.status}）。`
    }

    if (sub === 'resume' || sub === 'continue') {
      const [idToken] = tail.split(/\s+/)
      const id = idOf(idToken ?? '')
      if (id === null) return `请给出任务编号，例如 /task resume T-0007\n\n${COMMAND_USAGE}`
      const row = resumeTaskRow(id)
      return `任务 ${codeOf(id)} 已继续（${row.status}）。`
    }

    if (sub === 'confirm' || sub === 'ok') {
      const [idToken] = tail.split(/\s+/)
      const id = idOf(idToken ?? '')
      if (id === null) return `请给出草稿编号，例如 /task confirm T-0007\n\n${COMMAND_USAGE}`
      const row = selectTask.get(id)
      if (!row) return `任务不存在：${codeOf(id)}`
      if (row.status !== STATUS.proposed) {
        return `任务 ${codeOf(id)} 当前是 ${STATUS_LABEL[row.status] ?? row.status}，不是待确认状态。`
      }
      const updated = transition(id, STATUS.pending, {}, '用户确认')
      dispatchTask(updated).catch(() => {})
      return `已登记 ${codeOf(id)}，${dispatchStartNote()}；完成后进入摘要。`
    }

    if (sub === 'discard') {
      const [idToken] = tail.split(/\s+/)
      const id = idOf(idToken ?? '')
      if (id === null) return `请给出草稿编号，例如 /task discard T-0007\n\n${COMMAND_USAGE}`
      const row = selectTask.get(id)
      if (!row) return `任务不存在：${codeOf(id)}`
      if (row.status !== STATUS.proposed) {
        return `任务 ${codeOf(id)} 当前是 ${STATUS_LABEL[row.status] ?? row.status}，不是草稿；要取消请用 /task cancel。`
      }
      cancelTaskRow(id, '用户丢弃草稿')
      return `${codeOf(id)} 已丢弃。`
    }

    // 其余一律当作任务描述
    const description = rest
    const firstLine = description.split('\n')[0].trim()
    const title = firstLine
      ? (firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine)
      : `图片任务（${list.length} 张）`
    const row = createTaskRow({
      title,
      body: description || null,
      rawText: text,
      kind: 'command',
      attachments: list,
    })
    const attachmentNote = list.length > 0 ? `（附件 ${list.length} 个）` : ''
    return `已登记 ${codeOf(row.id)}${attachmentNote}，${dispatchStartNote()}；完成后进入摘要。`
  }

  // ---- 工具 ----
  ctx.tools.register(stringTool({
    name: 'task_create',
    description: '登记一个新的后台任务（只用于明确的后台执行需求，普通问题不要调用）。成功后结果进入微信摘要队列。',
    parameters: {
      title: { type: 'string', required: true, description: '一句话任务标题' },
      body: { type: 'string', description: '任务要求原文，含必要细节；执行者看不到原始聊天' },
      rawText: { type: 'string', description: '触发本任务的那条用户原话，便于日后追溯' },
      kind: { type: 'string', description: '任务类型标签，例如 code / test / research' },
      priority: { type: 'integer', description: '优先级，数字越大越先执行，默认 0' },
      threadKey: { type: 'string', description: '来源会话标识，便于上下文合并' },
      context: { type: 'string', description: '从历史消息提炼的上下文摘要，可为空' },
      parentId: { type: 'string', description: '追加到已有任务时填该任务编号' },
      repoPath: { type: 'string', description: '可选：本机 Git 仓库目录（绝对路径或相对工作区）；提供时在派发前为该 Run 建独立分支/worktree；不读插件级仓库注册表' },
      baseRef: { type: 'string', description: '可选：起始分支/ref（如 main、dev、release/x）；省略用该目录当前检出的分支/HEAD' },
      commandId: { type: 'string', description: '可选的命令幂等键；同一 commandId 重放返回第一次的结果，不重复建任务' },
    },
    execute(args) {
      const commandId = typeof args.commandId === 'string' && args.commandId.trim()
        ? args.commandId.trim().slice(0, 200)
        : null
      const { commandId: _ignoredCommandId, ...payloadArgs } = args
      const payload = JSON.stringify(payloadArgs)
      if (commandId) {
        const seen = db.prepare('SELECT payload_json, result_json FROM assistant_commands WHERE command_id = ?').get(commandId)
        if (seen) {
          if (seen.payload_json !== payload) throw new Error(`commandId ${commandId} 已用于不同命令参数`)
          return JSON.parse(seen.result_json).reply
        }
      }
      const row = createTaskRow(args)
      const reply = `已登记 ${codeOf(row.id)}，${dispatchStartNote()}；完成后进入摘要。`
      if (commandId) {
        db.prepare(
          'INSERT INTO assistant_commands (command_id, task_id, payload_json, result_json, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(commandId, row.id, payload, JSON.stringify({ reply, taskId: codeOf(row.id) }), nowIso())
      }
      return reply
    },
  }))

  // 兼容模式才暴露 task_propose。默认直接回答 / 直接建任务，模型看不到“先拟建”的入口。
  if (triageConfirmEnabled) {
    ctx.tools.register(stringTool({
      name: 'task_propose',
      description:
        '兼容模式专用：只有用户明确要求后台执行、但写入范围有实质歧义时，才存一个待确认草稿。'
        + '普通问题、只读分析、短任务不要用；默认模式请直接回答或 task_create。',
      parameters: {
        title: { type: 'string', required: true, description: '一句话任务标题' },
        body: { type: 'string', description: '任务要求原文，含必要细节；执行者看不到原始聊天' },
        rawText: { type: 'string', description: '触发本任务的用户原话' },
        kind: { type: 'string', description: '任务类型标签，例如 code / test / research' },
        attachments: {
          type: 'array',
          items: { type: 'string' },
          description: '本条消息附带的文件绝对路径（来自 <dsh_im_files>）',
        },
      },
      execute(args) {
        const row = createTaskRow({ ...args, status: STATUS.proposed })
        const count = parseAttachmentList(row.attachments_json).length
        const suffix = count > 0 ? `（附件 ${count} 个）` : ''
        return `拟建 ${codeOf(row.id)}：${row.title}${suffix}\n回复「建」确认创建，回复「不用」我就跳过。`
      },
    }))
  }

  ctx.tools.register(stringTool({
    name: 'task_decide',
    description: '回填微信里对后台任务的审批决定：批准或拒绝正在等待审批的任务。',
    parameters: {
      id: { type: 'string', required: true, description: '任务编号，例如 T-0039' },
      decision: { type: 'string', required: true, description: 'approve 批准；reject 拒绝' },
      code: { type: 'string', description: '微信审批消息里的一次性审批码（推荐必须带）' },
      requestId: { type: 'string', description: '审批请求编号（如果上游提供；与 code 至少带一个）' },
    },
    execute(args) {
      const id = idOf(args.id)
      if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
      const raw = String(args.decision ?? '').trim().toLowerCase()
      const approve = raw === 'approve' || raw === '批准' || raw === '同意' || raw === 'yes'
      const reject = raw === 'reject' || raw === '拒绝' || raw === '不同意' || raw === 'no'
      if (!approve && !reject) throw new Error('decision 只能是 approve 或 reject')
      const pending = pendingApprovals.get(id)
      if (!pending) return `${codeOf(id)} 当前没有等待审批的操作。`
      const suppliedRequestId = typeof args.requestId === 'string' ? args.requestId.trim() : ''
      const suppliedCode = typeof args.code === 'string' ? args.code.trim().replace(/^#/, '').toUpperCase() : ''
      if (suppliedRequestId && suppliedRequestId !== pending.requestId) {
        return `审批请求编号不匹配：${codeOf(id)} 当前等待的不是这个请求，未做任何决定。`
      }
      if (suppliedCode && suppliedCode !== pending.code) {
        return `审批码不匹配：${codeOf(id)} 当前等待的不是这个请求，未做任何决定。`
      }
      if (!suppliedRequestId && !suppliedCode) {
        const prior = db.prepare(
          "SELECT COUNT(*) AS c FROM assistant_approvals WHERE task_id = ? AND state <> 'pending'",
        ).get(id).c
        if (prior > 0) return `请带上本次审批码（回复：批准 ${codeOf(id)} ${pending.code}）。`
      }
      const approval = db.prepare('SELECT * FROM assistant_approvals WHERE request_id = ?').get(pending.requestId)
      if (!approval || approval.state !== 'pending') return `${codeOf(id)} 当前没有等待审批的操作。`
      if (Date.now() > approval.expires_at_ms) {
        finishPending(id, 'reject', 'timeout')
        return `${codeOf(id)} 的审批请求已过期，已按拒绝处理。`
      }
      const snapshot = approvalSnapshotOf(id)
      if (!approvalBindingMatches(approval, snapshot)) {
        finishPending(id, 'reject', 'invalidated')
        recordEvent(id, null, 'approval-invalidated', '审批请求已失效：Run/epoch/revision/分支基线或候选头已变化')
        return `${codeOf(id)} 的审批请求已失效：任务或执行基线已变化，请重新等待审批。`
      }
      finishPending(id, approve ? 'approve' : 'reject', 'wechat')
      recordEvent(id, null, approve ? 'approval-approved' : 'approval-rejected', '微信审批回填')
      return `${codeOf(id)} 已${approve ? '批准' : '拒绝'}（审批码 ${pending.code}）。`
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_confirm',
    description: '兼容模式专用：仅把已有的待确认草稿转成待执行并派发；默认模式不产生草稿。',
    parameters: {
      id: { type: 'string', required: true, description: '草稿任务编号，例如 T-0020' },
    },
    execute(args) {
      const id = idOf(args.id)
      if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
      const row = selectTask.get(id)
      if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
      if (row.status !== STATUS.proposed) {
        throw new Error(`任务 ${codeOf(id)} 当前是 ${row.status}，不是待确认状态`)
      }
      const updated = transition(id, STATUS.pending, {}, '用户确认')
      dispatchTask(updated).catch(() => {})
      return `已登记 ${codeOf(id)}，${dispatchStartNote()}；完成后进入摘要。`
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_append',
    description: '给已有任务追加补充说明；不新建任务。',
    parameters: {
      id: { type: 'string', required: true, description: '任务编号，例如 T-0007' },
      note: { type: 'string', required: true, description: '补充内容' },
      commandId: { type: 'string', description: '可选命令幂等键' },
    },
    execute(args) {
      return runCommandWithId(args.commandId, { kind: 'task_append', id: args.id, note: args.note }, () => {
        const id = idOf(args.id)
        if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
        const row = appendTaskNote(id, args.note)
        const seq = db.prepare('SELECT last_input_seq FROM assistant_task_control WHERE task_id = ?').get(id)?.last_input_seq ?? 0
        return `已追加到 ${codeOf(id)}（${row.status}；补充输入 #${seq}，需当前执行者 task_ack_input 确认已读）`
      })
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_list',
    description: '列出任务，默认只返回未完成的任务。',
    parameters: {
      status: { type: 'string', description: 'pending | running | done | failed | cancelled；省略则返回未完成' },
      limit: { type: 'integer', description: '最多返回条数，默认 20' },
    },
    execute(args) {
      const rows = queryTasks({ status: args.status, limit: args.limit })
      if (rows.length === 0) return '没有符合条件的任务。'
      return rows.map(lineOf).join('\n')
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_get',
    description: '读取一个任务的完整信息和状态流转记录。',
    parameters: {
      id: { type: 'string', required: true, description: '任务编号，例如 T-0007' },
    },
    execute(args) {
      const id = idOf(args.id)
      if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
      const row = selectTask.get(id)
      if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
      const events = db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id').all(id)
      const pendingReports = db.prepare(
        'SELECT kind, at, reason, payload_json FROM task_pending_reports WHERE task_id = ? ORDER BY id DESC LIMIT 3',
      ).all(id).map((report) => {
        let payload = {}
        try { payload = JSON.parse(report.payload_json) } catch { /* legacy */ }
        const text = report.kind === 'finish' ? (payload.resultSummary ?? '') : (payload.error ?? '')
        return `${report.kind === 'finish' ? '完成' : '失败'} ${report.at} ${clipText(text, 80)}（${report.reason}）`
      })
      const pendingInputs = db.prepare(
        `SELECT seq, text, status FROM assistant_run_inputs
          WHERE task_id = ? AND status IN ('pending', 'delivered') ORDER BY seq`,
      ).all(id)
      const pendingApproval = db.prepare(
        "SELECT code FROM assistant_approvals WHERE task_id = ? AND state = 'pending' ORDER BY created_at DESC LIMIT 1",
      ).get(id)
      return [
        lineOf(row),
        row.body ? `要求：${row.body}` : null,
        row.context_json ? `上下文：${row.context_json}` : null,
        row.result_summary ? `结果：${row.result_summary}` : null,
        row.result_path ? `产物：${row.result_path}` : null,
        row.error ? `错误：${row.error}` : null,
        row.worker_id ? `执行者：${row.worker_id}（第 ${row.attempts} 次）` : null,
        latestDecisionNote(row.id),
        row.state === 'waiting-approval' && pendingApproval
          ? `状态：等待微信审批（回复「批准 ${codeOf(row.id)} ${pendingApproval.code}」或「拒绝 ${codeOf(row.id)} ${pendingApproval.code}」）`
          : null,
        row.heartbeat_at ? `心跳：${row.heartbeat_at}` : null,
        row.lease_until ? `租约到期：${row.lease_until}` : null,
        dispatchLabelOf(row) ? `派发：${dispatchLabelOf(row)}` : null,
        pendingReports.length > 0 ? `待核对回报：${pendingReports.join(' | ')}` : null,
        pendingInputs.length > 0
          ? `未处理的补充输入：${pendingInputs.map((entry) => `#${entry.seq} ${clipText(entry.text, 120)}`).join(' | ')}`
          : null,
        `流转：${events.map((entry) => `${entry.at} ${entry.to_status}`).join(' → ')}`,
      ].filter(Boolean).join('\n')
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_pause',
    description: '暂停一个待处理/进行中的任务：保留任务号和 Run，撤销当前待决审批；暂停期间不能认领或完成。',
    parameters: {
      id: { type: 'string', required: true, description: '任务编号，例如 T-0007' },
      reason: { type: 'string', description: '可选：暂停原因' },
      commandId: { type: 'string', description: '可选命令幂等键' },
    },
    execute(args) {
      return runCommandWithId(args.commandId, { kind: 'task_pause', id: args.id, reason: args.reason ?? '' }, () => {
        const id = idOf(args.id)
        if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
        const row = pauseTaskRow(id, typeof args.reason === 'string' ? args.reason.trim() : '')
        return `任务 ${codeOf(id)} 已暂停（${row.status} / state=${row.state}）；待决审批已撤销。`
      })
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_resume',
    description: '继续一个已暂停的任务；运行中的任务会重新给当前 Run 一份租约时间。',
    parameters: {
      id: { type: 'string', required: true, description: '任务编号，例如 T-0007' },
      commandId: { type: 'string', description: '可选命令幂等键' },
    },
    execute(args) {
      return runCommandWithId(args.commandId, { kind: 'task_resume', id: args.id }, () => {
        const id = idOf(args.id)
        if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
        const row = resumeTaskRow(id)
        return `任务 ${codeOf(id)} 已继续（${row.status}）。`
      })
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_ack_input',
    description: '当前执行者确认已读用户追加的改口/补充输入，推进 consumed_seq；有未确认输入时 task_finish 会被拦。',
    parameters: {
      id: { type: 'string', required: true, description: '任务编号，例如 T-0007' },
      claimToken: { type: 'string', required: true, description: 'task_claim 返回的本次 claimToken' },
      upToSeq: { type: 'integer', description: '可选：确认已读到第几个 seq，省略=最新' },
    },
    execute(args) {
      const id = idOf(args.id)
      if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
      const row = selectTask.get(id)
      if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
      const token = typeof args.claimToken === 'string' ? args.claimToken.trim() : ''
      const run = currentRunForClaim(id, token)
      if (!run) return `凭证不匹配或任务不在运行：${codeOf(id)} 的补充输入未确认。`
      const maxSeq = db.prepare('SELECT last_input_seq FROM assistant_task_control WHERE task_id = ?').get(id)?.last_input_seq ?? 0
      if (maxSeq <= 0) return `${codeOf(id)} 没有待确认的补充输入。`
      const requested = Number.isInteger(args.upToSeq) && args.upToSeq > 0
        ? Math.min(args.upToSeq, maxSeq)
        : maxSeq
      const pending = db.prepare(
        "SELECT seq FROM assistant_run_inputs WHERE task_id = ? AND seq <= ? AND status IN ('pending', 'delivered') ORDER BY seq",
      ).all(id, requested)
      if (pending.length === 0) return `${codeOf(id)} 没有新的补充输入需要确认（已确认到 #${run.consumed_seq ?? 0}）。`
      const at = nowIso()
      db.prepare(
        "UPDATE assistant_run_inputs SET status = 'consumed', consumed_at = ? WHERE task_id = ? AND seq <= ? AND status IN ('pending', 'delivered')",
      ).run(at, id, requested)
      db.prepare('UPDATE assistant_runs SET consumed_seq = ?, updated_at = ? WHERE run_id = ?')
        .run(Math.max(run.consumed_seq ?? 0, requested), at, run.run_id)
      recordEvent(id, row.status, 'input-consumed', `执行者确认已读补充输入到 #${requested}`)
      return `已确认 ${codeOf(id)} 的补充输入已读（到 #${requested}）。`
    },
  }))

  /** S1 01.4：旧版/无凭证/凭证不符的回报只收为待核对，不推进任务状态、不触发通知。 */
  function currentRunForClaim(taskId, claimToken) {
    if (!claimToken) return null
    return db.prepare(
      "SELECT * FROM assistant_runs WHERE task_id = ? AND state = 'active' AND claim_token = ? ORDER BY epoch DESC LIMIT 1",
    ).get(taskId, claimToken) ?? null
  }

  function recordUnverifiedReport(row, kind, args = {}) {
    const at = nowIso()
    const payload = kind === 'finish'
      ? {
        resultSummary: args.resultSummary ?? '',
        resultPath: args.resultPath ?? null,
        suggestedLevel: args.suggestedLevel ?? null,
      }
      : { error: args.error ?? '' }
    const reason = row.status !== STATUS.running
      ? `not-running:${row.status}`
      : (typeof args.claimToken === 'string' && args.claimToken
        ? 'claim-token-mismatch'
        : 'missing-claim-token')
    db.prepare(
      'INSERT INTO task_pending_reports (task_id, at, kind, reason, payload_json) VALUES (?, ?, ?, ?, ?)',
    ).run(row.id, at, kind, reason, JSON.stringify(payload))
    recordEvent(row.id, row.status, 'report-pending-verification',
      `收到未验证归属的${kind === 'finish' ? '完成' : '失败'}回报，已记待核对；任务状态不变（${reason}）`)
    return `已收到 ${codeOf(row.id)} 的${kind === 'finish' ? '完成' : '失败'}回报，但无法证明来自当前执行者，已记为待核对；任务状态不变。`
  }

  /** S2 精简后：任务带 repoPath 时，在派发前预留 Run 并建好独立分支/worktree。 */
  function reserveRepoRun(row) {
    const epoch = row.attempts + 1
    const ctrl = db.prepare('SELECT * FROM assistant_task_control WHERE task_id = ?').get(row.id)
    if (!ctrl?.repo_path) return { ok: false, reason: 'no-repo-path' }
    const existing = db.prepare('SELECT * FROM assistant_runs WHERE task_id = ? AND epoch = ?').get(row.id, epoch)
    if (existing) return { ok: true, runId: existing.run_id, existing: true }
    const at = nowIso()
    const runId = `run-${row.id}-${epoch}`
    db.prepare(
      `INSERT INTO assistant_runs
         (run_id, task_id, revision, epoch, state, repo_id, target_ref, base_sha, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?)`,
    ).run(runId, row.id, ctrl.revision, epoch, ctrl.repo_id ?? null, ctrl.target_ref ?? null, ctrl.base_sha ?? null, at, at)
    db.prepare("UPDATE assistant_task_control SET epoch = ?, phase = 'reserved', updated_at = ? WHERE task_id = ?")
      .run(epoch, at, row.id)
    const prepared = prepareRunWorktree(db, {
      runId, repoPath: ctrl.repo_path, baseRef: ctrl.target_ref ?? null, baseSha: ctrl.base_sha ?? null,
      worktreesRoot, nowMs: Date.now(),
    })
    if (!prepared.ok) return prepared
    return { ...prepared, runId }
  }

  /** 认领派发前预留的 Run（epoch 不变，turn reserved/bound → active）。 */
  function claimReservedRun(run, claimToken, leaseUntilIso, at) {
    const info = db.prepare(
      `UPDATE assistant_runs SET state = 'active', claim_token = ?, lease_until_ms = ?, updated_at = ?
        WHERE run_id = ? AND state IN ('reserved', 'bound')`,
    ).run(claimToken, Date.parse(leaseUntilIso), at, run.run_id)
    if (info.changes === 0) return false
    db.prepare(
      `UPDATE assistant_task_control SET epoch = ?, phase = 'running', updated_at = ? WHERE task_id = ?`,
    ).run(run.epoch, at, run.task_id)
    return true
  }

  /** S2 02.1：每次认领创建一个新的 Run（epoch = 本次 attempts），旧活动 Run 标 lost。 */
  function beginClaimedRun(row, claimToken, leaseUntilIso, at) {
    const epoch = row.attempts + 1
    const revision = db.prepare('SELECT revision FROM assistant_task_control WHERE task_id = ?').get(row.id)?.revision ?? 1
    const previousRun = db.prepare('SELECT run_id FROM assistant_runs WHERE task_id = ? ORDER BY epoch DESC LIMIT 1').get(row.id)
    // 首次认领可以继承已经观测到的真实会话；被接管的下一 epoch 不能继承旧尝试的 session。
    const inheritedSession = previousRun ? null : (row.worker_session_id ?? null)
    if (previousRun) {
      db.prepare("UPDATE tasks SET worker_session_id = NULL, dispatch_state = 'requested' WHERE id = ?").run(row.id)
    }
    db.prepare(
      `DELETE FROM assistant_resource_leases WHERE owner_run_id IN
         (SELECT run_id FROM assistant_runs WHERE task_id = ?
            AND state IN ('reserved', 'bound', 'active', 'stopping', 'verifying'))`,
    ).run(row.id)
    db.prepare(
      `UPDATE assistant_runs SET state = 'lost', updated_at = ?, finished_at = COALESCE(finished_at, ?)
        WHERE task_id = ? AND state IN ('reserved', 'bound', 'active', 'stopping', 'verifying')`,
    ).run(at, at, row.id)
    const runId = `run-${row.id}-${epoch}`
    db.prepare(
      `INSERT INTO assistant_runs
         (run_id, task_id, revision, epoch, state, claim_token, session_id, schedule_id,
          lease_until_ms, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
    ).run(runId, row.id, revision, epoch, claimToken, inheritedSession, row.dispatch_id ?? null,
      Date.parse(leaseUntilIso), at, at)
    db.prepare(
      `INSERT INTO assistant_task_control (task_id, revision, epoch, phase, updated_at)
       VALUES (?, ?, ?, 'running', ?)
       ON CONFLICT(task_id) DO UPDATE SET epoch = excluded.epoch, phase = 'running', updated_at = excluded.updated_at`,
    ).run(row.id, revision, epoch, at)
    return { runId, epoch }
  }

  /** 终态：关闭该任务当前活动 Run 并写 task_control.phase。 */
  function closeActiveRun(taskId, state, phase, at = nowIso()) {
    db.prepare(
      `DELETE FROM assistant_resource_leases WHERE owner_run_id IN
         (SELECT run_id FROM assistant_runs WHERE task_id = ?
            AND state IN ('reserved', 'bound', 'active', 'stopping', 'verifying'))`,
    ).run(taskId)
    db.prepare(
      `UPDATE assistant_runs SET state = ?, updated_at = ?, finished_at = ?
        WHERE task_id = ? AND state IN ('reserved', 'bound', 'active', 'stopping', 'verifying')`,
    ).run(state, at, at, taskId)
    db.prepare('UPDATE assistant_task_control SET phase = ?, updated_at = ? WHERE task_id = ?').run(phase, at, taskId)
  }

  ctx.tools.register(stringTool({
    name: 'task_claim',
    description: '认领一条待执行任务并置为运行中；没有可执行任务时返回说明文字。',
    parameters: {
      workerId: { type: 'string', required: true, description: '执行者标识，用于租约归属' },
      id: { type: 'string', description: '指定任务编号（例如 T-0007）；省略则领取最早的一条' },
      leaseMinutes: { type: 'integer', description: '租约时长（分钟），默认取插件配置' },
    },
    execute(args) {
      const lease = Number.isInteger(args.leaseMinutes) && args.leaseMinutes > 0
        ? args.leaseMinutes
        : defaultLeaseMinutes
      const at = nowIso()
      db.exec('BEGIN IMMEDIATE')
      try {
        let row
        if (args.id) {
          const targetId = idOf(args.id)
          if (targetId === null) throw new Error(`无法识别的任务编号：${args.id}`)
          const candidate = selectTask.get(targetId)
          if (!candidate) throw new Error(`任务不存在：${codeOf(targetId)}`)
          if (candidate.state === 'paused' || candidate.state === 'stopping') {
            db.exec('COMMIT')
            return candidate.state === 'paused'
              ? `任务 ${codeOf(targetId)} 已暂停，请先 task_resume。`
              : `任务 ${codeOf(targetId)} 正在停止，不能认领。`
          }
          const claimable = candidate.status === STATUS.pending
            || (candidate.status === STATUS.running
              && (candidate.lease_until === null || candidate.lease_until < at))
          if (!claimable) {
            db.exec('COMMIT')
            return `任务 ${codeOf(targetId)} 当前是 ${candidate.status}，不能认领。`
          }
          row = candidate
        } else {
          row = db.prepare(
            `SELECT * FROM tasks
              WHERE (status = 'pending'
                 OR (status = 'running' AND (lease_until IS NULL OR lease_until < ?)))
                 AND COALESCE(state, '') NOT IN ('paused', 'stopping')
              ORDER BY priority DESC, id
              LIMIT 1`,
          ).get(at)
        }
        if (!row) {
          db.exec('COMMIT')
          return '当前没有可执行任务。'
        }
        const claimToken = randomUUID()
        const leaseUntil = plusMinutesIso(lease)
        db.prepare(
          `UPDATE tasks
              SET status = 'running', state = 'working', worker_id = ?, lease_until = ?,
                  heartbeat_at = ?, attempts = attempts + 1, claim_token = ?, updated_at = ?
            WHERE id = ?`,
        ).run(args.workerId, leaseUntil, at, claimToken, at, row.id)
        const reserved = db.prepare(
          "SELECT * FROM assistant_runs WHERE task_id = ? AND epoch = ? AND state IN ('reserved', 'bound')",
        ).get(row.id, row.attempts + 1)
        if (reserved) {
          if (!claimReservedRun(reserved, claimToken, leaseUntil, at)) throw new Error('预留的 Run 已被其他执行者认领')
        } else {
          beginClaimedRun(row, claimToken, leaseUntil, at)
        }
        lastRenewedAt.delete(row.id)
        recordEvent(row.id, row.status, STATUS.running, `认领：${args.workerId}，租约 ${lease} 分钟`)
        db.exec('COMMIT')
        const claimedRun = db.prepare(
          "SELECT * FROM assistant_runs WHERE task_id = ? AND epoch = ?",
        ).get(row.id, row.attempts + 1)
        return [
          `${codeOf(row.id)} [running] ${row.title}`,
          row.body ? `要求：${row.body}` : null,
          row.context_json ? `上下文：${row.context_json}` : null,
          claimedRun?.worktree_path
            ? `独立工作区：${claimedRun.worktree_path}（分支 ${claimedRun.branch_ref}；基线 ${claimedRun.base_sha}；起始 ref ${claimedRun.target_ref}）`
            : null,
          '执行完成后调用 task_finish；失败调用 task_fail。',
          `claimToken=${claimToken}（调用 task_finish / task_fail 时必须原样传入；这是本次认领的归属凭证）`,
        ].filter(Boolean).join('\n')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_finish',
    description:
      '把任务标记为完成。结果按重要性分流：需要用户行动/生产影响/不确定 → 即时告知；用户正在等的普通结果 → 短窗合并；'
      + '例行成功 → 摘要；无变化 → 只归档。请同时如实填写通知判断字段；失败请用 task_fail。',
    parameters: {
      id: { type: 'string', required: true, description: '任务编号，例如 T-0007' },
      claimToken: { type: 'string', description: 'task_claim 返回的 claimToken（本次认领的归属凭证）' },
      resultSummary: { type: 'string', required: true, description: '给用户看的简短结论，建议不超过 160 字；完整内容放 resultPath 或 /task show' },
      resultPath: { type: 'string', description: '产物路径，例如报告或截图所在目录' },
      suggestedLevel: { type: 'string', description: '建议档位：now 立刻 / soon 几分钟内合并 / digest 摘要 / silent 只归档（重要信号会自动升档）' },
      needsAction: { type: 'boolean', description: '是否需要用户拍板、审批或亲自操作' },
      impact: { type: 'string', description: '影响面：production / customer / money / data / security / none' },
      uncertain: { type: 'boolean', description: '结果是否异常、偏离预期或尚未验证' },
      userWaiting: { type: 'boolean', description: '用户是否明确在等这次结果' },
      why: { type: 'string', description: '一句话说明为什么建议这个通知档位' },
      nextStep: { type: 'string', description: '需要用户做什么，例如“无需操作，已验证通过”或“请回复是否回滚”' },
      verificationStatus: { type: 'string', description: 'S4 交付验证：passed / failed / partial / unverified（不填=未验证）' },
      verificationSummary: { type: 'string', description: '验证结论/范围，一两句话' },
      verificationChecks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string' }, status: { type: 'string' }, command: { type: 'string' },
            exitCode: { type: 'integer' }, passed: { type: 'integer' }, failed: { type: 'integer' },
            skipped: { type: 'integer' }, durationMs: { type: 'number' }, note: { type: 'string' },
          },
        },
        description: '实际跑过的检查：name/status/command/exitCode/passed/failed/skipped/durationMs/note',
      },
      verificationUncovered: { type: 'array', items: { type: 'string' }, description: '未验证/未覆盖项' },
      baselineFailure: { type: 'string', description: '修复前的基线失败现象/错误（可复算）' },
    },
    async execute(args) {
      const id = idOf(args.id)
      if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
      const row = selectTask.get(id)
      if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
      if (row.status === STATUS.done || row.status === STATUS.cancelled) {
        throw new Error(`任务 ${codeOf(id)} 已 ${row.status}，不能再标记完成`)
      }
      const suppliedToken = typeof args.claimToken === 'string' ? args.claimToken.trim() : ''
      if (row.state === 'paused') return `任务 ${codeOf(id)} 已暂停，请先 task_resume 继续后再调用 task_finish。`
      if (row.state === 'stopping') return `任务 ${codeOf(id)} 正在停止，等待宿主确认停止；不再接受完成报告。`
      if (row.status !== STATUS.running || !row.claim_token || suppliedToken !== row.claim_token
        || !currentRunForClaim(id, suppliedToken)) {
        return recordUnverifiedReport(row, 'finish', args)
      }
      const finishingRun = currentRunForClaim(id, suppliedToken)
      const lastInputSeq = db.prepare('SELECT last_input_seq FROM assistant_task_control WHERE task_id = ?').get(id)?.last_input_seq ?? 0
      if (lastInputSeq > (finishingRun.consumed_seq ?? 0)) {
        recordEvent(id, null, 'finish-stale-input',
          `完成回报被拦：还有补充输入未确认消费（已消费到 #${finishingRun.consumed_seq ?? 0}，最新 #${lastInputSeq}）`)
        return `已收到 ${codeOf(id)} 的完成回报，但还有补充输入未确认消费（最新 #${lastInputSeq}）。请先 task_get 查看新要求并调用 task_ack_input 确认后，再重新 task_finish；任务状态不变。`
      }
      const explicitVerification = normalizeVerificationArgs(args)
      if (explicitVerification?.status === 'failed') {
        recordTaskVerification(id, finishingRun, args)
        recordEvent(id, null, 'verification-failed', `验证未通过：${explicitVerification.summary ?? '检查失败'}`)
        return `验证未通过，任务仍为 running：${explicitVerification.summary ?? '检查失败'}。请先修复后重新验证，或用 task_fail 如实报告失败。`
      }
      transition(id, STATUS.done, {
        result_summary: args.resultSummary,
        result_path: args.resultPath ?? null,
        error: null,
        lease_until: null,
        state: null,
        heartbeat_at: null,
        claim_token: null,
      }, '完成')
      closeActiveRun(id, 'reported', 'reported')
      recordTaskVerification(id, finishingRun, args)
      const decisionArgs = explicitVerification && explicitVerification.status !== 'passed'
        ? { ...args, uncertain: true }
        : args
      let decision = decideNotification({
        task: row,
        args: decisionArgs,
        config: { defaultSuccessLevel: config.defaultSuccessLevel },
      })
      decision = { ...decision, baselineLevel: decision.level }
      const taskKind = typeof row.kind === 'string' ? row.kind.trim().toLowerCase() : ''
      const explicitQuietRequest = /(?:不用|不要|别|无需|不必|不需要).{0,4}(?:告诉|通知|汇报|推送|发|打扰)|只归档|直接归档|归档即可|不推送/.test(
        `${row.title ?? ''}\n${row.body ?? ''}`,
      )
      const hasHardSignals = decision.factors.needsAction === true || decision.factors.impact !== 'none'
        || decision.factors.uncertain === true || decision.factors.attentionInSummary === true
      // 初始化默认：开发类多个任务合并成功摘要队列；硬信号/用户等待/明确要求静默除外。
      if (DEFAULT_BATCH_TASK_KINDS.has(taskKind) && !hasHardSignals && decision.factors.userWaiting !== true
        && !explicitQuietRequest && decision.level !== 'digest') {
        decision = {
          ...decision, level: 'digest',
          reason: `${decision.reason}；任务分类 ${taskKind} 属于开发类，默认合并为完成摘要`,
          reasonCodes: [...(decision.reasonCodes ?? []), 'kind-default:batch'],
        }
      }
      // S3：命中的已确认注意力规则只能把非硬性例行结果降档，不能覆盖 now / 用户正在等待 / 执行者明确建议 soon。
      const routineRuleRaw = decision.level !== 'now' && decision.factors.userWaiting !== true
        && decision.factors.suggestedLevel !== 'soon'
        ? taskRoutineSuccessRule(row)
        : null
      // 调研/确认/命令的初始化默认是即时；旧的 global「摘要」种子不阻止该默认，项目级记忆仍可覆盖。
      const routineRule = DEFAULT_IMMEDIATE_TASK_KINDS.has(taskKind) && routineRuleRaw?.scope === 'global'
        && routineRuleRaw.level === 'digest' ? null : routineRuleRaw
      if (routineRule) {
        const nextLevel = routineRule.level === 'silent' && decision.level === 'digest' ? 'silent' : decision.level
        decision = {
          ...decision, level: nextLevel,
          reason: `${decision.reason}；命中记忆规则 #${routineRule.memoryId}（${routineRule.scope}）：例行成功通知偏好`,
          matchedRuleId: routineRule.memoryId, memoryRevision: routineRule.revision,
          reasonCodes: [...(decision.reasonCodes ?? []), routineRule.key, `scope:${routineRule.scope}`],
        }
      }
      const focusWindow = decision.level !== 'now' && decision.factors.userWaiting !== true
        && decision.factors.suggestedLevel !== 'soon' ? activeFocusForTask(row) : null
      if (focusWindow && decision.level === 'digest') {
        decision = {
          ...decision, level: 'silent',
          reason: `${decision.reason}；处于临时专注模式 #${focusWindow.id}（${focusWindow.scope}）：非紧急摘要只归档`,
          reasonCodes: [...(decision.reasonCodes ?? []), 'focus_mode', `focus:${focusWindow.id}`],
        }
      }
      // 初始化默认：调研/确认/命令等完成后直接即时汇报；硬信号、用户等待、明确要求静默、项目级记忆/专注除外。
      if (DEFAULT_IMMEDIATE_TASK_KINDS.has(taskKind) && !hasHardSignals && decision.factors.userWaiting !== true
        && !explicitQuietRequest && !focusWindow && decision.level !== 'now'
        && (!routineRule || routineRule.level === 'digest')) {
        const immediateLevel = routineRule?.level === 'digest' ? 'digest' : 'now'
        decision = {
          ...decision, level: immediateLevel,
          reason: `${decision.reason}；任务分类 ${taskKind}（调研/确认/命令等）完成后默认即时汇报${routineRule ? '（按项目记忆改为摘要）' : ''}`,
          reasonCodes: [...(decision.reasonCodes ?? []), 'kind-default:immediate'],
        }
      }
      // S3/S4 默认初始化：有分类的任务完成后至少要给出「完成摘要」；只有任务明确要求不汇报、已生效记忆或临时专注才可静默。
      // 无分类的历史/普通任务沿用旧策略，避免影响旧行为与测试。
      const classifiedTask = typeof row.kind === 'string' && row.kind.trim() !== ''
      const silenceAllowed = routineRule?.level === 'silent' || !!focusWindow || explicitQuietRequest
      if (classifiedTask && decision.level === 'silent' && decision.factors.suggestedLevel === 'silent' && !silenceAllowed) {
        decision = {
          ...decision, level: 'digest',
          reason: `${decision.reason}；默认初始化规则：有分类的任务完成要给出完成摘要（只有任务明确要求、已生效记忆或专注模式可静默）`,
          reasonCodes: [...(decision.reasonCodes ?? []), 'default-completion-report'],
        }
      }
      // digestNotifications=false 是旧版兼容开关：所有摘要档降级为即时推送（除非明确 silent）。
      let legacyImmediate = false
      if (!digestEnabled && decision.level === 'digest') {
        legacyImmediate = true
        decision = { ...decision, level: 'now', reason: `${decision.reason}；摘要已关闭，改为即时` }
      }
      const decisionId = recordDecision(id, decision, decisionArgs)

      if (decision.level === 'now') {
        const text = composeImmediate({ task: row, args })
        const sent = await notify(text, id, {
          purpose: 'success_now',
          items: [{ taskId: id, decisionId }],
          idempotencyKey: `decision:${decisionId}`,
        })
        if (sent.sent) {
          recordEvent(id, null, 'notify-sent', `重要结果即时回推：${decision.reason ?? ''}`)
          return legacyImmediate
            ? `${codeOf(id)} 已完成，结果已回推微信。`
            : `已完成 ${codeOf(id)}，重要结果已即时回推微信。`
        }
        if (sent.queued) {
          return `${codeOf(id)} 已完成，微信暂时没发出去，已入队自动重试。`
        }
        if (sent.unknown) {
          return `${codeOf(id)} 已完成，微信发送结果待核对（未自动重发）。`
        }
        if (sent.blocked) {
          return `${codeOf(id)} 已完成，但未回推微信（${sent.reason}）。`
        }
        return `${codeOf(id)} 已完成，但未回推微信（${sent.reason}）。`
      }

      if (decision.level === 'soon') {
        enqueueSoonItem(id, decisionId)
        markDecisionDelivery(decisionId, 'soon_queued')
        return `已完成 ${codeOf(id)}，结果将在约 ${Math.round(soonCoalesceSeconds)} 秒内合并推送微信。`
      }

      if (decision.level === 'silent') {
        markDecisionDelivery(decisionId, 'archived')
        recordEvent(id, null, 'notification-archived', `归档不推送：${decision.reason ?? ''}`)
        return `已完成 ${codeOf(id)}，结果已归档，不推送微信。`
      }

      if (digestEnabled) {
        enqueueDigestItem(id, decisionId)
        markDecisionDelivery(decisionId, 'digest_queued')
        return `已完成 ${codeOf(id)}，结果已加入微信摘要队列。`
      }
      // 理论上到不了：digest 已在上面转成 now；保守兜底走旧版即时发送。
      const sent = await notify(composeImmediate({ task: row, args }), id, {
        purpose: 'success_now',
        items: [{ taskId: id, decisionId }],
        idempotencyKey: `decision:${decisionId}`,
      })
      return sent.sent
        ? `${codeOf(id)} 已完成，结果已回推微信。`
        : sent.queued
          ? `${codeOf(id)} 已完成，微信暂时没发出去，已入队自动重试。`
          : `${codeOf(id)} 已完成，但未回推微信（${sent.reason}）。`
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_fail',
    description: '把任务标记为失败，并把失败原因回推微信。',
    parameters: {
      id: { type: 'string', required: true, description: '任务编号，例如 T-0007' },
      claimToken: { type: 'string', description: 'task_claim 返回的 claimToken（本次认领的归属凭证）' },
      error: { type: 'string', required: true, description: '失败原因，一两句话' },
    },
    async execute(args) {
      const id = idOf(args.id)
      if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
      const row = selectTask.get(id)
      if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
      if (row.status === STATUS.done || row.status === STATUS.cancelled) {
        throw new Error(`任务 ${codeOf(id)} 已 ${row.status}，不能再标记失败`)
      }
      const suppliedToken = typeof args.claimToken === 'string' ? args.claimToken.trim() : ''
      if (row.status !== STATUS.running || !row.claim_token || suppliedToken !== row.claim_token
        || !currentRunForClaim(id, suppliedToken)) {
        return recordUnverifiedReport(row, 'fail', args)
      }
      transition(id, STATUS.failed, {
        error: args.error,
        lease_until: null,
        state: null,
        heartbeat_at: null,
        claim_token: null,
      }, '失败')
      closeActiveRun(id, 'failed', 'failed')
      const sent = await notify(`❌ [${codeOf(id)}] 失败\n${row.title}\n\n${args.error}`, id, { purpose: 'failure' })
      return sent.sent
        ? `${codeOf(id)} 已标记失败，已回推微信。`
        : sent.queued
          ? `${codeOf(id)} 已标记失败，微信暂时没发出去，已入队自动重试。`
          : `${codeOf(id)} 已标记失败，但未回推微信（${sent.reason}）。`
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_cancel',
    description: '取消一个未完成的任务。',
    parameters: {
      id: { type: 'string', required: true, description: '任务编号，例如 T-0007' },
      reason: { type: 'string', description: '取消原因' },
      commandId: { type: 'string', description: '可选命令幂等键' },
    },
    execute(args) {
      return runCommandWithId(args.commandId, { kind: 'task_cancel', id: args.id, reason: args.reason ?? null }, () => {
        const id = idOf(args.id)
        if (id === null) throw new Error(`无法识别的任务编号：${args.id}`)
        const row = selectTask.get(id)
        if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
        const wasProposed = row.status === STATUS.proposed
        const updated = cancelTaskRow(id, args.reason ?? null)
        if (updated?.state === 'stopping') return `${codeOf(id)} 正在停止，等待宿主确认停止（尚未取消）。`
        return wasProposed ? `${codeOf(id)} 已丢弃（草稿未创建）。` : `${codeOf(id)} 已取消。`
      })
    },
  }))

  ctx.tools.register(stringTool({
    name: 'task_command',
    description:
      '解析并执行 /task 命令（建任务、查列表、看详情、追加、取消）。'
      + '任何以 /task 开头的消息都必须调用本工具，把消息原文原样传入，然后原样回复本工具的返回值。',
    parameters: {
      text: { type: 'string', required: true, description: '用户消息原文，例如 "/task list"' },
      commandId: { type: 'string', description: '可选命令幂等键；同一 commandId 同参数重放返回第一次的结果' },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        description: '本条消息附带的文件绝对路径（来自 <dsh_im_files>），图片、文档都放这里',
      },
    },
    execute(args) {
      return runCommandWithId(
        args.commandId,
        { kind: 'task_command', text: args.text, attachments: args.attachments ?? [] },
        () => runTaskCommand(args.text, args.attachments),
      )
    },
  }))

  ctx.tools.register(stringTool({
    name: 'wechat_test_notify',
    description: '向已配置的微信投递目标发一条测试消息，用于确认通知链路。',
    parameters: {
      textContent: { type: 'string', description: '测试消息正文，默认使用内置文案' },
    },
    async execute(args) {
      const body = args.textContent?.trim() || `DSH-IM 主动投递测试成功。${nowIso()}`
      const sent = await notify(body, null, { purpose: 'utility' })
      return sent.sent ? '测试消息已发送。' : `测试消息未发送：${sent.reason}`
    },
  }))

  // ---- 个人助手记忆工具：用户明确纠正/偏好时立即记，可检索、可遗忘 ----
  if (memory) {
    ctx.tools.register(stringTool({
      name: 'memory_remember',
      description:
        '记住用户明确的协作偏好、习惯或纠正（例如“这种以后别推”“生产发布完成立刻告诉我”“摘要就行”）。'
        + '只在用户明确表达时调用；content 写成今后可执行的规则，quote 保留用户原话。不要记录密码、token 或客户隐私。'
        + '项目级“以后这个项目例行成功别发”用 key=notification.routine_success、scope=project:<项目名>、confidence=confirmed，content 写明只归档/不推送微信。',
      parameters: {
        content: { type: 'string', required: true, description: '要记住的规则或事实，简洁、可执行、用第三人称描述用户偏好' },
        type: { type: 'string', description: 'preference（偏好，默认）/ fact / episode / procedure' },
        scope: { type: 'string', description: '适用范围：global（默认）或 project:xxx / channel:wechat 等' },
        key: { type: 'string', description: '稳定的键（可选）；与 scope/type 联合定位，同一 key 可在不同 scope 并存，例如 notification.production_release' },
        confidence: { type: 'string', description: 'hypothesis 仅一次/不确定；confirmed 用户明确要求（默认）；habit 多次验证的习惯' },
        quote: { type: 'string', description: '用户原话或纠正的场景，作为证据' },
        sourceRef: { type: 'string', description: '来源线索，例如当前会话/任务号/日期' },
      },
      execute(args) {
        const saved = memory.remember(args)
        if (saved.outcome === 'suggestion_no_change') {
          return `仅为建议，未改动已确认记忆 #${saved.id} [${saved.type}/${saved.scope}/${saved.confidence}]：${clipText(saved.content, 80)}`
        }
        const changed = saved.outcome === 'superseded_previous' ? '（旧偏好已被替代）' : ''
        return `已记住 #${saved.id} [${saved.type}/${saved.scope}/${saved.confidence}]${changed}：${saved.content}`
      },
    }))

    ctx.tools.register(stringTool({
      name: 'memory_search',
      description:
        '检索你记住的用户偏好、事实、经历或做事规则。用户问“你记得我什么/你学到了什么”时 query 留空列出；'
        + '要做判断前也可先查相关偏好。',
      parameters: {
        query: { type: 'string', description: '检索词，可留空列出活跃记忆' },
        scope: { type: 'string', description: '按范围过滤，例如 global / project:xxx' },
        type: { type: 'string', description: '按类型过滤：preference / fact / episode / procedure' },
        limit: { type: 'integer', description: '最多返回条数，默认 8' },
      },
      execute(args) {
        const rows = memory.search({
          query: args.query ?? '',
          scope: args.scope ?? null,
          type: args.type ?? null,
          limit: Number.isInteger(args.limit) ? args.limit : 8,
        })
        if (rows.length === 0) return '没有找到相关记忆。'
        return rows.map((row) => memory.formatItem(row)).join('\n')
      },
    }))

    ctx.tools.register(stringTool({
      name: 'memory_forget',
      description: '忘掉一条用户要求删除的偏好/记忆（把自己维护的旧记忆标记为废弃并留证据，不物理删除）。',
      parameters: {
        id: { type: 'integer', description: '记忆编号（memory_search 输出里的 #数字）' },
        key: { type: 'string', description: '或按稳定 key 删除；必须同时给 scope（和 type 更精确），否则多作用域同 key 会拒绝删除' },
        scope: { type: 'string', description: '按 key 删除时的作用域，如 project:xxx / global' },
        type: { type: 'string', description: '按 key 删除时的类型，如 preference / fact' },
        reason: { type: 'string', description: '用户要求删除的原话或原因' },
      },
      execute(args) {
        const id = args.id !== undefined && args.id !== '' ? Number(args.id) : null
        const removed = memory.forget({
          id,
          key: args.key ?? null,
          scope: args.scope ?? null,
          type: args.type ?? null,
          reason: args.reason ?? '',
        })
        if (!removed) return '没有找到生效中的这条记忆。'
        if (removed.ambiguous) {
          return `同一个 key 在 ${removed.count} 个作用域/类型中生效，请同时传 scope 和 type 指定；本次未删除任何一条。`
        }
        return `已忘掉记忆 #${removed.id}：${clipText(removed.content, 80)}`
      },
    }))

    ctx.tools.register(stringTool({
      name: 'memory_reflection_brief',
      description: '仅供记忆整理/每周复盘：读取最近一段时间的通知决策、任务结果、当前生效记忆与待整理的用户反馈候选。',
      parameters: {
        hours: { type: 'integer', description: '回看小时数，默认 24；每周复盘可传 168（最大 168）' },
      },
      execute(args) {
        return reflectionBrief({ hours: args.hours ?? 24 })
      },
    }))

    ctx.tools.register(stringTool({
      name: 'memory_reflection_ack',
      description: '仅供夜间记忆整理：处理完成后标记已看过的反馈候选编号，避免重复整理。',
      parameters: {
        ids: { type: 'string', description: '候选编号，逗号或空格分隔，例如 "3,5,8"；没有候选传空字符串' },
      },
      execute(args) {
        return ackReflectionCandidates(args.ids ?? '')
      },
    }))

    ctx.tools.register(stringTool({
      name: 'notification_insights',
      description:
        '读取通知与记忆运行指标（最近 N 天的判断档位、送达及时性、需用户行动数、短窗合并/摘要/归档条数、反馈候选、记忆变化）。'
        + '每周复盘和周报必须使用这里的确定性数字，不要自行估算。',
      parameters: {
        days: { type: 'integer', description: '统计最近多少天，默认 7，最大 90' },
      },
      execute(args) {
        return formatInsights(computeNotificationInsights(args.days ?? 7))
      },
    }))
  }

  // ---- S4：跨天承诺工具（到点由后台扫到期项发出回访提醒；工作完成与按约回访分开结算） ----
  ctx.tools.register(stringTool({
    name: 'commitment_create',
    description:
      '登记跨天承诺/约定回访（例如“明早九点告诉我结果”）。dueAt 用带时区的 ISO 8601；到点后插件会主动提醒。'
      + '不要把承诺只写在聊天里；工作完成不等于按约通知完成。',
    parameters: {
      title: { type: 'string', required: true, description: '约定要回访什么' },
      dueAt: { type: 'string', required: true, description: '回访时间 ISO 8601（带时区），例如 2027-01-02T09:00:00+08:00' },
      detail: { type: 'string', description: '补充说明/验收口径/备选通道' },
      taskId: { type: 'string', description: '可选：关联任务编号 T-xxxx' },
      timezone: { type: 'string', description: '时区，默认 Asia/Shanghai' },
      checkAt: { type: 'string', description: '可选：下次检查时间 ISO 8601' },
      fallbackChannel: { type: 'string', description: '可选：备用通知通道说明' },
    },
    execute(args) {
      const row = createCommitment(args)
      return `已登记承诺 #${row.id}：${row.title}；到期 ${row.due_at}（${row.timezone}）。到点会按约回访，不会被工作完成自动替代。`
    },
  }))
  ctx.tools.register(stringTool({
    name: 'commitment_list',
    description: '查看跨天承诺/约定回访（pending/notifying/notified/fulfilled/cancelled/blocked），可按状态过滤。',
    parameters: {
      state: { type: 'string', description: '可选：pending / notified / fulfilled / cancelled / blocked 等' },
      limit: { type: 'integer', description: '最多返回条数，默认 30，最大 100' },
    },
    execute(args) {
      const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100)
      const rows = args.state
        ? db.prepare('SELECT * FROM assistant_commitments WHERE state = ? ORDER BY due_at, id LIMIT ?').all(String(args.state), limit)
        : db.prepare('SELECT * FROM assistant_commitments ORDER BY due_at, id LIMIT ?').all(limit)
      if (rows.length === 0) return '没有符合条件的承诺。'
      return rows.map((row) => {
        const task = row.task_id === null || row.task_id === undefined ? '' : ` 任务=${codeOf(row.task_id)}`
        const notified = row.notified_at ? ` 已回访=${row.notified_at}` : ''
        return `#${row.id} [${row.state}] ${row.title} — 到期 ${row.due_at}${task}${notified}`
      }).join('\n')
    },
  }))
  ctx.tools.register(stringTool({
    name: 'commitment_update',
    description: '更新跨天承诺：fulfill 完成回访、cancel 取消、reopen 重开、reschedule 改期（传 dueAt）。',
    parameters: {
      id: { type: 'integer', required: true, description: '承诺编号 #id' },
      action: { type: 'string', required: true, description: 'fulfill / cancel / reopen / reschedule' },
      dueAt: { type: 'string', description: 'reschedule 时的新到期时间 ISO 8601' },
    },
    execute(args) {
      const row = updateCommitment(Number(args.id), String(args.action), args)
      return `承诺 #${row.id} 已更新为 [${row.state}]：${row.title}${row.due_at ? `；到期 ${row.due_at}` : ''}`
    },
  }))

  // ---- 系统提示：分流规则（默认仅微信通道会话生效，config.routingPrompt=false 可完全关闭） ----
  if (config.routingPrompt !== false) {
    ctx.inject(['systemPrompt', 'dshIm'], (scoped) => {
      scoped.effect(() => {
        const dshIm = scoped.dshIm
        const promptText = buildRoutingPrompt(triageConfirmEnabled)
        const dispose = scoped.systemPrompt.section({
          name: 'dsh-devfish-tasks:routing',
          order: 400,
          // 每次组装系统提示时按会话所属通道判断：只有微信会话才带出规则。
          // describeConversationSync 只读 dsh-im 内存里的绑定状态，不发起网络请求；
          // 未绑定任何通道的会话（Web / 桌面）返回 null，得到空文本。
          text: (context) => {
            const sessionId = context?.session?.id
            if (typeof sessionId !== 'string' || sessionId === '') return ''
            const conversation = typeof dshIm.describeConversationSync === 'function'
              ? dshIm.describeConversationSync(sessionId)
              : null
            if (conversation?.channel !== WECHAT_CHANNEL) return ''
            // 每次组装提示时读取最新记忆块：用户刚纠正的偏好下一次对话就生效，无需重启。
            const memoryBlock = memory ? memory.compileContextBlock() : ''
            return memoryBlock ? `${memoryBlock}\n\n${promptText}` : promptText
          },
        })
        return typeof dispose === 'function' ? dispose : () => {}
      }, 'dsh-devfish-tasks: routing prompt (weixin only)')
    })
  }

  // ---- 只读查询接口：供侧边栏卡片视图使用，本机无鉴权，仅监听回环地址 ----
  ctx.inject(['webServer'], (scoped) => {
    const reply = (res, status, value) => {
      const payload = JSON.stringify(value)
      if (res.__commandMeta && status < 400) {
        try {
          db.prepare(
            'INSERT OR IGNORE INTO assistant_commands (command_id, task_id, payload_json, result_json, created_at) VALUES (?, NULL, ?, ?, ?)',
          ).run(res.__commandMeta.commandId, res.__commandMeta.payloadJson,
            JSON.stringify({ status, body: value }), nowIso())
        } catch { /* 幂等缓存失败不影响本次响应 */ }
      }
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(payload)
    }

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/api/wechat-tasks/tasks',
      async handler(req, res) {
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const status = url.searchParams.get('status')
          const limit = Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 200)
          const rows = status
            ? db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, id DESC LIMIT ?')
              .all(status, limit)
            : db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?').all(limit)
          // S1 01.5：列表只读本地投影，不再对每条 dispatch_id 调 schedule.view。
          // 未绑定会话的活跃任务由 lookupUnboundTaskSessions 后台补查后写回 worker_session_id。
          const lastDeliveries = new Map()
          if (rows.length > 0) {
            const placeholders = rows.map(() => '?').join(',')
            const decisions = db.prepare(
              `SELECT d.task_id, d.delivery_status, d.decided_at, d.id, d.level, d.reason,
                      d.memory_rule_id, d.memory_revision, d.reason_codes, d.baseline_level
                 FROM notification_decisions d
                 JOIN (
                   SELECT task_id, MAX(id) AS id FROM notification_decisions
                    WHERE task_id IN (${placeholders})
                    GROUP BY task_id
                 ) latest ON latest.id = d.id`,
            ).all(...rows.map((row) => row.id))
            for (const decision of decisions) lastDeliveries.set(decision.task_id, decision)
          }
          const taskIdsForStats = rows.map((row) => row.id)
          const usageByTask = new Map()
          const approvalByTask = new Map()
          const pendingInputByTask = new Map()
          const finalEventByTask = new Map()
          const modelByTask = new Map()
          const projectScopeByTask = new Map()
          const verificationByTask = new Map()
          const sourceByTask = new Map()
          if (taskIdsForStats.length > 0) {
            const statPlaceholders = taskIdsForStats.map(() => '?').join(',')
            for (const usage of db.prepare(
              `SELECT task_id, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
                      SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
                      SUM(reasoning_tokens) AS reasoning_tokens, SUM(total_tokens) AS total_tokens,
                      COUNT(*) AS events
                 FROM assistant_run_usage_events WHERE task_id IN (${statPlaceholders}) GROUP BY task_id`,
            ).all(...taskIdsForStats)) usageByTask.set(usage.task_id, usage)
            for (const approval of db.prepare(
              `SELECT task_id, code FROM assistant_approvals
                WHERE state = 'pending' AND task_id IN (${statPlaceholders}) ORDER BY created_at`,
            ).all(...taskIdsForStats)) approvalByTask.set(approval.task_id, approval.code)
            for (const entry of db.prepare(
              `SELECT task_id, COUNT(*) AS c FROM assistant_run_inputs
                WHERE status IN ('pending', 'delivered') AND task_id IN (${statPlaceholders}) GROUP BY task_id`,
            ).all(...taskIdsForStats)) pendingInputByTask.set(entry.task_id, entry.c)
            for (const event of db.prepare(
              `SELECT task_id, at, to_status FROM task_events
                WHERE id IN (SELECT MAX(id) FROM task_events WHERE task_id IN (${statPlaceholders})
                  AND to_status IN ('done', 'failed', 'cancelled') GROUP BY task_id)`,
            ).all(...taskIdsForStats)) finalEventByTask.set(event.task_id, event)
            for (const model of db.prepare(
              `SELECT * FROM assistant_task_models WHERE task_id IN (${statPlaceholders})`,
            ).all(...taskIdsForStats)) modelByTask.set(model.task_id, model)
            for (const control of db.prepare(
              `SELECT task_id, repo_id, repo_path FROM assistant_task_control WHERE task_id IN (${statPlaceholders})`,
            ).all(...taskIdsForStats)) {
              const name = typeof control.repo_path === 'string' && control.repo_path ? basename(control.repo_path) : ''
              if (name) projectScopeByTask.set(control.task_id, `project:${name.toLowerCase()}`)
              else if (control.repo_id) projectScopeByTask.set(control.task_id, `project:${control.repo_id}`)
            }
            for (const verification of db.prepare(
              `SELECT v.task_id, v.verification_status, v.summary, v.checks_json, v.uncovered_json,
                      v.baseline_failure, v.base_sha, v.head_sha, v.branch_ref, v.worktree_path, v.created_at
                 FROM assistant_task_verifications v
                 JOIN (SELECT task_id, MAX(id) AS id FROM assistant_task_verifications
                        WHERE task_id IN (${statPlaceholders}) GROUP BY task_id) latest ON latest.id = v.id`,
            ).all(...taskIdsForStats)) verificationByTask.set(verification.task_id, verification)
            for (const source of db.prepare(
              `SELECT task_id, channel, chat_type, thread_id, sender_id, source_session_id, reply_target_id, source_kind, captured_at
                 FROM assistant_task_sources WHERE task_id IN (${statPlaceholders})`,
            ).all(...taskIdsForStats)) sourceByTask.set(source.task_id, source)
          }
          const counts = Object.fromEntries(
            ['proposed', 'pending', 'running', 'done', 'failed', 'cancelled'].map((key) => [
              key,
              db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE status = ?').get(key).c,
            ]),
          )
          reply(res, 200, {
            tasks: rows.map((row) => {
              const dispatchState = dispatchStateOf(row)
              const lastDelivery = lastDeliveries.get(row.id) ?? null
              const deliveryState = lastDelivery?.delivery_status ?? null
              const usageRow = usageByTask.get(row.id) ?? null
              const usage = usageRow ? {
                inputTokens: usageRow.input_tokens ?? 0, outputTokens: usageRow.output_tokens ?? 0,
                cacheReadTokens: usageRow.cache_read_tokens ?? 0, cacheWriteTokens: usageRow.cache_write_tokens ?? 0,
                reasoningTokens: usageRow.reasoning_tokens ?? 0, totalTokens: usageRow.total_tokens ?? 0,
                events: usageRow.events ?? 0,
              } : null
              const finalEvent = finalEventByTask.get(row.id) ?? null
              const completedAt = finalEvent && finalEvent.to_status === row.status
                && ['done', 'failed', 'cancelled'].includes(row.status) ? finalEvent.at : null
              const durationMs = completedAt ? Math.max(0, Date.parse(completedAt) - Date.parse(row.created_at)) : null
              const modelRow = modelByTask.get(row.id) ?? null
              const verificationRow = verificationByTask.get(row.id) ?? null
              const sourceRow = sourceByTask.get(row.id) ?? null
              const parseJsonArray = (text) => { try { const value = JSON.parse(text ?? '[]'); return Array.isArray(value) ? value : [] } catch { return [] } }
              return {
                id: codeOf(row.id),
                title: row.title,
                status: row.status,
                kind: row.kind,
                priority: row.priority,
                attempts: row.attempts,
                workerId: row.worker_id ?? null,
                state: row.state ?? null,
                heartbeatAt: row.heartbeat_at ?? null,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                body: typeof row.body === 'string' ? row.body.slice(0, 600) : null,
                resultSummary: row.result_summary,
                error: row.error,
                sessionId: row.worker_session_id ?? null,
                dispatchId: row.dispatch_id ?? null,
                dispatchState,
                dispatchLabel: dispatchLabelOf(row),
                deliveryState,
                deliveryLabel: deliveryState ? (DELIVERY_LABELS[deliveryState] ?? deliveryState) : null,
                deliveryAt: lastDelivery?.decided_at ?? null,
                notificationDecision: lastDelivery ? {
                  id: lastDelivery.id, level: lastDelivery.level, reason: lastDelivery.reason,
                  memoryRuleId: lastDelivery.memory_rule_id ?? null,
                  memoryRevision: lastDelivery.memory_revision ?? null,
                  baselineLevel: lastDelivery.baseline_level ?? null,
                  reasonCodes: (() => { try { return JSON.parse(lastDelivery.reason_codes ?? '[]') } catch { return [] } })(),
                } : null,
                availableActions: availableActionsOf(row),
                pendingApprovalCode: approvalByTask.get(row.id) ?? null,
                pendingInputCount: pendingInputByTask.get(row.id) ?? 0,
                usage, completedAt, durationMs,
                model: modelRow ? {
                  provider: modelRow.provider, model: modelRow.model,
                  reasoningEffort: modelRow.reasoning_effort ?? null, source: modelRow.source,
                } : null,
                projectScope: projectScopeByTask.get(row.id) ?? null,
                sourceChannel: sourceRow?.channel ?? null,
                source: sourceRow ? {
                  channel: sourceRow.channel, chatType: sourceRow.chat_type, threadId: sourceRow.thread_id,
                  senderId: sourceRow.sender_id, sessionId: sourceRow.source_session_id,
                  replyTargetId: sourceRow.reply_target_id, sourceKind: sourceRow.source_kind,
                  capturedAt: sourceRow.captured_at,
                } : null,
                verification: verificationRow ? {
                  status: verificationRow.verification_status, summary: verificationRow.summary,
                  checks: parseJsonArray(verificationRow.checks_json),
                  uncovered: parseJsonArray(verificationRow.uncovered_json),
                  baselineFailure: verificationRow.baseline_failure,
                  baseSha: verificationRow.base_sha, headSha: verificationRow.head_sha,
                  branchRef: verificationRow.branch_ref, worktreePath: verificationRow.worktree_path,
                  createdAt: verificationRow.created_at,
                } : null,
              }
            }),
            counts,
            messageCount: db.prepare('SELECT COUNT(*) AS c FROM messages').get().c,
            workerSessionId: workerSessionId || null,
          })
        } catch (error) {
          reply(res, 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-devfish-tasks: route tasks')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/api/wechat-tasks/action',
      handler(req, res) {
        if (req.method !== 'POST') {
          reply(res, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
          if (raw.length > 8192) req.destroy()
        })
        req.on('end', () => {
          try {
            const payload = JSON.parse(raw || '{}')
            const id = idOf(payload.id)
            if (id === null) throw new Error('无法识别的任务编号')
            const action = String(payload.action ?? '')
            const commandId = typeof payload.commandId === 'string' && payload.commandId.trim()
              ? payload.commandId.trim().slice(0, 200)
              : null
            if (commandId) {
              const payloadJson = JSON.stringify({ kind: 'web_action', id: codeOf(id), action })
              const seen = db.prepare('SELECT payload_json, result_json FROM assistant_commands WHERE command_id = ?').get(commandId)
              if (seen) {
                if (seen.payload_json !== payloadJson) throw new Error(`commandId ${commandId} 已用于不同命令参数`)
                const saved = JSON.parse(seen.result_json)
                reply(res, saved.status, saved.body)
                return
              }
              res.__commandMeta = { commandId, payloadJson }
            }
            if (action === 'cancel') {
              const updated = cancelTaskRow(id, '从卡片视图取消')
              reply(res, 200, { ok: true, id: codeOf(id), status: updated?.status ?? STATUS.cancelled, state: updated?.state ?? null })
              return
            }
            if (action === 'confirm') {
              const row = selectTask.get(id)
              if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
              if (row.status !== STATUS.proposed) {
                throw new Error(`任务 ${codeOf(id)} 当前不是待确认状态`)
              }
              const updated = transition(id, STATUS.pending, {}, '界面确认')
              dispatchTask(updated).catch(() => {})
              reply(res, 200, { ok: true, id: codeOf(id), status: STATUS.pending })
              return
            }
            if (action === 'retry') {
              const row = selectTask.get(id)
              if (!row) throw new Error(`任务不存在：${codeOf(id)}`)
              if (row.status === STATUS.running) throw new Error(`任务 ${codeOf(id)} 正在运行，不能重试`)
              if (row.status === STATUS.pending) throw new Error(`任务 ${codeOf(id)} 还在排队，不用重试`)
              if (row.status === STATUS.done) throw new Error(`任务 ${codeOf(id)} 已完成，重试会重复执行`)
              const updated = transition(
                id, STATUS.pending, {
                  lease_until: null,
                  worker_id: null,
                  error: null,
                  state: null,
                  heartbeat_at: null,
                  claim_token: null,
                  worker_session_id: null,
                  dispatch_id: null,
                  dispatch_state: null,
                  dispatch_checked_at: null,
                }, '界面重试',
              )
              const repoCtrl = db.prepare('SELECT * FROM assistant_task_control WHERE task_id = ?').get(id)
              if (repoCtrl?.repo_path) {
                const prepared = reserveRepoRun(updated)
                if (!prepared?.ok) {
                  recordEvent(id, STATUS.pending, 'worktree-blocked',
                    `重试准备独立工作区失败：${prepared?.reason ?? 'unknown'}${prepared?.error ? `：${prepared.error}` : ''}`)
                  db.prepare("UPDATE assistant_task_control SET phase = 'blocked', updated_at = ? WHERE task_id = ?").run(nowIso(), id)
                  reply(res, 400, { ok: false, error: `重试失败：独立工作区准备失败（${prepared?.reason ?? 'unknown'}）` })
                  return
                }
              }
              dispatchTask(updated).catch(() => {})
              reply(res, 200, { ok: true, id: codeOf(id), status: STATUS.pending })
              return
            }
            throw new Error(`不支持的操作：${action}`)
          } catch (error) {
            reply(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        })
      },
    }), 'dsh-devfish-tasks: route action')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/api/wechat-tasks/messages',
      handler(req, res) {
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const limit = Math.min(Number(url.searchParams.get('limit') ?? 20) || 20, 200)
          const rows = db.prepare(
            'SELECT id, at, channel, session_id, raw_text FROM messages ORDER BY id DESC LIMIT ?',
          ).all(limit)
          reply(res, 200, {
            messages: rows.map((row) => ({
              id: row.id,
              at: row.at,
              channel: row.channel,
              sessionId: row.session_id,
              text: row.raw_text,
            })),
          })
        } catch (error) {
          reply(res, 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-devfish-tasks: route messages')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/api/wechat-tasks/insights',
      handler(req, res) {
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const days = Number.parseInt(url.searchParams.get('days') ?? '7', 10)
          const report = computeNotificationInsights(Number.isInteger(days) ? days : 7)
          reply(res, 200, { ...report, text: formatInsights(report) })
        } catch (error) {
          reply(res, 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-devfish-tasks: route insights')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/api/wechat-tasks/memory',
      handler(req, res) {
        if (req.method === 'POST') {
          let raw = ''
          req.on('data', (chunk) => {
            raw += chunk
            if (raw.length > 16384) req.destroy()
          })
          req.on('end', () => {
            try {
              const payload = JSON.parse(raw || '{}')
              if (!memory) throw new Error('记忆功能已关闭')
              if (payload.action === 'remember_routine_success') {
                const taskId = idOf(payload.taskId)
                const taskRow = taskId ? selectTask.get(taskId) : null
                if (!taskRow) throw new Error('任务不存在')
                const scope = projectScopeForTask(taskRow)
                if (!scope) throw new Error('这个任务没有关联项目，无法设置项目级规则')
                const projectName = scope.slice('project:'.length)
                const saved = memory.remember({
                  key: 'notification.routine_success', type: 'preference', scope, confidence: 'confirmed',
                  content: `${projectName} 项目的例行成功只归档，不推送微信。`,
                  quote: `任务 ${codeOf(taskId)} 页面设置：以后这个项目的例行成功只归档`,
                  sourceRef: `task:${codeOf(taskId)}:notification`,
                })
                return reply(res, 200, {
                  ok: true, id: saved.id, scope, key: saved.key, confidence: saved.confidence,
                  outcome: saved.outcome,
                })
              }
              if (payload.action !== 'revoke') throw new Error('不支持的记忆操作')
              const removed = memory.forget({
                id: payload.id ?? null, key: payload.key ?? null, scope: payload.scope ?? null,
                type: payload.type ?? null, reason: payload.reason ?? '用户在任务台界面撤销',
              })
              if (!removed) return reply(res, 404, { ok: false, error: '没有找到生效中的这条记忆' })
              if (removed.ambiguous) return reply(res, 409, { ok: false, error: '同一 key 在多个作用域生效，请点具体条目的撤销。' })
              reply(res, 200, { ok: true, id: removed.id })
            } catch (error) {
              reply(res, 400, { ok: false, error: String(error?.message ?? error) })
            }
          })
          return
        }
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const view = url.searchParams.get('view') || 'active'
          let rows = []
          if (memory && view === 'pending') {
            rows = db.prepare(
              "SELECT id, at, session_id, text, status, processed_at FROM feedback_candidates WHERE status = 'new' ORDER BY id DESC LIMIT 80",
            ).all()
            reply(res, 200, {
              view,
              candidates: rows.map((row) => ({
                id: row.id, at: row.at, sessionId: row.session_id, text: row.text,
                status: row.status, processedAt: row.processed_at,
              })),
              memories: [],
            })
            return
          }
          if (memory) {
            let where = "m.status = 'active' AND m.confidence IN ('confirmed', 'habit')"
            if (view === 'reference') where = "m.status = 'active' AND m.confidence = 'hypothesis'"
            if (view === 'revoked') where = "m.status IN ('deprecated', 'superseded')"
            rows = db.prepare(
              `SELECT m.*, (SELECT COUNT(*) FROM memory_evidence e WHERE e.memory_id = m.id) AS evidence_count
                 FROM memory_items m WHERE m.owner_id = 'local' AND ${where}
                ORDER BY m.updated_at DESC, m.id DESC LIMIT 100`,
            ).all()
          }
          const mapped = rows.map((row) => ({
            id: row.id, key: row.key, type: row.type, scope: row.scope, content: row.content,
            confidence: row.confidence, status: row.status,
            evidenceCount: row.evidence_count ?? 0,
            evidence: memory ? memory.evidenceFor(row.id) : [],
            createdAt: row.created_at, updatedAt: row.updated_at,
          }))
          reply(res, 200, {
            view, memories: mapped,
            counts: {
              active: db.prepare("SELECT COUNT(*) c FROM memory_items WHERE owner_id='local' AND status='active' AND confidence IN ('confirmed','habit')").get().c,
              reference: db.prepare("SELECT COUNT(*) c FROM memory_items WHERE owner_id='local' AND status='active' AND confidence='hypothesis'").get().c,
              pending: db.prepare("SELECT COUNT(*) c FROM feedback_candidates WHERE status='new'").get().c,
              revoked: db.prepare("SELECT COUNT(*) c FROM memory_items WHERE owner_id='local' AND status IN ('deprecated','superseded')").get().c,
            },
          })
        } catch (error) {
          reply(res, 500, { error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-devfish-tasks: route memory')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/api/wechat-tasks/attention',
      handler(req, res) {
        if (req.method === 'GET') {
          try {
            const now = nowIso()
            const windows = db.prepare(
              `SELECT id, scope, starts_at, ends_at, reason, created_at, revoked_at
                 FROM attention_focus_windows WHERE owner_id = 'local' ORDER BY id DESC LIMIT 30`,
            ).all().map((row) => ({
              id: row.id, scope: row.scope, startsAt: row.starts_at, endsAt: row.ends_at,
              reason: row.reason, createdAt: row.created_at, revokedAt: row.revoked_at,
              active: !row.revoked_at && row.starts_at <= now && row.ends_at > now,
            }))
            reply(res, 200, {
              now,
              active: windows.filter((row) => row.active),
              windows,
              stats: {
                decisions: db.prepare('SELECT COUNT(*) c FROM notification_decisions WHERE baseline_level IS NOT NULL').get().c,
                downgraded: db.prepare("SELECT COUNT(*) c FROM notification_decisions WHERE baseline_level IS NOT NULL AND baseline_level <> level").get().c,
              },
            })
          } catch (error) {
            reply(res, 500, { error: String(error?.message ?? error) })
          }
          return
        }
        if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'method-not-allowed' })
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
          if (raw.length > 16384) req.destroy()
        })
        req.on('end', () => {
          try {
            const payload = JSON.parse(raw || '{}')
            const now = nowIso()
            if (payload.action === 'clear') {
              if (payload.id !== undefined) {
                db.prepare("UPDATE attention_focus_windows SET revoked_at = ? WHERE id = ? AND owner_id = 'local' AND revoked_at IS NULL")
                  .run(now, Number(payload.id))
              } else {
                db.prepare("UPDATE attention_focus_windows SET revoked_at = ? WHERE owner_id = 'local' AND revoked_at IS NULL").run(now)
              }
              return reply(res, 200, { ok: true })
            }
            if (payload.action !== 'focus') throw new Error('不支持的专注模式操作')
            const minutes = Number(payload.minutes)
            if (!Number.isFinite(minutes) || minutes < 1 || minutes > 24 * 60) throw new Error('minutes 需为 1–1440')
            const scope = typeof payload.scope === 'string' && payload.scope.trim() ? payload.scope.trim().slice(0, 100) : 'global'
            if (!/^(global|project:[A-Za-z0-9._-]+|channel:[A-Za-z0-9._-]+)$/.test(scope)) throw new Error('scope 只支持 global / project:xxx / channel:weixin')
            const startsAt = now
            const endsAt = new Date(Date.parse(now) + Math.round(minutes * 60_000)).toISOString()
            const reason = typeof payload.reason === 'string' ? payload.reason.trim().slice(0, 300) : null
            const info = db.prepare(
              `INSERT INTO attention_focus_windows (owner_id, scope, starts_at, ends_at, reason, created_at)
               VALUES ('local', ?, ?, ?, ?, ?)`,
            ).run(scope, startsAt, endsAt, reason, now)
            reply(res, 200, { ok: true, id: Number(info.lastInsertRowid), scope, startsAt, endsAt })
          } catch (error) {
            reply(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        })
      },
    }), 'dsh-devfish-tasks: route attention')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/api/wechat-tasks/commitments',
      handler(req, res) {
        if (req.method === 'GET') {
          try {
            const rows = db.prepare('SELECT * FROM assistant_commitments ORDER BY due_at, id LIMIT 100').all()
            const counts = {}
            for (const state of ['pending', 'notifying', 'notified', 'fulfilled', 'cancelled', 'blocked']) {
              counts[state] = rows.filter((row) => row.state === state).length
            }
            reply(res, 200, { now: nowIso(), commitments: rows.map(commitmentView), counts })
          } catch (error) {
            reply(res, 500, { error: String(error?.message ?? error) })
          }
          return
        }
        if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'method-not-allowed' })
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
          if (raw.length > 32768) req.destroy()
        })
        req.on('end', () => {
          try {
            const payload = JSON.parse(raw || '{}')
            if (payload.action === 'create') {
              const row = createCommitment(payload)
              return reply(res, 200, { ok: true, commitment: commitmentView(row) })
            }
            const row = updateCommitment(Number(payload.id), String(payload.action || ''), payload)
            return reply(res, 200, { ok: true, commitment: commitmentView(row) })
          } catch (error) {
            reply(res, 400, { ok: false, error: String(error?.message ?? error) })
          }
        })
      },
    }), 'dsh-devfish-tasks: route commitments')

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: '/api/wechat-tasks/model-policy',
      handler(req, res) {
        if (req.method === 'GET') {
          void (async () => {
            try {
              const models = []
              const llmApi = typeof ctx.get === 'function' ? ctx.get('llm') : null
              if (llmApi && typeof llmApi.listProviders === 'function' && typeof llmApi.listModels === 'function') {
                let providers = []
                try { providers = await llmApi.listProviders() } catch { /* 模型目录不可用时仍返回空列表 */ }
                for (const provider of providers ?? []) {
                  try {
                    const list = await llmApi.listModels(provider.id)
                    for (const model of list ?? []) {
                      models.push({
                        provider: provider.id, providerName: provider.name ?? provider.id,
                        id: model.id, name: model.name ?? model.id, description: model.description ?? null,
                      })
                    }
                  } catch { /* 单个 provider 目录失败不阻断其它 provider */ }
                }
              }
              let dshDefault = null
              try {
                const defaultModel = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null
                if (defaultModel && typeof defaultModel.currentSelection === 'function') dshDefault = defaultModel.currentSelection()
              } catch { /* 默认选择只用于界面提示 */ }
              reply(res, 200, { policy: taskModelPolicy, models, dshDefault })
            } catch (error) {
              reply(res, 500, { error: String(error?.message ?? error) })
            }
          })()
          return
        }
        if (req.method !== 'POST') {
          reply(res, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
          if (raw.length > 65536) req.destroy()
        })
        req.on('end', () => {
          void (async () => {
            try {
              const payload = JSON.parse(raw || '{}')
              const normalized = normalizeModelPolicy(payload?.modelPolicy === undefined ? payload : payload.modelPolicy)
              if (!normalized.ok) {
                reply(res, 400, { ok: false, error: normalized.error })
                return
              }
              const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : null
              const entry = ctx.fiber?.entry
              if (!editor || !entry || typeof editor.edit !== 'function') {
                reply(res, 503, { ok: false, error: '当前 profile 不支持保存插件配置' })
                return
              }
              await editor.edit(entry, (current) => ({ ...current, modelPolicy: normalized.policy }))
              reply(res, 200, { ok: true, modelPolicy: normalized.policy })
            } catch (error) {
              reply(res, 400, { ok: false, error: String(error?.message ?? error) })
            }
          })()
        })
      },
    }), 'dsh-devfish-tasks: route model policy')

  })

  // S4：承诺到期扫描；启动先扫一次，之后按 commitmentSweepSeconds 周期扫（重启后能补到已过期的 pending）。
  ctx.effect(() => {
    let stopped = false
    const tick = () => { if (!stopped) void sweepCommitments().catch((error) => logger?.warn?.(`[dsh-devfish-tasks] 承诺扫描失败：${error?.message ?? error}`)) }
    const timer = setInterval(tick, commitmentSweepSeconds * 1000)
    queueMicrotask(tick)
    return () => { stopped = true; clearInterval(timer) }
  }, 'dsh-devfish-tasks: commitment sweeper')

  // 放到 apply 末尾：recordEvent 依赖后面才初始化的 insertEvent。
  invalidateStaleApprovals()
  repairInterruptedDispatches()
  logger?.info?.(`[dsh-devfish-tasks] 任务库已就绪：${dbPath}`)
}
