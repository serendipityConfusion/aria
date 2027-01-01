import { useLayoutEffect, useRef, useState } from 'react'
import { History, ListPlus, X } from 'lucide-react'
import {
  firstEditable,
  inputFor,
  maxStages,
  stageHistory,
  stageKey,
  totals,
  type Flow,
  type Result,
  type StageRecord,
} from '@aria/contracts/workflows'
import { Markdown } from '../Markdown'
import { flowStates } from '../chat/task-items'
import { roles } from './runner'
import { Budgets, type Limits } from './Editor'

type Props = {
  r: Flow
  act: (v: unknown) => void
  visit: (id: string) => void
  project: string
  reuse: () => void
  edit: () => void
  source: (() => void) | undefined
  read: () => void
}

function versionLabel({ index, attempt, result, feedback, pending }: StageRecord) {
  const status = feedback ? '未通过' : pending ? '待验收' : result.acceptedAt ? '人工已通过' : '已完成'
  return '阶段 ' + (index + 1) + ' · 第 ' + (attempt + 1) + ' 版 · ' + status + (result.reused ? ' · 已复用' : '')
}

function Playback({
  r,
  visit,
  act,
  records,
  position,
  select,
}: Pick<Props, 'r' | 'visit' | 'act'> & {
  records: StageRecord[]
  position: number
  select: (n?: number) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [more, setMore] = useState(false)
  const { index, attempt, result, feedback } = records[position]!
  const stage = r.template.stages[index]!
  const next = index + 1 < r.template.stages.length
  useLayoutEffect(() => {
    dialog.current?.showModal()
  }, [])
  useLayoutEffect(() => {
    dialog.current?.scrollTo(0, 0)
    setMore(false)
  }, [position])
  return (
    <dialog
      ref={dialog}
      className="stage-playback"
      aria-label="阶段回放"
      onClose={(e) => {
        e.stopPropagation()
        select()
      }}
    >
      <div className="task-header">
        <h2>
          阶段回放 · {position + 1}/{records.length}
        </h2>
        <button aria-label="关闭回放" onClick={() => dialog.current?.close()}>
          <X />
        </button>
      </div>
      <div className="flow-row playback-controls">
        <button disabled={!position} onClick={() => select(position - 1)}>
          上一条
        </button>
        <select aria-label="回放版本" value={position} onChange={(e) => select(Number(e.target.value))}>
          {records.map((row, n) => (
            <option key={n} value={n}>
              {versionLabel(row)}
            </option>
          ))}
        </select>
        <button disabled={position === records.length - 1} onClick={() => select(position + 1)}>
          下一条
        </button>
      </div>
      <small>
        查看历史不会发送请求。{roles[stage.role]} {stage.skill} {r.targets[index]?.skillVersion} ·{' '}
        {r.targets[index]?.label}
      </small>
      <section key={position}>
        <strong>当时的任务和资料</strong>
        <pre>{inputFor(r, index, attempt)}</pre>
        <strong>原始结果 · {result.tokens ?? '未知'} Token</strong>
        <Output
          result={result}
          visit={(id) => {
            select()
            visit(id)
          }}
        />
        {feedback && <p>修改或驳回意见：{feedback}</p>}
      </section>
      <section className="stage-replay">
        <strong>从阶段 {index + 1} 重新执行</strong>
        <p>新建任务并复用前序结果，原任务保持不变。确认发送后会产生新用量，结果可能不同。</p>
        {stage.role === 'skill' && <p role="alert">重新执行技能可能重复写入或触发外部操作，请先核对来源对话。</p>}
        {next && (
          <label>
            <input type="checkbox" checked={more} onChange={(e) => setMore(e.target.checked)} /> 继续执行后续{' '}
            {r.template.stages.length - index - 1} 个阶段
          </label>
        )}
        <button
          className="primary"
          onClick={() => {
            select()
            act({
              action: 'replay',
              id: r.id,
              planVersion: r.planVersion,
              from: index,
              attempt,
              continue: next && more,
            })
          }}
        >
          预览重跑任务
        </button>
      </section>
    </dialog>
  )
}

function Output({ result, visit }: { result: Result; visit: Props['visit'] }) {
  return (
    <>
      {/^\s*(?:`{3,}|~{3,})\s*mermaid\b/im.test(result.text) ? (
        <>
          <Markdown text={result.text} />
          <details>
            <summary>查看完整原文</summary>
            <pre>{result.text}</pre>
          </details>
        </>
      ) : (
        <pre>{result.text}</pre>
      )}
      {result.conversation && <button onClick={() => visit(result.conversation!)}>查看来源对话</button>}
    </>
  )
}

function Review({ r, visit, act }: Pick<Props, 'r' | 'visit' | 'act'>) {
  const [feedback, write] = useState('')
  const result = r.pendingReview!
  const index = r.results.length
  const skill = !!result.conversation
  const key = stageKey(r)
  const criteria = r.criteria?.[index]
  return (
    <section className="stage-review" aria-label="人工验收">
      <strong>阶段 {index + 1} · 请验收结果</strong>
      <p>{criteria || '结果是否符合预期？\n' + r.prompts[index]}</p>
      <small>阶段结果 · {result.tokens ?? '未知'} Token</small>
      <Output result={result} visit={visit} />
      <small>
        {skill
          ? '请核对来源对话中的工具回执。驳回将终止任务，已执行的操作不会撤销。'
          : '通过后才会采纳本次结果。退回修改时，只重做本阶段，发送前会再次确认。'}
      </small>
      <label>
        修改或驳回意见
        <textarea
          maxLength={2000}
          value={feedback}
          placeholder={skill ? '驳回前请说明原因' : '退回或驳回前请说明缺少什么、如何修正'}
          onChange={(e) => write(e.target.value)}
        />
      </label>
      <div className="stage-checks">
        <button className="primary" disabled={!!feedback.trim()} onClick={() => act({ ...key, action: 'accept' })}>
          {index === r.template.stages.length - 1 ? '验收通过并完成' : '验收通过'}
        </button>
        {!skill && (
          <button disabled={!feedback.trim()} onClick={() => act({ ...key, action: 'reject', feedback })}>
            退回修改
          </button>
        )}
        <button
          className="reject-task"
          disabled={!feedback.trim()}
          onClick={() => act({ ...key, action: 'reject', feedback, stop: true })}
        >
          驳回并终止
        </button>
      </div>
    </section>
  )
}

function automaticStages(r: Flow) {
  const index = r.results.length
  const stages = r.template.stages
  if (r.pause || (stages[index]?.reviewRequired && r.status !== 'review')) return []
  let end = index + 1
  while (end < stages.length && !stages[end]!.confirm) {
    const current = stages[end++]!
    if (current.reviewRequired) break
  }
  return stages.slice(index + 1, end)
}

export function FlowTask({ r, act, visit, project, reuse, read, edit, source }: Props) {
  const [limits, set] = useState<Limits>()
  const [position, select] = useState<number>()
  const history = stageHistory(r)
  const fixed = firstEditable(r)
  const modify = fixed < r.template.stages.length
  const key = stageKey(r)
  const i = key.index
  const stage = r.status === 'stopped' ? undefined : r.template.stages[i]
  const usage = totals(r)
  const input = stage ? inputFor(r) : ''
  const tooLong = stage?.role === 'skill' && input.length > 32000
  const automatic = automaticStages(r)
  const action = (action: string) => act({ action, ...key })
  return (
    <article data-flow={r.id} tabIndex={-1}>
      <div className="flow-row">
        <strong>{r.template.name}</strong>
        <span>
          {flowStates[r.status]} · {i}/{r.template.stages.length}
        </span>
      </div>
      <small>
        {usage.tokens} Token ·{' '}
        {r.targets.some((t, n) => !r.results[n]?.reused && !t.rate) ? '部分单价未设，已知费用' : '估算费用'}{' '}
        {usage.cost.toFixed(5)}
        {usage.unknown ? ' · ' + usage.unknown + ' 笔用量未知' : ''}
      </small>
      {r.replay && (
        <p className="replay-origin">
          重放自阶段 {r.replay.from + 1} · 第 {r.replay.attempt + 1} 版。复用的结果不计入本次用量。
          {source && <button onClick={source}>查看原任务</button>}
        </p>
      )}
      <div className="stage-tools">
        {fixed < maxStages && (
          <button onClick={edit}>
            <ListPlus />
            {modify ? '调整未执行阶段' : '追加阶段'}
          </button>
        )}
        {!!history.length && (
          <button onClick={() => select(history.length - 1)}>
            <History />
            回放结果
          </button>
        )}
      </div>
      {position !== undefined && history[position] && (
        <Playback r={r} records={history} visit={visit} act={act} position={position} select={select} />
      )}
      {r.replay && stage?.role === 'skill' && <p role="alert">重跑技能可能重复此前的操作，请核对后再发送。</p>}
      {history.map((record, row) => {
        const { result, index: n, feedback } = record
        if (record.pending) return null
        return (
          <details key={n + '-' + record.attempt} open={r.status === 'stopped' && row === history.length - 1}>
            <summary>
              阶段 {n + 1} · {roles[r.template.stages[n]!.role]}
              {feedback ? ' · 未通过' : result.acceptedAt ? ' · 人工已通过' : ''} · {result.tokens ?? '未知'} Token
              {result.reused ? ' · 已复用' : ''}
            </summary>
            <small>
              {r.targets[n]?.label} ·{' '}
              {result.tokens === null || !r.targets[n]?.rate
                ? '费用未知'
                : '估算 ' + ((result.tokens * r.targets[n]!.rate) / 1e6).toFixed(5)}
            </small>
            {r.criteria?.[n] && <p>验收要求：{r.criteria[n]}</p>}
            {feedback && <p>意见：{feedback}</p>}
            <Output result={result} visit={visit} />
            <button onClick={() => select(row)}>回放此版本</button>
            {project && !feedback && (
              <button onClick={() => act({ action: 'remember', id: r.id, index: n, project })}>
                保存为当前项目经验
              </button>
            )}
          </details>
        )
      })}
      {stage && (
        <>
          <p>
            阶段 {i + 1} · {roles[stage.role]} {stage.skill} {r.targets[i]?.skillVersion} → {r.targets[i]?.label}
          </p>
          {!i && r.noteSource && <small>引用经验 · {r.noteSource}</small>}
          <details key={i} open={r.status === 'confirm'}>
            <summary>{r.pendingReview ? '已发送的任务和资料' : '将发送的任务和资料'}</summary>
            <pre>{input}</pre>
          </details>
          {tooLong && <p role="alert">技能输入超过 32000 字，请调整引用后重新创建。</p>}
          {stage.reviewRequired && !r.pendingReview && <p>本阶段完成后将暂停，等待人工验收。</p>}
          {!!automatic.length && (
            <details open={['confirm', 'paused', 'review'].includes(r.status)}>
              <summary>
                {r.pendingReview ? '验收通过后' : '确认后'}还会自动发送 {automatic.length} 个阶段
              </summary>
              {automatic.map((s, n) => (
                <div key={n}>
                  <small>
                    阶段 {i + n + 2} · {roles[s.role]} → {r.targets[i + n + 1]?.label} ·{' '}
                    {s.needs.length ? '引用阶段 ' + s.needs.map((k) => k + 1).join('、') : '无引用'}
                    {s.reviewRequired ? ' · 完成后人工验收' : ''}
                  </small>
                  <pre>
                    {r.prompts[i + n + 1]}
                    {r.criteria?.[i + n + 1] && '\n验收要求：' + r.criteria[i + n + 1]}
                  </pre>
                </div>
              ))}
            </details>
          )}
          {r.pendingReview && <Review key={r.pendingReview.id} r={r} visit={visit} act={act} />}
          {r.reason && <p role="status">{r.reason}</p>}
          {r.conversation && <button onClick={() => visit(r.conversation!)}>打开阶段对话</button>}
          {r.status === 'check' &&
            (r.conversation ? (
              <button onClick={read}>核对并读取结果</button>
            ) : (
              <button onClick={() => action('retry')}>重新预览</button>
            ))}
          {['confirm', 'paused'].includes(r.status) && (
            <button className="primary" disabled={tooLong} onClick={() => action('approve')}>
              {r.status === 'paused' ? '恢复调度' : '确认发送并执行'}
            </button>
          )}
          {['running', 'queued'].includes(r.status) && (
            <button disabled={r.pause} onClick={() => action('pause')}>
              {r.pause ? '将在阶段结束后暂停' : '暂停调度'}
            </button>
          )}
          <button onClick={() => set(limits ? undefined : r)}>调整预算</button>
          {limits && (
            <>
              <Budgets value={limits} set={set} />
              <button
                onClick={() => {
                  act({ action: 'limits', ...key, minutes: limits.minutes, tokens: limits.tokens, cost: limits.cost })
                  set(undefined)
                }}
              >
                保存预算
              </button>
            </>
          )}
        </>
      )}
      <button onClick={reuse}>再次使用模板</button>
      {r.status !== 'running' && <button onClick={() => action('remove')}>移除任务记录</button>}
    </article>
  )
}
