import type {
  ConversationModel,
  ModelAttempt,
  LocalModelChunk,
  LocalModelNotice,
  ModelDraft,
  ReasoningCapabilities,
  ConversationModelChange,
} from '@aria/contracts'
import { validTimeout } from '@aria/contracts/model-timeout'
import { effortFields, effortIssue, minThinkingTokens, reasoningFor, thinkingBudget } from '@aria/contracts/reasoning'
import { api } from './api'
import { listDrafts, checkDraft, modelBindings, reasoningSettings, type LocalDraft } from './model-drafts'
import { ModelResponseError, modelName, type ListedModel, type LocalFailure, type LocalRequest } from './local-response'
import { uiHost } from './host'

export const localId = (item: LocalDraft) => 'local:' + (item.binding ?? item.version)
export const unavailableLocalModel = '此模型只在保存它的客户端可用，或已被编辑或删除。请重新选择。'
export const isLocal = (id?: string | null) => !!id?.startsWith('local:')
export function effortWarning(controls: ReasoningCapabilities, effort: string | undefined, max: number) {
  const issue = effortIssue(controls, effort, max)
  if (issue === 'budget') return `开启推理需要将最大输出设置为超过 ${minThinkingTokens} 个 Token。`
  if (issue === 'unsupported') return `原强度 ${effort} 已不可用，请重新选择或修改模型设置。`
  return ''
}
const loopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
export function httpWarning(baseUrl: string) {
  const url = URL.parse(baseUrl)
  if (url?.protocol !== 'http:' || loopback(url)) return ''
  return 'HTTP 明文传输对话内容和填写的 API Key，请仅在可信内网使用。'
}
function connectionProblem(p: ModelDraft) {
  if (p.format === 'codex') return '旧版 Codex App Server 已停用。可另建直连，或在对话中选择 Codex CLI。'
  const url = URL.parse(p.baseUrl)
  if (!url || url.username || url.password || url.search || url.hash || url.origin === location.origin)
    return '请检查模型服务的 API 根地址'
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '本机直连仅支持 HTTP 或 HTTPS 地址'
  if (p.proxy) return '本机直连使用系统网络，请移除自定义代理或发布到服务端后使用'
  if (url.protocol === 'https:' && !loopback(url) && !p.apiKey?.trim()) return '请先补充 API Key'
  if (p.apiKey?.trim() && !/^[\x21-\x7e]+$/.test(p.apiKey.trim())) return '请检查 API Key 是否包含空格或无效字符'
  if (p.format === 'anthropic' && !/^\d{4}-\d{2}-\d{2}$/.test(p.anthropicVersion ?? '2023-06-01'))
    return '请检查 Anthropic 版本日期'
  return ''
}
export function localProblem(p: ModelDraft) {
  const problem = connectionProblem(p)
  if (problem) return problem
  if (p.temperature !== undefined && (!Number.isFinite(p.temperature) || p.temperature < 0 || p.temperature > 1))
    return '采样温度应在 0 到 1 之间。'
  if (p.timeoutSeconds !== undefined && !validTimeout(p.timeoutSeconds)) return '模型请求超时应为 1–1800 的整数秒。'
  if (
    !modelName(p.model) ||
    !Number.isSafeInteger(p.contextWindow) ||
    p.contextWindow > 2147483647 ||
    !Number.isSafeInteger(p.maxOutputTokens) ||
    p.maxOutputTokens < 1 ||
    p.maxOutputTokens >= p.contextWindow
  )
    return '请检查模型名称和上下文预算'
  return ''
}
export function localChange(item: LocalDraft): Pick<ConversationModelChange, 'id' | 'local'> {
  const { format, contextWindow, maxOutputTokens } = item.profile
  return { id: localId(item), local: { format, contextWindow, maxOutputTokens } }
}
export function localSelection(item: LocalDraft, id?: string | null) {
  if (!isLocal(id)) return
  const choice = modelBindings(item).find((m) => 'local:' + m.binding === id)
  if (choice) {
    const { reasoningEffort: _, reasoning: __, ...profile } = item.profile
    return {
      ...item,
      binding: choice.binding,
      profile: {
        ...profile,
        model: choice.model,
        ...reasoningSettings(choice),
      },
    }
  }
}
export async function findLocal(id: string) {
  for (const draft of await listDrafts()) {
    const selected = localSelection(draft, id)
    if (selected) return selected
  }
}
// Resolve only the immutable binding captured at request time. Never infer history from the active picker.
export async function displayAttempts(calls: ModelAttempt[], names: Map<string, string>) {
  const missing = calls.filter((r) => isLocal(r.localBinding) && !names.has(r.localBinding!))
  if (missing.length) {
    const drafts = await listDrafts().catch(() => null)
    if (!drafts) return calls
    const wanted = new Set(missing.map((r) => r.localBinding!))
    for (const id of wanted) names.set(id, '')
    for (const item of drafts) {
      for (const choice of modelBindings(item)) {
        const id = 'local:' + choice.binding
        if (wanted.has(id)) names.set(id, choice.model)
      }
    }
  }
  return calls.map((r) => {
    const name = r.localBinding && names.get(r.localBinding)
    return name ? { ...r, model: name } : r
  })
}
export async function displayModel(model: ConversationModel) {
  if (!isLocal(model.id)) return model
  const item = await findLocal(model.id!).catch(() => undefined)
  if (!item)
    return { ...model, profile: 'unavailable', model: '本机模型不可用', destination: '请在原客户端打开或重新选择' }
  const p = item.profile
  if (p.format === 'codex')
    return { ...model, profile: 'unavailable', model: '旧版 Codex App Server 已停用', destination: '请重新选择模型' }
  return {
    ...model,
    name: p.name,
    profile: p.format,
    ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
    model: p.model,
    destination: p.baseUrl,
    destinations: [new URL(p.baseUrl).host + '（本机直连）'],
  }
}
type Frame = Omit<LocalModelChunk, 'ticket' | 'seq'>
const failures: Record<LocalFailure, string> = {
  'gateway-auth': '模型网关拒绝鉴权（业务码 10001），请检查 API Key 和入口的鉴权方式。',
  'model-list': '服务商未返回可用的模型列表。',
  network:
    '本机无法连接模型，请检查网络、服务地址和跨域许可（CORS）。使用 Bearer 密钥时，请让网关明确允许 Authorization 请求头。',
  provider: '模型服务返回错误，请核对模型名称、权限和接口格式。',
  format: '模型响应格式不兼容，请核对 API 根地址和接口格式。',
  'responses-format': '模型服务返回 OpenAI Responses 格式，请将接口格式改为 OpenAI Responses。',
  'web-page': '模型服务返回了网页，请核对 API 根地址（含版本路径）和接口格式。',
  'anthropic-format':
    '模型服务返回 Anthropic Messages 格式；请将入口协议改为 Anthropic，或使用兼容 Chat Completions 的地址。',
  timeout: '本机模型请求超时，请检查服务响应速度或稍后重试。',
  size: '模型请求或响应过大，请缩短上下文或降低最大输出后重试。',
  destination: '请检查本机模型服务的 API 根地址和配置。',
  'native-channel': 'Mac 与 Aria 窗口之间的响应传输中断，请重新打开窗口后重试。',
  'native-response': '已连接模型服务，但读取响应时连接中断，请稍后重试。',
  'native-network': 'Mac 无法连接模型服务，请检查网络、服务地址和 HTTPS 证书。',
  'native-redirect': '模型服务返回了重定向，请直接填写目标 API 根地址。',
  'native-busy': '本机模型正在处理其他请求，请稍后重试。',
  'native-denied': '未允许这台 Mac 连接该模型服务。',
}
function connectionError(status: number) {
  if (status === 400) return '模型服务拒绝了请求（HTTP 400），可能与请求格式、模型参数或上下文限制有关。'
  if (status === 503) return '模型服务暂时不可用（HTTP 503），请稍后重试。'
  if (status === 401 || status === 403) return '模型服务拒绝访问（HTTP ' + status + '），请检查 API Key 和模型权限。'
  if (status === 404) return '未找到模型或接口（HTTP 404），请核对模型名称和 API 根地址（含版本路径）。'
  if (status === 429) return '模型请求受限（HTTP 429），请检查使用额度或稍后重试。'
  return '本机模型连接失败 · HTTP ' + status
}
export function direct(
  profile: ModelDraft,
  request: LocalRequest,
  signal: AbortSignal,
  consume: (frame: Frame) => Promise<void>,
) {
  if (request.operation === 'chat') {
    const body = { ...request.body }
    if (profile.temperature !== undefined) body.temperature = profile.temperature
    // The relay knows only the protocol. Re-encode its per-turn choice for
    // the actual local service before the request leaves this device.
    const reasoning = body.reasoning as { effort?: unknown; enabled?: boolean } | undefined
    const output = body.output_config as { effort?: unknown } | undefined
    const thinking = body.thinking as { type?: unknown } | undefined
    const choice =
      body.reasoning_effort ??
      reasoning?.effort ??
      output?.effort ??
      (reasoning?.enabled === true || thinking?.type === 'adaptive'
        ? 'on'
        : reasoning?.enabled === false || thinking?.type === 'disabled'
          ? 'none'
          : profile.reasoningEffort)
    if (choice !== undefined) {
      const controls = reasoningFor(profile)
      const effort = controls.levels.find((level) => level === choice)
      if (!effort) throw Error('当前模型不支持所选推理强度，请在模型设置中重新选择。')
      const warning = effortWarning(controls, effort, Number(body.max_tokens ?? profile.maxOutputTokens))
      if (warning) throw Error(warning)
      delete body.reasoning_effort
      delete body.reasoning
      delete body.output_config
      delete body.thinking
      if (effort === 'on' && profile.format === 'anthropic' && body.tool_choice)
        body.tool_choice = { type: 'auto', disable_parallel_tool_use: true }
      Object.assign(body, effortFields(profile.format, effort, profile.baseUrl, controls))
    }
    request = { ...request, body }
  }
  return uiHost()
    .direct(profile, request, signal, consume)
    .catch((error: unknown) => {
      if (error instanceof ModelResponseError) throw Error(failures[error.failure], { cause: error })
      throw error
    })
}

export async function fetchModels(profile: ModelDraft, signal: AbortSignal) {
  const problem = connectionProblem(profile)
  if (problem) throw Error(problem)
  let names: ListedModel[] = []
  let status = 0
  await direct(profile, { operation: 'list' }, signal, async (frame) => {
    status = frame.status
    if (status === 200) names = JSON.parse(frame.data)
  })
  if (status !== 200) {
    const detail = status === 404 || status === 405 ? '此入口不支持获取模型列表。' : connectionError(status)
    throw Error(detail.includes('HTTP') ? detail : 'HTTP ' + status + ' · ' + detail)
  }
  return names
}
export async function testLocal(item: LocalDraft, p = item.profile) {
  await checkDraft(item)
  const problem = localProblem(p)
  if (problem) throw Error(problem)
  const body =
    p.format === 'openai-responses'
      ? {
          instructions: 'Reply briefly.',
          input: [{ role: 'user', content: '请回复 OK' }],
          store: false,
          stream: true,
          max_output_tokens: Math.min(256, p.maxOutputTokens),
        }
      : {
          messages: [{ role: 'user', content: '请回复 OK' }],
          [p.format === 'openai' ? 'max_completion_tokens' : 'max_tokens']: Math.min(
            32 + thinkingBudget(p.reasoningEffort, reasoningFor(p)),
            p.maxOutputTokens,
          ),
        }
  let raw = ''
  let stream = false
  await direct(p, { operation: 'chat', body }, new AbortController().signal, async (frame) => {
    if (frame.status !== 200) throw Error(connectionError(frame.status))
    stream = frame.stream
    raw += frame.data
  })
  try {
    if (p.format === 'openai-responses') {
      const result = stream
        ? raw
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => JSON.parse(line.slice(6)))
            .find((event) => event?.type === 'response.completed')?.response
        : JSON.parse(raw)
      if (
        result?.status === 'completed' &&
        result.output?.some(
          (item: { type: string; content?: { text?: string }[] }) =>
            item.type === 'message' && item.content?.some((part) => !!part.text?.trim()),
        )
      )
        return
    } else {
      const result = JSON.parse(raw)
      if (p.format === 'openai' ? result?.choices?.length : result?.content?.length) return
    }
  } catch {
    // A probe expects one JSON response. Never echo malformed provider data.
  }
  throw Error(failures.format)
}
export function localListener(url: string, routeId: string, compact: boolean, onError: (reason: string) => void) {
  const active = new Map<string, AbortController>()
  async function run({ requestId, routeId: target, cancelled }: LocalModelNotice) {
    if (target !== routeId || !isLocal(target)) return
    if (cancelled) {
      active.get(requestId)?.abort()
      return
    }
    if (active.has(requestId)) return
    const controller = new AbortController()
    active.set(requestId, controller)
    const path = url + '/local/' + encodeURIComponent(requestId)
    try {
      const item = await findLocal(target).catch(() => undefined)
      const job = await api<{ ticket?: string; draftVersion?: string; body: Record<string, unknown> }>(
        path + '/claim',
        { routeId, timeoutSeconds: item?.profile.timeoutSeconds },
      )
      if (!job.ticket) return
      let seq = 0
      const post = (frame: Frame) => api<void>(path + '/result', { ...frame, ticket: job.ticket, seq: seq++ })
      try {
        if (!item || (job.draftVersion && job.draftVersion !== item.version))
          throw Error('本机模型已修改或移除，请重新选择。')
        const problem = localProblem(item.profile)
        if (problem) throw Error(problem)
        await direct(item.profile, { operation: 'chat', body: job.body }, controller.signal, async (frame) => {
          // A rejected decision may recover in the same step. Show the final step error only.
          if (![200, 408, 504].includes(frame.status) && (frame.status !== 400 || compact))
            onError(connectionError(frame.status))
          await post(frame)
        })
      } catch (error) {
        if (!controller.signal.aborted) {
          const cause = error instanceof Error ? error.cause : undefined
          const kind = cause instanceof ModelResponseError ? cause.failure : undefined
          const status =
            kind === 'timeout'
              ? 504
              : kind && ['native-network', 'network', 'native-response'].includes(kind)
                ? 599
                : 503
          if (status !== 504) onError(error instanceof Error ? error.message : failures.network)
          await post({ status, stream: false, done: true, data: '' })
        }
      }
    } finally {
      active.delete(requestId)
    }
  }
  return {
    receive: (event: MessageEvent) =>
      void run(JSON.parse(event.data)).catch(() => onError('本机模型调用已中断，请检查连接后重试。')),
    finished: (type: string) =>
      compact
        ? ['compact.completed', 'compact.failed'].includes(type)
        : ['task.completed', 'task.failed', 'task.waiting_input', 'permission.requested'].includes(type),
    stop: () => {
      for (const controller of active.values()) controller.abort()
    },
  }
}
