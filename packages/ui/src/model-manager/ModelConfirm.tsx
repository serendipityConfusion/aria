import type { ReactNode } from 'react'
import type { ConversationModel, ModelPanel } from '@aria/contracts'
import { localCore } from '../api'
import { SettingsDialog } from '../SettingsDialog'
import { localSelection } from '../local-model'
import { assistantName, formatLabel, label, usageText, type PendingChange } from './shared'

export const impact = (
  <p>后续请求可能发送历史对话、摘要和授权的文件内容。接收方改变会清除两位助手的工具授权并解除目录绑定。</p>
)

export function confirmTarget(
  change: PendingChange,
  config: ModelPanel,
  options: { busy: boolean; update: (change: PendingChange) => void },
): ReactNode {
  const { busy, update } = options
  const summary = (id: string | null) => config.profiles.find((p) => p.id === id)
  const describe = (id: string | null) => {
    const p = summary(id)
    return p ? label(p) + ' · ' + p.baseUrl : id === 'unconfigured' ? '未配置' : '跟随默认'
  }
  if ('item' in change) {
    const { profile: p, serverRevision } = change.item
    const old = config.profiles.find((entry) => entry.id === p.id)
    if (change.kind === 'discard')
      return (
        <p>
          仅删除本机的「{p.name}」和其中的凭据。{!localCore && '服务端配置不变。'}
        </p>
      )
    return (
      <>
        <p>
          <strong>{p.name}</strong> · {p.model} · {formatLabel(p.format)}
        </p>
        <p>
          {p.baseUrl} · {p.proxy ? '代理 ' + p.proxy : '直连'}
        </p>
        {!config.allowedOrigins.includes(new URL(p.baseUrl).origin) && (
          <p role="alert">
            该地址未获服务端放行，公网模型需配置 ARIA_ALLOWED_MODEL_ORIGINS，内网或回环地址需配置
            ARIA_ALLOWED_PRIVATE_ORIGINS。
          </p>
        )}
        {p.proxy && !config.allowedProxies.includes(new URL(p.proxy).origin) && (
          <p role="alert">代理未获服务端放行，请检查 ARIA_ALLOWED_PROXY_ORIGINS 或 ARIA_ALLOWED_PRIVATE_ORIGINS。</p>
        )}
        <p>
          确认后将配置、填写的 API Key 和代理认证发送至 {location.origin}{' '}
          并加密保存。本机副本保留。发布不会切换当前会话、助手或服务端默认模型。
        </p>
        {old && (
          <p>
            将覆盖「{label(old)}」的服务端配置。
            {serverRevision !== config.revision ? '服务端版本已变化，请核对当前入口后再确认。' : ''}
          </p>
        )}
        {old?.inUse ? (
          <>
            <p>使用中的连接变更会先发送固定短消息测试，可能产生费用。失败时保留原配置。</p>
            {!!old.conversationCount && (
              <p>此变更也会影响指定该模型的 {old.conversationCount} 个会话，历史消息可能发送至新入口。</p>
            )}
            {old.usage.some((u) => u.scope !== 'default') && impact}
          </>
        ) : (
          <p>发布后可手动选择使用范围。</p>
        )}
      </>
    )
  }
  if (change.kind === 'delete') {
    const entry = summary(change.id)!
    return (
      <>
        <p>{describe(change.id)}</p>
        <p>
          将从 Aria 服务端移除此入口及其凭据，无法撤销。现有会话和本机配置会保留。此操作不会在供应商处撤销 API Key。
        </p>
        {entry.inUse && (
          <>
            <p>以下配置将一起切换到替代模型。{usageText(entry)}。</p>
            <label>
              替代模型
              <select
                aria-label="替代模型"
                disabled={busy}
                value={change.replacementId ?? ''}
                onChange={(e) => update({ ...change, replacementId: e.target.value })}
              >
                <option value="">请选择替代模型</option>
                {config.profiles
                  .filter((p) => p.id !== change.id)
                  .map((p) => (
                    <option value={p.id} key={p.id}>
                      {label(p)}
                    </option>
                  ))}
              </select>
            </label>
            {change.replacementId && <p>替换为 {describe(change.replacementId)}</p>}
            {entry.usage?.some((use) => use.scope !== 'default') && impact}
          </>
        )}
      </>
    )
  }
  const server = config.defaults
  const main = server.main ?? config.environment.main
  const compact =
    server.compact === 'follow' ? main : (server.compact ?? (server.main ? main : config.environment.compact))
  const parent = change.kind === 'default' ? config.environment : { main, compact }
  const next = change.main ?? parent.main
  const other = change.compact === 'follow' ? next : (change.compact ?? (change.main ? next : parent.compact))
  return (
    <>
      <p>对话 · {describe(next)}</p>
      <p>压缩 · {describe(other)}</p>
    </>
  )
}

export function ModelConfirm({
  pending,
  panel,
  busy,
  currentModel,
  confirm,
  cancel,
  update,
}: {
  pending: PendingChange
  panel: ModelPanel
  busy: boolean
  currentModel: ConversationModel | undefined
  confirm: (action: PendingChange, config: ModelPanel) => Promise<void>
  cancel: () => void
  update: (change: PendingChange) => void
}) {
  const summary = (id: string | null) => panel.profiles.find((p) => p.id === id)
  return (
    <SettingsDialog
      confirm
      close={cancel}
      busy={busy}
      title={
        pending.kind === 'delete'
          ? '删除此模型入口？'
          : pending.kind === 'assistant'
            ? '更新' + assistantName + '的模型？'
            : pending.kind === 'default'
              ? '更新服务端默认模型？'
              : pending.kind === 'publish'
                ? '发布到服务端？'
                : '删除本机模型？'
      }
    >
      <div className="model-confirm">
        {confirmTarget(pending, panel, { busy, update })}
        {pending.kind === 'discard' && localSelection(pending.item, currentModel?.id) && (
          <p>当前会话正在使用此配置。删除后需要重新选择模型。</p>
        )}
        {pending.kind !== 'delete' && !('item' in pending) && impact}
        <div className="model-actions">
          <button
            disabled={busy || (pending.kind === 'delete' && summary(pending.id)?.inUse && !pending.replacementId)}
            className={pending.kind === 'delete' || pending.kind === 'discard' ? 'model-save danger' : 'model-save'}
            onClick={() => void confirm(pending, panel)}
          >
            {pending.kind === 'delete'
              ? '确认删除模型'
              : pending.kind === 'publish'
                ? '确认发布'
                : pending.kind === 'discard'
                  ? '确认删除本机模型'
                  : '确认切换'}
          </button>
          <button disabled={busy} onClick={cancel}>
            取消
          </button>
        </div>
      </div>
    </SettingsDialog>
  )
}
