import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  claimTokenOf,
  createControllableSchedule,
  createPluginHarness,
  waitFor,
} from './support/plugin-harness.mjs'

const baseConfig = {
  memory: false,
  routingPrompt: false,
  dispatch: false,
  stuckWatchdog: false,
  notifyRetry: false,
  digestNotifications: false,
  soonSweepSeconds: 86400,
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`)
  return String(result.stdout ?? '').trim()
}

function initRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-s2-wiring-repo-'))
  git(dir, ['init'])
  git(dir, ['config', 'user.email', 's2-wiring@example.invalid'])
  git(dir, ['config', 'user.name', 'S2 Wiring'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(dir, 'a.txt'), 'line1\n')
  git(dir, ['add', 'a.txt'])
  git(dir, ['commit', '-m', 'init'])
  git(dir, ['branch', '-M', 'dev'])
  git(dir, ['branch', 'main', 'dev'])
  return dir
}

function rows(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return db.prepare(sql).all(...params) } finally { db.close() }
}

test('S2 精简接线：repoPath → 自动取 dev 为 base → 建 task/T-0001-r1 worktree → prompt → claim 复用 Run', async () => {
  const repoDir = initRepo()
  const worktreesRoot = mkdtempSync(join(tmpdir(), 'dsh-s2-wiring-worktrees-'))
  const schedule = createControllableSchedule()
  const h = createPluginHarness({
    ...baseConfig,
    dispatch: true,
    dispatchDelaySeconds: 1,
    dispatchCwd: repoDir,
    allowRepoWrites: true,
    worktreesRoot,
    schedule,
  })
  try {
    const initialHead = git(repoDir, ['rev-parse', 'dev'])
    const created = await h.tools.get('task_create').execute({
      title: '修改 a.txt', body: '给 a.txt 追加一行并跑测试', repoPath: repoDir,
    })
    assert.match(created, /T-0001/)
    await waitFor(() => schedule.created.length === 1)

    const run = rows(h.dbPath, 'SELECT * FROM assistant_runs WHERE task_id = 1')[0]
    assert.ok(run, '应在派发前已预留 Run')
    assert.equal(run.run_id, 'run-1-1')
    assert.equal(run.state, 'reserved')
    assert.match(run.repo_id, /^repo-[0-9a-f]{12}$/)
    assert.equal(run.target_ref, 'refs/heads/dev', 'dev/main/master 里优先 dev')
    assert.equal(run.base_sha, initialHead)
    assert.equal(run.branch_ref, 'refs/heads/task/T-0001-r1')
    assert.ok(run.worktree_path.startsWith(worktreesRoot))
    assert.equal(existsSync(run.worktree_path), true)
    assert.equal(readFileSync(join(run.worktree_path, 'a.txt'), 'utf8'), 'line1\n')
    assert.equal(git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'dev')
    // 已不再要求插件级仓库注册表
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) c FROM assistant_repositories')[0].c, 0)

    const prompt = schedule.created[0].prompt
    assert.match(prompt, new RegExp(run.worktree_path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(prompt, /run-1-1/)
    assert.match(prompt, /独立工作区/)
    assert.match(prompt, /refs\/heads\/dev/)
    assert.match(prompt, /task\/T-0001\*/)
    assert.match(prompt, /PR\/MR，标题必须包含 T-0001/)

    const claimed = await h.tools.get('task_claim').execute({ id: 'T-0001', workerId: 'worker-1' })
    assert.match(claimed, /\[running\]/)
    assert.match(claimed, /独立工作区/)
    const token = claimTokenOf(claimed)
    const runs = rows(h.dbPath, 'SELECT * FROM assistant_runs WHERE task_id = 1')
    assert.equal(runs.length, 1, '认领预留 Run 不能新开 epoch/重复建 Run')
    assert.equal(runs[0].run_id, run.run_id)
    assert.equal(runs[0].epoch, 1)
    assert.equal(runs[0].state, 'active')
    assert.equal(runs[0].claim_token, token)
    assert.equal(runs[0].worktree_path, run.worktree_path)

    const done = await h.tools.get('task_finish').execute({
      id: 'T-0001', claimToken: token, resultSummary: '完成', suggestedLevel: 'silent', why: 'test',
    })
    assert.match(done, /已完成/)
    assert.equal(rows(h.dbPath, 'SELECT state FROM assistant_runs WHERE run_id = ?', run.run_id)[0].state, 'reported')
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) c FROM assistant_integration_queue')[0].c, 0, '任务完成不再自动进任何合入队列')
  } finally {
    await h.close()
    rmSync(worktreesRoot, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('S2 精简接线：无效 repoPath / 无法解析的 baseRef 拒绝建任务，不派发也不建 worktree', async () => {
  const repoDir = initRepo()
  const worktreesRoot = mkdtempSync(join(tmpdir(), 'dsh-s2-wiring-worktrees-'))
  const schedule = createControllableSchedule()
  const h = createPluginHarness({
    ...baseConfig, dispatch: true, dispatchDelaySeconds: 1, dispatchCwd: repoDir,
    worktreesRoot, schedule,
  })
  try {
    assert.throws(
      () => h.tools.get('task_create').execute({ title: '无效目录', body: 'x', repoPath: join(repoDir, 'missing') }),
      /无法识别仓库目录/,
    )
    assert.throws(
      () => h.tools.get('task_create').execute({ title: '错误 baseRef', body: 'x', repoPath: repoDir, baseRef: 'no-such-branch' }),
      /base-ref-not-found/,
    )
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) c FROM tasks')[0].c, 0)
    assert.equal(schedule.created.length, 0)
    assert.equal(rows(h.dbPath, 'SELECT COUNT(*) c FROM assistant_runs')[0].c, 0)
  } finally {
    await h.close()
    rmSync(worktreesRoot, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})
