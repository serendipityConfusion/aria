import { ArrowUpRight, CircleHelp, Clock3, Mail, Plus, Server } from 'lucide-react'
import { PendingItems, type Personal } from '../plugins/memory'
import { Welcome } from '../Welcome'
import type { SpacePage } from '../space'

const prompts = [
  { icon: Clock3, title: '世界时钟', text: '伦敦现在几点？' },
  { icon: Mail, title: '润色邮件', text: '帮我润色邮件' },
  { icon: CircleHelp, title: '了解一个知识点', text: '为什么天空是蓝色的？' },
]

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
  clock,
  writing,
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
  clock: boolean | undefined
  writing: boolean | undefined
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
                  : '尚未设置默认模型，请选择模型或前往模型管理。'}
          </p>
          <div className="workspace-actions">
            {!remote && (
              <button className="primary" onClick={() => openPage('models')}>
                <Plus />
                模型管理
              </button>
            )}
            {localCore && (
              <button onClick={() => openPage('workspace')}>
                <Server />
                {remote ? '账号与服务器' : '登录服务器'}
              </button>
            )}
          </div>
        </>
      ) : localCore ? null : (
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
