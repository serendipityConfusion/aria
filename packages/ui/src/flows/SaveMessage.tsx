import { useLayoutEffect, useRef, useState } from 'react'
import type { ConversationFiles } from '@aria/contracts'
import { template, parameters, type Template } from '@aria/contracts/workflows'
import { backdrop } from '../dialog'
import { board } from './runner'
import { categories } from './ProjectNotes'

function project(scope: ConversationFiles | undefined) {
  if (scope?.state !== 'selected' || scope.pruned || scope.directories?.length !== 1) return
  const d = scope.directories[0]!
  return { version: scope.version, label: [d.alias, d.path].filter(Boolean).join(' / ') }
}

export function SaveMessage({
  content,
  conversation,
  scope,
  close,
  reuse,
}: {
  content: string
  conversation: string
  scope: ConversationFiles | undefined
  close: () => void
  reuse: (t: Template) => void
}) {
  const selection = useRef<[number, number] | null>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const [original] = useState(() => project(scope))
  const [note, setNote] = useState(false)
  const [category, setCategory] = useState(categories[0]!)
  const [text, write] = useState(content)
  const [name, rename] = useState('')
  const [busy, lock] = useState(false)
  const [saved, done] = useState(false)
  const [error, fail] = useState('')
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    node.querySelector('input')?.focus()
    return () => node.close()
  }, [])
  useLayoutEffect(() => {
    if (saved) dialog.current?.querySelector('button')?.focus()
  }, [saved])
  useLayoutEffect(() => {
    if (selection.current) {
      area.current?.setSelectionRange(...selection.current)
      selection.current = null
    }
  }, [text])
  const limit = note ? 2000 : 4000
  const changed = note && (!original || project(scope)?.version !== original.version)
  const issue = changed
    ? '项目目录或授权已变化，请关闭后重新选择消息。'
    : text.length > limit
      ? '内容超过 ' + limit + ' 字，请删减后保存。'
      : !text.trim()
        ? '请填写要保存的内容。'
        : ''
  let checked: Template | undefined
  let invalid = ''
  if (!note && !issue) {
    try {
      checked = template({
        version: 1,
        name: name.trim() || '未命名',
        stages: [{ role: 'execute', prompt: text, confirm: true, skill: '', needs: [] }],
      })
    } catch {
      invalid = '请检查双花括号中的参数。最多 16 个，参数名限 1–32 个文字、数字或下划线。'
    }
  }
  const params = checked ? parameters(checked) : []
  function insertParameter() {
    const el = area.current
    if (!el) return
    let i = 1
    while (params.includes('参数' + i)) i++
    const label = '参数' + i
    const start = el.selectionStart
    const next = text.slice(0, start) + '{{' + label + '}}' + text.slice(el.selectionEnd)
    el.focus()
    if (next === text) return el.setSelectionRange(start + 2, start + 2 + label.length)
    selection.current = [start + 2, start + 2 + label.length]
    fail('')
    write(next)
  }
  async function save() {
    if (busy || saved || issue || (!note && (!name.trim() || !checked))) return
    lock(true)
    fail('')
    try {
      await board(
        note
          ? { action: 'projectNote', project: conversation, projectVersion: original?.version, category, text }
          : { action: 'save', template: checked },
      )
      done(true)
    } catch {
      fail(note ? '保存失败，请核对项目授权和记忆容量。' : '保存失败，请检查模板是否重名或已达到容量上限。')
    } finally {
      lock(false)
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-label="保存消息"
      className="step-dialog message-dialog save-message"
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) close()
      }}
      onClick={(e) => {
        if (!busy && backdrop(e)) close()
      }}
    >
      <h2>保存消息</h2>
      {saved ? (
        <>
          <p role="status">
            {note
              ? '已保存到「' + original?.label + '」。下次在「项目记忆」中选择引用。'
              : '模板「' + name.trim() + '」已保存。下次在「任务 → 新建任务 → 我的模板」中打开，选择模型后预览。'}
          </p>
          <div className="step-actions">
            {!note && checked && (
              <button
                onClick={() => {
                  close()
                  reuse(checked)
                }}
              >
                打开模板
              </button>
            )}
            <button className="primary" onClick={close}>
              完成
            </button>
          </div>
        </>
      ) : (
        <>
          <fieldset disabled={busy} onChange={() => fail('')}>
            <div className="step-presets">
              <button
                aria-pressed={!note}
                onClick={() => {
                  setNote(false)
                  fail('')
                }}
              >
                {!note && <span aria-hidden="true">✓ </span>}任务模板
              </button>
              <button
                aria-pressed={note}
                disabled={!original}
                onClick={() => {
                  setNote(true)
                  fail('')
                }}
              >
                {note && <span aria-hidden="true">✓ </span>}项目记忆
              </button>
            </div>
            {!original && <p>授权单个项目目录后可保存项目记忆。</p>}
            {note ? (
              <>
                <p>仅保存到本机项目「{original?.label}」。主动引用后才会发送，命令不会自动执行。</p>
                <label>
                  项目记忆类型
                  <select value={category} onChange={(e) => setCategory(e.target.value)}>
                    {categories.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </label>
              </>
            ) : (
              <>
                <p>
                  保存为单阶段文本模板，不带入其他消息、模型或权限。请移除敏感信息。选中文字后点「插入参数」，下次使用时再填。
                </p>
                <label>
                  模板名称
                  <input
                    maxLength={80}
                    required
                    placeholder="必填，例如旅行计划"
                    value={name}
                    onChange={(e) => rename(e.target.value)}
                  />
                </label>
              </>
            )}
            <label>
              保存内容
              <textarea ref={area} rows={6} value={text} onChange={(e) => write(e.target.value)} />
            </label>
            <div className="save-message-tools">
              {!note && (
                <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={insertParameter}>
                  插入参数
                </button>
              )}
              <small>
                {text.length} / {limit}
              </small>
            </div>
            {params.length > 0 && <p>使用时填写 · {params.join('、')}</p>}
            {(issue || invalid || error) && <p role="alert">{issue || invalid || error}</p>}
          </fieldset>
          <div className="step-actions">
            <button disabled={busy} onClick={close}>
              取消
            </button>
            <button
              className="primary"
              disabled={busy || !!issue || !!invalid || (!note && !name.trim())}
              onClick={() => void save()}
            >
              {busy ? '保存中…' : note ? '保存项目记忆' : '保存模板'}
            </button>
          </div>
        </>
      )}
    </dialog>
  )
}
