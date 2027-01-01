import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, MessageCircle, Plus, Workflow, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { FlowTask } from './FlowTask'
import { stageKey, template, type Flow, type Board, type Experience, type Template } from '@aria/contracts/workflows'
import { api, localCore, remote } from '../api'
import { backdrop } from '../dialog'
import { schedule, board, receipt } from './runner'
import { blank, Editor, sample } from './Editor'
import { ProjectNotes } from './ProjectNotes'
import './flows.css'

export type TaskTarget = 'list' | 'new' | 'notes' | { id: string } | { edit: Flow } | Template
export function TaskCenter({
  children,
  navigate,
  create,
  sending,
  directory,
  appendNote,
  target,
  state,
  update,
  projectVersion,
  project,
  select,
}: {
  directory: { alias: string; path: string } | undefined
  appendNote: (text: string) => string
  target: TaskTarget | undefined
  children: ReactNode
  navigate: (target?: TaskTarget) => void
  create: () => void
  sending: boolean
  state: Board | undefined
  update: (board: Board) => void
  projectVersion: number | undefined
  project: string
  select: (id: string) => void
}) {
  const [skills, available] = useState<{ id: string; name: string; version: string }[]>([])
  const local = localCore && !remote
  const editing = typeof target === 'object' && 'edit' in target ? target.edit : undefined
  const editor = typeof target === 'object' && 'stages' in target ? target : editing?.template
  const detail = typeof target === 'object' && 'id' in target ? target.id : undefined
  const run = state?.runs.find((r) => r.id === detail)
  const [error, fail] = useState('')
  const [message, notify] = useState('')
  const open = !!target
  const noteRequest = useRef(0)
  const [notes, list] = useState<Experience[]>([])
  const [note, choose] = useState('')
  const [raw, write] = useState('')
  const [pending, confirm] = useState<{ body: unknown; stop: boolean }>()
  const [busy, lock] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (pending || error || message) dialog.current?.scrollTo(0, 0)
  }, [pending, error, message])
  useEffect(() => {
    if (local) return schedule(update, () => fail('多步骤任务暂时不可用，请重新打开核对。'))
  }, [local, update])
  const append = useRef(appendNote)
  const needsNotes = target === 'notes' || (!!editor && !editing)
  useLayoutEffect(() => {
    append.current = appendNote
  }, [appendNote])
  useLayoutEffect(() => {
    const request = ++noteRequest.current
    choose('')
    list([])
    if (!local || !project || !needsNotes) return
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
  }, [local, project, needsNotes, projectVersion])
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
      else if (editor || keepOpen || raw) notify('已追加到对话草稿，尚未发送。关闭任务中心即可查看。')
      else dialog.current.close()
    } catch {
      if (request !== noteRequest.current) return
      list([])
      choose('')
      fail('项目记忆或目录授权已变化，请重新打开任务中心核对。')
    } finally {
      lock(false)
    }
  }
  function load(t: Template) {
    navigate(t)
    fail('')
    notify('')
  }
  async function editStages(current: Flow) {
    if (busy) return
    fail('')
    notify('')
    if (current.status !== 'queued' && (current.status !== 'running' || current.pause)) {
      navigate({ edit: current })
      return
    }
    lock(true)
    try {
      const next = await board({ action: 'pause', ...stageKey(current) })
      update(next)
      const paused = next.runs.find((r) => r.id === current.id)
      if (paused && dialog.current?.open) navigate({ edit: paused })
    } catch {
      fail('阶段状态已变化，请核对当前进度再编辑。')
    } finally {
      lock(false)
    }
  }
  async function act(body: unknown, run?: Flow) {
    if (busy) return
    const { action, stop } = body as { action: string; stop?: boolean }
    const terminate = action === 'reject' && stop === true
    if ((terminate || ['remove', 'forget', 'forgetTemplate'].includes(action)) && body !== pending?.body) {
      confirm({ body, stop: terminate })
      return
    }
    const scope = noteRequest.current
    confirm(undefined)
    lock(true)
    fail('')
    notify('')
    try {
      const next = await (run ? receipt(run) : board({ ...(body as object), projectVersion }))
      update(next)
      if (action === 'start' || action === 'replay') {
        if (dialog.current?.open && next.runs[0]) navigate({ id: next.runs[0].id })
        choose('')
      }
      if (action === 'edit' && editing && dialog.current?.open) {
        navigate({ id: editing.id })
        notify('已保存阶段调整。')
      }
      if (action === 'remove' && dialog.current?.open) navigate('list')
      if (action === 'save') notify('模板已保存。')
      if (action === 'remember') notify('已保存到当前项目。')
      if (action === 'editNote' || action === 'projectNote' || action === 'forget') {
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
            fail('修改已保存，请重新打开任务中心刷新项目记忆。')
          }
        }
      }
      return true
    } catch {
      fail(
        run
          ? '未找到匹配的完成回执，请先在阶段对话中处理。'
          : action === 'editNote' || action === 'forget'
            ? '无法修改，请核对项目授权或重新打开任务中心读取最新内容。'
            : action === 'save'
              ? '保存失败，请使用新的模板名称并检查格式。'
              : action === 'edit' || action === 'replay'
                ? '阶段可能已变化，请返回任务详情核对最新进度、技能、预算和存储空间。'
                : action === 'accept' || action === 'reject'
                  ? '验收未保存，请重新打开任务核对当前版本和剩余空间。'
                  : '操作未完成，请核对预算、参数、任务状态和存储空间。',
      )
    } finally {
      lock(false)
    }
  }
  useEffect(() => {
    if (!open || !local) return
    void board().then(update, () => fail('读取多步骤任务失败'))
  }, [open, local, update])
  useEffect(() => {
    if (!editor || !local) return
    available([])
    void api<{ id: string; name: string; version: string }[]>('workflows/skills').then(available, () =>
      fail('读取技能失败'),
    )
  }, [editor, local])
  useLayoutEffect(() => {
    const modal = dialog.current
    if (!modal) return
    if (!target) {
      modal.close()
      return
    }
    if (!modal.open) modal.showModal()
    modal.scrollTo(0, 0)
    const focus = editor ? '.stage-editor textarea' : detail ? '[data-flow]' : 'h2'
    modal.querySelector<HTMLElement>(focus)?.focus({ preventScroll: true })
  }, [target, editor, detail])
  function back() {
    confirm(undefined)
    fail('')
    notify('')
    navigate(editing ? { id: editing.id } : editor ? 'new' : 'list')
  }
  const title =
    target === 'list'
      ? '任务中心'
      : target === 'new'
        ? '新建任务'
        : target === 'notes'
          ? '项目记忆'
          : editing
            ? '调整未执行阶段'
            : editor
              ? '多步骤任务'
              : '任务详情'
  return (
    <dialog
      ref={dialog}
      className="flow-center"
      aria-label="任务中心"
      onClick={(e) => {
        if (backdrop(e)) dialog.current?.close()
      }}
      onClose={() => {
        navigate()
        confirm(undefined)
        fail('')
        notify('')
        write('')
      }}
    >
      {open && (
        <>
          <div className="task-header">
            {target !== 'list' && (
              <button
                disabled={busy}
                aria-label={editing ? '返回任务详情' : editor ? '返回新建任务' : '返回任务列表'}
                onClick={back}
              >
                <ArrowLeft />
              </button>
            )}
            <h2 tabIndex={-1}>{title}</h2>
            {target === 'list' && (
              <button
                className="primary"
                disabled={busy || (!local && sending)}
                onClick={() => (local ? navigate('new') : create())}
              >
                <Plus />
                新建任务
              </button>
            )}
            <button aria-label="关闭任务中心" onClick={() => dialog.current?.close()}>
              <X />
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
          {message && <p role="status">{message}</p>}
          {pending && (
            <article>
              <p>
                {pending.stop
                  ? '驳回结果并终止任务？后续阶段将停止，已执行的操作不会撤销。'
                  : '确认删除这条记录？其他副本和阶段对话仍会保留。'}
              </p>
              <button onClick={() => void act(pending.body)}>{pending.stop ? '确认终止' : '确认删除'}</button>
              <button onClick={() => confirm(undefined)}>取消</button>
            </article>
          )}
          <fieldset disabled={busy || !!pending}>
            {children}
            {target === 'list' && local && (
              <div className="flow-row task-settings">
                <button onClick={() => navigate('notes')}>项目记忆</button>
                <label>
                  多步骤并发数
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
            )}
            {target === 'new' && (
              <>
                <div className="task-kinds">
                  <button
                    aria-label="普通任务"
                    aria-describedby="ordinary-task-description"
                    disabled={sending}
                    onClick={create}
                  >
                    <MessageCircle />
                    <strong>普通任务</strong>
                    <small id="ordinary-task-description">在新对话中描述需求，发送后开始。</small>
                  </button>
                  <button aria-label="多步骤任务" aria-describedby="multi-task-description" onClick={() => load(blank)}>
                    <Workflow />
                    <strong>多步骤任务</strong>
                    <small id="multi-task-description">自由增减阶段，设置模型、引用和人工验收。仅本机直连。</small>
                  </button>
                </div>
                <button className="stage-sample" onClick={() => load(sample)} aria-label="使用三阶段示例">
                  使用三阶段示例 · 规划 → 执行 → 评审
                </button>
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
              </>
            )}
            {needsNotes &&
              (project ? (
                <ProjectNotes
                  expanded={target === 'notes'}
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
              ))}
            {target === 'notes' && note && (
              <button className="primary" onClick={() => load(blank)}>
                引用并新建多步骤任务
              </button>
            )}
            {(editor || detail) && (
              <small className="task-local">
                仅本机 ·
                保持助手窗口打开即可后台运行。关闭窗口可能中断当前阶段，重开后请核对。任务记录与阶段对话分别保存。
              </small>
            )}
            {editor && (
              <Editor initial={editor} run={editing} skills={skills} act={act} note={note} project={project} />
            )}
            {detail &&
              (run ? (
                <FlowTask
                  key={run.id}
                  r={run}
                  project={project}
                  act={act}
                  reuse={() => load(run.template)}
                  edit={() => void editStages(run)}
                  source={
                    state?.runs.some((other) => other.id === run.replay?.source)
                      ? () => navigate({ id: run.replay!.source })
                      : undefined
                  }
                  visit={select}
                  read={() => void act({}, run)}
                />
              ) : (
                <p role="status">{state ? '找不到这项任务，请返回列表刷新。' : '正在读取任务…'}</p>
              ))}
          </fieldset>
        </>
      )}
    </dialog>
  )
}
