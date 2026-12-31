/**
 * S2 精简后的 Git 工作区适配器。
 *
 * 插件不定义仓库工作流：不维护仓库注册表、不选 integration_mode、不创建 PR、不合并/推送。
 * 它只按任务给的本机 repo 目录做执行隔离：固定 base commit、每个 Run 一个 worktree/分支、
 * 一个 branch lease、一个 repo meta 短锁。真正的提交、合入、push、PR 遵循项目自己的规则与本机 git。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { acquireLease, leaseResourceKey, releaseLease } from './leases.mjs'

const DEFAULT_LEASE_TTL_MS = 30 * 60_000
const DEFAULT_META_TTL_MS = 30_000

function git(cwd, args) {
  return spawnSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

function gitOk(cwd, args) {
  const result = git(cwd, args)
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(0, 4).join(' | ')
    throw new Error(`git ${args[0]} 失败：${detail || `exit ${result.status}`}`)
  }
  return String(result.stdout ?? '').trim()
}

function refCommit(rootPath, ref) {
  const result = git(rootPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return result.status === 0 ? String(result.stdout).trim() : null
}

/** 从任意仓库/worktree 目录识别 canonical repo：common git dir realpath → 稳定 repo_id。 */
export function identifyRepository(rootPath) {
  if (typeof rootPath !== 'string' || !rootPath.trim()) throw new Error('仓库目录为空')
  const top = gitOk(resolve(rootPath), ['rev-parse', '--show-toplevel'])
  const commonRaw = gitOk(top, ['rev-parse', '--git-common-dir'])
  const commonDir = gitOk(top, ['rev-parse', '--absolute-git-dir']) ? resolve(top, commonRaw) : commonRaw
  const repoId = `repo-${createHash('sha1').update(commonDir.toLowerCase()).digest('hex').slice(0, 12)}`
  return { repoId, rootPath: top, commonDir }
}

/**
 * 由目录 + 任务给的 baseRef（可省略）决定固定 base commit。
 * 省略 baseRef：当前检出的分支/HEAD；不读取插件级仓库配置。
 */
export function resolveRepositoryBase(rootPath, baseRef = null, explicitBaseSha = null) {
  const info = identifyRepository(rootPath)
  let ref = typeof baseRef === 'string' ? baseRef.trim() : ''
  if (!ref) {
    // 简单规则：有 dev / fat 就基于它；否则 main；否则 master；再退到本地 origin 对应分支 / 当前 HEAD。
    for (const name of ['dev', 'fat', 'main', 'master']) {
      if (refCommit(info.rootPath, `refs/heads/${name}`)) { ref = `refs/heads/${name}`; break }
    }
    if (!ref) {
      for (const name of ['dev', 'fat', 'main', 'master']) {
        if (refCommit(info.rootPath, `refs/remotes/origin/${name}`)) { ref = `refs/remotes/origin/${name}`; break }
      }
    }
    if (!ref) {
      const sym = git(info.rootPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      if (sym.status === 0 && String(sym.stdout).trim()) ref = `refs/heads/${String(sym.stdout).trim()}`
      else ref = 'HEAD'
    }
  } else if (ref !== 'HEAD' && !ref.startsWith('refs/') && !/^[0-9a-f]{7,40}$/i.test(ref)) {
    ref = `refs/heads/${ref}`
  }
  const explicit = typeof explicitBaseSha === 'string' && explicitBaseSha.trim() ? explicitBaseSha.trim() : null
  const baseSha = explicit || refCommit(info.rootPath, ref)
  if (!baseSha) return { ok: false, reason: 'base-ref-not-found', repoId: info.repoId, repoRoot: info.rootPath, baseRef: ref }
  return { ok: true, repoId: info.repoId, repoRoot: info.rootPath, baseRef: ref, baseSha }
}

/**
 * 为 Run 创建独立 branch/worktree。只做执行隔离：branch lease + repo meta 短锁；
 * 不读取/写入仓库策略、不合并/推送。
 */
export function prepareRunWorktree(db, {
  runId, repoPath, baseRef = null, baseSha = null, worktreesRoot,
  nowMs = Date.now(), leaseTtlMs = DEFAULT_LEASE_TTL_MS, metaTtlMs = DEFAULT_META_TTL_MS,
}) {
  const run = db.prepare('SELECT * FROM assistant_runs WHERE run_id = ?').get(runId)
  if (!run) return { ok: false, reason: 'run-not-found' }
  if (!worktreesRoot) return { ok: false, reason: 'no-worktrees-root' }
  if (typeof repoPath !== 'string' || !repoPath.trim()) return { ok: false, reason: 'no-repo-path' }
  if (run.worktree_path && run.branch_ref && existsSync(run.worktree_path)) {
    return {
      ok: true, existing: true, runId, repoId: run.repo_id, targetRef: run.target_ref,
      baseSha: run.base_sha, branchRef: run.branch_ref, worktreePath: run.worktree_path,
    }
  }
  const base = resolveRepositoryBase(repoPath, baseRef || run.target_ref || null, baseSha || run.base_sha || null)
  if (!base.ok) return base
  const taskCode = `T-${String(run.task_id).padStart(4, '0')}`
  const branchRef = run.branch_ref || `refs/heads/task/${taskCode}-r${run.epoch}`
  if (refCommit(base.repoRoot, branchRef)) return { ok: false, reason: 'branch-already-exists', branchRef }
  const branchKey = leaseResourceKey(base.repoId, 'branch', branchRef)
  let branchLease = acquireLease(db, {
    resourceKey: branchKey, runId, taskId: run.task_id, epoch: run.epoch, ttlMs: leaseTtlMs, nowMs,
  })
  let newlyBranch = branchLease.acquired
  if (!branchLease.acquired) {
    const holder = branchLease.holder
    if (!holder || holder.owner_run_id !== runId || holder.epoch !== run.epoch) {
      return { ok: false, reason: 'branch-lease-held', holder, branchRef }
    }
    branchLease = { acquired: true }
  }
  const metaOwner = `meta:${runId}:${nowMs}`
  const metaKey = leaseResourceKey(base.repoId, 'meta')
  const meta = acquireLease(db, {
    resourceKey: metaKey, runId: metaOwner, taskId: run.task_id, epoch: run.epoch, ttlMs: metaTtlMs, nowMs,
  })
  if (!meta.acquired) {
    if (newlyBranch) releaseLease(db, { resourceKey: branchKey, runId, epoch: run.epoch })
    return { ok: false, reason: 'repo-meta-busy', holder: meta.holder }
  }
  const worktreePath = join(worktreesRoot, base.repoId, `${run.run_id}-${nowMs}`)
  try {
    mkdirSync(dirname(worktreePath), { recursive: true })
    const shortBranch = branchRef.replace(/^refs\/heads\//, '')
    gitOk(base.repoRoot, ['worktree', 'add', '-b', shortBranch, '--', worktreePath, base.baseSha])
    const at = new Date(nowMs).toISOString()
    db.prepare(
      `UPDATE assistant_runs SET repo_id = ?, target_ref = ?, base_sha = ?, branch_ref = ?, worktree_path = ?,
          head_sha = ?, updated_at = ? WHERE run_id = ?`,
    ).run(base.repoId, base.baseRef, base.baseSha, branchRef, worktreePath, base.baseSha, at, runId)
    db.prepare(
      `UPDATE assistant_task_control SET repo_id = ?, target_ref = ?, base_sha = ?, repo_path = ?, updated_at = ? WHERE task_id = ?`,
    ).run(base.repoId, base.baseRef, base.baseSha, base.repoRoot, at, run.task_id)
    return {
      ok: true, runId, repoId: base.repoId, targetRef: base.baseRef, baseSha: base.baseSha,
      branchRef, worktreePath,
    }
  } catch (error) {
    try { git(base.repoRoot, ['worktree', 'remove', '--force', worktreePath]) } catch { /* ignore */ }
    if (newlyBranch) releaseLease(db, { resourceKey: branchKey, runId, epoch: run.epoch })
    return { ok: false, reason: 'worktree-create-failed', error: String(error?.message ?? error) }
  } finally {
    releaseLease(db, { resourceKey: metaKey, runId: metaOwner, epoch: run.epoch })
  }
}

/** 读 worktree 的 HEAD 和相对 base 的 diff 摘要，写回 Run（结果证据用）。 */
export function captureRunCandidate(db, { runId, nowMs = Date.now() }) {
  const run = db.prepare('SELECT * FROM assistant_runs WHERE run_id = ?').get(runId)
  if (!run || !run.worktree_path || !run.branch_ref) return { ok: false, reason: 'no-worktree' }
  const headRes = git(run.worktree_path, ['rev-parse', 'HEAD'])
  if (headRes.status !== 0) return { ok: false, reason: 'cannot-read-head' }
  const headSha = String(headRes.stdout).trim()
  const diff = git(run.worktree_path, ['diff', '--binary', `${run.base_sha}..${headSha}`])
  if (diff.status !== 0) return { ok: false, reason: 'cannot-diff' }
  const digest = createHash('sha1').update(diff.stdout ?? '').digest('hex')
  db.prepare('UPDATE assistant_runs SET head_sha = ?, diff_digest = ?, updated_at = ? WHERE run_id = ?')
    .run(headSha, digest, new Date(nowMs).toISOString(), runId)
  return { ok: true, runId, headSha, diffDigest: digest, branchRef: run.branch_ref }
}
