import type { ReactNode } from 'react'
import type { ConversationModel, ModelDraft, ModelEntry, ModelPanel, ReasoningEffort } from '@aria/contracts'
import { localCore } from '../api'
import { httpWarning, localSelection } from '../local-model'
import { ModelCatalog } from '../ModelCatalog'
import { modelName } from '../local-response'
import { nativeCodex } from '../native-model'
import type { LocalDraft } from '../model-drafts'
import { identifyEndpoint, protocols, wireFormat } from '../provider-protocol'
import { defaults } from './shared'

export function ModelEditor({
  draft,
  editing,
  current,
  original,
  localKey,
  localAuth,
  panel,
  busy,
  feedback,
  efforts,
  setEfforts,
  models,
  setModels,
  patch,
  saveLocal,
  tryResponses,
  prepareResponses,
  cancel,
  canTryResponses,
  canPrepareResponses,
  currentModel,
}: {
  draft: ModelDraft
  editing: LocalDraft | undefined
  current: ModelEntry | undefined
  original: ModelDraft | undefined
  localKey: string | undefined
  localAuth: string | null | undefined
  panel: ModelPanel
  busy: boolean
  feedback: ReactNode
  efforts: Map<string, ReasoningEffort>
  setEfforts: (next: Map<string, ReasoningEffort>) => void
  models: string[]
  setModels: (next: string[]) => void
  patch: (delta: Partial<ModelDraft>) => void
  saveLocal: (profile: ModelDraft, config: ModelPanel) => Promise<void>
  tryResponses: () => Promise<void>
  prepareResponses: (format: 'openai-responses' | 'codex') => void
  cancel: () => void
  canTryResponses: boolean
  canPrepareResponses: boolean
  currentModel: ConversationModel | undefined
}) {
  const detected = identifyEndpoint(draft.baseUrl)
  const currentWire = wireFormat(draft.format)
  const endpoint = detected?.endpoint
  const service = detected?.service
  function changeFormat(format: ModelDraft['format'], root?: string) {
    const official = draft.baseUrl === defaults[draft.format].baseUrl
    const switchFamily = (draft.format === 'anthropic') !== (format === 'anthropic')
    patch({
      format,
      apiKey: '',
      ...(switchFamily && official && !root && defaults[format]),
      ...(root && { baseUrl: root }),
      ...(format === 'anthropic' && { anthropicVersion: draft.anthropicVersion ?? '2023-06-01' }),
    })
  }
  return (
    <form
      className="model-editor"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        void saveLocal(draft, panel)
      }}
    >
      <fieldset disabled={busy}>
        <legend>{editing ? '编辑本机模型' : current ? '编辑模型' : '新增模型'}</legend>
        <p>
          {localCore
            ? '配置与密钥加密保存在这台 Mac，保存后可在会话中选择。'
            : '本机保存后即可在会话中选择。只有手动发布时，才会将配置和密钥发送给 Aria 服务端。'}
        </p>
        <label>
          入口名称
          <input
            value={draft.name}
            maxLength={64}
            placeholder="例如 个人主模型"
            required
            onChange={(e) => patch({ name: e.target.value })}
          />
        </label>
        <label>
          接口格式
          <select
            aria-label="接口格式"
            value={draft.format}
            onChange={(e) => changeFormat(e.target.value as ModelDraft['format'])}
          >
            <option value="openai">OpenAI · Chat Completions</option>
            <option value="openai-responses">OpenAI Responses</option>
            {(nativeCodex || draft.format === 'codex') && <option value="codex">Codex App Server（Mac）</option>}
            <option value="anthropic">Anthropic · Messages</option>
          </select>
        </label>
        <label>
          API 根地址
          <input
            type="url"
            required
            placeholder="https://example.com/v1"
            value={draft.baseUrl}
            onChange={(e) => patch({ baseUrl: e.target.value, apiKey: '' })}
          />
        </label>
        <div className="protocol-guide" aria-live="polite">
          {detected && endpoint ? (
            <>
              <span>已识别完整接口地址，使用根地址可避免重复追加路径。</span>
              <button
                type="button"
                onClick={() => changeFormat(endpoint === currentWire ? draft.format : endpoint, detected.root)}
              >
                使用 {protocols[endpoint].name} · {detected.root}
              </button>
            </>
          ) : (
            <>
              <span>
                {service && service.formats.includes(currentWire) ? service.name : '当前配置'} ·{' '}
                {protocols[currentWire].name} · 自动追加 {protocols[currentWire].path}
              </span>
              {service && !service.formats.includes(currentWire) && (
                <span>已识别 {service.name}，请核对接口格式。</span>
              )}
              {detected?.service?.formats
                .filter((f) => f !== currentWire)
                .map((format) => (
                  <button type="button" key={format} onClick={() => changeFormat(format, detected.root)}>
                    使用 {protocols[format].name}
                  </button>
                ))}
            </>
          )}
        </div>
        {draft.format === 'codex' && (
          <p>使用这台 Mac 上安装的 Codex CLI。填写 Responses 网关地址和供应商 API Key。该入口仅在本机使用。</p>
        )}
        {httpWarning(draft.baseUrl) && <p className="http-warning">{httpWarning(draft.baseUrl)}</p>}
        <label>
          模型名称
          <input required value={draft.model} maxLength={160} onChange={(e) => patch({ model: e.target.value })} />
        </label>
        {draft.format === 'anthropic' && (
          <label>
            Anthropic 版本
            <input
              value={draft.anthropicVersion ?? '2023-06-01'}
              required
              onChange={(e) => patch({ anthropicVersion: e.target.value })}
            />
          </label>
        )}
        <label>
          API Key
          <input
            type="password"
            autoComplete="new-password"
            maxLength={8192}
            placeholder={localKey ? '本机已有密钥，留空保留' : current ? '已配置，留空保留' : '可稍后在本地补充'}
            value={draft.apiKey ?? ''}
            onChange={(e) => patch({ apiKey: e.target.value })}
          />
        </label>
        {(current || localKey) && <p>更换接口格式、根地址或代理后须重新输入 API Key。</p>}
        <ModelCatalog
          efforts={efforts}
          setEffort={(model, effort) => {
            const next = new Map(efforts)
            if (effort) next.set(model, effort)
            else next.delete(model)
            setEfforts(next)
          }}
          profile={{ ...draft, apiKey: draft.apiKey || localKey || '' }}
          saved={editing}
          models={models}
          disabled={busy}
          update={setModels}
          makeDefault={(model) => {
            const old = modelName(draft.model)
            setModels([...new Set([...models, old])].filter((m) => m && m !== model))
            patch({ model })
          }}
        />
        <details className="model-advanced" open={!!draft.proxy || undefined}>
          <summary>{localCore ? '高级设置 · 上下文和输出' : '高级设置 · 上下文、输出和服务端代理'}</summary>
          <div className="model-limits">
            <label>
              上下文窗口
              <input
                type="number"
                min={2}
                required
                value={draft.contextWindow || ''}
                onChange={(e) => patch({ contextWindow: Number(e.target.value) })}
              />
            </label>
            <label>
              最大输出 tokens
              <input
                type="number"
                min={1}
                max={draft.contextWindow - 1}
                required
                value={draft.maxOutputTokens || ''}
                onChange={(e) => patch({ maxOutputTokens: Number(e.target.value) })}
              />
            </label>
          </div>
          {!localCore && (
            <>
              <label>
                代理地址
                <input
                  type="url"
                  placeholder="留空直连"
                  value={draft.proxy}
                  onChange={(e) => patch({ proxy: e.target.value, proxyAuth: '', apiKey: '' })}
                />
              </label>
              <p>
                {panel.allowedProxies.length
                  ? '允许的代理来源为 ' + panel.allowedProxies.join('、')
                  : '当前未放行代理，可在服务端设置 ARIA_ALLOWED_PROXY_ORIGINS。'}
              </p>
              {draft.proxy && (
                <>
                  <label>
                    代理认证
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={draft.proxyAuth ?? ''}
                      placeholder={
                        localAuth || (current?.hasProxyAuth && current.proxy === draft.proxy)
                          ? '已配置，留空保留'
                          : '用户名:密码（可选）'
                      }
                      onChange={(e) => patch({ proxyAuth: e.target.value })}
                    />
                  </label>
                  {(localAuth || (current?.hasProxyAuth && current.proxy === draft.proxy)) && (
                    <button type="button" onClick={() => patch({ proxyAuth: null })}>
                      {draft.proxyAuth === null ? '发布后清除认证' : '清除代理认证'}
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </details>
        {localCore ? (
          <p>由这台 Mac 直连模型服务，使用系统网络设置。</p>
        ) : (
          <p>本机直连使用系统网络，模型服务需允许来自 {location.origin} 的跨域请求。自定义代理在服务端生效。</p>
        )}
        {editing && localSelection(editing, currentModel?.id) && (
          <p>更改连接、密钥、预算或移除当前模型后，会话需重新确认模型。</p>
        )}
        {canPrepareResponses && draft.format === 'openai' && (
          <button type="button" onClick={() => prepareResponses('openai-responses')}>
            按当前地址配置 Responses
          </button>
        )}
        {canPrepareResponses && nativeCodex && (
          <button type="button" onClick={() => prepareResponses('codex')}>
            按当前地址配置 Codex
          </button>
        )}
        {canTryResponses && <p>可使用此入口保存的密钥向当前同源地址发送一条固定测试消息。测试不会保存或发布修改。</p>}
        {feedback}
        <div className="model-actions">
          {canTryResponses && (
            <button type="button" onClick={() => void tryResponses()}>
              {draft.format === 'codex' ? '试用 Codex' : '试用 Responses'}
            </button>
          )}
          {draft.format === 'codex' && canTryResponses && !draft.apiKey && original?.apiKey ? (
            <button
              className="model-save"
              type="button"
              onClick={() => void saveLocal({ ...draft, apiKey: original.apiKey ?? '' }, panel)}
            >
              保存到本地并沿用密钥
            </button>
          ) : (
            <button className="model-save" type="submit">
              保存到本地
            </button>
          )}
          <button type="button" onClick={cancel}>
            取消编辑
          </button>
        </div>
      </fieldset>
    </form>
  )
}
