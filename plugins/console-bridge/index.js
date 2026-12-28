// 原生 DS-Bot UI 插件（只增不减）：在右侧面板增加「中控台」标签页，
// 展示 DSH Host 角色池状态，并与外层章鱼中控台的设置中心 / Host 切换联动。
// 遵循 DS-Bot 原生 sidebar.right.pane.tab 契约，使用 ctx.get('react') 与 --bt-* tokens。
const CSS = `
.zkcb-root{display:flex;flex-direction:column;gap:10px;height:100%;padding:14px;box-sizing:border-box;overflow:auto;color:var(--bt-ink);font-family:var(--bt-font);font-size:12.5px}
.zkcb-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.zkcb-title{font-weight:700;font-size:14px}
.zkcb-sub{color:var(--bt-ink-3);font-size:11px}
.zkcb-card{padding:10px 12px;border-radius:10px;background:var(--bt-card);border:1px solid var(--bt-line)}
.zkcb-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 0;border-bottom:1px solid var(--bt-line-2)}
.zkcb-row:last-child{border-bottom:0}
.zkcb-role{font-weight:600}
.zkcb-desc{color:var(--bt-ink-3);font-size:10.5px;margin-top:2px}
.zkcb-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px;background:var(--bt-danger)}
.zkcb-dot.on{background:var(--bt-green)}
.zkcb-btn{padding:6px 10px;border-radius:8px;border:1px solid var(--bt-line);background:var(--bt-hover);color:var(--bt-ink);cursor:pointer;font-size:11.5px}
.zkcb-btn:hover{border-color:var(--bt-accent)}
.zkcb-actions{display:flex;gap:8px;flex-wrap:wrap}
.zkcb-mono{font-family:var(--bt-mono);font-size:10.5px;color:var(--bt-ink-2);word-break:break-all}
`

export function apply(ctx) {
  const React = ctx.get('react')
  const { useState, useEffect, useCallback } = React
  const e = React.createElement
  ctx.style(CSS)

  function ConsoleBridgePane({ visible, active }) {
    const [hosts, setHosts] = useState([])
    const [err, setErr] = useState('')
    const [ts, setTs] = useState('')

    const refresh = useCallback(async () => {
      try {
        const r = await fetch('/api/dsbot/hosts', { cache: 'no-store' })
        if (!r.ok) throw new Error('HTTP ' + r.status)
        const d = await r.json()
        setHosts(d.hosts || [])
        setErr('')
        setTs(new Date().toLocaleTimeString())
      } catch (ex) {
        setErr(String(ex?.message || ex))
      }
    }, [])

    useEffect(() => {
      if (!(visible && active)) return
      refresh()
      const id = setInterval(refresh, 5000)
      return () => clearInterval(id)
    }, [visible && active, refresh])

    const post = (type, extra = {}) => {
      try { window.parent?.postMessage({ type, ...extra }, '*') } catch {}
    }

    return e('div', { className: 'zkcb-root' },
      e('div', { className: 'zkcb-head' },
        e('div', null,
          e('div', { className: 'zkcb-title' }, '🐙 章鱼中控台 · Host 编排'),
          e('div', { className: 'zkcb-sub' }, `原生多 Host 角色池${ts ? ' · ' + ts : ''}`)
        ),
        e('button', { className: 'zkcb-btn', onClick: refresh }, '↻ 刷新')
      ),
      err ? e('div', { className: 'zkcb-card' }, '读取状态失败：' + err) : null,
      e('div', { className: 'zkcb-card' },
        hosts.length === 0 ? e('div', { className: 'zkcb-sub' }, '正在读取 Host 状态…') : hosts.map(h =>
          e('div', { className: 'zkcb-row', key: h.role },
            e('div', null,
              e('div', { className: 'zkcb-role' },
                e('span', { className: 'zkcb-dot' + (h.ready ? ' on' : '') }),
                h.role, ' · ', e('span', { className: 'zkcb-mono' }, h.entry)
              ),
              e('div', { className: 'zkcb-desc' }, h.desc || '')
            ),
            h.ready && h.role !== 'chief'
              ? e('button', { className: 'zkcb-btn', onClick: () => post('zk-switch-host', { role: h.role }) }, '切换')
              : e('span', { className: 'zkcb-sub' }, h.ready ? '运行中' : '未就绪')
          )
        )
      ),
      e('div', { className: 'zkcb-actions' },
        e('button', { className: 'zkcb-btn', onClick: () => post('zk-open-settings', { page: 'dsbot_hosts' }) }, '⚙ 打开中控台 Host 编排'),
        e('button', { className: 'zkcb-btn', onClick: () => post('zk-open-settings', { page: 'models' }) }, '⚡ 模型供应商')
      ),
      e('div', { className: 'zkcb-card' },
        e('div', { className: 'zkcb-sub' }, '中控台 MCP 能力端点'),
        e('div', { className: 'zkcb-mono' }, '/api/console-mcp')
      )
    )
  }

  // 右侧面板标签（Team / Desktop 模式 BotPanel）
  ctx.slot({
    name: 'sidebar.right.pane.tab',
    id: 'console-bridge',
    meta: {
      label: '中控台',
      width: { min: 320, initial: 420, max: 720 },
      teamOnly: false,
    },
  }, ConsoleBridgePane)

  // 左侧栏常驻入口（Chief 单会话模式同样可见，点击直达中控台 Host 编排）
  ctx.slot({
    name: 'sidebar.entry',
    id: 'console-bridge-entry',
    meta: { label: '🐙 章鱼中控台' },
  }, function ConsoleBridgeEntry({ owner }) {
    return e('button', {
      type: 'button',
      className: 'zkcb-entry',
      title: '打开章鱼中控台 · DSH Host 编排',
      style: { display: 'flex', alignItems: 'center', gap: '6px', width: '100%', padding: '6px 10px',
        border: 0, background: 'transparent', color: 'var(--bt-ink)', cursor: 'pointer', fontSize: '12.5px' },
      onClick: () => { try { window.parent?.postMessage({ type: 'zk-open-settings', page: 'dsbot_hosts' }, '*') } catch {} },
    }, '🐙', owner?.wide ? e('span', null, '章鱼中控台') : null)
  })

  // 悬浮快捷入口（兼容只读/窄栏窗口，始终可用；仅追加，不覆盖任何原生元素）
  ctx.slot({
    name: 'shell.overlay',
    id: 'console-bridge-fab',
  }, function ConsoleBridgeFab() {
    return e('button', {
      type: 'button',
      className: 'zkcb-entry zkcb-fab',
      title: '打开章鱼中控台 · DSH Host 编排',
      style: { position: 'absolute', right: '16px', bottom: '16px', zIndex: 30,
        padding: '7px 12px', borderRadius: '999px', border: '1px solid var(--bt-line)',
        background: 'var(--bt-card)', color: 'var(--bt-ink)', cursor: 'pointer',
        fontSize: '12px', boxShadow: '0 4px 16px rgba(0,0,0,.18)' },
      onClick: () => { try { window.parent?.postMessage({ type: 'zk-open-settings', page: 'dsbot_hosts' }, '*') } catch {} },
    }, '🐙 章鱼中控台')
  })
}
