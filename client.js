/**
 * DevFish 任务台卡片视图（Client 半）。
 *
 * 两个视图：列表（按状态分组）和详情（替换列表，可返回）。
 * 只读列表 + 取消/重试；详情里可跳转到该任务的工人会话。
 * 样式全部用 DSH 主题令牌，跟随明暗主题；不用 iframe、不写 DOM、不替换根节点。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-devfish-tasks',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'dsh-devfish-tasks-panel'
    const POLL_MS = 3000

    const STATUS_META = {
      proposed: { label: '待确认', dot: 'var(--dsw-alias-state-warn-primary, #f59e0b)' },
      running: { label: '进行中', dot: 'var(--dsw-alias-state-business-primary, #4176e6)' },
      pending: { label: '待处理', dot: 'var(--dsw-alias-label-tertiary, #adb2b8)' },
      done: { label: '完成', dot: 'var(--dsw-alias-state-success-primary, #22c55e)' },
      failed: { label: '失败', dot: 'var(--dsw-alias-state-error-primary, #ec1313)' },
      cancelled: { label: '取消', dot: 'var(--dsw-alias-label-dimmed, #cfd3d6)' },
    }
    const STATUS_ORDER = ['proposed', 'running', 'pending', 'done', 'failed', 'cancelled']
    const DISPATCH_LABEL = {
      bound: '已派发',
      requested: '已提交调度，等待绑定会话',
      dispatching: '正在派发（未确认）',
      pending: '待派发',
      unavailable: '未派发（执行器不可用）',
      disabled: '未派发（自动派发已关闭）',
      failed: '派发失败',
      unknown: '派发状态待核对',
    }
    const DELIVERY_LABEL = {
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
    function dispatchLabelOf(task) {
      return task.dispatchLabel
        ?? (task.dispatchState ? (DISPATCH_LABEL[task.dispatchState] ?? task.dispatchState) : null)
    }
    function deliveryLabelOf(task) {
      return task.deliveryLabel
        ?? (task.deliveryState ? (DELIVERY_LABEL[task.deliveryState] ?? task.deliveryState) : null)
    }
    const TABS = [
      { key: 'all', label: '全部' },
      { key: 'proposed', label: '待确认' },
      { key: 'pending', label: '待处理' },
      { key: 'running', label: '进行中' },
      { key: 'done', label: '完成' },
      { key: 'failed', label: '失败' },
      { key: 'cancelled', label: '取消' },
    ]

    const s = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontSize: '13px',
        boxSizing: 'border-box',
        overflow: 'hidden',
      },
      head: {
        padding: '16px 16px 12px',
        borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        flex: '0 0 auto',
      },
      headRow: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' },
      title: { fontSize: '16px', fontWeight: 600, margin: 0, letterSpacing: '-0.01em' },
      count: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #81858c)' },
      tabs: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '2px',
        padding: '2px',
        borderRadius: '999px',
        background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,.04))',
        alignSelf: 'flex-start',
        maxWidth: '100%',
        flexWrap: 'wrap',
      },
      tab: {
        fontSize: '12px',
        lineHeight: 1,
        padding: '6px 10px',
        borderRadius: '999px',
        border: 'none',
        color: 'var(--dsw-alias-label-secondary, #61666b)',
        background: 'transparent',
        cursor: 'pointer',
        fontFamily: 'inherit',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        transition: 'background .12s ease, color .12s ease',
      },
      tabOn: {
        background: 'var(--dsw-alias-card-fill, #ffffff)',
        color: 'var(--dsw-alias-label-primary, #0f1115)',
        fontWeight: 500,
        boxShadow: '0 1px 2px rgba(0,0,0,.10)',
      },
      tabN: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #81858c)', fontVariantNumeric: 'tabular-nums' },
      body: {
        padding: '8px 12px 16px',
        overflowY: 'auto',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        flex: '1 1 auto',
      },
      group: { display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '8px' },
      groupHead: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '4px 4px 0',
        fontSize: '12px',
        fontWeight: 500,
        color: 'var(--dsw-alias-label-tertiary, #81858c)',
      },
      dot: { width: '8px', height: '8px', borderRadius: '50%', flex: '0 0 auto' },
      dotSmall: { width: '6px', height: '6px', borderRadius: '50%', flex: '0 0 auto' },
      card: {
        background: 'var(--dsw-alias-card-fill, #fafafa)',
        border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
        borderRadius: '10px',
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        cursor: 'pointer',
        textAlign: 'left',
        color: 'inherit',
        fontFamily: 'inherit',
        width: '100%',
      },
      cTop: { display: 'flex', alignItems: 'center', gap: '8px' },
      id: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: '12px',
        color: 'var(--dsw-alias-label-secondary, #61666b)',
      },
      spacer: { flex: 1 },
      time: {
        fontSize: '12px',
        color: 'var(--dsw-alias-label-tertiary, #81858c)',
        fontVariantNumeric: 'tabular-nums',
      },
      cTitle: { fontSize: '13px', lineHeight: 1.5, color: 'var(--dsw-alias-label-primary, #0f1115)' },
      cMeta: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #81858c)' },
      chip: {
        fontSize: '11px',
        lineHeight: 1,
        padding: '3px 6px',
        borderRadius: '5px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
        color: 'var(--dsw-alias-label-secondary, #61666b)',
      },
      empty: { padding: '40px 0', textAlign: 'center', color: 'var(--dsw-alias-label-tertiary, #81858c)' },
      notice: {
        fontSize: '12px',
        color: 'var(--dsw-alias-state-error-primary, #ec1313)',
        borderLeft: '2px solid var(--dsw-alias-state-error-primary, #ec1313)',
        paddingLeft: '8px',
        margin: '8px 16px 0',
      },
      back: {
        fontSize: '12px',
        color: 'var(--dsw-alias-label-tertiary, #81858c)',
        background: 'transparent',
        border: 'none',
        padding: 0,
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      detail: { padding: '12px 16px 16px', display: 'flex', flexDirection: 'column', gap: '14px', overflowY: 'auto' },
      dHead: { display: 'flex', alignItems: 'center', gap: '8px' },
      dTitle: { fontSize: '14px', fontWeight: 600, lineHeight: 1.5 },
      section: { display: 'flex', flexDirection: 'column', gap: '6px' },
      sectionLabel: {
        fontSize: '11px',
        letterSpacing: '.04em',
        color: 'var(--dsw-alias-label-tertiary, #81858c)',
      },
      bodyText: {
        fontSize: '13px',
        lineHeight: 1.6,
        color: 'var(--dsw-alias-label-secondary, #61666b)',
        background: 'var(--dsw-alias-card-fill, #fafafa)',
        border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
        borderRadius: '8px',
        padding: '10px 12px',
        whiteSpace: 'pre-wrap',
      },
      kv: { display: 'grid', gridTemplateColumns: '76px 1fr', gap: '6px 10px', fontSize: '12px' },
      k: { color: 'var(--dsw-alias-label-tertiary, #81858c)' },
      v: { color: 'var(--dsw-alias-label-secondary, #61666b)', fontVariantNumeric: 'tabular-nums', wordBreak: 'break-all' },
      hint: { fontSize: '11px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary, #81858c)' },
      actions: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: 'auto' },
      btn: {
        fontSize: '12px',
        lineHeight: 1,
        padding: '8px 14px',
        borderRadius: '7px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary, #0f1115)',
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      btnPrimary: {
        background: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary, #0f1115))',
        color: 'var(--dsw-alias-label-primary-foreground, #fff)',
        borderColor: 'transparent',
        fontWeight: 500,
      },
      btnDisabled: { opacity: 0.45, cursor: 'default' },
    }

    function clockOf(iso) {
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return ''
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    /** 相对时间：1 分钟内 / N 分钟前 / 今天 HH:MM / MM-DD HH:MM。 */
    function timeOf(iso) {
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return ''
      const diff = Date.now() - d.getTime()
      if (diff < 60_000) return '刚刚'
      if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
      const now = new Date()
      if (d.toDateString() === now.toDateString()) return `今天 ${clockOf(iso)}`
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clockOf(iso)}`
    }

    function formatTokens(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '0'
      return Math.round(n).toLocaleString('en-US')
    }

    function formatDuration(ms) {
      if (!Number.isFinite(ms) || ms < 0) return '—'
      if (ms < 1000) return `${Math.round(ms)} 毫秒`
      if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`
      if (ms < 3600_000) return `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`
      return `${Math.floor(ms / 3600_000)} 小时 ${Math.round((ms % 3600_000) / 60_000)} 分`
    }

    function channelLabelOf(channel) {
      if (channel === 'weixin') return '微信'
      if (channel === 'feishu') return '飞书'
      return channel || '未知来源'
    }

    function useTasks() {
      const [state, setState] = React.useState({ tasks: [], counts: null, error: null, loading: true })
      const [tick, setTick] = React.useState(0)

      React.useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            const response = await fetch('/api/wechat-tasks/tasks?limit=200', { cache: 'no-store' })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const data = await response.json()
            if (!alive) return
            setState({ tasks: data.tasks ?? [], counts: data.counts ?? null, error: null, loading: false })
          } catch (error) {
            if (!alive) return
            setState((prev) => ({ ...prev, error: String((error && error.message) || error), loading: false }))
          }
        }
        load()
        const timer = setInterval(load, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [tick])

      return { ...state, refresh: () => setTick((v) => v + 1) }
    }

    function useAction(onDone) {
      const [busy, setBusy] = React.useState(null)
      const [error, setError] = React.useState(null)
      const run = async (id, action, goBack) => {
        setBusy(`${id}:${action}`)
        setError(null)
        try {
          const response = await fetch('/api/wechat-tasks/action', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id, action }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok || data.ok !== true) throw new Error(data.error || `HTTP ${response.status}`)
          onDone?.()
          goBack?.()
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setBusy(null)
        }
      }
      return { busy, error, run }
    }

    function Tab({ tab, active, count, onClick }) {
      return h('button', {
        type: 'button',
        style: { ...s.tab, ...(active ? s.tabOn : null) },
        onClick,
      }, [tab.label, count ? h('span', { key: 'n', style: s.tabN }, String(count)) : null])
    }

    const WAITING_APPROVAL_META = { label: '待审批', dot: 'var(--dsw-alias-state-warn-primary, #f59e0b)' }
    const PAUSED_META = { label: '已暂停', dot: 'var(--dsw-alias-state-warn-primary, #f59e0b)' }
    const STOPPING_META = { label: '停止中', dot: 'var(--dsw-alias-state-warn-primary, #f59e0b)' }

    /** 等审批时用 state 覆盖展示，status 仍然保持 running。 */
    function metaOf(task) {
      if (task.state === 'waiting-approval') return WAITING_APPROVAL_META
      if (task.state === 'paused') return PAUSED_META
      if (task.state === 'stopping') return STOPPING_META
      return STATUS_META[task.status] ?? { label: task.status, dot: 'currentColor' }
    }

    function TaskCard({ task, onOpen, action }) {
      const meta = metaOf(task)
      const waitingApproval = task.state === 'waiting-approval'
      const stateLabel = task.state === 'paused' ? '已暂停' : (task.state === 'stopping' ? '停止中' : null)
      const isDraft = task.status === 'proposed'
      const busyConfirm = action?.busy === `${task.id}:confirm`
      const busyDiscard = action?.busy === `${task.id}:cancel`
      const dispatchLabel = dispatchLabelOf(task)
      const deliveryLabel = deliveryLabelOf(task)

      return h('div', {
        role: 'button',
        tabIndex: 0,
        style: s.card,
        onClick: () => onOpen(task),
        onKeyDown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') onOpen(task)
        },
      }, [
        h('div', { key: 'top', style: s.cTop }, [
          h('span', { key: 'dot', style: { ...s.dot, background: meta.dot } }),
          h('span', { key: 'id', style: s.id }, task.id),
          h('span', { key: 'spacer', style: s.spacer }),
          h('span', { key: 'time', style: s.time }, timeOf(task.updatedAt)),
        ]),
        h('div', { key: 'title', style: s.cTitle }, task.title),
        h('div', { key: 'meta', style: s.cMeta }, [
          isDraft ? h('span', { key: 'd', style: s.chip }, '等我确认') : null,
          waitingApproval
            ? h('span', { key: 'ap', style: s.chip }, task.pendingApprovalCode ? `等审批 · 审批码 ${task.pendingApprovalCode}` : '等待审批')
            : null,
          stateLabel ? h('span', { key: 'st', style: s.chip }, stateLabel) : null,
          task.pendingInputCount > 0 ? h('span', { key: 'in', style: s.chip }, `待确认输入 ${task.pendingInputCount}`) : null,
          dispatchLabel && (task.dispatchState !== 'bound' || !task.workerId)
            ? h('span', { key: 'dp', style: s.chip }, dispatchLabel)
            : null,
          task.attempts > 1 ? h('span', { key: 'a' }, `第 ${task.attempts} 次`) : null,
          deliveryLabel
            ? h('span', {
              key: 'r',
              style: task.status === 'done' && deliveryLabel === '已受理' ? { color: 'var(--dsw-alias-label-tertiary, #81858c)' } : null,
            }, `通知：${deliveryLabel}`)
            : null,
          task.error ? h('span', { key: 'e' }, task.error.slice(0, 40)) : null,
        ].filter(Boolean)),
        isDraft ? h('div', { key: 'draftActions', style: s.actions, onClick: (e) => e.stopPropagation() }, [
          h('button', {
            key: 'confirm',
            type: 'button',
            style: { ...s.btn, ...s.btnPrimary },
            disabled: busyConfirm,
            onClick: () => action?.run(task.id, 'confirm'),
          }, busyConfirm ? '创建中…' : '确认创建'),
          h('button', {
            key: 'discard',
            type: 'button',
            style: { ...s.btn, ...(busyDiscard ? s.btnDisabled : null) },
            disabled: busyDiscard,
            onClick: () => action?.run(task.id, 'cancel'),
          }, busyDiscard ? '丢弃中…' : '丢弃'),
        ]) : null,
      ])
    }

    function TaskDetail({ task, action, onBack, openSession }) {
      const meta = metaOf(task)
      const allowed = Array.isArray(task.availableActions) ? new Set(task.availableActions) : null
      const canConfirm = allowed ? allowed.has('confirm') : task.status === 'proposed'
      const canCancel = task.state !== 'stopping' && (allowed
        ? allowed.has('cancel')
        : (task.status === 'pending' || task.status === 'running' || task.status === 'failed'))
      const canRetry = allowed ? allowed.has('retry') : (task.status === 'failed' || task.status === 'cancelled')
      const dispatchLabel = dispatchLabelOf(task)
      const deliveryLabel = deliveryLabelOf(task)
      const busyCancel = action.busy === `${task.id}:cancel`
      const busyRetry = action.busy === `${task.id}:retry`
      const usage = task.usage
      const usageText = usage && usage.events > 0
        ? `合计 ${formatTokens(usage.totalTokens)}（输入 ${formatTokens(usage.inputTokens)} / 输出 ${formatTokens(usage.outputTokens)} / 缓存 ${formatTokens(usage.cacheReadTokens)}，${usage.events} 条）`
        : '暂无数据'
      const verificationLabels = { passed: '已通过', failed: '未通过', partial: '部分验证', unverified: '未验证' }
      const [memoryNotice, setMemoryNotice] = React.useState(null)
      const [memoryBusy, setMemoryBusy] = React.useState(false)
      const rememberRoutineSuccess = async () => {
        setMemoryBusy(true); setMemoryNotice(null)
        try {
          const response = await fetch('/api/wechat-tasks/memory', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'remember_routine_success', taskId: task.id }),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || body.ok !== true) throw new Error(body.error || `HTTP ${response.status}`)
          setMemoryNotice(`已记住 #${body.id}：以后 ${body.scope.replace(/^project:/, '')} 的例行成功只归档，不推送微信。`)
        } catch (e) {
          setMemoryNotice(`保存失败：${String((e && e.message) || e)}`)
        } finally {
          setMemoryBusy(false)
        }
      }

      return h('div', { style: s.detail }, [
        h('div', { key: 'head', style: s.dHead }, [
          h('span', { key: 'dot', style: { ...s.dot, background: meta.dot } }),
          h('span', { key: 'id', style: s.id }, task.id),
          h('span', { key: 'chip', style: s.chip }, meta.label),
        ]),
        h('div', { key: 'title', style: s.dTitle }, task.title),
        task.state === 'waiting-approval'
          ? h('div', { key: 'wait', style: s.hint },
            task.pendingApprovalCode
              ? `工人卡在审批：请到微信回复「批准 ${task.id} ${task.pendingApprovalCode}」或「拒绝 ${task.id} ${task.pendingApprovalCode}」（审批码一次性有效）。`
              : '工人卡在审批：请到微信回复批准或拒绝；超时按拒绝处理。')
          : null,

        task.body ? h('div', { key: 'body', style: s.section }, [
          h('div', { key: 'l', style: s.sectionLabel }, '任务要求'),
          h('div', { key: 'v', style: s.bodyText }, task.body),
        ]) : null,

        h('div', { key: 'kv', style: s.section }, [
          h('div', { key: 'l', style: s.sectionLabel }, '执行信息'),
          h('div', { key: 'grid', style: s.kv }, [
            h('span', { key: 'k1', style: s.k }, '执行者'),
            h('span', { key: 'v1', style: s.v }, task.workerId ? `${task.workerId}（第 ${task.attempts} 次）` : '未认领'),

            h('span', { key: 'k2', style: s.k }, '创建'),
            h('span', { key: 'v2', style: s.v }, timeOf(task.createdAt)),

            task.sourceChannel ? h('span', { key: 'ksrc', style: s.k }, '来源') : null,
            task.sourceChannel ? h('span', { key: 'vsrc', style: s.v }, channelLabelOf(task.sourceChannel)) : null,

            h('span', { key: 'k3', style: s.k }, '更新'),
            h('span', { key: 'v3', style: s.v }, timeOf(task.updatedAt)),

            task.sessionId ? h('span', { key: 'k4', style: s.k }, '会话') : null,
            task.sessionId ? h('span', { key: 'v4', style: s.v }, task.sessionId) : null,

            task.resultSummary ? h('span', { key: 'k5', style: s.k }, '结果') : null,
            task.resultSummary ? h('span', { key: 'v5', style: s.v }, task.resultSummary) : null,

            task.error ? h('span', { key: 'k6', style: s.k }, '错误') : null,
            task.error ? h('span', { key: 'v6', style: s.v }, task.error) : null,

            h('span', { key: 'k7', style: s.k }, '派发'),
            h('span', { key: 'v7', style: s.v }, dispatchLabel ?? '—'),

            h('span', { key: 'k8', style: s.k }, '通知'),
            h('span', { key: 'v8', style: s.v }, deliveryLabel ?? '—'),

            task.notificationDecision ? h('span', { key: 'kn', style: s.k }, '通知原因') : null,
            task.notificationDecision ? h('span', { key: 'vn', style: s.v },
              `${task.notificationDecision.baselineLevel && task.notificationDecision.baselineLevel !== task.notificationDecision.level
                ? `${task.notificationDecision.baselineLevel} → ${task.notificationDecision.level}`
                : task.notificationDecision.level}：${task.notificationDecision.reason ?? ''}`) : null,

            task.model ? h('span', { key: 'km', style: s.k }, '模型') : null,
            task.model ? h('span', { key: 'vm', style: s.v },
              `${task.model.provider}/${task.model.model}${task.model.reasoningEffort ? ` · ${task.model.reasoningEffort}` : ''}`
              + `（${task.model.source === 'default' ? '配置兜底' : task.model.source.replace('rule:', '规则 ')} 自动）`) : null,

            task.completedAt ? h('span', { key: 'k9', style: s.k }, '完成') : null,
            task.completedAt ? h('span', { key: 'v9', style: s.v }, timeOf(task.completedAt)) : null,

            task.durationMs !== null && task.durationMs !== undefined ? h('span', { key: 'k10', style: s.k }, '耗时') : null,
            task.durationMs !== null && task.durationMs !== undefined ? h('span', { key: 'v10', style: s.v }, formatDuration(task.durationMs)) : null,

            h('span', { key: 'k11', style: s.k }, 'Token'),
            h('span', { key: 'v11', style: s.v }, usageText),

            task.pendingInputCount > 0 ? h('span', { key: 'k12', style: s.k }, '待确认输入') : null,
            task.pendingInputCount > 0 ? h('span', { key: 'v12', style: s.v }, `${task.pendingInputCount} 条（task_get 查看）`) : null,
          ].filter(Boolean)),
        ]),

        task.verification ? h('div', { key: 'verification', style: s.section }, [
          h('div', { key: 'l', style: s.sectionLabel }, '交付与验证'),
          h('div', { key: 'status', style: { fontWeight: 600, marginBottom: '4px' } },
            `验证结果：${verificationLabels[task.verification.status] ?? task.verification.status}`),
          task.verification.summary ? h('div', { key: 'summary', style: { ...s.bodyText, whiteSpace: 'pre-wrap' } }, task.verification.summary) : null,
          ...(task.verification.checks || []).map((check, index) => h('div', {
            key: `check-${index}`, style: { fontSize: '12px', marginTop: '4px', color: 'var(--dsw-alias-label-secondary, #5c6576)' },
          }, `${check.status === 'passed' ? '✓' : check.status === 'failed' ? '✗' : '•'} ${check.name}`
            + `${check.command ? ` — ${check.command}` : ''}`
            + `${check.exitCode !== null && check.exitCode !== undefined ? `（exit ${check.exitCode}）` : ''}`
            + `${check.passed !== null && check.passed !== undefined ? ` 通过 ${check.passed}` : ''}`
            + `${check.failed ? ` 失败 ${check.failed}` : ''}${check.skipped ? ` 跳过 ${check.skipped}` : ''}`)),
          task.verification.baselineFailure ? h('div', { key: 'basefail', style: { ...s.hint, marginTop: '6px' } },
            `修复前基线：${task.verification.baselineFailure}`) : null,
          task.verification.uncovered && task.verification.uncovered.length > 0 ? h('div', { key: 'uncovered', style: { ...s.hint, marginTop: '4px' } },
            `未覆盖：${task.verification.uncovered.join('；')}`) : null,
          task.verification.headSha ? h('div', { key: 'sha', style: { ...s.hint, fontSize: '11px', marginTop: '4px' } },
            `基线 ${String(task.verification.baseSha ?? '—').slice(0, 8)} → 候选 ${String(task.verification.headSha).slice(0, 8)}${task.verification.branchRef ? ` · ${task.verification.branchRef}` : ''}`) : null,
        ]) : null,

        task.sessionId
          ? h('div', { key: 'hint', style: s.hint }, '任务在独立会话里执行，点下面按钮看它的执行过程或直接介入。')
          : null,
        memoryNotice ? h('div', { key: 'memory-notice', style: s.hint }, memoryNotice) : null,

        h('div', { key: 'actions', style: s.actions }, [
          canConfirm ? h('button', {
            key: 'confirm',
            type: 'button',
            style: { ...s.btn, ...s.btnPrimary, ...(action.busy === `${task.id}:confirm` ? s.btnDisabled : null) },
            disabled: action.busy === `${task.id}:confirm`,
            onClick: () => action.run(task.id, 'confirm', onBack),
          }, action.busy === `${task.id}:confirm` ? '创建中…' : '确认创建') : null,
          task.sessionId && openSession && task.status !== 'proposed'
            ? h('button', {
              key: 'session',
              type: 'button',
              style: { ...s.btn, ...s.btnPrimary },
              onClick: () => openSession(task.sessionId),
            }, '打开工人会话')
            : null,
          canRetry ? h('button', {
            key: 'retry',
            type: 'button',
            style: { ...s.btn, ...(busyRetry ? s.btnDisabled : null) },
            disabled: busyRetry,
            onClick: () => action.run(task.id, 'retry'),
          }, busyRetry ? '提交中…' : '重试') : null,
          canCancel ? h('button', {
            key: 'cancel',
            type: 'button',
            style: { ...s.btn, ...(busyCancel ? s.btnDisabled : null) },
            disabled: busyCancel,
            onClick: () => action.run(task.id, 'cancel', onBack),
          }, task.status === 'proposed' ? '丢弃' : (busyCancel ? '取消中…' : '取消任务')) : null,
          task.status === 'done' && task.projectScope ? h('button', {
            key: 'remember-routine', type: 'button',
            style: { ...s.btn, ...(memoryBusy ? s.btnDisabled : null) },
            disabled: memoryBusy,
            title: '写入这个项目的已确认记忆：以后例行成功只归档，不推送微信',
            onClick: () => { void rememberRoutineSuccess() },
          }, memoryBusy ? '记住中…' : '以后这个项目例行成功只归档') : null,
          h('button', {
            key: 'copy',
            type: 'button',
            style: s.btn,
            onClick: () => {
              const text = `${task.id} [${task.status}] ${task.title}\n${task.body ?? ''}`
              if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(() => {})
            },
          }, '复制详情'),
        ]),
      ])
    }

    const policyInputStyle = {
      padding: '6px 8px', border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))',
      borderRadius: '7px', fontSize: '12px', background: 'var(--dsw-alias-bg-layer-2, transparent)',
      color: 'var(--dsw-alias-label-primary, inherit)', boxSizing: 'border-box', minWidth: 0, width: '100%',
    }
    const TASK_KIND_OPTIONS = [
      { value: 'code', label: '写代码' }, { value: 'test', label: '测试' },
      { value: 'research', label: '调研' }, { value: 'writing', label: '写作' },
      { value: 'ops', label: '运维' }, { value: 'general', label: '通用' },
    ]
    const PRIORITY_LEVEL_OPTIONS = [
      { value: '', label: '不限' },
      { value: '0', label: '普通（0 及以上）' },
      { value: '5', label: '较高（5 及以上）' },
      { value: '8', label: '高（8 及以上）' },
      { value: '10', label: '最高（10 及以上）' },
    ]

    function modelChoiceKey(provider, model) { return `${provider || ''}|${model || ''}` }
    function parseModelChoice(value) {
      const at = String(value).indexOf('|')
      if (at < 0) return { provider: '', model: '' }
      return { provider: String(value).slice(0, at), model: String(value).slice(at + 1) }
    }

    function ModelPolicyPanel({ onBack }) {
      const [loading, setLoading] = React.useState(true)
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [models, setModels] = React.useState([])
      const [dshDefault, setDshDefault] = React.useState(null)
      const [rules, setRules] = React.useState([])

      const loadPolicy = React.useCallback(async () => {
        setError(null)
        try {
          const response = await fetch('/api/wechat-tasks/model-policy', { cache: 'no-store' })
          const data = await response.json()
          if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
          setModels(Array.isArray(data.models) ? data.models : [])
          setDshDefault(data.dshDefault ?? null)
          const policy = data.policy || {}
          setRules((policy.rules || []).map((rule) => ({
            kind: Array.isArray(rule.when?.kind) ? rule.when.kind.join(', ') : (rule.when?.kind ?? ''),
            minPriority: rule.when?.minPriority ?? '',
            provider: rule.provider ?? '', model: rule.model ?? '', reasoningEffort: rule.reasoningEffort ?? '',
          })))
          setLoading(false)
        } catch (e) {
          setError(String((e && e.message) || e))
          setLoading(false)
        }
      }, [])

      React.useEffect(() => { void loadPolicy() }, [loadPolicy])

      const modelOptions = React.useMemo(() => {
        const seen = new Set()
        const list = []
        for (const entry of models) {
          const provider = entry.provider || '', model = entry.id || ''
          if (!provider || !model) continue
          const key = modelChoiceKey(provider, model)
          if (seen.has(key)) continue
          seen.add(key)
          const name = entry.name && entry.name !== model ? `${entry.name} (${model})` : model
          list.push(h('option', { key, value: key }, `${entry.providerName || provider} / ${name}`))
        }
        const extras = rules.map((r) => ({ provider: r.provider, model: r.model }))
        for (const extra of extras) {
          const key = modelChoiceKey(extra.provider, extra.model)
          if (!extra.provider || !extra.model || seen.has(key)) continue
          seen.add(key)
          list.push(h('option', { key, value: key }, `${extra.provider} / ${extra.model}（当前配置）`))
        }
        return list
      }, [models, rules])

      const modelSelect = (value, onChange, key) => h('select', {
        key, value, style: policyInputStyle, 'aria-label': '选择 DSH 已配置的模型', onChange,
      }, [h('option', { key: '__empty', value: '' }, '请选择 DSH 已配置的模型'), ...modelOptions])

      const updateRule = (index, patch) => setRules((prev) => prev.map((rule, i) => i === index ? { ...rule, ...patch } : rule))
      const addRule = () => setRules((prev) => [...prev, { kind: '', minPriority: '', provider: '', model: '', reasoningEffort: '' }])
      const removeRule = (index) => setRules((prev) => prev.filter((_, i) => i !== index))

      const savePolicy = async () => {
        setError(null); setNotice(null); setSaving(true)
        try {
          const outRules = []
          for (let index = 0; index < rules.length; index += 1) {
            const rule = rules[index]
            const kinds = String(rule.kind || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)
            const when = {}
            if (kinds.length === 1) when.kind = kinds[0]
            else if (kinds.length > 1) when.kind = kinds
            if (rule.minPriority !== '' && rule.minPriority !== null && rule.minPriority !== undefined) when.minPriority = Number(rule.minPriority)
            if (Object.keys(when).length === 0) throw new Error(`规则 ${index + 1} 至少要填写 kind 或最低优先级`)
            if (when.minPriority !== undefined && !Number.isFinite(when.minPriority)) throw new Error(`规则 ${index + 1} 的最低优先级必须是数字`)
            if (!rule.provider || !rule.model) throw new Error(`规则 ${index + 1} 请选择模型`)
            outRules.push({ when, provider: rule.provider, model: rule.model, ...(rule.reasoningEffort ? { reasoningEffort: rule.reasoningEffort.trim() } : {}) })
          }
          const modelPolicy = outRules.length ? { rules: outRules } : null
          const response = await fetch('/api/wechat-tasks/model-policy', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelPolicy }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok || data.ok !== true) throw new Error(data.error || `HTTP ${response.status}`)
          setNotice('已保存。配置重载后新任务按新策略选择模型；已有任务保持不变。')
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setSaving(false)
        }
      }

      const clearPolicy = () => {
        setRules([])
        setNotice('已清空编辑内容；点击「保存策略」才会生效。')
      }

      const kindValuesOf = (rule) => Array.from(new Set(String(rule.kind || '').split(',')
        .map((item) => item.trim().toLowerCase()).filter(Boolean)))
      const toggleKind = (index, value) => setRules((prev) => prev.map((rule, i) => {
        if (i !== index) return rule
        const set = new Set(kindValuesOf(rule))
        if (set.has(value)) set.delete(value)
        else set.add(value)
        return { ...rule, kind: [...set].join(', ') }
      }))
      const kindPicker = (index, rule) => {
        const selected = kindValuesOf(rule)
        const extras = selected.filter((value) => !TASK_KIND_OPTIONS.some((option) => option.value === value))
        const options = [...TASK_KIND_OPTIONS, ...extras.map((value) => ({ value, label: `自定义：${value}` }))]
        return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } }, options.map((option) => {
          const checked = selected.includes(option.value)
          return h('label', {
            key: option.value, title: `kind: ${option.value}`,
            style: {
              display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer',
              border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', borderRadius: '999px',
              padding: '3px 8px', fontSize: '12px',
              background: checked ? 'var(--dsw-alias-state-business-bg, #edf2ff)' : 'transparent',
              color: checked ? 'var(--dsw-alias-state-business-primary, #3568e8)' : 'inherit',
            },
          }, [
            h('input', { key: 'cb', type: 'checkbox', checked, onChange: () => toggleKind(index, option.value), style: { margin: 0 } }),
            h('span', { key: 'label' }, option.label),
          ])
        }))
      }
      const priorityOptionsFor = (value) => {
        const text = value === null || value === undefined ? '' : String(value)
        if (PRIORITY_LEVEL_OPTIONS.some((option) => option.value === text)) return PRIORITY_LEVEL_OPTIONS
        return [...PRIORITY_LEVEL_OPTIONS, { value: text, label: `自定义（${text}）` }]
      }

      const topButton = { ...s.btn, padding: '4px 9px', fontSize: '12px' }
      const fieldHelpStyle = { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #81858c)', lineHeight: 1.4 }
      const field = (label, control, help) => h('div', { key: label, style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } }, [
        h('div', { style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #5c6576)' } }, label),
        control,
        help ? h('div', { style: fieldHelpStyle }, help) : null,
      ])
      const defaultLabel = dshDefault
        ? `${dshDefault.provider} / ${dshDefault.model}${dshDefault.reasoningEffort ? ` · ${dshDefault.reasoningEffort}` : ''}`
        : 'DSH 当前默认模型'
      return h('div', { style: s.page }, [
        h('div', { key: 'head', style: s.head }, [
          h('div', { key: 'row', style: { ...s.headRow, alignItems: 'center' } }, [
            h('button', { key: 'back', type: 'button', style: s.back, onClick: onBack }, '← 返回任务台'),
            h('span', { key: 'spacer', style: s.spacer }),
            h('button', { key: 'clear', type: 'button', style: topButton, disabled: saving, onClick: clearPolicy }, '清空全部规则'),
          ]),
          h('h2', { key: 'title', style: s.title }, '模型策略'),
          h('div', { key: 'hint', style: s.hint }, '默认用 DSH 的默认模型；只有任务命中下面某条规则时，才自动换用这条规则选择的模型。'),
        ]),
        notice ? h('div', { key: 'notice', style: s.notice }, notice) : null,
        error ? h('div', { key: 'error', style: s.notice }, `保存失败：${error}`) : null,
        loading
          ? h('div', { key: 'loading', style: s.empty }, '读取模型配置中…')
          : h('div', { key: 'body', style: s.body }, [
            h('div', {
              key: 'default-card',
              style: { border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', borderRadius: '10px', padding: '12px', marginTop: '14px', background: 'var(--dsw-alias-bg-layer-2, transparent)' },
            }, [
              h('div', { key: 'l', style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #5c6576)' } }, '当前 DSH 默认模型'),
              h('div', { key: 'v', style: { marginTop: '4px', fontWeight: 600, overflowWrap: 'anywhere' } }, defaultLabel),
              h('div', { key: 'h', style: { ...fieldHelpStyle, marginTop: '4px' } }, '没有规则、规则没命中，或任务分类不清楚时，都用这个模型。要修改默认模型请到 DSH 设置。'),
            ]),
            h('div', { key: 'rules-head', style: { ...s.sectionLabel, paddingTop: '18px' } }, '自动切换规则'),
            h('div', { key: 'rules-desc', style: { ...fieldHelpStyle, marginBottom: '8px' } }, '规则从上到下匹配，命中第一条后停止。可以只按任务分类，也可以再加最低优先级。'),
            rules.length === 0 ? h('div', {
              key: 'no-rules',
              style: { border: '1px dashed var(--dsw-alias-border-l2, rgba(0,0,0,.18))', borderRadius: '10px', padding: '18px', textAlign: 'center', marginBottom: '10px', color: 'var(--dsw-alias-label-secondary, #5c6576)' },
            }, [
              h('div', { key: 'a', style: { fontWeight: 600 } }, '还没有自动规则'),
              h('div', { key: 'b', style: fieldHelpStyle }, '新任务现在都会使用上面的 DSH 默认模型。'),
            ]) : null,
            ...rules.map((rule, index) => h('div', {
              key: `rule-${index}`, style: { border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', borderRadius: '10px', padding: '12px', marginBottom: '10px' },
            }, [
              h('div', { key: 'n', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' } }, [
                h('span', { key: 'label', style: { fontWeight: 600 } }, `规则 ${index + 1}`),
                h('button', { key: 'del', type: 'button', style: { ...s.btn, padding: '3px 8px', fontSize: '12px' }, onClick: () => removeRule(index) }, '删除这条规则'),
              ]),
              h('div', { key: 'fields', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '12px' } }, [
                field('任务分类（可多选）', kindPicker(index, rule), '不选表示不限分类；可同时勾选多个中文分类（对应 code / test / research 等）。'),
                field('最低优先级（可选）', h('select', {
                  value: String(rule.minPriority ?? ''), 'aria-label': `规则 ${index + 1} 最低优先级`, style: policyInputStyle,
                  onChange: (event) => updateRule(index, { minPriority: event.target.value }),
                }, priorityOptionsFor(rule.minPriority).map((option) => h('option', { key: option.value, value: option.value }, option.label))),
                '只匹配优先级不低于该级别的任务；选「不限」表示所有级别都匹配。'),
                field('命中后使用的模型', modelSelect(
                  modelChoiceKey(rule.provider, rule.model),
                  (event) => updateRule(index, parseModelChoice(event.target.value)), 'model',
                ), '下拉选项来自 DSH 已配置的模型'),
                field('思考强度（可选）', h('input', {
                  value: rule.reasoningEffort, placeholder: '例如 high；留空用模型默认',
                  'aria-label': `规则 ${index + 1} 思考强度`, style: policyInputStyle,
                  onChange: (event) => updateRule(index, { reasoningEffort: event.target.value }),
                }), '填写 DSH 支持的 reasoning effort 值'),
              ]),
            ])),
            h('button', { key: 'add', type: 'button', style: { ...s.btn, width: '100%', marginBottom: '12px' }, onClick: addRule }, '＋ 添加自动规则'),
            h('div', { key: 'actions', style: { ...s.actions, paddingLeft: 0, paddingRight: 0 } }, [
              h('button', { key: 'save', type: 'button', style: { ...s.btn, ...s.btnPrimary, ...(saving ? s.btnDisabled : null) }, disabled: saving, onClick: () => { void savePolicy() } }, saving ? '保存中…' : '保存策略'),
              h('button', { key: 'reload', type: 'button', style: s.btn, onClick: () => void loadPolicy() }, '放弃修改，重新读取'),
            ]),
            models.length === 0 ? h('div', { key: 'no-models', style: s.hint }, '没读到 DSH 的模型列表。请确认 DSH 已配置模型提供商（provider），然后再打开这个页面。') : null,
            h('datalist', { key: 'kind-options', id: 'devfish-task-kinds' }, ['code', 'test', 'research', 'writing', 'ops', 'general']
              .map((kind) => h('option', { key: kind, value: kind }))),
          ]),
      ])
    }

    function MemoryPanel({ onBack }) {
      const fieldHelpStyle = { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #81858c)', lineHeight: 1.4 }
      const views = [
        { key: 'active', label: '已生效' }, { key: 'reference', label: '仅供参考' },
        { key: 'pending', label: '待确认' }, { key: 'revoked', label: '已撤销' },
      ]
      const [view, setView] = React.useState('active')
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [data, setData] = React.useState({ memories: [], candidates: [], counts: null })
      const [attention, setAttention] = React.useState({ active: [], stats: null })

      const loadMemory = React.useCallback(async (nextView) => {
        setLoading(true); setError(null)
        try {
          const response = await fetch(`/api/wechat-tasks/memory?view=${nextView}`, { cache: 'no-store' })
          const body = await response.json()
          if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
          setData({ memories: body.memories ?? [], candidates: body.candidates ?? [], counts: body.counts ?? null })
          try {
            const attentionResponse = await fetch('/api/wechat-tasks/attention', { cache: 'no-store' })
            if (attentionResponse.ok) setAttention(await attentionResponse.json())
          } catch { /* 专注模式读不到不阻止记忆页 */ }
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setLoading(false)
        }
      }, [])
      React.useEffect(() => { void loadMemory(view) }, [view, loadMemory])

      const revoke = async (id) => {
        setNotice(null); setError(null)
        try {
          const response = await fetch('/api/wechat-tasks/memory', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'revoke', id }),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || body.ok !== true) throw new Error(body.error || `HTTP ${response.status}`)
          setNotice(`已撤销记忆 #${id}。后续通知按默认策略；已归档的历史不会补发。`)
          await loadMemory(view)
        } catch (e) {
          setError(String((e && e.message) || e))
        }
      }

      const changeFocus = async (payload, successText) => {
        setNotice(null); setError(null)
        try {
          const response = await fetch('/api/wechat-tasks/attention', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || body.ok !== true) throw new Error(body.error || `HTTP ${response.status}`)
          setNotice(successText)
          await loadMemory(view)
        } catch (e) {
          setError(String((e && e.message) || e))
        }
      }

      const counts = data.counts || {}
      return h('div', { style: s.page }, [
        h('div', { key: 'head', style: s.head }, [
          h('div', { key: 'row', style: { ...s.headRow, alignItems: 'center' } }, [
            h('button', { key: 'back', type: 'button', style: s.back, onClick: onBack }, '← 返回任务台'),
          ]),
          h('h2', { key: 'title', style: s.title }, '记忆与注意力'),
          h('div', { key: 'hint', style: s.hint }, '记忆只影响通知方式，不会改变任务结果或授权。已生效的规则才会改变通知；仅供参考的推断不会生效。'),
        ]),
        notice ? h('div', { key: 'notice', style: s.notice }, notice) : null,
        error ? h('div', { key: 'error', style: s.notice }, `操作失败：${error}`) : null,
        h('div', {
          key: 'focus', style: { margin: '0 16px 12px', padding: '10px 12px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))' },
        }, [
          h('div', { key: 'l', style: { fontWeight: 600, fontSize: '12px' } }, '临时专注模式'),
          h('div', { key: 'h', style: { ...fieldHelpStyle, marginTop: '4px' } },
            '专注期间，普通摘要只归档，不推送微信；紧急/需要你决定/你正在等待的结果仍会通知。结束后自动恢复。'),
          h('div', { key: 'a', style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px', alignItems: 'center' } }, [
            attention.active.length > 0
              ? h('span', { key: 'on', style: { ...s.chip, background: 'var(--dsw-alias-state-warn-bg, #fff5df)' } },
                `专注中：${attention.active.map((item) => item.scope).join('、')}`)
              : h('span', { key: 'off', style: s.chip }, '当前未开启'),
            h('button', {
              key: 'focus60', type: 'button', style: { ...s.btn, padding: '4px 9px', fontSize: '12px' },
              onClick: () => { void changeFocus({ action: 'focus', minutes: 60, scope: 'global', reason: '任务台手动开启' }, '已开启 1 小时临时专注模式。') },
            }, '专注 1 小时'),
            ...attention.active.map((item) => h('button', {
              key: `end-${item.id}`, type: 'button', style: { ...s.btn, padding: '4px 9px', fontSize: '12px' },
              onClick: () => { void changeFocus({ action: 'clear', id: item.id }, '已结束专注模式。') },
            }, `结束 ${item.scope}`)),
            attention.stats ? h('span', { key: 'stats', style: { ...fieldHelpStyle, marginLeft: 'auto' } },
              `最近决策 ${attention.stats.decisions} 条，已自动降档 ${attention.stats.downgraded} 条`) : null,
          ]),
        ]),
        h('div', { key: 'views', style: { display: 'flex', gap: '6px', flexWrap: 'wrap', padding: '0 16px 10px' } },
          views.map((item) => h('button', {
            key: item.key, type: 'button',
            style: {
              ...s.btn, padding: '5px 9px', fontSize: '12px',
              ...(view === item.key ? { ...s.btnPrimary } : null),
            },
            onClick: () => setView(item.key),
          }, `${item.label}${counts[item.key] !== undefined ? ` ${counts[item.key]}` : ''}`))),
        loading
          ? h('div', { key: 'loading', style: s.empty }, '读取记忆中…')
          : view === 'pending'
            ? h('div', { key: 'pending', style: s.body }, data.candidates.length === 0
              ? h('div', { style: s.empty }, '没有待确认的记忆候选。')
              : data.candidates.map((candidate) => h('div', {
                key: `candidate-${candidate.id}`,
                style: { border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', borderRadius: '10px', padding: '10px', marginBottom: '8px' },
              }, [
                h('div', { key: 'meta', style: { display: 'flex', gap: '6px', alignItems: 'center' } }, [
                  h('span', { key: 'id', style: s.id }, `候选 #${candidate.id}`),
                  h('span', { key: 'time', style: s.time }, timeOf(candidate.at)),
                ]),
                h('div', { key: 'text', style: { marginTop: '5px' } }, candidate.text),
                h('div', { key: 'hint', style: { ...fieldHelpStyle, marginTop: '5px' } }, '只是候选，尚未生效。由夜间记忆整理决定是否记成偏好。'),
              ])))
            : h('div', { key: 'memories', style: s.body }, data.memories.length === 0
              ? h('div', { style: s.empty }, view === 'active' ? '还没有已生效的记忆。' : '这个分类下没有内容。')
              : data.memories.map((row) => h('div', {
                key: `memory-${row.id}`,
                style: { border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', borderRadius: '10px', padding: '10px', marginBottom: '8px' },
              }, [
                h('div', { key: 'meta', style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } }, [
                  h('span', { key: 'id', style: s.id }, `#${row.id}`),
                  h('span', { key: 'scope', style: s.chip }, row.scope),
                  h('span', { key: 'type', style: s.chip },
                    view === 'revoked' ? (row.status === 'superseded' ? '已被新说法替代' : '已撤销')
                      : row.confidence === 'habit' ? '稳定习惯' : row.confidence === 'confirmed' ? '已确认' : '仅供参考'),
                ]),
                h('div', { key: 'content', style: { fontWeight: 600, marginTop: '6px' } }, row.content),
                h('div', { key: 'details', style: { ...fieldHelpStyle, marginTop: '5px' } },
                  `${row.type} · 证据 ${row.evidenceCount} 条 · 更新 ${timeOf(row.updatedAt)}`),
                row.evidence && row.evidence.length > 0 ? h('details', { key: 'why', style: { marginTop: '6px' } }, [
                  h('summary', { key: 'sum', style: { cursor: 'pointer', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5c6576)' } }, '为什么记得（查看证据）'),
                  ...row.evidence.slice(0, 3).map((evidence) => h('div', {
                    key: `ev-${evidence.id}`, style: { ...fieldHelpStyle, marginTop: '5px', paddingLeft: '8px', borderLeft: '2px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))' },
                  }, `「${evidence.quote || '（无原话）'}」${evidence.source_type ? ` · ${evidence.source_type}` : ''}`)),
                ]) : null,
                view === 'active' ? h('div', { key: 'actions', style: { marginTop: '8px' } }, [
                  h('button', { key: 'revoke', type: 'button', style: { ...s.btn, padding: '4px 9px', fontSize: '12px' }, onClick: () => { void revoke(row.id) } }, '撤销这条记忆'),
                ]) : null,
              ]))),
      ])
    }

    function CommitmentsPanel({ onBack }) {
      const [loading, setLoading] = React.useState(true)
      const [data, setData] = React.useState({ commitments: [], counts: null })
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [title, setTitle] = React.useState('')
      const [dueAt, setDueAt] = React.useState('')
      const [detail, setDetail] = React.useState('')
      const stateLabel = {
        pending: '待回访', notifying: '提醒排队中', notified: '已提醒', fulfilled: '已完成回访',
        cancelled: '已取消', blocked: '发送受阻',
      }
      const load = React.useCallback(async () => {
        setLoading(true); setError(null)
        try {
          const response = await fetch('/api/wechat-tasks/commitments', { cache: 'no-store' })
          const body = await response.json()
          if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
          setData({ commitments: body.commitments ?? [], counts: body.counts ?? null })
        } catch (e) { setError(String((e && e.message) || e)) } finally { setLoading(false) }
      }, [])
      React.useEffect(() => { void load() }, [load])

      const act = async (payload, text) => {
        setNotice(null); setError(null)
        try {
          const response = await fetch('/api/wechat-tasks/commitments', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || body.ok !== true) throw new Error(body.error || `HTTP ${response.status}`)
          setNotice(text)
          await load()
        } catch (e) { setError(String((e && e.message) || e)) }
      }
      const create = () => {
        if (!title.trim()) return setError('请填写要回访的承诺')
        if (!dueAt) return setError('请选择回访时间')
        const due = new Date(dueAt)
        if (!Number.isFinite(due.getTime())) return setError('回访时间格式不对')
        void act({ action: 'create', title: title.trim(), dueAt: due.toISOString(), detail: detail.trim() || undefined }, '已登记承诺；到点会回访。')
          .then(() => { setTitle(''); setDueAt(''); setDetail('') })
      }

      return h('div', { style: s.page }, [
        h('div', { key: 'head', style: s.head }, [
          h('div', { key: 'row', style: { ...s.headRow, alignItems: 'center' } }, [
            h('button', { key: 'back', type: 'button', style: s.back, onClick: onBack }, '← 返回任务台'),
          ]),
          h('h2', { key: 'title', style: s.title }, '承诺回访'),
          h('div', { key: 'hint', style: s.hint }, '答应“明早九点告诉我”这类约定会记在这里。到点由插件主动回访；任务完成和按约回访分开结算，不会被“工作完成了”自动替代。'),
        ]),
        notice ? h('div', { key: 'notice', style: s.notice }, notice) : null,
        error ? h('div', { key: 'error', style: s.notice }, `操作失败：${error}`) : null,
        h('div', { key: 'create', style: { ...s.section, padding: '0 16px', marginTop: '12px' } }, [
          h('div', { key: 'l', style: s.sectionLabel }, '登记一个约定回访'),
          h('div', { key: 'row', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } }, [
            h('input', { key: 'title', value: title, placeholder: '要回访什么，例如：问一下修复结果', style: { ...policyInputStyle, flex: '1 1 220px' }, onChange: (event) => setTitle(event.target.value) }),
            h('input', { key: 'due', type: 'datetime-local', value: dueAt, style: { ...policyInputStyle, width: '190px' }, onChange: (event) => setDueAt(event.target.value) }),
            h('button', { key: 'add', type: 'button', style: { ...s.btn, ...s.btnPrimary }, onClick: create }, '登记承诺'),
          ]),
          h('input', { key: 'detail', value: detail, placeholder: '补充说明（可选）', style: { ...policyInputStyle, marginTop: '6px' }, onChange: (event) => setDetail(event.target.value) }),
        ]),
        loading ? h('div', { key: 'loading', style: s.empty }, '读取承诺中…')
          : h('div', { key: 'list', style: s.body }, data.commitments.length === 0
            ? h('div', { style: s.empty }, '还没有约定回访。')
            : data.commitments.map((item) => {
              const chipStyle = item.state === 'pending' ? s.chip : item.state === 'blocked' ? { ...s.chip, color: 'var(--dsw-alias-state-error-primary, #ec1313)' } : s.chip
              return h('div', { key: `commitment-${item.id}`, style: { border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', borderRadius: '10px', padding: '10px', marginBottom: '8px' } }, [
                h('div', { key: 'meta', style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } }, [
                  h('span', { key: 'id', style: s.id }, `#${item.id}`),
                  h('span', { key: 'state', style: chipStyle }, stateLabel[item.state] ?? item.state),
                  item.taskId ? h('span', { key: 'task', style: s.chip }, `任务 ${item.taskId}`) : null,
                ]),
                h('div', { key: 'title', style: { fontWeight: 600, marginTop: '5px' } }, item.title),
                item.detail ? h('div', { key: 'detail', style: { ...s.hint, marginTop: '4px' } }, item.detail) : null,
                h('div', { key: 'due', style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5c6576)', marginTop: '4px' } },
                  `约定时间：${new Date(item.dueAt).toLocaleString('zh-CN', { hour12: false })}${item.notifiedAt ? ` · 已提醒 ${timeOf(item.notifiedAt)}` : ''}`),
                ['pending', 'notifying', 'notified'].includes(item.state) ? h('div', { key: 'actions', style: { display: 'flex', gap: '6px', marginTop: '8px', flexWrap: 'wrap' } }, [
                  h('button', { key: 'fulfill', type: 'button', style: { ...s.btn, padding: '4px 9px', fontSize: '12px' }, onClick: () => { void act({ id: item.id, action: 'fulfill' }, `承诺 #${item.id} 已标记完成回访。`) } }, '已完成回访'),
                  h('button', { key: 'hour', type: 'button', style: { ...s.btn, padding: '4px 9px', fontSize: '12px' }, onClick: () => { void act({ id: item.id, action: 'reschedule', dueAt: new Date(Date.now() + 3600_000).toISOString() }, `承诺 #${item.id} 已改到 1 小时后。`) } }, '改到 1 小时后'),
                  h('button', { key: 'cancel', type: 'button', style: { ...s.btn, padding: '4px 9px', fontSize: '12px' }, onClick: () => { void act({ id: item.id, action: 'cancel' }, `承诺 #${item.id} 已取消。`) } }, '取消'),
                ]) : null,
              ])
            })),
      ])
    }

    function TasksPanel({ openSession }) {
      const { tasks, counts, error, loading, refresh } = useTasks()
      const action = useAction(refresh)
      const [tab, setTab] = React.useState('all')
      const [selectedId, setSelectedId] = React.useState(null)
      const [query, setQuery] = React.useState('')
      const [showAllDone, setShowAllDone] = React.useState(false)
      const [showModelPolicy, setShowModelPolicy] = React.useState(false)
      const [showMemory, setShowMemory] = React.useState(false)
      const [showCommitments, setShowCommitments] = React.useState(false)

      const selected = selectedId ? tasks.find((t) => t.id === selectedId) ?? null : null

      if (showModelPolicy) {
        return h(ModelPolicyPanel, { key: 'model-policy', onBack: () => setShowModelPolicy(false) })
      }
      if (showMemory) {
        return h(MemoryPanel, { key: 'memory-panel', onBack: () => setShowMemory(false) })
      }
      if (showCommitments) {
        return h(CommitmentsPanel, { key: 'commitments-panel', onBack: () => setShowCommitments(false) })
      }

      if (selected) {
        return h('div', { style: s.page }, [
          h('div', { key: 'head', style: s.head }, [
            h('div', { key: 'row', style: s.headRow }, [
              h('button', { key: 'back', type: 'button', style: s.back, onClick: () => setSelectedId(null) }, '← 全部任务'),
            ]),
          ]),
          action.error ? h('div', { key: 'err', style: s.notice }, `操作失败：${action.error}`) : null,
          h(TaskDetail, {
            key: 'detail',
            task: selected,
            action,
            onBack: () => setSelectedId(null),
            openSession,
          }),
        ])
      }

      const total = tasks.length
      const keyword = query.trim().toLowerCase()
      // 每个 tab 只对应一个状态；「全部」显示所有。
      const matchesTab = (task, key) => key === 'all' || task.status === key
      const matchesQuery = (task) => !keyword
        || task.id.toLowerCase().includes(keyword) || task.title.toLowerCase().includes(keyword)
      const visible = tasks.filter((t) => matchesTab(t, tab) && matchesQuery(t))
      const grouped = STATUS_ORDER
        .map((status) => ({ status, items: visible.filter((t) => t.status === status) }))
        .filter((g) => g.items.length > 0)

      const tabCount = (key) => (key === 'all' ? total : (counts?.[key] ?? 0))
      const pendingApprovalCount = tasks.filter((task) => task.state === 'waiting-approval').length
      const pausedCount = tasks.filter((task) => task.state === 'paused').length

      return h('div', { style: s.page }, [
        h('div', { key: 'head', style: s.head }, [
          h('div', { key: 'row', style: s.headRow }, [
            h('h2', { key: 'title', style: s.title }, 'DevFish 任务台'),
            h('div', { key: 'header-actions', style: { display: 'flex', gap: '6px', alignItems: 'center' } }, [
              h('button', {
                key: 'commitments-button', type: 'button',
                style: { ...s.btn, padding: '4px 9px', fontSize: '12px' },
                onClick: () => setShowCommitments(true),
              }, '承诺回访'),
              h('button', {
                key: 'memory-button', type: 'button',
                style: { ...s.btn, padding: '4px 9px', fontSize: '12px' },
                onClick: () => setShowMemory(true),
              }, '记忆与注意力'),
              h('button', {
                key: 'model-policy', type: 'button',
                style: { ...s.btn, padding: '4px 9px', fontSize: '12px' },
                onClick: () => setShowModelPolicy(true),
              }, '模型策略'),
            ]),
          ]),
          h('div', {
            key: 'tabsRow',
            style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', width: '100%' },
          }, [
            h('div', { key: 'tabs', style: { ...s.tabs, alignSelf: 'center' } },
              TABS.filter((t) => (t.key !== 'cancelled' && t.key !== 'proposed')
                || (counts?.[t.key] ?? 0) > 0).map((t) => h(Tab, {
                key: t.key,
                tab: t,
                active: tab === t.key,
                count: tabCount(t.key),
                onClick: () => { setTab(t.key); setShowAllDone(false) },
              }))),
            h('input', {
              key: 'search', type: 'search', value: query,
              placeholder: '搜索任务号 / 标题', 'aria-label': '搜索任务号或标题',
              onChange: (event) => { setQuery(event.target.value); setShowAllDone(false) },
              style: {
                width: '220px', maxWidth: '100%', marginLeft: 'auto', boxSizing: 'border-box',
                alignSelf: 'center',
                border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))',
                borderRadius: '8px', padding: '6px 9px', fontSize: '12px',
                background: 'var(--dsw-alias-bg-layer-2, transparent)',
                color: 'var(--dsw-alias-label-primary, inherit)',
              },
            }),
          ]),
        ]),
        (pendingApprovalCount > 0 || pausedCount > 0) ? h('div', {
          key: 'alerts', style: { display: 'flex', gap: '8px', flexWrap: 'wrap', padding: '0 16px 8px' },
        }, [
          pendingApprovalCount > 0 ? h('button', {
            key: 'ap', type: 'button',
            style: { border: 'none', borderRadius: '8px', padding: '5px 9px', fontSize: '12px', cursor: 'pointer', background: 'var(--dsw-alias-state-warn-bg, #fff5df)', color: 'var(--dsw-alias-state-warn-primary, #a35c00)' },
            onClick: () => setTab('running'),
          }, `⚠ ${pendingApprovalCount} 个任务等审批 · 带审批码回复`) : null,
          pausedCount > 0 ? h('button', {
            key: 'pz', type: 'button',
            style: { border: 'none', borderRadius: '8px', padding: '5px 9px', fontSize: '12px', cursor: 'pointer', background: 'var(--dsw-alias-state-business-bg, #edf2ff)', color: 'var(--dsw-alias-state-business-primary, #3568e8)' },
            onClick: () => setTab('running'),
          }, `${pausedCount} 个任务已暂停 · 等待恢复`) : null,
        ].filter(Boolean)) : null,
        action.error ? h('div', { key: 'err', style: s.notice }, `操作失败：${action.error}`) : null,
        error ? h('div', { key: 'lerr', style: s.notice }, `读取失败：${error}`) : null,
        loading && total === 0
          ? h('div', { key: 'loading', style: s.empty }, '加载中…')
          : visible.length === 0
            ? h('div', { key: 'empty', style: s.empty }, total ? '这个分类下没有任务。' : '还没有任务。用 /task <描述> 建一个。')
            : h('div', { key: 'body', style: s.body }, grouped.map((group) => {
              const collapsed = group.status === 'done' && !showAllDone && group.items.length > 5
              const items = collapsed ? group.items.slice(0, 5) : group.items
              return h('div', { key: group.status, style: s.group }, [
                h('div', { key: 'gh', style: s.groupHead }, [
                  h('span', { key: 'd', style: { ...s.dotSmall, background: STATUS_META[group.status]?.dot ?? 'currentColor' } }),
                  STATUS_META[group.status]?.label ?? group.status,
                  h('span', { key: 'n' }, String(group.items.length)),
                ]),
                ...items.map((task) => h(TaskCard, {
                  key: task.id,
                  task,
                  action,
                  onOpen: (t) => setSelectedId(t.id),
                })),
                collapsed
                  ? h('button', {
                    key: 'more', type: 'button',
                    style: { ...s.btn, width: '100%', boxSizing: 'border-box', marginTop: '2px' },
                    onClick: () => setShowAllDone(true),
                  }, `展开更多已完成任务（另外 ${group.items.length - 5} 个）`)
                  : null,
                (group.status === 'done' && showAllDone && group.items.length > 5)
                  ? h('button', {
                    key: 'less', type: 'button',
                    style: { ...s.btn, width: '100%', boxSizing: 'border-box', marginTop: '2px' },
                    onClick: () => setShowAllDone(false),
                  }, '收起已完成任务')
                  : null,
              ])
            })),
      ])
    }

    function SidebarIcon({ size }) {
      return h('svg', {
        className: 'dim-sidebarIcon',
        'aria-hidden': true,
        focusable: false,
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }, [
        h('rect', { key: 'box', x: 2, y: 3.5, width: 12, height: 9, rx: 2 }),
        h('path', { key: 'line1', d: 'M5 6.8h4.2' }),
        h('path', { key: 'line2', d: 'M5 9.2h2.6' }),
        h('path', { key: 'check', d: 'M9.6 9.4l1.2 1.4 2.2-2.6' }),
      ])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.inject(['layout'], (pageCtx) => {
          let openSession = null
          pageCtx.inject(['uiWorkspace'], (wsCtx) => {
            openSession = (sessionId) => {
              try {
                wsCtx.uiWorkspace.openSession(sessionId)
              } catch (error) {
                // 会话可能已被清理，静默失败
              }
            }
          })

          pageCtx.slots.inject('main', () => {
            pageCtx.slots.register({
              name: 'main',
              key: PANEL_ID,
              inject: () => ({ openSession: (id) => openSession?.(id) }),
            }, TasksPanel)
            pageCtx.slots.inject('sidebar.panellist', () => pageCtx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 30,
              label: () => 'DevFish 任务台',
            }, SidebarIcon))
          })
        })
      },
    }
  },
})
