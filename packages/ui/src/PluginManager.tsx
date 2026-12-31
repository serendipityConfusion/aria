import { useState, useEffect } from 'react'
import { ChevronRight } from 'lucide-react'
import type { PluginPanel, PluginChange } from '@aria/contracts'
import { api, ApiError, assistant, message } from './api'

const actions: Record<string, string> = {
  'plugin.enabled': '启用插件',
  'plugin.disabled': '停用插件',
  'tool.enabled': '启用工具',
  'tool.disabled': '停用工具',
}

export function PluginManager({
  panel,
  onPanel,
}: {
  panel: PluginPanel | undefined
  onPanel: (panel: PluginPanel) => void
}) {
  const [busy, setBusy] = useState(true)
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState('')
  const [scope, setScope] = useState('all')
  const visible =
    panel?.plugins.filter((p) => {
      if (scope === 'attention') return p.enabled && p.tools.some((t) => !t.bound)
      if (scope === 'write') return p.tools.some((t) => t.effect === 'write')
      if (scope === 'external') return p.tools.some((t) => t.egress.length)
      return scope === 'all' || p.enabled === (scope === 'enabled')
    }) ?? []
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    setBusy(true)
    api<PluginPanel>('plugins')
      .then((value) => {
        if (active) onPanel(value)
      })
      .catch((e) => {
        if (active) setError(message(e))
      })
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [onPanel, retry])
  async function change(id: string, enabled: boolean) {
    if (!panel || busy) return
    setBusy(true)
    setPending(id)
    setError('')
    try {
      const result = await api<PluginPanel>('plugins', { id, enabled, revision: panel.revision } satisfies PluginChange)
      onPanel(result)
    } catch (e) {
      setError(message(e))
      if (e instanceof ApiError && e.code === 'STALE_REVISION') setRetry((x) => x + 1)
    } finally {
      setPending('')
      setBusy(false)
    }
  }
  function toggle(label: string, id: string, checked: boolean, summary: string, disabled = false) {
    return (
      <>
        <small role={pending === id ? 'status' : undefined}>
          {pending === id ? (checked ? '正在停用…' : '正在启用…') : summary}
        </small>
        <button
          type="button"
          className="plugin-toggle"
          role="switch"
          aria-label={label + ' ' + id}
          aria-checked={checked}
          aria-busy={pending === id}
          disabled={busy || disabled}
          onClick={() => void change(id, !checked)}
        >
          <span />
        </button>
      </>
    )
  }
  return (
    <section aria-label="插件管理" className="plugin-manager">
      {error && (
        <div role="alert">
          {error}
          <button
            disabled={busy}
            onClick={() => {
              setError('')
              setRetry((x) => x + 1)
            }}
          >
            刷新
          </button>
        </div>
      )}
      {!panel && busy && <p role="status">正在加载插件…</p>}
      {panel && (
        <>
          {panel.plugins.length === 0 ? (
            <p>尚未安装插件。</p>
          ) : (
            <>
              <p>
                {assistant === 'life' ? '生活助手' : '工作助手'}已开启 {panel.plugins.filter((p) => p.enabled).length} /{' '}
                {panel.plugins.length} 个插件。停用会撤销相关工具的助手授权，重新启用时需按策略申请。
              </p>
              <label>
                筛选插件{' '}
                <select value={scope} onChange={(e) => setScope(e.target.value)}>
                  <option value="all">全部插件</option>
                  <option value="enabled">已启用</option>
                  <option value="disabled">已停用</option>
                  <option value="write">含写入权限</option>
                  <option value="external">含数据外发</option>
                  <option value="attention">需处理 · 工具未绑定</option>
                </select>
              </label>
              {!visible.length && <p role="status">没有符合条件的插件。</p>}
              <div className="plugin-list">
                {visible.map((p) => {
                  const title = p.name ?? p.skills[0]?.name ?? p.id
                  const open = expanded === p.id
                  const bound = p.tools.filter((t) => t.bound)
                  const active = bound.filter((t) => t.enabled)
                  const summary = !p.enabled
                    ? '已停用'
                    : p.kind === 'conversation'
                      ? '对话插件'
                      : !p.tools.length
                        ? '仅技能'
                        : !bound.length
                          ? '工具未绑定'
                          : active.length + ' / ' + p.tools.length + ' 个工具'
                  return (
                    <div key={p.id} className="plugin-item">
                      <div className="plugin-row">
                        <button
                          className="plugin-expand"
                          aria-label={'查看' + title + '详情'}
                          aria-expanded={open}
                          onClick={() => setExpanded(open ? '' : p.id)}
                        >
                          <ChevronRight />
                          <span>
                            {title}
                            <small>
                              {p.id} · v{p.version}
                              {p.tools.some((t) => t.effect === 'write') && ' · 含写入'}
                              {p.tools.some((t) => t.egress.length) && ' · 含外发'}
                              {p.enabled && bound.length > 0 && bound.length < p.tools.length && ' · 部分工具未绑定'}
                            </small>
                          </span>
                        </button>
                        {toggle('插件', p.id, p.enabled, summary)}
                      </div>
                      {open && (
                        <div className="plugin-details">
                          {p.description && <p>{p.description}</p>}
                          {p.skills.map((s) => (
                            <p key={s.id}>
                              {p.skills.length > 1 && <strong>{s.name} · </strong>}
                              {s.description}
                            </p>
                          ))}
                          {!p.enabled && !!p.tools.length && <p>插件已停用，工具开关保留上次选择。</p>}
                          {p.tools.map((t) => (
                            <div className="tool-setting" key={t.id}>
                              <div className="plugin-row">
                                <strong>{t.id}</strong>
                                {toggle(
                                  '工具',
                                  t.id,
                                  t.enabled,
                                  !t.bound ? '未绑定' : t.effect === 'write' ? '写入 · 逐次确认' : '只读',
                                  !p.enabled || !t.bound,
                                )}
                              </div>
                              <p>{t.description}</p>
                              {t.permissionReason && <p>{t.permissionReason}</p>}
                              <p>
                                {t.target === 'device' ? '个人电脑' : '服务端'}
                                {t.egress.length ? ' · 外发至 ' + t.egress.join('、') : ''}
                                {p.id === 'calendar'
                                  ? ' · 按需申请系统权限'
                                  : t.target === 'device'
                                    ? ' · 需授权目录'
                                    : ''}
                              </p>
                              {t.id === 'reports.search' && <p>依赖 reports.read，关闭读取后无法检索周报。</p>}
                              {t.id === 'files.search' && (
                                <p>
                                  会话授权后可浏览、查属性、检索和统计。可按你的要求直接新建、修改或追加文本。关闭
                                  files.read 后模型只能统计，手动检索的候选不会交给模型。
                                </p>
                              )}
                              <p>
                                派发 {t.dispatchTimeoutMs / 1000} 秒，执行 {t.executionTimeoutMs / 1000} 秒，
                                {t.maxRetries ? '最多额外重试 ' + t.maxRetries + ' 次' : '不自动重试'}
                              </p>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
              <p>开关仅影响当前助手的可用功能。策略更新会使两个助手的待审批和待确认卡失效。</p>
            </>
          )}
          <details className="plugin-history">
            <summary>变更记录 · 策略 v{panel.revision}</summary>
            {!panel.history.length && <p>暂无变更</p>}
            {panel.history.map((h) => (
              <div key={h.revision}>
                {actions[h.event]} · {h.reference}
                <small>
                  {new Date(h.time).toLocaleString()} · v{h.revision}
                </small>
              </div>
            ))}
          </details>
        </>
      )}
    </section>
  )
}
