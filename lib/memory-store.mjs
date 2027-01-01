/**
 * 个人助手记忆库：偏好/事实/情景/做事规则 + 证据 + 置信度。
 *
 * v1 保持零依赖：SQLite + 结构化字段 + 子串/关键词检索。足够单人、数百条以内使用；
 * 记忆变多再考虑向量检索，不在这里过早引入外部服务。
 */
import { createHash } from 'node:crypto'

export const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_items (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id         TEXT    NOT NULL DEFAULT 'local',
  key              TEXT    NOT NULL,
  type             TEXT    NOT NULL,
  scope            TEXT    NOT NULL DEFAULT 'global',
  content          TEXT    NOT NULL,
  confidence       TEXT    NOT NULL DEFAULT 'hypothesis',
  status           TEXT    NOT NULL DEFAULT 'active',
  source           TEXT    NOT NULL DEFAULT 'explicit',
  supersedes_id    INTEGER,
  created_at       TEXT    NOT NULL,
  updated_at       TEXT    NOT NULL,
  last_verified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_active ON memory_items(status, scope, type);

CREATE TABLE IF NOT EXISTS memory_evidence (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id    INTEGER NOT NULL,
  at           TEXT    NOT NULL,
  source_type  TEXT    NOT NULL DEFAULT 'explicit',
  source_ref   TEXT,
  quote        TEXT,
  evidence_key TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_evidence_item ON memory_evidence(memory_id, id);

CREATE TABLE IF NOT EXISTS plugin_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 每次成功任务的通知判断与最终送达结果（影子日志，便于回放和调整策略）
CREATE TABLE IF NOT EXISTS notification_decisions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id         INTEGER NOT NULL,
  decided_at      TEXT    NOT NULL,
  level           TEXT    NOT NULL,
  reason          TEXT,
  factors_json    TEXT,
  worker_hint_json TEXT,
  policy_version  TEXT,
  delivery_status TEXT,
  delivered_at    TEXT,
  digest_id       INTEGER,
  outbox_id       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_notification_decisions_task ON notification_decisions(task_id, id);
CREATE INDEX IF NOT EXISTS idx_notification_decisions_time ON notification_decisions(decided_at);

-- 用户反馈候选：只收集带有偏好/纠正线索的对话片段，交给夜间反思整理，不是全量聊天记录
CREATE TABLE IF NOT EXISTS feedback_candidates (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           TEXT    NOT NULL,
  session_id   TEXT,
  text         TEXT    NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'new',
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_feedback_candidates_status ON feedback_candidates(status, id);

-- S3 临时专注模式（与安静时段分开，手动结束或到期自动失效）
CREATE TABLE IF NOT EXISTS attention_focus_windows (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    TEXT    NOT NULL DEFAULT 'local',
  scope       TEXT    NOT NULL DEFAULT 'global',
  starts_at   TEXT    NOT NULL,
  ends_at     TEXT    NOT NULL,
  reason      TEXT,
  created_at  TEXT    NOT NULL,
  revoked_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_attention_focus_scope ON attention_focus_windows(scope, ends_at);
`

const TYPES = new Set(['preference', 'fact', 'episode', 'procedure'])
const CONFIDENCES = new Set(['hypothesis', 'confirmed', 'habit'])
const ROUTINE_SUCCESS_KEY = 'notification.routine_success'

function clean(value, max) {
  const text = String(value ?? '').trim()
  return text.length > max ? text.slice(0, max) : text
}

function autoKey(type, scope, content) {
  const digest = createHash('sha1').update(`${type}|${scope}|${content}`).digest('hex').slice(0, 12)
  return `auto.${type}.${digest}`
}

function tokensOf(query) {
  const normalized = query.toLowerCase()
  const tokens = new Set(normalized.split(/[\s,，。；;:：、!?！？"'“”‘’()（）]+/).filter(Boolean))
  // 中文没有空格：补二字切片，让“生产发布”还能命中“发布”“生产”。
  const cjk = normalized.replace(/[^\u4e00-\u9fff]+/g, ' ').trim()
  if (cjk) {
    for (const part of cjk.split(/\s+/)) {
      if (part.length === 1) tokens.add(part)
      for (let i = 0; i < part.length - 1; i += 1) tokens.add(part.slice(i, i + 2))
    }
  }
  return [...tokens].filter((token) => token.length >= 1)
}

/**
 * 把「notification.routine_success」这条确认记忆编译成固定规则：
 * 只允许 silent / digest 两档，绝不改 now；核心硬信号在 decideNotification 已先返回 now，不会被这里覆盖。
 */
export function routineSuccessLevel(content) {
  const text = String(content ?? '')
  if (/(只归档|静默|不推送|不要推送|别推送|不用推送|不通知|不要通知|别通知|不用通知|不打扰|不要发|别发|不用发)/.test(text)) return 'silent'
  if (/(摘要|digest)/i.test(text)) return 'digest'
  return null
}

export function createMemoryStore(db, { now = () => new Date().toISOString(), ownerId = 'local' } = {}) {
  function evidenceCount(memoryId) {
    return db.prepare('SELECT COUNT(*) AS c FROM memory_evidence WHERE memory_id = ?').get(memoryId).c
  }

  function distinctEvidenceDays(memoryId) {
    const rows = db.prepare('SELECT DISTINCT substr(at, 1, 10) AS day FROM memory_evidence WHERE memory_id = ?').all(memoryId)
    return rows.length
  }

  /**
   * 证据按“记忆版本 + 来源事件”去重：同一 sourceRef（或相同 quote）只记一次，
   * 反思重放/同一条消息的再次处理不会变成第二次确认。返回是否真的插入了新证据。
   */
  function addEvidence(memoryId, {
    quote = '',
    sourceType = 'explicit',
    sourceRef = null,
    at = now(),
    evidenceKey = null,
  } = {}) {
    const quoteText = quote ? clean(quote, 1000) : ''
    const refText = sourceRef ? clean(sourceRef, 160) : null
    let key = evidenceKey ? clean(evidenceKey, 200) : null
    if (!key && refText) key = `ref:${refText}`
    if (!key && quoteText) key = `quote:${createHash('sha1').update(quoteText).digest('hex').slice(0, 16)}`
    if (key) {
      const duplicate = db.prepare(
        'SELECT id FROM memory_evidence WHERE memory_id = ? AND evidence_key = ? LIMIT 1',
      ).get(memoryId, key)
      if (duplicate) return false
    }
    db.prepare(
      'INSERT INTO memory_evidence (memory_id, at, source_type, source_ref, quote, evidence_key) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(memoryId, at, clean(sourceType, 32) || 'explicit', refText, quoteText || null, key)
    return true
  }

  function remember(input = {}) {
    const content = clean(input.content, 600)
    if (!content) throw new Error('记忆内容不能为空')
    const type = TYPES.has(input.type) ? input.type : 'preference'
    const scope = clean(input.scope, 80) || 'global'
    const sourceRef = input.sourceRef ? clean(input.sourceRef, 160) : null
    const explicitSource = clean(input.source, 32)
    const isReflection = explicitSource === 'reflection'
      || (typeof sourceRef === 'string' && sourceRef.startsWith('reflection:'))
    const source = explicitSource || (isReflection ? 'reflection' : 'explicit')
    const requestedConfidence = CONFIDENCES.has(input.confidence) ? input.confidence : 'confirmed'
    // 夜间整理临时只建议：强制 hypothesis，不能把反思当成用户第二次确认。
    const confidence = isReflection ? 'hypothesis' : requestedConfidence
    const key = clean(input.key, 120) || autoKey(type, scope, content)
    const at = now()
    const sourceType = isReflection ? 'reflection' : (clean(input.sourceType, 32) || 'explicit')
    db.exec('SAVEPOINT memory_remember')
    try {
      const existing = db.prepare(
        "SELECT * FROM memory_items WHERE owner_id = ? AND key = ? AND scope = ? AND type = ? AND status = 'active'",
      ).get(ownerId, key, scope, type)
      if (existing && isReflection && (existing.confidence === 'confirmed' || existing.confidence === 'habit')) {
        // 已确认/稳定的偏好不能由夜间推断覆盖或再次确认；保持原样，只留建议。
        db.exec('RELEASE memory_remember')
        return {
          id: existing.id, key, type, scope, content: existing.content,
          confidence: existing.confidence, outcome: 'suggestion_no_change',
        }
      }
      let id
      let outcome
      let finalConfidence = confidence
      if (!existing) {
        const info = db.prepare(
          `INSERT INTO memory_items (owner_id, key, type, scope, content, confidence, status, source, supersedes_id, created_at, updated_at, last_verified_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?, ?)`,
        ).run(ownerId, key, type, scope, content, confidence, source, at, at, at)
        id = Number(info.lastInsertRowid)
        outcome = 'created'
      } else if (existing.content.trim() === content) {
        id = existing.id
        finalConfidence = existing.confidence
        if (!isReflection) {
          if (confidence === 'habit') finalConfidence = 'habit'
          else if (confidence === 'confirmed' && finalConfidence === 'hypothesis') finalConfidence = 'confirmed'
        }
        db.prepare('UPDATE memory_items SET confidence = ?, updated_at = ?, last_verified_at = ? WHERE id = ?')
          .run(finalConfidence, at, at, id)
        outcome = isReflection ? 'suggestion' : 'reconfirmed'
      } else {
        // 同一 (owner, scope, type, key) 的新说法取代旧说法；旧条目保留为历史，不物理删除。
        db.prepare("UPDATE memory_items SET status = 'superseded', updated_at = ? WHERE id = ?").run(at, existing.id)
        const info = db.prepare(
          `INSERT INTO memory_items (owner_id, key, type, scope, content, confidence, status, source, supersedes_id, created_at, updated_at, last_verified_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
        ).run(ownerId, key, type, scope, content, confidence, source, existing.id, at, at, at)
        id = Number(info.lastInsertRowid)
        outcome = isReflection ? 'suggestion' : 'superseded_previous'
      }
      const inserted = addEvidence(id, {
        quote: input.quote ?? '',
        sourceType,
        sourceRef,
        at,
        evidenceKey: input.evidenceKey ?? null,
      })
      // 同一偏好在不同独立日期被再次确认：confirmed → habit（稳定习惯）。
      // 只有真的新增了证据才升级；同事件重放、反思来源都不算第二次确认。
      if (!isReflection && inserted && finalConfidence === 'confirmed' && distinctEvidenceDays(id) >= 2) {
        finalConfidence = 'habit'
        db.prepare('UPDATE memory_items SET confidence = ?, updated_at = ? WHERE id = ?').run(finalConfidence, at, id)
      }
      db.exec('RELEASE memory_remember')
      return { id, key, type, scope, content, confidence: finalConfidence, outcome }
    } catch (error) {
      try { db.exec('ROLLBACK TO memory_remember'); db.exec('RELEASE memory_remember') } catch { /* ignore */ }
      throw error
    }
  }

  function activeRows() {
    return db.prepare(`
      SELECT m.*,
             (SELECT COUNT(*) FROM memory_evidence e WHERE e.memory_id = m.id) AS evidence_count
        FROM memory_items m
       WHERE m.status = 'active' AND m.owner_id = ?
       ORDER BY CASE m.confidence WHEN 'habit' THEN 0 WHEN 'confirmed' THEN 1 ELSE 2 END,
                m.updated_at DESC, m.id DESC
    `).all(ownerId)
  }

  function search({ query = '', scope = null, type = null, limit = 8 } = {}) {
    const q = clean(query, 300).toLowerCase()
    const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 8
    let rows = activeRows()
    if (scope) rows = rows.filter((row) => row.scope === scope)
    if (type) rows = rows.filter((row) => row.type === type)
    if (q) {
      const tokens = tokensOf(q)
      rows = rows
        .map((row) => {
          const haystack = `${row.key}\n${row.content}\n${row.type}\n${row.scope}`.toLowerCase()
          let score = haystack.includes(q) ? 10 : 0
          for (const token of tokens) if (haystack.includes(token)) score += token.length >= 2 ? 2 : 1
          return { row, score }
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || b.row.updated_at.localeCompare(a.row.updated_at))
        .map((item) => item.row)
    }
    return rows.slice(0, size)
  }

  function forget({ id = null, key = null, scope = null, type = null, reason = '' } = {}) {
    const memoryId = id === null || id === undefined || id === '' ? null : Number(id)
    const scopeFilter = scope ? clean(scope, 80) : null
    const typeFilter = type ? clean(type, 32) : null
    let row
    if (Number.isInteger(memoryId) && memoryId > 0) {
      row = db.prepare("SELECT * FROM memory_items WHERE id = ? AND owner_id = ? AND status = 'active'").get(memoryId, ownerId)
    } else if (key) {
      const clauses = ['owner_id = ?', 'key = ?', "status = 'active'"]
      const params = [ownerId, clean(key, 120)]
      if (scopeFilter) { clauses.push('scope = ?'); params.push(scopeFilter) }
      if (typeFilter) { clauses.push('type = ?'); params.push(typeFilter) }
      const matches = db.prepare(`SELECT * FROM memory_items WHERE ${clauses.join(' AND ')}`).all(...params)
      if (matches.length === 0) return null
      if (matches.length > 1) return { ambiguous: true, count: matches.length }
      row = matches[0]
    }
    if (!row) return null
    const at = now()
    db.exec('SAVEPOINT memory_forget')
    try {
      db.prepare("UPDATE memory_items SET status = 'deprecated', updated_at = ? WHERE id = ?").run(at, row.id)
      addEvidence(row.id, { quote: reason || '用户要求忘记这条记忆', sourceType: 'correction', at })
      db.exec('RELEASE memory_forget')
      return row
    } catch (error) {
      try { db.exec('ROLLBACK TO memory_forget'); db.exec('RELEASE memory_forget') } catch { /* ignore */ }
      throw error
    }
  }

  /** 常驻上下文块：只放 global 且确认/习惯级的偏好与规则；超长条目跳过，继续尝试较短条目。 */
  function compileContextBlock({ maxChars = 900 } = {}) {
    const rows = activeRows().filter((row) => row.scope === 'global'
      && (row.type === 'preference' || row.type === 'procedure')
      && (row.confidence === 'confirmed' || row.confidence === 'habit'))
    if (rows.length === 0) return ''
    const header = [
      '## 已学到的协作偏好（自动记忆，供参考，不要主动复述本块）',
      '以下是你和用户配合中积累的已确认偏好；若与用户当前明确指令冲突，以当前指令为准。',
    ]
    const lines = [...header]
    let skipped = 0
    for (const row of rows) {
      const line = `- ${row.content}`
      if (lines.concat(line).join('\n').length > maxChars) { skipped += 1; continue }
      lines.push(line)
    }
    if (skipped > 0) lines.push(`（另有 ${skipped} 条较长记忆因上下文预算未放入本块，可按需检索）`)
    return lines.length > header.length ? lines.join('\n') : ''
  }

  function formatItem(row) {
    const count = row.evidence_count ?? evidenceCount(row.id)
    const stamp = typeof row.updated_at === 'string' ? `，最近更新 ${row.updated_at.slice(0, 10)}` : ''
    return `#${row.id} [${row.type}/${row.scope}/${row.confidence}] ${row.content}（证据 ${count} 条${stamp}）`
  }

  function list({ scope = null, type = null, limit = 20 } = {}) {
    return search({ query: '', scope, type, limit })
  }

  function getMeta(key) {
    return db.prepare('SELECT value FROM plugin_meta WHERE key = ?').get(key)?.value ?? null
  }

  function setMeta(key, value) {
    const at = now()
    db.prepare(
      `INSERT INTO plugin_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, String(value), at)
  }

  /**
   * 按作用域优先级找一条生效规则；只有用户确认/稳定的 memory 才生效，推断 hypothesis 不参与行为。
   * scopes 的顺序必须由调用方按「更具体 → 更宽泛」传入。
   */
  function matchNotificationRule(key, scopes = []) {
    const wanted = [...new Set((Array.isArray(scopes) ? scopes : []).map((scope) => clean(scope, 80)).filter(Boolean))]
    for (const scope of wanted) {
      const row = db.prepare(
        `SELECT * FROM memory_items
          WHERE owner_id = ? AND key = ? AND scope = ? AND status = 'active'
            AND type = 'preference' AND confidence IN ('confirmed', 'habit')
          ORDER BY updated_at DESC, id DESC LIMIT 1`,
      ).get(ownerId, clean(key, 120), scope)
      if (!row) continue
      if (key === ROUTINE_SUCCESS_KEY) {
        const level = routineSuccessLevel(row.content)
        if (level) {
          return {
            key, memoryId: row.id, revision: row.id, scope: row.scope,
            level, confidence: row.confidence, content: row.content,
          }
        }
      }
    }
    return null
  }

  function evidenceFor(memoryId) {
    return db.prepare(
      'SELECT id, at, source_type, source_ref, quote FROM memory_evidence WHERE memory_id = ? ORDER BY id DESC LIMIT 20',
    ).all(memoryId)
  }

  return {
    remember, search, list, forget, compileContextBlock, formatItem, evidenceCount,
    getMeta, setMeta, matchNotificationRule, evidenceFor,
  }
}
