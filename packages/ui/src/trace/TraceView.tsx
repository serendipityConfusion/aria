import { costLabel, missing } from '../usage-cost'
import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { ArrowLeft, Brain, ChevronRight, CircleAlert, CornerDownRight, Search, X } from 'lucide-react'
import type { TraceEvent, TraceViewProps } from './types'
import {
  category,
  chart,
  compareTimings,
  elapsed,
  formatDuration,
  lane,
  accepts,
  filterEvents,
  relationTiming,
  type Interval,
} from './timeline'
import { turnTitle } from './display'
import { TimingBar, TimingBreakdown, TurnBreakdown } from './TimingBreakdown'
import { CodexInteraction, MessageDetail, ModelInteraction, type ModelTab } from './Interaction'
import './trace-view.css'

function name(event: TraceEvent) {
  return [event.title, event.subject].filter(Boolean).join(' · ')
}

function Timeline({
  data,
  splits,
  selected,
  highlight,
  hover,
  visible,
  select,
  range,
  setRange,
}: {
  data: ReturnType<typeof chart>
  splits: ReturnType<typeof compareTimings>['splits']
  selected: string | undefined
  highlight: string
  hover: (id: string) => void
  visible: Set<string>
  select: (event: TraceEvent) => void
  range: Interval | null
  setRange: (range: Interval | null) => void
}) {
  const drag = useRef<{ id: number; x: number; start: number; moved: boolean } | null>(null)
  const { spans, lanes, boundaries, start, width, percent, timed } = data
  const [cursor, setCursor] = useState(0)
  const position = (event: PointerEvent) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return start + Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) * width
  }
  return (
    <div className="trace-timeline">
      <div>
        {lanes.map((label) => (
          <div key={label}>{label}</div>
        ))}
      </div>
      <div
        className="trace-rails"
        role="toolbar"
        aria-label="调用时间线，左右方向键切换记录"
        onKeyDown={(e) => {
          if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
          e.preventDefault()
          const buttons = e.currentTarget.querySelectorAll('button')
          const index = Math.min(cursor, buttons.length - 1)
          buttons[(index + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary) return
          drag.current = { id: e.pointerId, x: e.clientX, start: position(e), moved: false }
          if (e.target instanceof Element) e.target.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!e.buttons || !d || d.id !== e.pointerId || (!d.moved && Math.abs(e.clientX - d.x) < 5)) return
          d.moved = true
          const point = position(e)
          setRange({ start: Math.min(d.start, point), end: Math.max(d.start, point) })
        }}
        onPointerCancel={() => {
          drag.current = null
        }}
        onClickCapture={(e) => {
          if (e.detail && drag.current?.moved) e.stopPropagation()
        }}
      >
        {Array.from(boundaries)
          .slice(1)
          .map(([id, x]) => (
            <i key={id} style={{ left: percent(x) }} />
          ))}
        {spans.map(({ event, start: x, end }, index) => {
          const split = splits.get(event.id)
          const label = [
            category(event),
            name(event),
            event.status,
            timed && '+' + formatDuration(x - start) + ' → +' + formatDuration(end - start),
            '耗时 ' + formatDuration(event.duration),
            split?.label,
          ]
            .filter(Boolean)
            .join(' · ')
          return (
            <button
              key={event.id}
              tabIndex={index === Math.min(cursor, spans.length - 1) ? 0 : -1}
              aria-label={'定位 ' + label}
              title={label}
              data-lane={lane(event)}
              data-issue={event.issue}
              data-state={event.state}
              data-dim={!visible.has(event.id)}
              data-highlight={event.id === highlight}
              aria-pressed={event.id === selected}
              style={{
                left: 'min(' + percent(x) + ', 100% - 3px)',
                width: ((end - x) / (width || 1)) * 100 + '%',
                top: lanes.indexOf(lane(event)) * 21,
              }}
              onMouseEnter={() => hover(event.id)}
              onMouseLeave={() => hover('')}
              onFocus={() => {
                setCursor(index)
                hover(event.id)
              }}
              onBlur={() => hover('')}
              onClick={() => select(event)}
            >
              {timed && <TimingBar split={split} />}
            </button>
          )
        })}
        {range && <span style={{ left: percent(range.start), right: 'calc(100% - ' + percent(range.end) + ')' }} />}
      </div>
      {timed && (
        <div className="trace-scale" role="group" aria-label="从首条完整计时开始">
          {(width === 0 ? [0] : width < 4 ? [0, 1] : [0, 0.25, 0.5, 0.75, 1]).map((fraction) => (
            <span key={fraction} style={{ left: fraction * 100 + '%' }}>
              {formatDuration(Math.round(width * fraction))}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

type DetailTab = Parameters<TraceViewProps['renderDetail']>[1] | ModelTab

export function TraceView({
  conversationId,
  active,
  events,
  turns,
  focus,
  onReturn,
  renderPending,
  renderDetail,
}: TraceViewProps) {
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('全部')
  const [issues, setIssues] = useState(false)
  const [timing, setTiming] = useState(false)
  const [range, setRange] = useState<Interval | null>(null)
  const [highlight, hover] = useState('')
  const [selection, setSelection] = useState<string>()
  const [tab, setTab] = useState<DetailTab>('概览')
  const [open, setOpen] = useState<Set<string>>()
  const [filteredOpen, setFilteredOpen] = useState<Set<string>>()
  const [reveal, setReveal] = useState<string>()
  const lastFocus = useRef<TraceViewProps['focus']>(null)
  const pendingFocus = useRef<string>(undefined)
  const list = useRef<HTMLDivElement>(null)
  const detail = useRef<HTMLDivElement>(null)
  const [goTo, navigate] = useState<'row' | 'detail' | 'return' | null>(null)
  const [lastRow, setLastRow] = useState<string>()

  const records = useMemo(() => new Map(events.map((event) => [event.id, event])), [events])

  const groups = useMemo(() => {
    const grouped = Map.groupBy(events, (event) => event.turn)
    const numbers = new Map(
      Array.from(turns.keys())
        .filter(Boolean)
        .map((key, i) => [key, i + 1]),
    )
    return Array.from(new Set([...numbers.keys(), ...grouped.keys()])).flatMap((key) => {
      const all = grouped.get(key)
      if (!all) return []
      const label = numbers.has(key)
        ? '第 ' + numbers.get(key) + ' 轮'
        : all.every((e) => e.kind === 'handoff')
          ? '会话交接'
          : '轮次未记录'
      return [
        {
          key,
          label,
          title: turnTitle(turns.get(key)),
          all,
          tools: all.filter((e) => e.isTool).length,
          duration: elapsed(all),
        },
      ]
    })
  }, [events, turns])
  const recent = groups.findLast((group) => group.key) ?? groups.at(-1)

  const total = useMemo(() => elapsed(events), [events])
  const { longest, deltas, splits } = useMemo(() => compareTimings(records), [records])
  const timed = timing && total !== undefined
  const data = useMemo(() => chart(events, timed), [events, timed])
  const visible = useMemo(
    () => filterEvents(events, data.spans, range, kind, issues, query),
    [events, data, range, kind, issues, query],
  )
  const filtering = !!(range || issues || kind !== '全部' || query.trim())
  const expanded = filtering
    ? (filteredOpen ?? new Set(groups.map((g) => g.key)))
    : (open ?? new Set(recent ? [recent.key] : []))
  const setExpanded = filtering ? setFilteredOpen : setOpen
  const chosen = selection && (visible.has(selection) || reveal === selection) ? records.get(selection) : undefined
  const extra = chosen && reveal === chosen.id && !visible.has(chosen.id) ? chosen : null
  const showing = groups.flatMap((group) => {
    const rows = group.all.filter((event) => visible.has(event.id) || extra === event)
    return rows.length ? [{ ...group, rows }] : []
  })

  function select(event: TraceEvent, via: 'row' | 'detail' = 'row', openTab?: DetailTab) {
    pendingFocus.current = undefined
    setSelection(event.id)
    setReveal(event.id)
    setTab(openTab ?? (kind === '思考' && event.model ? '思考' : '概览'))
    setExpanded(new Set(expanded).add(event.turn))
    navigate(via)
  }
  function adjust() {
    pendingFocus.current = undefined
    setFilteredOpen(undefined)
    setSelection(undefined)
    setReveal(undefined)
  }
  function reset() {
    adjust()
    setRange(null)
    setIssues(false)
    setQuery('')
    setKind('全部')
  }
  function close() {
    setSelection(undefined)
    setReveal(undefined)
    setLastRow(selection)
    navigate('return')
  }
  useLayoutEffect(() => {
    if (!active) return
    if (focus !== lastFocus.current) {
      lastFocus.current = focus
      pendingFocus.current = focus?.id
    }
    const id = pendingFocus.current
    if (!id) return
    const target = records.get(id)
    if (target) select(target)
    else if (selection !== id) {
      setSelection(id)
      setReveal(id)
      setTab('概览')
    }
  })
  useLayoutEffect(() => {
    if (!active || !goTo) return
    const row = list.current?.querySelector<HTMLButtonElement>('button[aria-pressed=true]')
    if (goTo === 'return') {
      const previous = list.current?.querySelector<HTMLButtonElement>('button[data-return=true]')
      previous?.focus({ preventScroll: true })
      previous?.scrollIntoView({ block: 'nearest' })
    } else {
      row?.scrollIntoView({ block: 'nearest' })
      if (detail.current) detail.current.scrollTop = 0
      if (goTo === 'detail' || !row?.offsetWidth) detail.current?.focus({ preventScroll: true })
      else row?.focus({ preventScroll: true })
    }
    navigate(null)
  })
  const categories = [
    '全部',
    '交互',
    '用户',
    '模型',
    '思考',
    '工具',
    '回复',
    '任务',
    '步骤',
    '网络',
    '文件',
    '授权',
    '进度',
    '压缩',
    '切换',
    '交接',
  ].filter((label) => label === kind || events.some((event) => accepts(event, label)))
  const missing = selection && !records.has(selection)
  const allOpen = showing.every((group) => expanded.has(group.key))
  const tools = events.filter((event) => event.isTool).length
  const network = events.filter((e) => e.kind === 'network')
  const models = events.filter((event) => event.kind === 'model').length
  const permissions = events.filter((event) => event.kind === 'permission').length
  const selectedGroup = groups.find((group) => group.key === chosen?.turn)
  const detailTabs = chosen ? tabs(chosen) : []
  const skipped = events.length - data.spans.length
  const uncovered = timed ? data.width - total : 0
  return (
    <div
      className="trace-view"
      data-detail={!!chosen}
      data-tab={chosen?.model || chosen?.kind === 'native' ? tab : undefined}
    >
      <div className="trace-overview">
        <div className="trace-topline">
          <div className="trace-options" role="group" aria-label="时间线布局">
            {['按顺序', '按耗时'].map((label, i) => (
              <button
                key={label}
                aria-pressed={timed === !!i}
                disabled={!!i && total === undefined}
                onClick={() => {
                  if (!!i !== timed) {
                    setTiming(!!i)
                    setRange(null)
                  }
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="trace-stats" aria-label="全会话统计" title="仅统计已记录的区间，重叠部分只计一次">
            <span>
              {turns.size} 轮 · {tools} 次工具调用
            </span>
            {!!models && <span> · {models} 次模型请求</span>}
            {!!network.length && (
              <span>
                {' '}
                · 网络重试 {network.reduce((n, e) => n + (e.retries ?? 0), 0)} 次 · 等待{' '}
                {formatDuration(elapsed(network))}
              </span>
            )}
            {!!permissions && <span> · {permissions} 次授权</span>}
            <span> · 耗时 {formatDuration(total)}</span>
          </div>
          <label className="trace-search">
            <Search />
            <input
              type="search"
              placeholder="搜索消息、模型、工具或错误码"
              aria-label="搜索调用链路"
              value={query}
              onChange={(e) => {
                adjust()
                setQuery(e.target.value)
              }}
            />
          </label>
          <button
            className="trace-issues"
            aria-pressed={issues}
            onClick={() => {
              adjust()
              setIssues(!issues)
            }}
          >
            <CircleAlert />
            仅异常
          </button>
        </div>
        {events.length > 0 && (
          <>
            <Timeline
              data={data}
              splits={splits}
              selected={chosen?.id}
              highlight={highlight}
              hover={hover}
              visible={visible}
              select={select}
              range={range}
              setRange={(next) => {
                adjust()
                setRange(next)
              }}
            />
            <div className="trace-caption">
              {timed && range ? (
                <span>已选时长 {formatDuration(Math.round(range.end - range.start))}</span>
              ) : timed ? (
                <span>
                  保留轮次间空闲
                  {uncovered > 0 && (
                    <span title="时间跨度中没有计时记录覆盖的部分，可能包含轮次间空闲">
                      {' '}
                      · 未覆盖 {formatDuration(uncovered)}
                    </span>
                  )}
                  {skipped > 0 && <span title="缺少完整计时的记录只在列表中展示"> · {skipped} 条未绘制</span>}
                </span>
              ) : total === undefined ? (
                '缺少可靠计时，按顺序展示'
              ) : (
                '等宽显示执行顺序'
              )}
              {range ? (
                <button
                  onClick={() => {
                    adjust()
                    setRange(null)
                  }}
                >
                  清除选区 <X />
                </button>
              ) : (
                <span className="trace-drag-hint">横向拖选范围</span>
              )}
            </div>
            <div className="trace-filters" role="group" aria-label="筛选记录类型">
              {categories.map((label) => (
                <button
                  key={label}
                  aria-pressed={label === kind}
                  onClick={() => {
                    adjust()
                    setKind(label)
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      <div className="trace-content">
        <div className="trace-ledger">
          <div className="trace-list-heading">
            <strong>执行记录 · {filtering ? visible.size + ' / ' + events.length : events.length} 条</strong>
            {filtering && <button onClick={reset}>清除筛选</button>}
            {showing.length > 0 && (
              <button onClick={() => setExpanded(new Set(allOpen ? [] : groups.map((g) => g.key)))}>
                {allOpen ? '全部折叠' : '全部展开'}
              </button>
            )}
          </div>
          {extra && (
            <p className="trace-banner" role="status">
              临时显示筛选外的记录<button onClick={close}>恢复筛选</button>
            </p>
          )}
          {missing && (
            <p className="trace-banner" role="status">
              目标记录已不可用，可能仅保留了最近的记录。
            </p>
          )}
          <div ref={list} className="trace-list">
            {showing.length === 0 && <p className="trace-empty">{filtering ? '没有匹配的记录' : '暂无执行记录'}</p>}
            {showing.map((group) => (
              <div key={group.key}>
                <button
                  className="trace-turn"
                  aria-expanded={expanded.has(group.key)}
                  title={group.title}
                  onClick={() => {
                    const next = new Set(expanded)
                    if (next.has(group.key)) next.delete(group.key)
                    else next.add(group.key)
                    setExpanded(next)
                  }}
                >
                  <ChevronRight />
                  <strong>{group.label}</strong>
                  <span>{group.title}</span>
                  <small>
                    {group.tools} 次工具 · {formatDuration(group.duration)}
                  </small>
                </button>
                {expanded.has(group.key) &&
                  group.rows.map((event) => (
                    <button
                      className="trace-row"
                      key={event.id}
                      aria-label={event.isTool && event.toolId ? event.toolId + ' 调用明细' : undefined}
                      title={[name(event), event.status, splits.get(event.id)?.label].filter(Boolean).join(' · ')}
                      aria-pressed={event === chosen}
                      data-return={lastRow === event.id}
                      aria-description={
                        event.isTool && event.toolId
                          ? [
                              name(event),
                              event.status,
                              deltas.get(event.id),
                              '耗时 ' + formatDuration(event.duration),
                              splits.get(event.id)?.label,
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          : undefined
                      }
                      data-highlight={highlight === event.id}
                      data-issue={event.issue}
                      data-state={event.state}
                      data-lane={lane(event)}
                      data-kind={event.kind}
                      onMouseEnter={() => hover(event.id)}
                      onMouseLeave={() => hover('')}
                      onFocus={() => hover(event.id)}
                      onBlur={() => hover('')}
                      onClick={() => select(event)}
                    >
                      <span className="trace-kind">{category(event)}</span>
                      <span className="trace-title">
                        {event.refs?.some((id) => records.get(id)?.turn === event.turn) && <CornerDownRight />}
                        {name(event)}
                      </span>
                      {event.model?.reasoningKind && (
                        <span className="trace-thought" title="查看思考记录">
                          <Brain />
                          思考
                        </span>
                      )}
                      {deltas.has(event.id) && (
                        <span className="trace-delta" title="与关联上游事件的时间差">
                          {deltas.get(event.id)}
                        </span>
                      )}
                      <span className="trace-state">
                        {event.state === 'succeeded' && event.model?.action
                          ? (modelOutcomes[event.model.action] ?? event.status)
                          : event.status}
                      </span>
                      {!chosen && (
                        <span className="trace-tokens">
                          {event.model && (
                            <>
                              输入 {event.model.inputTokens ?? '未记录'} / 输出 {event.model.outputTokens ?? '未记录'}
                            </>
                          )}
                        </span>
                      )}
                      <small
                        className="trace-duration"
                        title={
                          splits.get(event.id)?.label ??
                          (event.duration == null ? undefined : '按本次对话最长单次耗时对比')
                        }
                      >
                        {event.duration != null && event.duration >= 0 && longest > 0 && (
                          <span className="trace-meter" aria-hidden="true">
                            <i style={{ width: (event.duration / longest) * 100 + '%' }}>
                              <TimingBar split={splits.get(event.id)} />
                            </i>
                          </span>
                        )}
                        {event.message ? '' : formatDuration(event.duration)}
                      </small>
                    </button>
                  ))}
              </div>
            ))}
          </div>
        </div>
        {chosen && (
          <div className="trace-detail" key={chosen.id} ref={detail} tabIndex={-1} role="region" aria-label="事件详情">
            <div className="trace-detail-top">
              <button className="trace-back" onClick={close}>
                <ArrowLeft />
                返回列表
              </button>
              <span>
                {category(chosen)} · {chosen.status}
              </span>
              <button className="trace-dismiss" aria-label="关闭详情" onClick={close}>
                <X />
              </button>
            </div>
            <h3>{chosen.message ? chosen.title : name(chosen)}</h3>
            {renderPending(chosen)}
            {detailTabs.length > 1 && (
              <div className="trace-filters" role="group" aria-label="详情分类">
                {detailTabs.map((label) => (
                  <button key={label} aria-pressed={label === tab} onClick={() => setTab(label)}>
                    {label}
                  </button>
                ))}
              </div>
            )}
            <div className="trace-inspector">
              {tab === '计时' && <Timing event={chosen} />}
              {chosen.turnTiming && <TurnBreakdown event={chosen} events={selectedGroup?.all ?? []} />}
              {chosen.kind === 'network' && (
                <section className="trace-breakdown" aria-label="网络重试耗时">
                  <div>
                    <strong>网络重试 {chosen.retries} 次</strong>
                    <span>等待 {formatDuration(chosen.duration)}</span>
                  </div>
                  <small>
                    从首次收到重试通知计至恢复进展或本次等待结束，包含重连和退避时间。次数按 Codex 通知统计。
                  </small>
                </section>
              )}
              {chosen.isTool && (tab === '概览' || tab === '计时') && (
                <TimingBreakdown
                  event={chosen}
                  records={records}
                  split={splits.get(chosen.id)}
                  overview={tab === '概览'}
                />
              )}
              {chosen.kind === 'native' ? (
                <CodexInteraction
                  rows={selectedGroup?.all ?? []}
                  tab={tab === '参数' || tab === '结果' ? '概览' : tab}
                  select={(event, openTab) => select(event, 'detail', openTab)}
                />
              ) : chosen.model ? (
                <>
                  <ModelInteraction
                    row={chosen}
                    active={active}
                    conversation={chosen.segment ?? conversationId}
                    records={records}
                    tab={tab === '参数' || tab === '结果' ? '概览' : tab}
                    select={(event, openTab) => select(event, 'detail', openTab)}
                  />
                  {tab === '概览' && <ModelDetail request={chosen.model} />}
                </>
              ) : chosen.message ? (
                tab === '概览' && <MessageDetail row={chosen} />
              ) : !chosen.turnTiming &&
                chosen.kind !== 'network' &&
                tab !== '输入' &&
                tab !== '思考' &&
                tab !== '输出' ? (
                renderDetail(chosen, tab)
              ) : null}
            </div>
            {(!chosen.model || tab === '概览' || tab === '计时') && (
              <Relations chosen={chosen} records={records} select={(event) => select(event, 'detail')} />
            )}
            {chosen.turn && turns.has(chosen.turn) ? (
              <button className="trace-jump" onClick={() => onReturn(chosen)}>
                <ArrowLeft />
                定位到{selectedGroup?.label}对话
              </button>
            ) : (
              chosen.kind !== 'handoff' && <p>原对话位置未记录</p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function tabs(event: TraceEvent) {
  const list: DetailTab[] = ['概览']
  if (event.model || event.kind === 'native') list.push('输入', '思考', '输出')
  else if (event.message) return list
  else if ((event.kind === 'command' && event.entry) || event.command) list.push('参数', '结果')
  else if (event.isTool && !event.entry && event.events?.some((e) => e.type === 'tool.call')) list.push('参数', '结果')
  else if (event.entry?.text) list.push('结果')
  if (event.start != null || event.duration != null || event.model || event.isTool || event.kind === 'permission')
    list.push('计时')
  return list
}

function Timing({ event }: { event: TraceEvent }) {
  const { start, duration } = event
  const date = (ms: number | undefined) => {
    if (ms == null) return '未记录'
    const time = new Date(ms)
    if (!Number.isFinite(time.getTime())) return '未记录'
    return time.toLocaleString('zh-CN', { hour12: false }) + '.' + String(time.getMilliseconds()).padStart(3, '0')
  }
  return (
    <dl>
      <dt>开始</dt>
      <dd>{date(start)}</dd>
      <dt>结束</dt>
      <dd>
        {event.turnTiming && event.state === 'running'
          ? '进行中'
          : event.kind === 'network' && event.state === 'retrying'
            ? '重试中'
            : date(start != null && duration != null ? start + duration : undefined)}
      </dd>
      <dt>{event.kind === 'permission' ? '等待时间' : '耗时'}</dt>
      <dd>{duration == null ? '未记录' : duration + ' ms'}</dd>
    </dl>
  )
}

const actionNames: Record<string, string> = {
  ask: '请求补充',
  finish: '生成回复',
  call: '请求调用工具',
  intent: '识别意图',
  compact: '生成摘要',
  selection: '选择文件',
}
const modelOutcomes: Record<string, string> = {
  ask: '追问用户',
  finish: '生成回复',
  call: '请求工具',
  intent: '识别意图',
  compact: '生成摘要',
  selection: '选择文件',
}
const responseIssues = new Map([
  ['stream', '流式回复不完整或分片格式异常'],
  ['truncated', '模型输出达到长度上限，回复被截断'],
  ['multiple', '模型返回了不支持的组合。仅支持并发执行独立的只读文件查询'],
  ['missing', '模型未按要求返回工具调用'],
  ['arguments', '工具参数不是有效的 JSON 对象'],
  ['action', '动作名称、调用标识或参数不符合要求'],
  ['format', '模型回复结构与接口约定不符'],
  ['filtered', '提供方的内容过滤中断了回复'],
])

function ModelDetail({ request: r }: { request: NonNullable<TraceEvent['model']> }) {
  return (
    <dl>
      <dt>提供方</dt>
      <dd>{r.destination === 'local' ? '本地' : r.destination || '未记录'}</dd>
      <dt>模型</dt>
      <dd>{r.model}</dd>
      <dt>用途</dt>
      <dd>{actionNames[r.purpose] ?? (r.purpose === 'decision' ? '决策' : r.purpose)}</dd>
      <dt>尝试</dt>
      <dd>第 {r.attempt} 次</dd>
      {r.action && (
        <>
          <dt>动作</dt>
          <dd>{actionNames[r.action] ?? r.action}</dd>
        </>
      )}
      {r.reasoningEffort && (
        <>
          <dt>推理强度</dt>
          <dd>{r.reasoningEffort}</dd>
        </>
      )}
      <dt>用量</dt>
      <dd>
        输入 {r.inputTokens ?? '未记录'} / 输出 {r.outputTokens ?? '未记录'} tokens
      </dd>
      {r.destination !== '本机直连' && r.usageReason && missing(r) && <dd>{missing(r)}</dd>}
      {r.destination === '本机直连' && (
        <>
          <dt>费用</dt>
          <dd>{costLabel(r)}</dd>
        </>
      )}
      {r.messageSeqs.length > 0 && (
        <>
          <dt>引用消息</dt>
          <dd>{r.messageSeqs.map((seq) => '#' + seq).join('、')}</dd>
        </>
      )}
      {r.errorCode && (
        <>
          <dt>错误码</dt>
          <dd>{r.errorCode}</dd>
          {r.errorCode === 'TIMEOUT' && (
            <>
              <dt>原因</dt>
              <dd>等待模型响应超时，可在提供方高级设置中调整时限。</dd>
            </>
          )}
          {r.errorCode === 'MODEL_NETWORK' && (
            <>
              <dt>原因</dt>
              <dd>模型网络连接失败或响应中断。</dd>
            </>
          )}
          {r.errorCode === 'UNAVAILABLE' && (
            <>
              <dt>原因</dt>
              <dd>模型服务或本机调用通道暂时不可用。</dd>
            </>
          )}
          {r.responseIssue && responseIssues.has(r.responseIssue) && (
            <>
              <dt>解析原因</dt>
              <dd>{responseIssues.get(r.responseIssue)}</dd>
            </>
          )}
        </>
      )}
    </dl>
  )
}

function Relations({
  chosen,
  records,
  select,
}: {
  chosen: TraceEvent
  records: Map<string, TraceEvent>
  select: (event: TraceEvent) => void
}) {
  const upstream = chosen.refs ?? []
  const downstream = Array.from(records.values()).filter((event) => event.refs?.includes(chosen.id))
  const seq = chosen.message?.seq
  const inputs =
    seq !== undefined
      ? Array.from(records.values()).filter((e) => e.segment === chosen.segment && e.model?.messageSeqs?.includes(seq))
      : []
  // Codex exposes turn membership, but no individual model request IDs.
  const sameTurn =
    (chosen.message || chosen.isTool) && chosen.entry && chosen.turn
      ? Array.from(records.values()).filter(
          (e) =>
            e.turn === chosen.turn &&
            e.id !== chosen.id &&
            (e.kind === 'native' || (chosen.message && (e.message || e.isTool))) &&
            e.entry?.agent === chosen.entry?.agent,
        )
      : []
  if (!upstream.length && !downstream.length && !inputs.length && !sameTurn.length) return null
  function link(event: TraceEvent, relation: string) {
    const delta = upstream.includes(event.id) ? relationTiming(event, chosen) : relationTiming(chosen, event)
    return (
      <button key={event.id} onClick={() => select(event)}>
        <span>
          {relation !== event.title && relation + ' · '}
          {name(event)}
        </span>
        <small>
          {event.message || chosen.message || event.kind === 'native' ? event.status : (delta?.label ?? '间隔未记录')}
        </small>
        <ChevronRight />
      </button>
    )
  }
  return (
    <div className="trace-relations">
      <strong>{sameTurn.length ? '同轮交互' : '关联事件'}</strong>
      {sameTurn.map((event) => link(event, event.title))}
      {inputs.map((event) => link(event, '引用消息'))}
      {upstream.map((id) => {
        const related = records.get(id)
        return related ? (
          link(
            related,
            related.kind === 'model'
              ? chosen.message
                ? '生成回复'
                : '发起请求'
              : related.kind === 'permission'
                ? '授权'
                : '上游',
          )
        ) : (
          <p key={id}>上游记录不可用</p>
        )
      })}
      {downstream.map((event) =>
        link(event, event.kind === 'model' ? '引用结果' : event.kind === 'permission' ? '授权' : '下游'),
      )}
    </div>
  )
}
