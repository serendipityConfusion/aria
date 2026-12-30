import { TokenCapacity } from './TokenCapacity'
import { Laptop, Pencil, Plus, Trash2 } from 'lucide-react'
import type { ConversationModel, ModelPanel } from '@aria/contracts'
import { localCore } from '../api'
import { httpWarning, localId, localProblem, localSelection } from '../local-model'
import type { LocalDraft } from '../model-drafts'

export function LocalModels({
  drafts,
  panel,
  busy,
  codex,
  currentModel,
  add,
  probe,
  use,
  publish,
  edit,
  remove,
  transfer,
}: {
  drafts: LocalDraft[]
  panel: ModelPanel
  busy: boolean
  codex: boolean
  currentModel: ConversationModel | undefined
  add: () => void
  probe: (item: LocalDraft) => void
  use: (id: string) => void
  publish: ((item: LocalDraft) => void) | undefined
  edit: (item: LocalDraft) => void
  remove: (item: LocalDraft) => void
  transfer: (item?: LocalDraft) => void
}) {
  const actions = (
    <div className="local-model-actions">
      <button disabled={busy} onClick={add}>
        <Plus />
        新增模型
      </button>
      <button className="transfer-action" disabled={busy} onClick={() => transfer()}>
        导入配置
      </button>
    </div>
  )
  return (
    <>
      {!!drafts.length && (
        <div className="model-list-heading">
          <strong>本机配置 · {drafts.length}</strong>
          {actions}
        </div>
      )}
      {!!drafts.length && <p>配置在当前客户端加密保存。测试连接仅发送固定短消息，可能产生费用。</p>}
      {!panel.localModels && (
        <p role="alert">当前服务端尚不支持本机直连。请重启新版服务并刷新页面，已保存的配置仍可使用。</p>
      )}
      {!drafts.length && (
        <div className="model-empty">
          <Laptop />
          <strong>连接第一个模型</strong>
          <p>支持 OpenAI、Anthropic 和兼容服务。配置在本机加密保存。</p>
          {actions}
          <p>保存后可测试连接，再设置新对话默认模型。测试仅发送固定短消息，可能产生费用。</p>
        </div>
      )}
      {drafts.map((item) => {
        const p = item.profile
        const selected = localSelection(item, currentModel?.id)
        const problem = localProblem(p)
        const base = panel.profiles.find((entry) => entry.id === p.id)
        const missing = !localCore && p.id && !base
        const needsKey =
          p.format !== 'codex' &&
          !p.apiKey?.trim() &&
          (!base || p.format !== base.format || p.baseUrl !== base.baseUrl || p.proxy !== base.proxy)
        return (
          <div key={item.localId} className="model-item local-draft">
            <div>
              <strong>{p.name}</strong>
              {p.format !== 'codex' && (
                <span>
                  上下文 <TokenCapacity tokens={p.contextWindow} />
                </span>
              )}
              <span>{p.format === 'codex' ? '已停用' : problem ? '仅草稿' : selected ? '当前会话' : '可直连'}</span>
              {!!item.models?.length && <span>{item.models.length + 1} 个模型</span>}
              {!localCore && item.published && base && <span>{item.models?.length ? '默认已发布' : '已发布'}</span>}
              <p>
                默认模型 · {p.model}
                {selected && selected.profile.model !== p.model && <>　当前会话 · {selected.profile.model}</>}
                {' · '}
                {p.baseUrl}
                {p.format === 'codex' && ' · Codex App Server'}
              </p>
              {item.source && (
                <p>
                  模板 · {item.source.id} {item.source.version} · {item.source.origin}
                </p>
              )}
              {problem && <p>{problem}</p>}
              {!problem && httpWarning(p.baseUrl) && <p className="http-warning">{httpWarning(p.baseUrl)}</p>}
              {!localCore && needsKey && !problem && <p>发布到服务端需填写 API Key。</p>}
              {missing && <p>原入口已删除，请编辑后另存。</p>}
            </div>
            <div>
              {!problem && (
                <>
                  <button
                    className="use-model"
                    disabled={busy || !panel.localModels || (!!selected && !item.models?.length)}
                    aria-label={'本机使用 ' + p.name}
                    onClick={() => use(localId(selected ?? item))}
                  >
                    {codex ? '查看选择项' : selected && item.models?.length ? '切换模型' : '用于当前会话'}
                  </button>
                  <button disabled={busy} aria-label={'本机测试 ' + p.name} onClick={() => probe(selected ?? item)}>
                    测试连接
                  </button>
                </>
              )}
              {publish && p.format !== 'codex' && (!item.published || missing) && (
                <button
                  className="publish-model"
                  disabled={busy || !!missing || needsKey}
                  aria-label={'发布 ' + p.name}
                  onClick={() => publish(item)}
                >
                  发布
                </button>
              )}
              {p.format !== 'codex' && (
                <button disabled={busy} aria-label={'导出配置 ' + p.name} onClick={() => transfer(item)}>
                  导出配置
                </button>
              )}
              <button
                disabled={busy}
                aria-label={(p.format === 'codex' ? '另建直连 ' : '编辑本机模型 ') + p.name}
                onClick={() => edit(item)}
              >
                <Pencil />
                {p.format === 'codex' ? '另建直连' : '编辑'}
              </button>
              <button
                disabled={busy}
                className="remove-model"
                aria-label={'删除本机模型 ' + p.name}
                onClick={() => remove(item)}
              >
                <Trash2 />
                删除
              </button>
            </div>
          </div>
        )
      })}
    </>
  )
}
