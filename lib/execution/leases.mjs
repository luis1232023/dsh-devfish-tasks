/**
 * S2 资源租约定语（02.1 数据层）。
 *
 * 资源键的命名由上层决定（S2 优化设计）：
 *   git:<repo_id>:branch:<full_ref>       分支写租约（长租约）
 *   git:<repo_id>:meta                    repo 短互斥（worktree add 等）
 *   git:<repo_id>:integration:<target_ref> 合入队列（一次一个）
 *   env:<project>:<env>:<fixture>         其它共享资源
 *
 * 条件写入：只有 owner_run_id + epoch 对得上才能续/释放；过期租约先清再领。
 */

export function leaseResourceKey(repoId, kind, ref = '') {
  return `git:${repoId}:${kind}${ref ? `:${ref}` : ''}`
}

/** 尝试领取；清理过期后 INSERT OR IGNORE。返回 {acquired, expiresAtMs, holder?}。 */
export function acquireLease(db, { resourceKey, runId, taskId = null, epoch = null, ttlMs, nowMs = Date.now() }) {
  db.prepare('DELETE FROM assistant_resource_leases WHERE expires_at_ms <= ?').run(nowMs)
  const at = new Date(nowMs).toISOString()
  const expiresAtMs = nowMs + Math.max(1, ttlMs)
  const info = db.prepare(
    `INSERT OR IGNORE INTO assistant_resource_leases
       (resource_key, owner_run_id, task_id, epoch, expires_at_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(resourceKey, runId, taskId, epoch, expiresAtMs, at, at)
  if (info.changes > 0) return { acquired: true, expiresAtMs }
  const holder = db.prepare('SELECT * FROM assistant_resource_leases WHERE resource_key = ?').get(resourceKey) ?? null
  return { acquired: false, holder }
}

/** 只续自己仍持有的租约。返回是否续上（持有者变了/已过期则 false）。 */
export function renewLease(db, { resourceKey, runId, epoch = null, ttlMs, nowMs = Date.now() }) {
  const at = new Date(nowMs).toISOString()
  const info = db.prepare(
    `UPDATE assistant_resource_leases SET expires_at_ms = ?, updated_at = ?
      WHERE resource_key = ? AND owner_run_id = ? AND epoch IS ?
        AND expires_at_ms > ?`,
  ).run(nowMs + Math.max(1, ttlMs), at, resourceKey, runId, epoch, nowMs)
  return info.changes > 0
}

/** 只有持有者能释放。返回是否真的释放了。 */
export function releaseLease(db, { resourceKey, runId, epoch = null }) {
  const info = db.prepare(
    'DELETE FROM assistant_resource_leases WHERE resource_key = ? AND owner_run_id = ? AND epoch IS ?',
  ).run(resourceKey, runId, epoch)
  return info.changes > 0
}
