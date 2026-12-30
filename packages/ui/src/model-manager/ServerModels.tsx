import { TokenCapacity } from './TokenCapacity'
import { Check, Pencil, Trash2 } from 'lucide-react'
import type { ConversationModel, ModelEntry, ModelPanel } from '@aria/contracts'
import type { LocalDraft } from '../model-drafts'
import { formatLabel, labels, usageText } from './shared'

export function ServerModels({
  panel,
  busy,
  currentModel,
  drafts,
  use,
  test,
  edit,
  remove,
  defaults,
}: {
  panel: ModelPanel
  busy: boolean
  currentModel: ConversationModel | undefined
  drafts: LocalDraft[]
  use: (id: string) => void
  test: (p: ModelEntry, revision: number) => void
  edit: (p: ModelEntry, local?: LocalDraft) => void
  remove: (p: ModelEntry) => void
  defaults: () => void
}) {
  return (
    <>
      <div className="model-list-heading">
        <strong>已发布与内置 · {panel.profiles.length}</strong>
        <button disabled={busy} onClick={defaults}>
          配置默认模型
        </button>
      </div>
      <p>发布新模型后，选择「用于当前会话」单独切换，或在默认设置中指定助手和服务端模型。</p>
      {panel.profiles.some((p) => p.source === 'saved' && !p.usage) ? (
        <p role="alert">当前服务端版本较旧，请重启新版服务并刷新页面后再测试或删除模型。</p>
      ) : (
        panel.profiles.some((p) => p.source === 'saved') && <p>测试仅发送固定短消息，可能产生少量费用。</p>
      )}
      {[...panel.profiles]
        .sort((a, b) => Number(b.source === 'saved') - Number(a.source === 'saved'))
        .map((p) => (
          <div key={p.id} className="model-item">
            <div>
              <strong>{p.name}</strong>
              <span>
                上下文 <TokenCapacity tokens={p.contextWindow} />
              </span>
              {p.source === 'server' && <span>{p.format === 'demo' ? '内置 · 只读' : '启动配置 · 只读'}</span>}
              {panel.effective.main === p.id && (
                <span>
                  <Check />
                  助手对话
                </span>
              )}
              {panel.effective.compact === p.id && <span>助手压缩</span>}
              <p>
                {p.model} · {formatLabel(p.format)}
              </p>
              {p.source === 'saved' && <p>{p.inUse ? usageText(p) || '使用中' : '未使用'}</p>}
              {p.source === 'server' && !!p.conversationCount && <p>{p.conversationCount} 个会话指定此模型</p>}
              {p.format !== 'demo' && (
                <p>
                  {p.baseUrl} · {p.proxy ? '代理' : '直连'} · Key 已配置
                </p>
              )}
            </div>
            <div>
              <button
                className="use-model"
                disabled={busy || currentModel?.id === p.id}
                aria-label={'会话使用 ' + p.name}
                onClick={() => use(p.id)}
              >
                {currentModel?.id === p.id ? '当前会话' : '用于当前会话'}
              </button>
              {p.source === 'saved' && (
                <>
                  <button
                    disabled={busy || !p.usage}
                    aria-label={'测试连接 ' + p.name}
                    onClick={() => test(p, panel.revision)}
                  >
                    测试连接
                  </button>
                  <button
                    disabled={busy}
                    aria-label={'编辑 ' + p.name}
                    onClick={() =>
                      edit(
                        p,
                        drafts.find((d) => d.profile.id === p.id),
                      )
                    }
                  >
                    <Pencil />
                    编辑
                  </button>
                  <button
                    className="remove-model"
                    disabled={busy || !p.usage}
                    title={p.inUse ? '替换引用并删除' : '删除服务端模型'}
                    aria-label={'删除 ' + p.name}
                    onClick={() => remove(p)}
                  >
                    <Trash2 />
                    删除
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
    </>
  )
}

export function ModelHistory({ history }: { history: ModelPanel['history'] }) {
  return (
    <details>
      <summary>模型变更记录</summary>
      {!history.length && <p>暂无记录</p>}
      {history.map((item) => (
        <p key={item.revision}>
          {labels[item.event]} {item.assistantId ? (item.assistantId === 'life' ? '生活助手' : '工作助手') : ''} ·{' '}
          {new Date(item.time).toLocaleString()} · v{item.revision}
        </p>
      ))}
    </details>
  )
}
