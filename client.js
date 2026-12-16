/**
 * dsh-session-keeper — 浏览器半侧。
 *
 * 在会话「…」菜单与右键菜单加入“删除对话…”，点击后先向宿主预演，
 * 再用原生风格的确认框列出要删除的内容；真正的删除由宿主完成。
 */
;(function () {
  const loader = window.__ModuleLoader__
  if (loader === undefined || loader === null || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-session-keeper',
    factory: (require) => {
      const React = require('react')
      const h = React.createElement

      const BASE = '/api/session-keeper'
      const OVERLAY_SLOT = 'shell.overlay'
      const OVERLAY_ID = 'session-keeper.confirm'
      const FOOTER_SLOT = 'sidebar.footer.action'
      const TRASH_OVERLAY_ID = 'session-keeper.trash'
      const SETTINGS_OVERLAY_ID = 'session-keeper.settings'
      const MENU_LABEL = '删除对话…'

      const C = {
        bg: 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #ffffff))',
        bg2: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))',
        border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.30))',
        text: 'var(--dsw-alias-label-primary, #1f1f1f)',
        sub: 'var(--dsw-alias-label-secondary, rgba(60,60,60,0.72))',
        danger: 'var(--dsw-alias-state-error-primary, #d93025)',
        accent: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      }

      /* ── 状态 ─────────────────────────────────────────────────────── */

      const listeners = new Set()
      let dialog = null

      function notify() {
        for (const listener of listeners) {
          try {
            listener()
          } catch {}
        }
      }

      function setDialog(next) {
        dialog = typeof next === 'function' ? next(dialog) : next
        notify()
      }

      function subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }

      function snapshot() {
        return dialog
      }

      /* ── 回收站状态 ───────────────────────────────────────────────── */

      const trashListeners = new Set()
      let trash = null

      function notifyTrash() {
        for (const listener of trashListeners) {
          try {
            listener()
          } catch {}
        }
      }

      function setTrash(next) {
        trash = typeof next === 'function' ? next(trash) : next
        notifyTrash()
      }

      function subscribeTrash(listener) {
        trashListeners.add(listener)
        return () => trashListeners.delete(listener)
      }

      function trashSnapshot() {
        return trash
      }

      const settingsListeners = new Set()
      let settingsState = null

      function notifySettings() {
        for (const listener of settingsListeners) {
          try {
            listener()
          } catch {}
        }
      }

      function setSettings(next) {
        settingsState = typeof next === 'function' ? next(settingsState) : next
        notifySettings()
      }

      function subscribeSettings(listener) {
        settingsListeners.add(listener)
        return () => settingsListeners.delete(listener)
      }

      function settingsSnapshot() {
        return settingsState
      }

      /* ── 宿主调用 ─────────────────────────────────────────────────── */

      async function callHost(method, path, body) {
        const options = { method, headers: { 'x-session-keeper': '1', 'content-type': 'application/json' } }
        if (body !== undefined) options.body = JSON.stringify(body)
        const response = await fetch(`${BASE}${path}`, options)
        let data = null
        try {
          data = await response.json()
        } catch {}
        if (data === null || typeof data !== 'object') {
          throw new Error(`宿主没有响应（HTTP ${response.status}）`)
        }
        if (data.ok !== true) throw new Error(data.error ?? `HTTP ${response.status}`)
        return data
      }

      /* ── 工具 ─────────────────────────────────────────────────────── */

      function formatBytes(bytes) {
        const value = Number(bytes) || 0
        if (value < 1024) return `${value} B`
        if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
        if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
        return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
      }

      const KIND_LABEL = { session: '会话记录', cache: '投影缓存', folder: '对话文件夹', attachment: '附件/截图' }

      async function beginDelete(sessionId, title) {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        setDialog({
          sessionId,
          title: typeof title === 'string' ? title : '',
          plan: null,
          busy: true,
          error: null,
          notice: null,
        })
        try {
          const result = await callHost('POST', '/preview', { sessionId })
          setDialog((current) =>
            current !== null && current.sessionId === sessionId
              ? { ...current, plan: result.plan, busy: false }
              : current,
          )
        } catch (error) {
          setDialog((current) =>
            current !== null && current.sessionId === sessionId
              ? { ...current, busy: false, error: String(error?.message ?? error) }
              : current,
          )
        }
      }

      async function confirmDelete(mode) {
        const current = dialog
        if (current === null || current.busy) return
        setDialog({ ...current, busy: true, error: null })
        try {
          const result = await callHost('POST', '/delete', { sessionId: current.sessionId, mode })
          setDialog({
            ...current,
            busy: false,
            plan: null,
            notice:
              result.deleted === true
                ? mode === 'permanent'
                  ? '已永久删除。'
                  : '已移到回收站，可在回收站恢复。'
                : '会话记录可能仍被占用，请重启 DSH 后确认。',
          })
          window.setTimeout(() => {
            if (dialog !== null && dialog.notice !== null) setDialog(null)
          }, 1800)
        } catch (error) {
          setDialog({ ...current, busy: false, error: String(error?.message ?? error) })
        }
      }

      /* ── 回收站操作 ───────────────────────────────────────────────── */

      async function loadTrash() {
        try {
          const data = await callHost('GET', '/trash')
          setTrash({ open: true, entries: data.entries ?? [], busy: false, error: null })
        } catch (error) {
          setTrash({ open: true, entries: [], busy: false, error: String(error?.message ?? error) })
        }
      }

      function openTrash() {
        setTrash({ open: true, entries: [], busy: true, error: null })
        void loadTrash()
      }

      function closeTrash() {
        setTrash(null)
      }

      async function trashAction(kind, entryId) {
        setTrash((current) => (current !== null ? { ...current, busy: true, error: null } : current))
        try {
          if (kind === 'restore') await callHost('POST', '/restore', { entryId })
          else if (kind === 'purge') await callHost('POST', '/purge', { entryId })
          else if (kind === 'empty') await callHost('POST', '/empty')
        } catch (error) {
          setTrash((current) =>
            current !== null ? { ...current, busy: false, error: String(error?.message ?? error) } : current,
          )
          return
        }
        await loadTrash()
      }

      /* ── 设置 ─────────────────────────────────────────────────────── */

      async function openSettings() {
        setSettings({ open: true, loading: true, values: null, workspaces: [], busy: false, error: null, notice: null })
        try {
          const [data, wsData] = await Promise.all([
            callHost('GET', '/settings'),
            callHost('GET', '/workspaces'),
          ])
          const values = data.settings ?? {}
          setSettings({
            open: true,
            loading: false,
            busy: false,
            error: null,
            notice: null,
            workspaces: wsData.workspaces ?? [],
            values: { ...values, maxBytesGB: ((Number(values.maxBytes) || 0) / 1024 ** 3).toFixed(2) },
          })
        } catch (error) {
          setSettings({
            open: true,
            loading: false,
            busy: false,
            error: String(error?.message ?? error),
            notice: null,
            workspaces: [],
            values: null,
          })
        }
      }

      async function saveSettings(values) {
        setSettings((current) => (current !== null ? { ...current, busy: true, error: null, notice: null } : current))
        try {
          const data = await callHost('POST', '/settings', {
            folderName: values.folderName,
            folderRoot: values.folderRoot,
            retentionDays: Number(values.retentionDays),
            maxBytes: Math.round((Number(values.maxBytesGB) || 0) * 1024 ** 3),
            dataRoot: values.dataRoot,
          })
          const next = data.settings ?? {}
          setSettings((current) =>
            current !== null
              ? {
                  ...current,
                  busy: false,
                  notice: '已保存',
                  values: { ...next, maxBytesGB: ((Number(next.maxBytes) || 0) / 1024 ** 3).toFixed(2) },
                }
              : current,
          )
        } catch (error) {
          setSettings((current) =>
            current !== null ? { ...current, busy: false, error: String(error?.message ?? error) } : current,
          )
        }
      }

      async function moveWorkspace(workspaceId, newPath) {
        setSettings((current) =>
          current !== null ? { ...current, busy: true, error: null, notice: null } : current,
        )
        try {
          const data = await callHost('POST', '/workspace-move', { workspaceId, newPath })
          const wsData = await callHost('GET', '/workspaces')
          setSettings((current) =>
            current !== null
              ? {
                  ...current,
                  busy: false,
                  notice: data.moved === true ? '工作区已移动到新路径。' : '路径没有变化。',
                  workspaces: wsData.workspaces ?? [],
                }
              : current,
          )
        } catch (error) {
          setSettings((current) =>
            current !== null ? { ...current, busy: false, error: String(error?.message ?? error) } : current,
          )
        }
      }

      /* ── 确认框 ───────────────────────────────────────────────────── */

      function Dialog() {
        const [state, setState] = React.useState(snapshot())

        React.useEffect(() => subscribe(() => setState(snapshot())), [])

        React.useEffect(() => {
          if (state === null) return undefined
          const onKey = (event) => {
            if (event.key === 'Escape' && state.busy !== true) setDialog(null)
          }
          window.addEventListener('keydown', onKey)
          return () => window.removeEventListener('keydown', onKey)
        }, [state])

        if (state === null) return null

        const plan = state.plan
        const overlay = {
          position: 'fixed',
          inset: 0,
          zIndex: 2147483000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgba(0,0,0,0.42)',
          padding: 18,
        }
        const card = {
          width: 'min(560px, 100%)',
          maxHeight: '86vh',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          background: C.bg,
          color: C.text,
          border: `1px solid ${C.border}`,
          borderRadius: 14,
          boxShadow: '0 24px 70px rgba(0,0,0,0.32)',
          padding: 0,
          fontSize: 13,
          lineHeight: '20px',
        }
        const body = {
          padding: '20px 20px 0 20px',
          overflow: 'auto',
          flex: '1 1 auto',
          minHeight: 0,
        }
        const footer = {
          padding: '12px 20px 20px',
          borderTop: `1px solid ${C.border}`,
          flex: '0 0 auto',
          background: C.bg,
        }
        const button = (kind) => ({
          appearance: 'none',
          border: `1px solid ${C.border}`,
          borderRadius: 9,
          padding: '7px 14px',
          fontSize: 13,
          cursor: state.busy === true ? 'default' : 'pointer',
          opacity: state.busy === true ? 0.6 : 1,
          background: kind === 'primary' ? C.accent : kind === 'danger' ? 'transparent' : 'transparent',
          color: kind === 'primary' ? '#fff' : kind === 'danger' ? C.danger : C.text,
          font: 'inherit',
        })

        return h(
          'div',
          {
            style: overlay,
            onMouseDown: (event) => {
              if (event.target === event.currentTarget && state.busy !== true) setDialog(null)
            },
          },
          h(
            'div',
            { style: card, role: 'dialog', 'aria-modal': 'true' },
            h(
              'div',
              { style: body },
            h('div', { style: { fontSize: 16, fontWeight: 650, marginBottom: 6 } }, '删除对话'),
            h(
              'div',
              { style: { color: C.sub, marginBottom: 14 } },
              state.title !== '' ? `“${state.title}”` : state.sessionId,
            ),

            state.error !== null
              ? h(
                  'div',
                  {
                    style: {
                      color: C.danger,
                      border: `1px solid ${C.border}`,
                      borderRadius: 10,
                      padding: '10px 12px',
                      marginBottom: 14,
                    },
                  },
                  state.error,
                )
              : null,

            state.notice !== null
              ? h('div', { style: { color: C.sub, marginBottom: 14 } }, state.notice)
              : null,

            state.busy === true && plan === null
              ? h('div', { style: { color: C.sub } }, '正在检查要删除的内容…')
              : null,

            plan !== null
              ? h(
                  'div',
                  null,
                  h('div', { style: { color: C.sub, marginBottom: 8 } }, '将删除以下内容：'),
                  h(
                    'div',
                    {
                      style: {
                        border: `1px solid ${C.border}`,
                        borderRadius: 10,
                        overflow: 'hidden',
                        marginBottom: 10,
                      },
                    },
                    plan.items.map((item, index) =>
                      h(
                        'div',
                        {
                          key: `${item.kind}-${index}`,
                          style: {
                            display: 'flex',
                            justifyContent: 'space-between',
                            gap: 12,
                            padding: '8px 12px',
                            background: index % 2 === 0 ? 'transparent' : C.bg2,
                          },
                        },
                        h(
                          'div',
                          { style: { minWidth: 0 } },
                          h('div', null, KIND_LABEL[item.kind] ?? item.kind),
                          h(
                            'div',
                            {
                              style: {
                                color: C.sub,
                                fontSize: 11,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                direction: 'rtl',
                                textAlign: 'left',
                              },
                            },
                            item.path,
                          ),
                        ),
                        h('div', { style: { color: C.sub, whiteSpace: 'nowrap' } }, formatBytes(item.bytes)),
                      ),
                    ),
                  ),
                  plan.attachmentUnknown === true
                    ? h(
                        'div',
                        { style: { color: C.danger, fontSize: 12, marginBottom: 10 } },
                        '无法确认附件是否被其他对话共用，本次不会删除附件。',
                      )
                    : null,
                  plan.attachmentSkipped > 0
                    ? h(
                        'div',
                        { style: { color: C.sub, fontSize: 12, marginBottom: 10 } },
                        `有 ${plan.attachmentSkipped} 个附件被其他对话共用，已保留。`,
                      )
                    : null,
                )
              : null,
            ),

            h(
              'div',
              { style: footer },
              plan !== null
                ? h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', marginBottom: 6 } },
                    h('span', { style: { color: C.sub } }, '合计'),
                    h('span', null, formatBytes(plan.totalBytes)),
                  )
                : null,
              plan !== null
                ? h(
                    'div',
                    { style: { color: C.sub, fontSize: 12, marginBottom: 12 } },
                    '回收站默认保留 30 天；到期或超过容量上限时自动清理。永久删除不可恢复。',
                  )
                : null,

            h(
              'div',
              { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 } },
              h(
                'button',
                { type: 'button', style: button('plain'), disabled: state.busy === true, onClick: () => setDialog(null) },
                '取消',
              ),
              plan !== null
                ? h(
                    'button',
                    {
                      type: 'button',
                      style: button('danger'),
                      disabled: state.busy === true,
                      onClick: () => void confirmDelete('permanent'),
                    },
                    '永久删除',
                  )
                : null,
              plan !== null
                ? h(
                    'button',
                    {
                      type: 'button',
                      style: button('primary'),
                      disabled: state.busy === true,
                      onClick: () => void confirmDelete('trash'),
                    },
                    '移到回收站',
                  )
                : null,
            ),
            ),
          ),
        )
      }

      /* ── 回收站组件 ───────────────────────────────────────────────── */

      function TrashButton(props) {
        const wide = !(props !== undefined && props !== null && props.wide === false)
        return h(
          'button',
          {
            type: 'button',
            title: '会话回收站',
            'aria-label': '会话回收站',
            onClick: (event) => {
              event.preventDefault()
              event.stopPropagation()
              openTrash()
            },
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              width: wide ? 'auto' : 28,
              height: 28,
              padding: wide ? '0 8px' : 0,
              border: 'none',
              borderRadius: 8,
              background: 'transparent',
              color: C.text,
              cursor: 'pointer',
              font: 'inherit',
              fontSize: 13,
            },
            onMouseEnter: (event) => {
              event.currentTarget.style.background = C.bg2
            },
            onMouseLeave: (event) => {
              event.currentTarget.style.background = 'transparent'
            },
          },
          h(
            'svg',
            { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
            h('path', {
              d: 'M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6',
              stroke: 'currentColor',
              strokeWidth: 1.8,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ),
          wide ? h('span', null, '回收站') : null,
        )
      }

      function SettingsButton(props) {
        const wide = !(props !== undefined && props !== null && props.wide === false)
        return h(
          'button',
          {
            type: 'button',
            title: '会话管家：工作区路径、保存路径、回收站设置',
            'aria-label': '会话管家',
            onClick: (event) => {
              event.preventDefault()
              event.stopPropagation()
              void openSettings()
            },
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              width: wide ? 'auto' : 28,
              height: 28,
              padding: wide ? '0 8px' : 0,
              border: 'none',
              borderRadius: 8,
              background: 'transparent',
              color: C.text,
              cursor: 'pointer',
              font: 'inherit',
              fontSize: 13,
            },
            onMouseEnter: (event) => {
              event.currentTarget.style.background = C.bg2
            },
            onMouseLeave: (event) => {
              event.currentTarget.style.background = 'transparent'
            },
          },
          h(
            'svg',
            { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
            h('path', {
              d: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M8 14v6',
              stroke: 'currentColor',
              strokeWidth: 1.8,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ),
          wide ? h('span', null, '会话管家') : null,
        )
      }

      function formatTime(ms) {
        if (typeof ms !== 'number' || ms <= 0) return '—'
        try {
          return new Date(ms).toLocaleString('zh-CN', { hour12: false })
        } catch {
          return String(ms)
        }
      }

      function TrashDialog() {
        const [state, setState] = React.useState(trashSnapshot())
        React.useEffect(() => subscribeTrash(() => setState(trashSnapshot())), [])
        React.useEffect(() => {
          if (state === null) return undefined
          const onKey = (event) => {
            if (event.key === 'Escape' && state.busy !== true) closeTrash()
          }
          window.addEventListener('keydown', onKey)
          return () => window.removeEventListener('keydown', onKey)
        }, [state])

        if (state === null) return null

        const overlay = {
          position: 'fixed',
          inset: 0,
          zIndex: 2147483000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgba(0,0,0,0.42)',
          padding: 18,
        }
        const card = {
          width: 'min(720px, 100%)',
          maxHeight: '86vh',
          overflow: 'auto',
          background: C.bg,
          color: C.text,
          border: `1px solid ${C.border}`,
          borderRadius: 14,
          boxShadow: '0 24px 70px rgba(0,0,0,0.32)',
          padding: 20,
          fontSize: 13,
          lineHeight: '20px',
        }
        const smallButton = (danger) => ({
          appearance: 'none',
          border: `1px solid ${C.border}`,
          borderRadius: 8,
          padding: '4px 10px',
          fontSize: 12,
          cursor: state.busy === true ? 'default' : 'pointer',
          background: 'transparent',
          color: danger ? C.danger : C.text,
          font: 'inherit',
        })

        return h(
          'div',
          {
            style: overlay,
            onMouseDown: (event) => {
              if (event.target === event.currentTarget && state.busy !== true) closeTrash()
            },
          },
          h(
            'div',
            { style: card, role: 'dialog', 'aria-modal': 'true' },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 } },
              h('div', { style: { fontSize: 16, fontWeight: 650 } }, '会话回收站'),
              h(
                'div',
                { style: { display: 'flex', gap: 8 } },
                h(
                  'button',
                  {
                    type: 'button',
                    style: smallButton(false),
                    disabled: state.busy === true,
                    onClick: () => void loadTrash(),
                  },
                  '刷新',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    style: smallButton(true),
                    disabled: state.busy === true || (state.entries?.length ?? 0) === 0,
                    onClick: () => void trashAction('empty'),
                  },
                  '清空回收站',
                ),
                h(
                  'button',
                  { type: 'button', style: smallButton(false), disabled: state.busy === true, onClick: closeTrash },
                  '关闭',
                ),
              ),
            ),

            state.error !== null
              ? h(
                  'div',
                  {
                    style: {
                      color: C.danger,
                      border: `1px solid ${C.border}`,
                      borderRadius: 10,
                      padding: '10px 12px',
                      marginBottom: 12,
                    },
                  },
                  state.error,
                )
              : null,

            state.busy === true
              ? h('div', { style: { color: C.sub, marginBottom: 10 } }, '处理中…')
              : null,

            (state.entries?.length ?? 0) === 0
              ? h('div', { style: { color: C.sub, padding: '18px 0' } }, '回收站是空的。')
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                  state.entries.map((entry) =>
                    h(
                      'div',
                      {
                        key: entry.entryId,
                        style: {
                          border: `1px solid ${C.border}`,
                          borderRadius: 10,
                          padding: '10px 12px',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 12,
                        },
                      },
                      h(
                        'div',
                        { style: { flex: 1, minWidth: 0 } },
                        h(
                          'div',
                          { style: { fontWeight: 600 } },
                          entry.title !== '' && entry.title !== undefined ? entry.title : entry.sessionId,
                        ),
                        h(
                          'div',
                          { style: { color: C.sub, fontSize: 12 } },
                          `删除于 ${formatTime(entry.deletedAt)} · 到期 ${formatTime(entry.expiresAt)} · ${formatBytes(entry.totalBytes)}`,
                        ),
                      ),
                      h(
                        'div',
                        { style: { display: 'flex', gap: 6 } },
                        h(
                          'button',
                          {
                            type: 'button',
                            style: smallButton(false),
                            disabled: state.busy === true,
                            onClick: () => void trashAction('restore', entry.entryId),
                          },
                          '恢复',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            style: smallButton(true),
                            disabled: state.busy === true,
                            onClick: () => void trashAction('purge', entry.entryId),
                          },
                          '永久删除',
                        ),
                      ),
                    ),
                  ),
                ),
          ),
        )
      }

      function SettingsDialog() {
        const [state, setState] = React.useState(settingsSnapshot())
        const [form, setForm] = React.useState(null)
        const [wsPaths, setWsPaths] = React.useState({})
        React.useEffect(() => subscribeSettings(() => setState(settingsSnapshot())), [])
        React.useEffect(() => {
          if (state?.values !== null && state?.values !== undefined) setForm({ ...state.values })
        }, [state?.values])
        React.useEffect(() => {
          setWsPaths({})
        }, [state?.workspaces])
        React.useEffect(() => {
          if (state === null) return undefined
          const onKey = (event) => {
            if (event.key === 'Escape' && state.busy !== true) setSettings(null)
          }
          window.addEventListener('keydown', onKey)
          return () => window.removeEventListener('keydown', onKey)
        }, [state])

        if (state === null) return null

        const overlay = {
          position: 'fixed',
          inset: 0,
          zIndex: 2147483000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgba(0,0,0,0.42)',
          padding: 18,
        }
        const card = {
          width: 'min(600px, 100%)',
          maxHeight: '86vh',
          overflow: 'auto',
          background: C.bg,
          color: C.text,
          border: `1px solid ${C.border}`,
          borderRadius: 14,
          boxShadow: '0 24px 70px rgba(0,0,0,0.32)',
          padding: 20,
          fontSize: 13,
          lineHeight: '20px',
        }
        const inputStyle = {
          width: '100%',
          boxSizing: 'border-box',
          background: C.bg2,
          color: C.text,
          border: `1px solid ${C.border}`,
          borderRadius: 8,
          padding: '6px 9px',
          fontSize: 13,
          font: 'inherit',
        }
        const field = (label, key, hint, type) =>
          h(
            'div',
            { style: { marginBottom: 12 } },
            h('div', { style: { marginBottom: 4 } }, label),
            h('input', {
              type: type ?? 'text',
              value: form?.[key] ?? '',
              onChange: (event) => setForm({ ...(form ?? {}), [key]: event.target.value }),
              style: inputStyle,
            }),
            hint !== undefined ? h('div', { style: { color: C.sub, fontSize: 12, marginTop: 4 } }, hint) : null,
          )
        const button = (kind) => ({
          appearance: 'none',
          border: `1px solid ${C.border}`,
          borderRadius: 9,
          padding: '7px 14px',
          fontSize: 13,
          cursor: state.busy === true ? 'default' : 'pointer',
          opacity: state.busy === true ? 0.6 : 1,
          background: kind === 'primary' ? C.accent : 'transparent',
          color: kind === 'primary' ? '#fff' : C.text,
          font: 'inherit',
        })

        return h(
          'div',
          {
            style: overlay,
            onMouseDown: (event) => {
              if (event.target === event.currentTarget && state.busy !== true) setSettings(null)
            },
          },
          h(
            'div',
            { style: card, role: 'dialog', 'aria-modal': 'true' },
            h('div', { style: { fontSize: 16, fontWeight: 650, marginBottom: 12 } }, '会话管家'),
            state.error !== null
              ? h('div', { style: { color: C.danger, marginBottom: 10 } }, state.error)
              : null,
            state.notice !== null ? h('div', { style: { color: C.sub, marginBottom: 10 } }, state.notice) : null,
            state.loading === true ? h('div', { style: { color: C.sub } }, '读取设置…') : null,

            field('文件夹命名模板', 'folderName', '可用占位符：{title} {date} {time} {id} {session}'),
            field(
              '新会话文件保存位置（文件夹根）',
              'folderRoot',
              '留空表示建在工作区根下；可以填任意目录，新对话文件夹都建在该目录下。',
            ),
            field('回收站保留天数', 'retentionDays', '0 表示不按时间自动清理。', 'number'),
            field('回收站容量上限（GB）', 'maxBytesGB', '0 表示不限制；超限时按最旧优先清理。', 'number'),
            field('插件数据存储根（索引与回收站）', 'dataRoot', '修改后会把现有索引、回收站和设置迁移到新目录。'),
            h(
              'div',
              { style: { marginBottom: 12 } },
              h('div', { style: { marginBottom: 4 } }, '工作区路径'),
              h(
                'div',
                { style: { color: C.sub, fontSize: 12, marginBottom: 6 } },
                '修改后会把工作区目录整体移到新路径，并更新其下所有会话；有会话正在使用时会被拒绝。',
              ),
              (state.workspaces ?? []).map((ws) =>
                h(
                  'div',
                  { key: ws.id, style: { marginBottom: 10 } },
                  h('div', { style: { fontWeight: 600, marginBottom: 4 } }, ws.title !== '' ? ws.title : ws.id),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                    h('input', {
                      value: wsPaths[ws.id] ?? ws.path,
                      onChange: (event) => setWsPaths({ ...wsPaths, [ws.id]: event.target.value }),
                      style: { ...inputStyle, flex: 1, minWidth: 0 },
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        style: button('plain'),
                        disabled: state.busy === true,
                        onClick: () => {
                          const target = wsPaths[ws.id] ?? ws.path
                          if (target === ws.path) return
                          if (
                            !window.confirm(
                              `将把工作区目录移动到：\n${target}\n并更新其下的 ${ws.sessions} 个会话。\n继续？`,
                            )
                          ) {
                            return
                          }
                          void moveWorkspace(ws.id, target)
                        },
                      },
                      '移动工作区',
                    ),
                  ),
                ),
              ),
            ),

            h(
              'div',
              { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 } },
              h(
                'button',
                { type: 'button', style: button('plain'), disabled: state.busy === true, onClick: () => setSettings(null) },
                '取消',
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: button('primary'),
                  disabled: state.busy === true || form === null,
                  onClick: () => void saveSettings(form ?? {}),
                },
                state.busy === true ? '保存中…' : '保存',
              ),
            ),
          ),
        )
      }

      /* ── 插件 ─────────────────────────────────────────────────────── */

      function apply(ctx) {
        ctx.slots.inject(OVERLAY_SLOT, () =>
          ctx.slots.register({ name: OVERLAY_SLOT, id: OVERLAY_ID }, Dialog),
        )
        ctx.slots.inject(OVERLAY_SLOT, () =>
          ctx.slots.register({ name: OVERLAY_SLOT, id: TRASH_OVERLAY_ID }, TrashDialog),
        )
        ctx.slots.inject(OVERLAY_SLOT, () =>
          ctx.slots.register({ name: OVERLAY_SLOT, id: SETTINGS_OVERLAY_ID }, SettingsDialog),
        )
        ctx.slots.inject(FOOTER_SLOT, () =>
          ctx.slots.register(
            { name: FOOTER_SLOT, id: 'session-keeper.trash', order: 10, label: '会话回收站' },
            TrashButton,
          ),
        )
        ctx.slots.inject(FOOTER_SLOT, () =>
          ctx.slots.register(
            { name: FOOTER_SLOT, id: 'session-keeper.settings', order: 11, label: '会话管家' },
            SettingsButton,
          ),
        )
        const contextMenus = ctx.get('contextMenus')
        if (contextMenus !== undefined && contextMenus !== null && typeof contextMenus.register === 'function') {
          try {
            const register = () =>
              contextMenus.register({
                id: 'session-keeper.delete',
                target: 'session',
                order: 90,
                resolve: (target) => {
                  const sessionId = target?.sessionId
                  const displayTitle = target?.displayTitle
                  if (typeof sessionId !== 'string' || sessionId.length === 0) return []
                  return [
                    {
                      id: 'delete',
                      label: MENU_LABEL,
                      run: () => void beginDelete(sessionId, displayTitle),
                    },
                  ]
                },
              })
            if (typeof ctx.effect === 'function') ctx.effect(register)
            else register()

            // 工作区右键菜单：直接进入路径设置与回收站
            const registerWorkspace = () =>
              contextMenus.register({
                id: 'session-keeper.workspace',
                target: 'workspace',
                order: 80,
                resolve: () => [
                  {
                    id: 'settings',
                  label: '会话管家（工作区/保存路径）…',
                    run: () => void openSettings(),
                  },
                  {
                    id: 'trash',
                    label: '会话回收站…',
                    run: () => openTrash(),
                  },
                ],
              })
            if (typeof ctx.effect === 'function') ctx.effect(registerWorkspace)
            else registerWorkspace()
          } catch (error) {
            console.warn('dsh-session-keeper: 注册右键菜单失败', error)
          }
        }
      }

      return { inject: ['slots', 'contextMenus'], apply }
    },
  })
})()
