import { recordUsage } from '../usage-metric'
import { workflows } from '@aria/contracts/workflows'
import { ArrowUpRight, Bookmark, CalendarClock, CircleHelp, Clock3, FolderOpen, Mail, Plus, Server } from 'lucide-react'
import { PendingItems, type Personal } from '../plugins/memory'
import { Welcome } from '../Welcome'
import type { SpacePage } from '../space'

const prompts = [
  { icon: Clock3, title: '世界时钟', text: '伦敦现在几点？' },
  { icon: Mail, title: '润色邮件', text: '帮我润色邮件' },
  { icon: CircleHelp, title: '了解一个知识点', text: '为什么天空是蓝色的？' },
]

const scenarios = [
  { id: 'files', icon: FolderOpen, title: '读文件', text: '读一下授权目录里的周报，把待办整理出来' },
  {
    id: 'calendar',
    icon: CalendarClock,
    title: '建日程',
    text: '明天下午两点到五点找 30 分钟，安排周报复盘',
  },
  { id: 'memory', icon: Bookmark, title: '记住偏好', text: '我习惯先看结论，再看具体细节。' },
] as const

export type ScenarioId = (typeof scenarios)[number]['id']

export function ScenarioPrompts({
  fill,
  disabled,
  available,
  openDirectory,
  directorySelected,
  templatesOnly = false,
}: {
  fill: (value: string) => void
  disabled?: boolean
  available: Partial<Record<ScenarioId, boolean>>
  openDirectory?: () => void
  directorySelected?: boolean
  templatesOnly?: boolean
}) {
  const templates = workflows.filter((w) => available[w.requires])
  const list = scenarios.filter((s) => available[s.id])
  if (!list.length) return null
  return (
    <>
      {!templatesOnly && (
        <>
          <p>
            点一个示例填入输入框，按回车发送。需要授权或写入时会先请你确认。
            {available.memory && '回复下方点书签可保存到个人记忆。'}
          </p>
          <div className="prompts scenarios">
            {list.map((s) => (
              <button
                key={s.id}
                disabled={disabled}
                onClick={() => {
                  fill(s.text)
                  if (s.id === 'files' && !directorySelected) openDirectory?.()
                }}
              >
                <span>
                  <s.icon />
                  {s.title}
                  <ArrowUpRight />
                </span>
                {s.text}
              </button>
            ))}
          </div>
        </>
      )}
      {!!templates.length && (
        <details className="workflow-templates">
          <summary>工作流模板</summary>
          <div>
            {templates.map((template) => (
              <button
                disabled={disabled}
                key={template.id}
                title={template.text}
                onClick={() => {
                  recordUsage('template')
                  fill(template.text)
                  if (template.requires === 'files' && !directorySelected) openDirectory?.()
                }}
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
  profile,
  remote,
  localCore,
  demo,
  sending,
  send,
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
  profile: string
  remote: boolean
  localCore: boolean
  demo: boolean
  sending: boolean
  send: (value: string) => Promise<void>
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
    <Welcome>
      <PendingItems personal={personal} open={() => openPage('personal')} />
      {loading ? (
        <p role="status">正在读取默认模型…</p>
      ) : noModel ? (
        <>
          <p>
            {profile === 'unavailable'
              ? '默认模型不可用，请在左下角重新选择或清除默认模型。'
              : remote
                ? '服务器未设置默认模型，请选择可用模型或联系管理员。'
                : localCore
                  ? '请先选择或添加本机模型，也可以登录服务器使用远端工作区。'
                  : '尚未设置默认模型，请选择模型或前往提供方管理。'}
          </p>
          <div className="workspace-actions">
            {!remote && (
              <button className="primary" onClick={() => openPage('models')}>
                <Plus />
                提供方管理
              </button>
            )}
            {localCore && (
              <button onClick={() => openPage('workspace')}>
                <Server />
                {remote ? '账号与服务器' : '登录服务器'}
              </button>
            )}
          </div>
          {localCore && !remote && (
            <ScenarioPrompts templatesOnly fill={fill} disabled={sending} available={{ files, calendar }} />
          )}
        </>
      ) : localCore ? (
        remote ? null : (
          <ScenarioPrompts
            fill={fill}
            disabled={sending}
            available={{ files, calendar, memory: personal.enabled }}
            openDirectory={openDirectory}
            directorySelected={directorySelected}
          />
        )
      ) : (
        <>
          <p>
            {demo ? (
              <>
                试试下面的示例，或
                <button className="demo-preview" disabled={sending} onClick={() => void send('演示 Markdown')}>
                  预览 Markdown 回复
                </button>
              </>
            ) : (
              '告诉我你的目标，或从下面的例子开始。'
            )}
          </p>
          <div className="prompts">
            {prompts
              .filter((p) => (clock || p.icon !== Clock3) && (writing || p.icon !== Mail))
              .map((p) => (
                <button key={p.title} disabled={sending} onClick={() => void send(p.text)}>
                  <span>
                    <p.icon />
                    {p.title}
                    <ArrowUpRight />
                  </span>
                  {p.text}
                </button>
              ))}
          </div>
        </>
      )}
    </Welcome>
  )
}
