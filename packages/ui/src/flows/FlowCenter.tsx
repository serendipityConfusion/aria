import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import {
  inputFor,
  template,
  totals,
  type Flow,
  type Board,
  type Experience,
  type Template,
} from '@aria/contracts/workflows'
import { api } from '../api'
import { backdrop } from '../dialog'
import { schedule, board, roles, receipt } from './runner'
import { Editor, Budgets, sample, type Limits } from './Editor'
import { ProjectNotes } from './ProjectNotes'
import './flows.css'

const states = {
  confirm: '待确认',
  queued: '排队中',
  running: '执行中',
  paused: '已暂停',
  check: '待核对',
  done: '已完成',
}
function Task({
  r,
  act,
  visit,
  project,
  reuse,
  read,
}: {
  r: Flow
  act: (v: unknown) => void
  visit: (id: string) => void
  project: string
  reuse: () => void
  read: () => void
}) {
  const [limits, set] = useState<Limits>()
  const i = r.results.length
  const stage = r.template.stages[i]
  const usage = totals(r)
  const input = stage ? inputFor(r) : ''
  const tooLong = stage?.role === 'skill' && input.length > 32000
  const automatic = r.template.stages.slice(i + 1)
  const stop = automatic.findIndex((s) => s.confirm)
  if (stop >= 0) automatic.splice(stop)
  const action = (action: string) => act({ action, id: r.id, index: i })
  return (
    <article data-flow={r.id} tabIndex={-1}>
      <div className="flow-row">
        <strong>{r.template.name}</strong>
        <span>
          {states[r.status]} · {i}/{r.template.stages.length}
        </span>
      </div>
      <small>
        {usage.tokens} Token · {r.targets.some((t) => !t.rate) ? '部分单价未设，已知费用' : '估算费用'}{' '}
        {usage.cost.toFixed(5)}
        {usage.unknown ? ' · ' + usage.unknown + ' 笔用量未知' : ''}
      </small>
      {r.results.map((result, n) => (
        <details key={n}>
          <summary>
            阶段 {n + 1} · {roles[r.template.stages[n]!.role]} · {result.tokens ?? '未知'} Token
          </summary>
          <small>
            {r.targets[n]?.label} ·{' '}
            {result.tokens === null || !r.targets[n]?.rate
              ? '费用未知'
              : '估算 ' + ((result.tokens * r.targets[n]!.rate) / 1e6).toFixed(5)}
          </small>
          <pre>{result.text}</pre>
          {result.conversation && <button onClick={() => visit(result.conversation!)}>查看来源对话</button>}
          {project && (
            <button onClick={() => act({ action: 'remember', id: r.id, index: n, project })}>保存为当前项目经验</button>
          )}
        </details>
      ))}
      {stage && (
        <>
          <p>
            {roles[stage.role]} {stage.skill} {r.targets[i]?.skillVersion} → {r.targets[i]?.label}
          </p>
          {!i && r.noteSource && <small>引用经验 · {r.noteSource}</small>}
          <details open={r.status === 'confirm'}>
            <summary>将发送的任务和资料</summary>
            <pre>{input}</pre>
          </details>
          {tooLong && <p role="alert">技能输入超过 32000 字，请调整引用后重新创建。</p>}
          {!!automatic.length && (
            <details open={r.status === 'confirm' || r.status === 'paused'}>
              <summary>确认后还会自动发送 {automatic.length} 个阶段</summary>
              {automatic.map((s, n) => (
                <div key={n}>
                  <small>
                    阶段 {i + n + 2} · {roles[s.role]} → {r.targets[i + n + 1]?.label} ·{' '}
                    {s.needs.length ? '引用阶段 ' + s.needs.map((k) => k + 1).join('、') : '无引用'}
                  </small>
                  <pre>{r.prompts[i + n + 1]}</pre>
                </div>
              ))}
            </details>
          )}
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
                  act({
                    action: 'limits',
                    id: r.id,
                    index: i,
                    minutes: limits.minutes,
                    tokens: limits.tokens,
                    cost: limits.cost,
                  })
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
export function FlowCenter({
  directory,
  appendNote,
  target,
  report,
  opened,
  projectVersion,
  project,
  select,
}: {
  directory: { alias: string; path: string } | undefined
  appendNote: (text: string) => string
  target: string | Template
  report: (board: Board) => void
  opened: number
  projectVersion: number | undefined
  project: string
  select: (id: string) => void
}) {
  const [skills, available] = useState<{ id: string; name: string; version: string }[]>([])
  const [state, set] = useState<Board>()
  useEffect(() => {
    if (state) report(state)
  }, [state, report])
  const [editor, edit] = useState<{ t: Template; key: number }>()
  const [error, fail] = useState('')
  const [message, notify] = useState('')
  const [open, toggle] = useState(false)
  const noteRequest = useRef(0)
  const [notes, list] = useState<Experience[]>([])
  const [note, choose] = useState('')
  const [raw, write] = useState('')
  const [pending, confirm] = useState<unknown>()
  const [busy, lock] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (pending || error || message) dialog.current?.scrollTo(0, 0)
  }, [pending, error, message])
  function update(v: Board) {
    set((old) => (old && old.revision >= v.revision ? old : v))
  }
  useEffect(() => schedule(update, () => fail('任务中心暂时不可用，请重新打开核对。')), [])
  const append = useRef(appendNote)
  useLayoutEffect(() => {
    append.current = appendNote
  }, [appendNote])
  useLayoutEffect(() => {
    const request = ++noteRequest.current
    choose('')
    list([])
    if (!project || !open) return
    fail('')
    notify('')
    void api<Experience[]>('workflows', { action: 'notes', project, projectVersion }).then(
      (n) => {
        if (request === noteRequest.current) list(n)
      },
      () => {
        if (request === noteRequest.current) fail('请选择仍有授权的单一项目目录。')
      },
    )
    return () => {
      noteRequest.current++
    }
  }, [project, open, projectVersion])
  async function quote(id: string, keepOpen: boolean) {
    if (busy) return
    const request = noteRequest.current
    lock(true)
    fail('')
    notify('')
    try {
      const text = await api<string>('workflows', { action: 'quoteNote', id, project, projectVersion })
      if (request !== noteRequest.current || !dialog.current?.open) return
      if (typeof text !== 'string' || !text.trim()) throw Error('INVALID_MESSAGE')
      const issue = append.current(text)
      if (issue) fail(issue)
      else if (editor || keepOpen || raw) notify('已追加到对话草稿，尚未发送。关闭工作流即可查看。')
      else dialog.current.close()
    } catch {
      if (request !== noteRequest.current) return
      list([])
      choose('')
      fail('项目记忆或目录授权已变化，请重新打开工作流核对。')
    } finally {
      lock(false)
    }
  }
  function load(t: Template) {
    edit({ t, key: Date.now() })
    fail('')
    notify('')
  }
  async function act(body: unknown, run?: Flow) {
    if (busy) return
    const { action } = body as { action: string }
    if (['remove', 'forget', 'forgetTemplate'].includes(action) && body !== pending) {
      confirm(body)
      return
    }
    const scope = noteRequest.current
    confirm(undefined)
    lock(true)
    fail('')
    notify('')
    try {
      update(await (run ? receipt(run) : board({ ...(body as object), projectVersion })))
      if (action === 'start') {
        edit(undefined)
        choose('')
      }
      if (action === 'start') dialog.current?.scrollTo(0, 0)
      if (action === 'save') notify('模板已保存。')
      if (action === 'remember' || action === 'editNote' || action === 'projectNote' || action === 'forget') {
        if (scope !== noteRequest.current) return true
        const request = ++noteRequest.current
        try {
          const next = await api<Experience[]>('workflows', { action: 'notes', project, projectVersion })
          if (request !== noteRequest.current) return true
          list(next)
          choose((current) => (next.some((n) => n.id === current) ? current : ''))
          notify(
            action === 'editNote'
              ? '项目记忆已更新。已创建任务的副本保持不变。'
              : action !== 'forget'
                ? '已保存到当前项目。'
                : '已删除经验。',
          )
        } catch {
          if (request === noteRequest.current) {
            list([])
            choose('')
            fail('修改已保存，请重新打开工作流刷新项目记忆。')
          }
        }
      }
      return true
    } catch {
      fail(
        run
          ? '未找到匹配的完成回执，请先在阶段对话中处理。'
          : action === 'editNote' || action === 'forget'
            ? '无法修改，请核对项目授权或重新打开工作流读取最新内容。'
            : action === 'save'
              ? '保存失败，请使用新的模板名称并检查格式。'
              : '操作未完成，请核对预算、参数、任务状态和存储空间。',
      )
    } finally {
      lock(false)
    }
  }
  useEffect(() => {
    if (opened) {
      if (typeof target !== 'string') load(target)
      else if (target) edit(undefined)
      toggle(true)
      available([])
      void api<{ id: string; name: string; version: string }[]>('workflows/skills').then(available, () =>
        fail('读取技能失败'),
      )
      void board().then(update, () => fail('读取失败'))
    }
  }, [opened, target])
  useEffect(() => {
    if (open) {
      dialog.current?.showModal()
      if (typeof target !== 'string') {
        const prompt = dialog.current?.querySelector<HTMLTextAreaElement>('section textarea')
        prompt?.focus()
        prompt?.scrollIntoView({ block: 'center' })
      } else if (target) {
        const row = dialog.current?.querySelector<HTMLElement>('[data-flow="' + CSS.escape(target) + '"]')
        row?.focus()
        row?.scrollIntoView({ block: 'start' })
      }
    }
  }, [open, target])
  return (
    <>
      <dialog
        ref={dialog}
        className="flow-center"
        aria-label="工作流与任务中心"
        onClick={(e) => {
          if (backdrop(e)) dialog.current?.close()
        }}
        onClose={() => {
          toggle(false)
          confirm(undefined)
        }}
      >
        {open && (
          <>
            <div className="flow-row">
              <h2>工作流与任务中心</h2>
              <button aria-label="关闭工作流" onClick={() => dialog.current?.close()}>
                <X />
              </button>
            </div>
            <small>
              仅本机 ·
              保持助手窗口打开即可后台运行。关闭窗口可能中断当前阶段，重开后请核对。任务记录与阶段对话分别保存。
            </small>
            {error && <p role="alert">{error}</p>}
            {message && <p role="status">{message}</p>}
            {!!pending && (
              <article>
                确认删除这条记录？其他副本和阶段对话仍会保留。
                <button onClick={() => void act(pending)}>确认删除</button>
                <button onClick={() => confirm(undefined)}>取消</button>
              </article>
            )}
            <fieldset disabled={busy || !!pending}>
              <div className="flow-row">
                <button aria-pressed={!editor} onClick={() => edit(undefined)}>
                  任务中心
                </button>
                <button aria-pressed={!!editor} onClick={() => load(sample)}>
                  新建工作流
                </button>
                <label>
                  并发任务
                  <select
                    value={state?.parallel ?? 2}
                    onChange={(e) => void act({ action: 'parallel', parallel: Number(e.target.value) })}
                  >
                    {[1, 2, 3].map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                </label>
              </div>
              <details>
                <summary>我的模板 · {state?.templates.length ?? 0}　导入 / 导出</summary>
                {state?.templates.map((t) => (
                  <div key={t.name} className="flow-row">
                    <button onClick={() => load(t)}>{t.name}</button>
                    <button onClick={() => write(JSON.stringify(t, null, 2))}>导出 JSON</button>
                    <button onClick={() => void act({ action: 'forgetTemplate', name: t.name })}>删除模板</button>
                  </div>
                ))}
                <small>导出仅含模板定义，分享前检查指令中的敏感内容。粘贴 JSON 可导入编辑，不会自动执行。</small>
                <textarea
                  value={raw}
                  aria-label="模板 JSON"
                  maxLength={100000}
                  onChange={(e) => write(e.target.value)}
                />
                <button
                  onClick={() => {
                    try {
                      load(template(JSON.parse(raw)))
                    } catch {
                      fail('模板格式无效，请检查版本、参数和依赖顺序。')
                    }
                  }}
                >
                  导入编辑
                </button>
              </details>
              {project ? (
                <ProjectNotes
                  key={JSON.stringify([project, projectVersion])}
                  save={async (category, text) => !!(await act({ action: 'projectNote', project, category, text }))}
                  edit={async (id, text) => !!(await act({ action: 'editNote', id, text, project }))}
                  quote={quote}
                  directory={[directory?.alias, directory?.path].filter(Boolean).join(' / ')}
                  notes={notes}
                  note={note}
                  set={choose}
                  forget={(id) => void act({ action: 'forget', id, project })}
                />
              ) : (
                <small>打开已授权单个目录的对话可保存和引用项目经验。</small>
              )}
              {editor ? (
                <Editor key={editor.key} initial={editor.t} skills={skills} act={act} note={note} project={project} />
              ) : (
                <>
                  {!state?.runs.length && <p>还没有任务。新建工作流可从规划、执行、评审三阶段开始。</p>}
                  {state?.runs.map((r) => (
                    <Task
                      key={r.id}
                      r={r}
                      project={project}
                      act={act}
                      reuse={() => load(r.template)}
                      visit={(id) => {
                        dialog.current?.close()
                        select(id)
                      }}
                      read={() => void act({}, r)}
                    />
                  ))}
                </>
              )}
            </fieldset>
          </>
        )}
      </dialog>
    </>
  )
}
