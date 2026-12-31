/**
 * 通知策略闸门（v1）。
 *
 * 工人的自评只是输入，不是最终档位：需要用户行动、线上/生产影响、结果不确定等硬信号
 * 一律即时；用户正在等待的普通结果走短窗合并；例行成功进摘要；明确无变化的归档。
 * 纯函数，方便单测和回放历史任务。
 */
export const POLICY_VERSION = 'notify-policy-v1'

export const NOTIFICATION_LEVELS = Object.freeze(['now', 'soon', 'digest', 'silent'])
export const IMPACT_AREAS = Object.freeze(['production', 'customer', 'money', 'data', 'security', 'none'])

const IMPACT_LABELS = Object.freeze({
  production: '生产/线上发布',
  customer: '客户/会员',
  money: '资金/交易',
  data: '数据',
  security: '安全',
  none: '无特殊影响',
})

const PRODUCTION_RE = /(生产环境|发到生产|发生产|发布到生产|部署到生产|发版|上线|回滚|数据库变更|删库|\bmaster\b|push\s+origin\s+master|\bprod(?:uction)?\b)/i
const WAITING_RE = /(做完通知|完成后通知|完成后告诉我|好了告诉我|跑完告诉我|尽快|马上|立刻|加急|等着|在等)/i
// 工人没有给出结构化提示时的保守兜底，只匹配明确需要关注的措辞，不匹配“未发现问题”。
const ATTENTION_RE = /(需要你|需要人工|需要确认|无法确认|无法验证|结果不确定|未通过|测试失败|构建失败|发布失败|存在风险|有风险|阻塞|建议回滚|出现异常)/i

function boolOf(value) {
  return value === true || value === 'true' || value === '是'
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 从 task_finish 入参与任务本身提炼信号。
 * 返回的 factors 会原样写入 notification_decisions，方便以后回看和改策略。
 */
export function extractSignals({ task = {}, args = {} } = {}) {
  const title = textOf(task.title)
  const body = textOf(task.body)
  const summary = textOf(args.resultSummary)
  const haystack = `${title}\n${body}`
  const rawImpact = textOf(args.impact).toLowerCase()
  const explicitImpact = IMPACT_AREAS.includes(rawImpact) && rawImpact !== 'none' ? rawImpact : 'none'
  const inferredProduction = explicitImpact === 'none' && PRODUCTION_RE.test(haystack)
  const impact = explicitImpact !== 'none' ? explicitImpact : (inferredProduction ? 'production' : 'none')
  const suggestedRaw = textOf(args.suggestedLevel).toLowerCase()
  const suggestedLevel = NOTIFICATION_LEVELS.includes(suggestedRaw) ? suggestedRaw : null
  const structuredHint = suggestedLevel !== null
    || args.needsAction !== undefined
    || args.impact !== undefined
    || args.uncertain !== undefined
    || args.userWaiting !== undefined
  const needsAction = boolOf(args.needsAction)
  const uncertain = boolOf(args.uncertain)
  const userWaiting = boolOf(args.userWaiting) || WAITING_RE.test(haystack)
  const attentionInSummary = !structuredHint && ATTENTION_RE.test(summary)
  return {
    impact,
    impactLabel: IMPACT_LABELS[impact],
    explicitImpact,
    inferredProduction,
    needsAction,
    uncertain,
    userWaiting,
    attentionInSummary,
    suggestedLevel,
    why: textOf(args.why).slice(0, 200),
    nextStep: textOf(args.nextStep).slice(0, 200),
  }
}

/**
 * 决定最终通知档位。
 * @returns {{level: 'now'|'soon'|'digest'|'silent', reason: string, policyVersion: string, factors: object}}
 */
export function decideNotification({ task = {}, args = {}, config = {} } = {}) {
  const factors = extractSignals({ task, args })
  const defaultSuccessLevel = NOTIFICATION_LEVELS.includes(config.defaultSuccessLevel)
    ? config.defaultSuccessLevel
    : 'digest'
  const whySuffix = factors.why ? `：${factors.why}` : ''

  const hardReasons = []
  if (factors.needsAction) hardReasons.push('需要用户决定或操作')
  if (factors.impact !== 'none') {
    hardReasons.push(factors.inferredProduction ? '任务涉及生产/发布/主分支变更' : `影响面：${factors.impactLabel}`)
  }
  if (factors.uncertain) hardReasons.push('结果存在异常或不确定性')
  if (factors.attentionInSummary) hardReasons.push('结果摘要提示可能需要关注')

  if (hardReasons.length > 0) {
    const override = factors.suggestedLevel && factors.suggestedLevel !== 'now'
      ? `（已覆盖工人建议的 ${factors.suggestedLevel}）`
      : ''
    return {
      level: 'now',
      reason: `${hardReasons.join('；')}${override}${whySuffix}`,
      policyVersion: POLICY_VERSION,
      factors,
    }
  }

  if (factors.suggestedLevel === 'now') {
    return { level: 'now', reason: `执行者判断需要即时告知${whySuffix}`, policyVersion: POLICY_VERSION, factors }
  }
  if (factors.userWaiting) {
    return { level: 'soon', reason: `用户正在等待这次结果，短窗合并后尽快告知${whySuffix}`, policyVersion: POLICY_VERSION, factors }
  }
  if (factors.suggestedLevel === 'soon') {
    return { level: 'soon', reason: `执行者建议短窗合并告知${whySuffix}`, policyVersion: POLICY_VERSION, factors }
  }
  if (factors.suggestedLevel === 'silent') {
    return { level: 'silent', reason: `执行者判断无需打扰用户，归档即可${whySuffix}`, policyVersion: POLICY_VERSION, factors }
  }
  if (factors.suggestedLevel === 'digest' || factors.suggestedLevel === null) {
    const level = factors.suggestedLevel === 'digest' ? 'digest' : defaultSuccessLevel
    return {
      level,
      reason: `例行成功结果，${level === 'digest' ? '适合摘要汇总' : '按默认策略归档'}${whySuffix}`,
      policyVersion: POLICY_VERSION,
      factors,
    }
  }
  return { level: 'digest', reason: `例行成功结果，适合摘要汇总${whySuffix}`, policyVersion: POLICY_VERSION, factors }
}

/** 即时通知：重要结果，带一句下一步；保持与旧版 ✅ 完成 消息兼容。 */
export function composeImmediate({ task = {}, args = {} } = {}) {
  const id = Number(task.id)
  const code = `T-${String(id).padStart(4, '0')}`
  const lines = [
    `✅ [${code}] 完成`,
    textOf(task.title),
    '',
    textOf(args.resultSummary),
  ]
  const nextStep = textOf(args.nextStep)
  if (nextStep) lines.push(`下一步：${nextStep}`)
  if (textOf(args.resultPath)) lines.push(`产物：${textOf(args.resultPath)}`)
  return lines.join('\n')
}
