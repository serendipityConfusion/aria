import { validUnitPrice as valid } from '@aria/contracts/usage-cost'
import { useEffect, useState } from 'react'
import type { TokenPrice, UsageLedger as Ledger, UsageRow } from '@aria/contracts'
import { api, message } from './api'
import { listDrafts, modelBindings } from './model-drafts'
import { amount, decimal, costLabel, missing } from './usage-cost'
import './ledger.css'

type Route = { binding: string; label: string; model: string }
function Price({ route, price }: { route: Route; price: TokenPrice | undefined }) {
  const [input, setInput] = useState(price?.input ?? '')
  const [output, setOutput] = useState(price?.output ?? '')
  const [currency, setCurrency] = useState(price?.currency ?? 'CNY')
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [note, notify] = useState('')
  async function save() {
    const clear = !input && !output
    if (!clear && (!valid(input) || !valid(output) || !/^[A-Z]{3}$/.test(currency))) {
      fail('请填入两项非负单价（最多 9 位整数、6 位小数）和三位币种代码。')
      return
    }
    setBusy(true)
    try {
      await api('usage/price', { binding: route.binding, price: clear ? null : { input, output, currency } })
      notify(clear ? '已清除，后续请求费用未知。' : '已保存，仅对后续请求生效。')
    } catch (e) {
      fail(message(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <fieldset
      disabled={busy}
      onChange={() => {
        notify('')
        fail('')
      }}
    >
      <legend>{route.label}</legend>
      <label>
        输入单价
        <input inputMode="decimal" value={input} onChange={(e) => setInput(e.target.value.trim())} />
      </label>
      <label>
        输出单价
        <input inputMode="decimal" value={output} onChange={(e) => setOutput(e.target.value.trim())} />
      </label>
      <label>
        币种
        <input maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase())} />
      </label>
      <button type="button" onClick={() => void save()}>
        {busy ? '保存中…' : '保存单价'}
      </button>
      {error && <p role="alert">{error}</p>}
      {note && <p role="status">{note}</p>}
    </fieldset>
  )
}
function totals(rows: UsageRow[]) {
  let input = 0,
    output = 0,
    unknown = 0,
    unpriced = 0
  const costs = new Map<string, bigint>()
  for (const r of rows) {
    input += r.inputTokens ?? 0
    output += r.outputTokens ?? 0
    if (missing(r)) unknown++
    const value = amount(r)
    if (value === null) {
      unpriced++
      continue
    }
    const code = r.priceSnapshot!.currency
    costs.set(code, (costs.get(code) ?? 0n) + value)
  }
  return (
    <p>
      已知输入 {input.toLocaleString()} · 输出 {output.toLocaleString()} Token · 用量不全 {unknown} 笔<br />
      已知估算 {Array.from(costs, ([code, n]) => decimal(n) + ' ' + code).join(' / ') || '—'} · 费用未知 {unpriced} 笔
    </p>
  )
}
const status: Record<string, string> = {
  sent: '进行中',
  succeeded: '成功',
  failed: '失败',
  interrupted: '中断',
  cancelled: '取消',
}
const purpose: Record<string, string> = { decision: '对话', compact: '压缩', intent: '意图识别', selection: '文件选择' }
const key = (r: UsageRow) => r.localBinding || r.model
export function UsageLedger() {
  const [data, set] = useState<Ledger>()
  const [routes, setRoutes] = useState<Route[]>([])
  const [error, fail] = useState('')
  const [busy, loading] = useState(false)
  const [filter, choose] = useState('')
  const [routeError, setRouteError] = useState('')
  const [conversation, focusChat] = useState('')
  const [from, setFrom] = useState('')
  const [until, setUntil] = useState('')
  const [days, setDays] = useState(0)
  const [retryBefore, setRetryBefore] = useState<string>()
  const [onlyUnknown, toggle] = useState(false)
  async function load(before?: string) {
    loading(true)
    setRetryBefore(before)
    fail('')
    try {
      const result = await api<Ledger>('usage/ledger', before ? { before } : {})
      if (!before) {
        if (filter && !result.rows.some((r) => key(r) === filter)) choose('')
        setRouteError('')
        const drafts = await listDrafts().catch(() => {
          setRouteError('无法读取本机模型配置，暂用连接编号显示历史记录。')
          return []
        })
        setRoutes(
          drafts.flatMap((d) =>
            modelBindings(d).map((m) => ({
              binding: 'local:' + m.binding,
              label: d.profile.name + ' · ' + m.model,
              model: m.model,
            })),
          ),
        )
      }
      set((old) => (before && old ? { ...result, prices: old.prices, rows: [...old.rows, ...result.rows] } : result))
    } catch (e) {
      fail(message(e))
    } finally {
      loading(false)
    }
  }
  useEffect(() => {
    void load()
  }, [])
  const names = new Map(routes.map((r) => [r.binding, r]))
  const label = (r: UsageRow) =>
    names.get(key(r))?.label ?? (r.localBinding ? '历史连接 · ' + r.localBinding.slice(-8) : r.model)
  const options = new Map(data?.rows.map((r) => [key(r), label(r)]))
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - days + 1)
  const custom = days === -1
  const lower = custom ? Date.parse(from) : days ? start.getTime() : -Infinity
  const upper = custom ? Date.parse(until) + 60_000 : Infinity
  const invalidRange = !(lower < upper)
  const rows =
    data?.rows.filter(
      (r) =>
        (!filter || key(r) === filter) &&
        Date.parse(r.startedAt) >= lower &&
        Date.parse(r.startedAt) < upper &&
        (!conversation || conversation === r.conversationId) &&
        (!onlyUnknown || amount(r) === null),
    ) ?? []
  const groups = new Map<string, UsageRow[]>()
  for (const row of rows) {
    const group = groups.get(key(row)) ?? []
    group.push(row)
    groups.set(key(row), group)
  }
  function download() {
    const entries = rows.map((r) => ({
      requestId: r.requestId,
      conversationId: r.conversationId,
      startedAt: r.startedAt,
      model: names.get(key(r))?.model ?? r.model,
      purpose: r.purpose,
      status: r.status,
      attempt: r.attempt,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      usageState: r.usageState,
      usageReason: r.usageReason,
      price: r.priceSnapshot,
      estimatedCost: amount(r) === null ? null : decimal(amount(r)!),
    }))
    const url = URL.createObjectURL(new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'aria-usage.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <section className="usage-ledger" aria-label="模型用量与费用">
      <h3>模型用量与费用</h3>
      <p>仅含当前助手保留的直连请求，重试逐笔统计。估算不含缓存折扣等调整，请以服务商账单为准。</p>
      {error && <p role="alert">{error}</p>}
      {routeError && <p role="alert">{routeError}</p>}
      {data && (
        <>
          <details>
            <summary>设置模型单价</summary>
            <p>每百万 Token 的输入和输出价格。两项留空可清除。改价不影响历史记录和任务预算。</p>
            {!routeError && !routes.length && <p>请先在模型设置中添加本机直连模型。</p>}
            {routes.map((route) => (
              <Price
                key={route.binding}
                route={route}
                price={data.prices.find((p) => p.binding === route.binding)?.price}
              />
            ))}
          </details>
          <div className="usage-controls">
            <select aria-label="筛选模型连接" value={filter} onChange={(e) => choose(e.target.value)}>
              <option value="">全部连接</option>
              {Array.from(options, ([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
            <select aria-label="筛选请求时间" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={0}>全部时间</option>
              <option value={1}>今天</option>
              <option value={7}>近 7 天</option>
              <option value={30}>近 30 天</option>
              <option value={-1}>自定义时间段</option>
            </select>
            {custom && (
              <fieldset className="usage-range">
                <legend>按本机时间筛选，含结束分钟</legend>
                <label>
                  开始时间
                  <input type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
                </label>
                <label>
                  结束时间
                  <input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
                </label>
                {invalidRange && (
                  <p role="status">{from && until ? '结束时间不能早于开始时间。' : '请填写开始和结束时间。'}</p>
                )}
              </fieldset>
            )}
            {conversation && <button onClick={() => focusChat('')}>取消对话筛选 · {conversation.slice(-8)} ×</button>}
            <label>
              <input type="checkbox" checked={onlyUnknown} onChange={(e) => toggle(e.target.checked)} />
              仅费用未知
            </label>
            <button disabled={busy} onClick={() => void load()}>
              刷新最近 100 笔
            </button>
            <button disabled={busy || !rows.length} onClick={download}>
              导出所选明细 ({rows.length})
            </button>
          </div>
          <p role="status">
            已加载最近 {data.rows.length} 笔，以下统计和导出仅含筛选出的 {rows.length} 笔。
          </p>
          {!invalidRange && !rows.length && (
            <p>{data.rows.length ? '已加载的记录中没有匹配项。' : '还没有本机直连请求。'}</p>
          )}
          {rows.length > 0 && totals(rows)}
          {groups.size > 1 && (
            <details>
              <summary>按连接汇总</summary>
              {Array.from(groups, ([id, entries]) => (
                <div key={id}>
                  <strong>
                    {options.get(id)} · {entries.length} 笔
                  </strong>
                  {totals(entries)}
                </div>
              ))}
            </details>
          )}
          {data.more && (
            <button disabled={busy} onClick={() => void load(data.rows.at(-1)?.seq)}>
              加载更早记录
            </button>
          )}
          {rows.map((r) => (
            <details key={r.seq}>
              <summary>
                {label(r)} · {purpose[r.purpose] ?? r.purpose} · {status[r.status] ?? r.status} · {costLabel(r)}
              </summary>
              <p>
                {new Date(r.startedAt).toLocaleString()} · 第 {r.attempt} 次尝试
              </p>
              <p>
                输入 {r.inputTokens ?? '未知'} / 输出 {r.outputTokens ?? '未知'} Token · {missing(r) || '完整回报'}
              </p>
              {r.priceSnapshot && (
                <p>
                  每百万 Token 输入 {r.priceSnapshot.input} / 输出 {r.priceSnapshot.output} {r.priceSnapshot.currency}
                </p>
              )}
              <p>请求编号 {r.requestId}</p>
              {!conversation && <button onClick={() => focusChat(r.conversationId)}>只看此对话</button>}
            </details>
          ))}
        </>
      )}
      {busy && <p role="status">正在读取请求记录…</p>}
      {error && (
        <button disabled={busy} onClick={() => void load(retryBefore)}>
          重试读取
        </button>
      )}
    </section>
  )
}
