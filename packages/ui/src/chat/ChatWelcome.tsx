import { useRef, useState } from 'react'
import { retiredDefaultLabel } from '../model-preferences'
import { recordUsage } from '../usage-metric'
import { workflows } from '@aria/contracts/workflows'
import { Code2, Bookmark, CalendarClock, CircleHelp, Clock3, FolderOpen, Mail, Plus, Server } from 'lucide-react'
import { PendingItems, type Personal } from '../plugins/memory'
import { Welcome } from '../Welcome'
import type { SpacePage } from '../space'

const prompts = [
  { icon: Clock3, title: '世界时钟', text: '伦敦现在几点？' },
  { icon: Mail, title: '润色邮件', text: '帮我润色邮件' },
  { icon: CircleHelp, title: '了解一个知识点', text: '为什么天空是蓝色的？' },
]

const scenarios = [
  {
    id: 'files',
    icon: FolderOpen,
    title: '读文件',
    hint: '从周报里整理待办',
    text: '读一下授权目录里的周报，把待办整理出来',
  },
  {
    id: 'calendar',
    icon: CalendarClock,
    title: '建日程',
    hint: '找半小时复盘周报',
    text: '明天下午两点到五点找 30 分钟，安排周报复盘',
  },
  { id: 'memory', icon: Bookmark, title: '记住偏好', hint: '让回答先给结论', text: '我习惯先看结论，再看具体细节。' },
] as const

export type ScenarioId = (typeof scenarios)[number]['id']

export function ScenarioPrompts({
  draft,
  fill,
  disabled,
  available,
  openDirectory,
  directorySelected,
}: {
  draft: string
  fill: (value: string) => void
  disabled?: boolean
  available: Partial<Record<ScenarioId, boolean>>
  openDirectory?: () => void
  directorySelected?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [pending, setPending] = useState<{ text: string; files: boolean; template: boolean }>()
  function apply(item: NonNullable<typeof pending>, append = false) {
    dialog.current?.close()
    if (item.template) recordUsage('template')
    fill(append ? draft + '\n' + item.text : item.text)
    if (item.files && !directorySelected) openDirectory?.()
  }
  function select(text: string, files: boolean, template = false) {
    const item = { text, files, template }
    if (!draft.trim()) return apply(item)
    setPending(item)
    dialog.current?.showModal()
  }
  const tooLong = pending && draft.length + 1 + pending.text.length > 32000
  const templates = workflows.filter((w) => available[w.requires])
  const list = scenarios
    .filter((s) => available[s.id])
    .map((s) =>
      s.id === 'files' && directorySelected
        ? {
            ...s,
            title: '了解项目',
            hint: '梳理目录与入口',
            text: '请只读查看已选目录，概括项目结构、主要入口和常用命令。',
          }
        : s,
    )
  const suggestions = list.length
    ? list
    : prompts.filter((item) => item.icon !== Clock3).map((item) => ({ ...item, id: item.title, hint: item.text }))

  return (
    <>
      <dialog ref={dialog} className="step-dialog draft-dialog" aria-label="插入提示词">
        <h2>如何处理已有草稿？</h2>
        <p>{pending?.text}</p>
        {tooLong && <p role="alert">追加后将超过 32000 字，请先缩短草稿。</p>}
        <div className="step-actions">
          <button onClick={() => dialog.current?.close()}>取消</button>
          <button disabled={disabled} onClick={() => pending && apply(pending)}>
            替换草稿
          </button>
          <button className="primary" disabled={disabled || tooLong} onClick={() => pending && apply(pending, true)}>
            追加到末尾
          </button>
        </div>
      </dialog>
      <div className="prompts scenarios">
        {suggestions.map((s) => (
          <button
            key={s.id}
            title={s.text}
            aria-label={s.title}
            aria-description={s.hint}
            disabled={disabled}
            onClick={() => select(s.text, s.id === 'files')}
          >
            <s.icon />
            {s.title}
          </button>
        ))}
      </div>
      {!!templates.length && (
        <details className="workflow-templates">
          <summary>工作流模板</summary>
          <div>
            {templates.map((template) => (
              <button
                disabled={disabled}
                key={template.id}
                title={template.text}
                onClick={() => select(template.text, template.requires === 'files', true)}
              >
                {template.title}
              </button>
            ))}
          </div>
        </details>
      )}
    </>
  )
}

export function ChatWelcome({
  personal,
  loading,
  noModel,
  chooseCodex,
  retiredDefault,
  unavailableDefault,
  openPicker,
  profile,
  remote,
  localCore,
  demo,
  sending,
  send,
  draft,
  fill,
  clock,
  writing,
  files,
  calendar,
  openDirectory,
  directorySelected,
  openPage,
}: {
  personal: Personal
  loading: boolean
  noModel: boolean
  chooseCodex: (() => void) | undefined
  retiredDefault: boolean
  unavailableDefault: string | undefined
  openPicker: () => void
  profile: string
  remote: boolean
  localCore: boolean
  demo: boolean
  sending: boolean
  send: (value: string) => Promise<void>
  draft: string
  fill: (value: string) => void
  clock: boolean | undefined
  writing: boolean | undefined
  files: boolean
  calendar: boolean
  openDirectory: () => void
  directorySelected: boolean
  openPage: (page: SpacePage) => void
}) {
  return (
    <Welcome tasks={localCore && !remote}>
      <PendingItems personal={personal} open={() => openPage('personal')} />
      {loading ? (
        <p role="status">正在读取默认模型…</p>
      ) : noModel ? (
        <>
          <p>
            {retiredDefault
              ? retiredDefaultLabel + '或清除默认模型。'
              : profile === 'unavailable'
                ? (unavailableDefault || '默认模型不可用') + '。请核对提供方后重新绑定。'
                : remote
                  ? '服务器未设置默认模型，请选择可用模型或联系管理员。'
                  : localCore
                    ? '连接模型后即可发送，草稿会保留。'
                    : '尚未设置默认模型，请选择模型或前往模型设置。'}
          </p>
          <div className="workspace-actions">
            {!remote && (
              <button className="primary" onClick={() => openPage('models')}>
                <Plus />
                {localCore ? '连接模型' : '模型设置'}
              </button>
            )}
            {profile === 'unavailable' ? (
              <button onClick={openPicker}>重新绑定默认模型</button>
            ) : (
              localCore && !remote && chooseCodex && <button onClick={chooseCodex}>选择 Codex 模型</button>
            )}
            {remote && (
              <button onClick={() => openPage('workspace')}>
                <Server />
                账号与服务器
              </button>
            )}
          </div>
          {localCore && !remote && (
            <ScenarioPrompts
              draft={draft}
              fill={fill}
              disabled={sending}
              available={{ files, calendar, memory: personal.enabled }}
              directorySelected={directorySelected}
            />
          )}
        </>
      ) : localCore ? (
        remote ? (
          <ScenarioPrompts draft={draft} fill={fill} disabled={sending} available={{}} />
        ) : (
          <ScenarioPrompts
            draft={draft}
            fill={fill}
            disabled={sending}
            available={{ files, calendar, memory: personal.enabled }}
            openDirectory={openDirectory}
            directorySelected={directorySelected}
          />
        )
      ) : (
        <div className="prompts">
          {prompts
            .filter((p) => (clock || p.icon !== Clock3) && (writing || p.icon !== Mail))
            .map((p) => (
              <button
                key={p.title}
                title={p.text}
                aria-label={p.title}
                aria-description={p.text}
                disabled={sending}
                onClick={() => void send(p.text)}
              >
                <p.icon />
                {p.title}
              </button>
            ))}
          {demo && (
            <button className="markdown-example" disabled={sending} onClick={() => void send('演示 Markdown')}>
              <Code2 />
              预览 Markdown 回复
            </button>
          )}
        </div>
      )}
    </Welcome>
  )
}
