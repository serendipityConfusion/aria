import { ContextPresets } from './TokenCapacity'
import { defaultTimeoutSeconds, maxTimeoutSeconds } from '@aria/contracts/model-timeout'
import { useId, type ReactNode } from 'react'
import type { ConversationModel, ModelDraft, ModelEntry, ModelPanel, ReasoningEffort } from '@aria/contracts'
import { localCore } from '../api'
import { httpWarning, localSelection } from '../local-model'
import { DefaultModel } from './DefaultModel'
import { ModelCatalog } from '../ModelCatalog'
import { modelName } from '../local-response'
import type { LocalDraft } from '../model-drafts'
import { identifyEndpoint, protocols } from '../provider-protocol'
import { defaults } from './shared'

const presets = [
  { name: 'OpenAI', format: 'openai', ...defaults.openai },
  { name: 'Anthropic', format: 'anthropic', ...defaults.anthropic },
  { name: 'DeepSeek', format: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash' },
  {
    name: 'Gemini',
    format: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
] as const
export function ModelEditor({
  draft,
  editing,
  current,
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
  prepareResponses: () => void
  cancel: () => void
  canTryResponses: boolean
  canPrepareResponses: boolean
  currentModel: ConversationModel | undefined
}) {
  const budgetId = useId()
  const detected = identifyEndpoint(draft.baseUrl)
  if (draft.format === 'codex') return null
  const currentWire = draft.format
  const endpoint = detected?.endpoint
  const service = detected?.service
  function makeDefault(model: string, previous = draft.model) {
    const old = modelName(previous)
    setModels([...new Set([...models, old])].filter((m) => m && m !== model))
    patch({ model })
  }
  function changeFormat(format: keyof typeof defaults, root?: string) {
    const official = draft.baseUrl === defaults[currentWire].baseUrl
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
      onInvalid={(e) => {
        if (!(e.target instanceof Element)) return
        const details = e.target.closest('details')
        if (details) details.open = true
      }}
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
            ? '选择服务后核对地址和模型，填写密钥。配置与密钥只保存在这台 Mac 上，并加密存储。'
            : '本机保存后即可在会话中选择。只有手动发布时，才会将配置和密钥发送给 Aria 服务端。'}
        </p>
        {!editing && !current && (
          <div className="model-actions model-presets" role="group" aria-label="快速接入">
            {presets.map((p) => (
              <button
                key={p.name}
                aria-pressed={
                  draft.baseUrl === p.baseUrl &&
                  draft.format === p.format &&
                  draft.name === p.name &&
                  draft.model === p.model
                }
                type="button"
                onClick={() => {
                  setModels([])
                  setEfforts(new Map())
                  patch({
                    ...p,
                    apiKey: '',
                    proxy: '',
                    proxyAuth: '',
                    temperature: undefined,
                    anthropicVersion: '2023-06-01',
                  })
                }}
              >
                {p.name}
              </button>
            ))}
            <p>切换预设会重置模型列表、密钥、代理和采样设置。请核对默认模型。</p>
          </div>
        )}
        <label>
          服务与接口格式
          <select
            aria-label="接口格式"
            value={draft.format}
            onChange={(e) => changeFormat(e.target.value as keyof typeof defaults)}
          >
            <option value="openai">OpenAI 兼容 · Chat Completions</option>
            <option value="openai-responses">OpenAI Responses</option>
            <option value="anthropic">Anthropic · Messages</option>
          </select>
        </label>
        <label>
          提供方名称
          <input
            value={draft.name}
            maxLength={64}
            placeholder="例如 原力模型"
            required
            onChange={(e) => patch({ name: e.target.value })}
          />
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
              <button type="button" onClick={() => changeFormat(endpoint, detected.root)}>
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
        {httpWarning(draft.baseUrl) && <p className="http-warning">{httpWarning(draft.baseUrl)}</p>}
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
        {(current || localKey) && (
          <p>更换接口格式或根地址后须重新输入 API Key。{!localCore && '更换代理也需重新输入。'}</p>
        )}
        <DefaultModel value={draft.model} models={models} change={(model) => patch({ model })} choose={makeDefault} />
        <details className="model-advanced" open={!!draft.proxy || undefined}>
          <summary>高级设置 · 模型列表、推理强度、上下文与采样{localCore ? '、超时' : '、超时和代理'}</summary>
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
            makeDefault={makeDefault}
          />
          <section className="context-budget">
            <strong>上下文窗口</strong>
            <ContextPresets value={draft.contextWindow} select={(contextWindow) => patch({ contextWindow })} />
            <p>按服务商标注选择，或在下方输入精确的 Token 数。</p>
            <div className="model-limits">
              <label>
                上下文窗口 (tokens)
                <input
                  type="number"
                  min={2}
                  max={2147483647}
                  required
                  aria-describedby={budgetId}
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
                  aria-describedby={budgetId}
                  value={draft.maxOutputTokens || ''}
                  onChange={(e) => patch({ maxOutputTokens: Number(e.target.value) })}
                />
              </label>
            </div>

            <div id={budgetId}>
              {draft.contextWindow > 1 &&
                draft.maxOutputTokens > 0 &&
                (draft.maxOutputTokens >= draft.contextWindow ? (
                  <p role="alert">最大输出必须小于上下文窗口，请调低输出或增大窗口。</p>
                ) : (
                  <p className="budget-summary">
                    共 {draft.contextWindow.toLocaleString('en-US')} tokens · 预留输出后可用{' '}
                    {(draft.contextWindow - draft.maxOutputTokens).toLocaleString('en-US')}
                  </p>
                ))}
            </div>
          </section>
          <label>
            采样温度（可选）
            <input
              type="number"
              min={0}
              max={1}
              step="any"
              placeholder="服务商默认"
              value={draft.temperature ?? ''}
              onChange={(e) => patch({ temperature: e.target.value === '' ? undefined : Number(e.target.value) })}
            />
          </label>
          <p>0 到 1，数值越低输出越稳定。此入口的所有模型共用，推理模型不支持时请留空。</p>
          <label>
            模型请求超时（秒）
            <input
              type="number"
              required
              min={1}
              max={maxTimeoutSeconds}
              step={1}
              value={draft.timeoutSeconds === undefined ? defaultTimeoutSeconds : draft.timeoutSeconds || ''}
              onChange={(e) => patch({ timeoutSeconds: Number(e.target.value) })}
            />
          </label>
          <p>
            默认 {defaultTimeoutSeconds} 秒，范围 1–{maxTimeoutSeconds}{' '}
            秒。流式回复每次收到数据后重新计时。超时会自动重试一次。
          </p>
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
          <button type="button" onClick={prepareResponses}>
            按当前地址配置 Responses
          </button>
        )}
        {canTryResponses && <p>可使用此入口保存的密钥向当前同源地址发送一条固定测试消息。测试不会保存修改。</p>}
        {feedback}
        <div className="model-actions">
          {canTryResponses && (
            <button type="button" onClick={() => void tryResponses()}>
              试用 Responses
            </button>
          )}
          <button className="model-save" type="submit">
            保存到本地
          </button>
          <button type="button" onClick={cancel}>
            取消编辑
          </button>
        </div>
      </fieldset>
    </form>
  )
}
