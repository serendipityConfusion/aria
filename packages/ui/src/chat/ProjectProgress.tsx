import { Output } from './Output'
import { ScratchReview } from './ScratchReview'
import { useState } from 'react'
import type { FileWritePreview, ProjectCommand, ProjectStatus } from '@aria/contracts'
import { ExecutionResults, type Results } from '../trace/ExecutionResults'
import { discrepancies } from '../trace/evidence'
import { api } from '../api'
import { WritePreview } from '../Devices'

const kinds = { test: '测试', build: '构建', check: '检查' }
const outcome = {
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  stopped: '已停止',
  unknown: '结果未知',
  pending: '等待回执',
}
function timestamp(ms: number) {
  return new Date(ms).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}
function Receipt({
  id,
  item,
  busy,
  stale,
  inspect,
}: {
  inspect: (() => void) | undefined
  id: string
  item: ProjectCommand
  busy: boolean
  stale: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const [output, setOutput] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  async function toggle() {
    setExpanded(!expanded)
    if (expanded || output !== undefined || loading) return
    await read()
  }
  async function read() {
    setLoading(true)
    setFailed(false)
    try {
      const receipt = await api<{ output: string }>(`conversations/${id}/commands/${item.id}/receipt`, {})
      setOutput(receipt.output)
    } catch {
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }
  return (
    <section className="project-receipt">
      <div>
        <code>{item.command}</code>
        <span data-state={item.state}>{item.result ?? (busy ? '等待确认或执行中' : '未收到结果')}</span>
      </div>
      <div className="project-meta">
        {item.completedAt && (
          <time dateTime={new Date(item.completedAt).toISOString()}>{timestamp(item.completedAt)}</time>
        )}
        {stale && <span>变更前</span>}
        {inspect && (
          <button type="button" onClick={inspect}>
            查看链路
          </button>
        )}
        {item.id && item.result && (
          <button aria-expanded={expanded} onClick={() => void toggle()}>
            {expanded ? '收起回执' : '查看回执'}
          </button>
        )}
      </div>
      {expanded &&
        (failed ? (
          <p role="alert">
            无法读取回执，请检查当前任务和目录授权。
            <button type="button" onClick={() => void read()}>
              重新读取回执
            </button>
          </p>
        ) : (
          <Output text={output ?? '正在读取回执…'} />
        ))}
    </section>
  )
}

export function ProjectProgress({
  id,
  openProject,
  refreshProject,
  updateProject,
  status,
  taskState,
  modify = false,
  busy,
  results,
}: {
  openProject: ((view: 'checkpoint' | 'rollback') => void) | undefined
  refreshProject: () => void
  updateProject: (next: ProjectStatus) => void
  results: Results
  id: string
  taskState: NonNullable<import('@aria/contracts').ChatSnapshot['task']>['status'] | undefined
  modify?: boolean
  status: ProjectStatus
  busy: boolean
}) {
  const [removed, setRemoved] = useState<string[]>([])
  const [preview, setPreview] = useState<{ id: string; value: FileWritePreview }>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const changes = status.changes.filter((c) => !removed.includes(c.id))
  const plan = status.plan
  const active = taskState === 'running'
  const phase = active
    ? '当前步骤'
    : taskState === 'failed'
      ? '失败时待完成'
      : taskState === 'cancelled'
        ? '已中止 · 待完成'
        : taskState === 'waiting_device'
          ? '等待设备'
          : taskState === 'waiting_input'
            ? '等待继续'
            : '未标记完成'
  const undone = status.changes.some((c) => removed.includes(c.id))
  const check = status.lastCheck
  const pendingCheck = undone || status.needsCheck || check?.stale
  const commands = [...status.commands]
  for (const item of [check, status.failedCheck]) {
    if (item && !commands.some((c) => c.id === item.id)) commands.push(item)
  }
  const failure =
    !pendingCheck && status.failedCheck && status.failedCheck.id !== check?.id ? status.failedCheck : undefined
  const state = check?.state === 'pending' && !busy ? 'unknown' : check?.state
  async function act(change: string, op: 'preview' | 'undo') {
    setError('')
    setPending(true)
    try {
      const value = await api<FileWritePreview>(`conversations/${id}/changes/${change}/${op}`, {})
      if (op === 'preview') setPreview({ id: change, value })
      else {
        setRemoved((list) => [...list, change])
        setPreview(undefined)
        if (openProject) refreshProject()
      }
    } catch {
      setError(
        op === 'undo'
          ? '无法撤销。请检查文件是否又被修改、目录授权是否有效，以及任务是否已结束。'
          : '无法读取变更，请检查目录授权。',
      )
    } finally {
      setPending(false)
    }
  }
  const reverted = status.changes
    .filter((c) => removed.includes(c.id))
    .map((c) => c.callId)
    .filter(Boolean)
  const files = [...new Set(status.runSummary?.writes)]
  const compact = !busy && !undone && !!openProject && files.length > 0
  const foldReceipts =
    compact &&
    results.items.every(
      (item) => item.command || (item.operation === 'file' && item.row.state === 'succeeded' && !item.undone),
    ) &&
    !discrepancies(results.answer, results.items).length
  const evidence = (
    <ExecutionResults
      results={
        undone
          ? {
              ...results,
              items: results.items.map((i) =>
                i.row.callId && reverted.includes(i.row.callId) ? { ...i, undone: true } : i,
              ),
            }
          : results
      }
      undone={undone}
    />
  )
  if (!status.runSummary && !status.batches?.length && !plan && !changes.length && !commands.length && !pendingCheck)
    return evidence
  const details = (
    <>
      {!busy && status.runSummary && !compact && (
        <details>
          <summary>
            任务汇总 · 写回 {status.runSummary.writes.length} 项 · 验证 {status.runSummary.checks} 次 · 失败或未知{' '}
            {status.runSummary.failures} 次
          </summary>
          <p>本轮仍保留的写回记录 · {status.runSummary.writes.join('、') || '无'}</p>
          <p>
            {pendingCheck
              ? '文件已变更，仍需验证'
              : failure || state === 'failed'
                ? '仍有失败待处理'
                : state === 'succeeded'
                  ? '最近一次验证通过'
                  : '尚无成功验证回执'}
          </p>
          {plan && plan.completed < plan.steps.length && (
            <p>计划中未标记完成 · {plan.steps.slice(plan.completed).join('、')}</p>
          )}
        </details>
      )}
      {compact && status.runSummary && (
        <p>
          验证 {status.runSummary.checks} 次 · 失败或未知 {status.runSummary.failures} 次
        </p>
      )}
      {status.shellLogs?.map((log, i) => (
        <Receipt
          key={log.id}
          id={id}
          item={{
            id: log.id,
            stale: false,
            command: i === 0 ? '最近的目录 Shell' : '目录 Shell',
            result: (log.timedOut ? '超时' : '退出码 ' + log.exitCode) + (log.truncated ? ' · 输出已截断' : ''),
            state: log.exitCode === 0 && !log.timedOut ? 'succeeded' : 'failed',
          }}
          busy={busy}
          stale={false}
          inspect={undefined}
        />
      ))}
      {status.batches
        ?.filter((batch) => batch.applied)
        .map((batch) => (
          <ScratchReview key={batch.id} id={id} batch={batch} busy={busy} modify={modify} update={updateProject} />
        ))}
      {plan && (
        <>
          <strong>
            执行计划 · {plan.completed}/{plan.steps.length}
          </strong>
          <ol>
            {plan.steps.map((step, i) => (
              <li key={i} aria-current={i === plan.completed && active ? 'step' : undefined}>
                {i < plan.completed ? '✓ ' : ''}
                {step}
                {!!plan.dependencies?.[i]?.length && <small> · 依赖步骤 {plan.dependencies[i]!.join('、')}</small>}
              </li>
            ))}
          </ol>
        </>
      )}
      {commands.map((item, i) => {
        const row = results.items.find((r) => r.command?.id === item.id)?.row
        return (
          <Receipt
            key={item.id ?? i}
            item={item}
            id={id}
            busy={busy}
            stale={undone || item.stale}
            inspect={row ? () => results.inspect(row) : undefined}
          />
        )
      })}
      {!!changes.length && (
        <details open={preview !== undefined || undefined}>
          <summary>{changes.length} 次文件变更</summary>
          {changes.map(({ name, id: change }, i) => (
            <section key={change}>
              <div>
                <button
                  disabled={pending}
                  onClick={() => (preview?.id === change ? setPreview(undefined) : void act(change, 'preview'))}
                >
                  {name} · {preview?.id === change ? '收起差异' : '查看差异'}
                </button>
                {preview?.id === change && changes.findIndex((c) => c.name === name) === i && (
                  <button disabled={busy || pending} onClick={() => void act(change, 'undo')}>
                    {preview.value.before === null ? '撤销新建' : '撤销此次修改'}
                  </button>
                )}
              </div>
              {preview?.id === change && (
                <>
                  {changes.findIndex((c) => c.name === name) !== i ? (
                    <p>请先撤销此文件较新的修改。</p>
                  ) : (
                    busy && <p>任务结束后可撤销。</p>
                  )}
                  <WritePreview preview={preview.value} />
                </>
              )}
            </section>
          ))}
        </details>
      )}
    </>
  )
  return (
    <section className="project-progress" aria-label="项目执行">
      {compact && (
        <div className="work-actions task-changes">
          <div>
            <strong>已修改 {files.length} 个文件</strong>
            <p>
              {files.slice(0, 3).join('、')}
              {files.length > 3 ? ' 等' : ''}
            </p>
          </div>
          <button aria-haspopup="dialog" onClick={() => openProject('checkpoint')}>
            查看变更
          </button>
          <button aria-haspopup="dialog" onClick={() => openProject('rollback')}>
            撤销本轮
          </button>
        </div>
      )}
      {plan && plan.steps.length > 0 && (
        <div className="plan-meter">
          <progress aria-label="计划进度" value={plan.completed} max={plan.steps.length} />
          <small>
            已完成 {plan.completed} · 剩余 {plan.steps.length - plan.completed} 步
          </small>
          {plan.steps[plan.completed] && (
            <b>
              {phase} · {plan.steps[plan.completed]}
            </b>
          )}
        </div>
      )}
      {!foldReceipts && evidence}
      {status.batches
        ?.filter((batch) => !batch.applied)
        .map((batch) => (
          <ScratchReview key={batch.id} id={id} batch={batch} busy={busy} modify={modify} update={updateProject} />
        ))}
      {(pendingCheck || check || changes.length > 0) && (
        <header className="project-verdict" role="status">
          <strong data-state={pendingCheck ? 'pending' : failure ? 'failed' : state}>
            {pendingCheck
              ? '待验证'
              : failure
                ? '仍有验证未通过'
                : check?.check && state
                  ? kinds[check.check] + '命令' + outcome[state]
                  : '尚未验证'}
          </strong>
          {pendingCheck ? (
            compact ? null : (
              <span>文件已变更，请重新验证</span>
            )
          ) : (
            check?.completedAt && <span>最近验证 · {timestamp(check.completedAt)}</span>
          )}
        </header>
      )}
      {!busy && !pendingCheck && state !== 'unknown' && (failure || state === 'failed') && (
        <p>请查看失败命令的回执，修复后用「只测试」重新验证。{compact && '若要放弃改动，可先查看变更再撤销本轮。'}</p>
      )}
      {!busy && !pendingCheck && state === 'unknown' && (
        <p>未确认命令结果，请先核对执行记录和文件状态，避免重复运行。</p>
      )}
      {failure && (
        <p>
          尚未重测成功的命令：<code>{failure.command}</code>
        </p>
      )}
      {compact ? (
        <details className="task-records">
          <summary>
            执行详情{status.runSummary?.failures ? ' · 失败或未知 ' + status.runSummary.failures + ' 次' : ''}
          </summary>
          {foldReceipts && evidence}
          {details}
        </details>
      ) : (
        details
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
