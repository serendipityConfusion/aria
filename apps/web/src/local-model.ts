import type {
  ConversationModel,
  LocalModelChunk,
  LocalModelNotice,
  ModelDraft,
  ConversationModelChange,
} from '@aria/contracts'
import { effortFields } from '@aria/contracts/reasoning'
import { api } from './api'
import { listDrafts, checkDraft, modelBindings, type LocalDraft } from './model-drafts'
import { ModelResponseError, modelName, type LocalFailure, type LocalRequest } from './local-response'
import { nativeCodex, nativeDirect, nativeModel } from './native-model'

export const localId = (item: LocalDraft) => 'local:' + (item.binding ?? item.version)
export const isLocal = (id?: string | null) => !!id?.startsWith('local:')
const loopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
export function httpWarning(baseUrl: string) {
  const url = URL.parse(baseUrl)
  if (url?.protocol !== 'http:' || loopback(url)) return ''
  return 'HTTP 明文传输对话内容和填写的 API Key，请仅在可信内网使用。'
}
function connectionProblem(p: ModelDraft) {
  if (p.format === 'codex' && !nativeCodex) return 'Codex App Server 需要 Aria Mac 0.1.14 或以上版本。'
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
    const { reasoningEffort: _, ...profile } = item.profile
    return {
      ...item,
      binding: choice.binding,
      profile: {
        ...profile,
        model: choice.model,
        ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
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
export async function displayModel(model: ConversationModel) {
  if (!isLocal(model.id)) return model
  const item = await findLocal(model.id!).catch(() => undefined)
  if (!item)
    return { ...model, profile: 'unavailable', model: '本机模型不可用', destination: '请在原客户端打开或重新选择' }
  const p = item.profile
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
  'native-network': 'Mac 无法连接模型服务，请检查网络、服务地址和 HTTPS 证书。',
  'native-redirect': '模型服务返回了重定向，请直接填写目标 API 根地址。',
  'native-busy': '本机模型正在处理其他请求，请稍后重试。',
  'native-denied': '未允许这台 Mac 连接该模型服务。',
  'codex-missing': '找不到 Codex CLI，请先在这台 Mac 安装 Codex。',
  'codex-protocol': 'Codex App Server 交互失败，请检查本机 Codex CLI 版本和网关兼容性。',
}
function connectionError(status: number) {
  if (status === 503) return '模型服务暂时不可用（HTTP 503），请稍后重试。'
  if (status === 401 || status === 403) return '模型服务拒绝访问，请检查 API Key 和模型权限。'
  if (status === 404) return '未找到模型或接口，请核对模型名称和 API 根地址（含版本路径）。'
  if (status === 429) return '模型请求受限，请检查使用额度或稍后重试。'
  return '本机模型连接失败 · HTTP ' + status
}
function direct(
  profile: ModelDraft,
  request: LocalRequest,
  signal: AbortSignal,
  consume: (frame: Frame) => Promise<void>,
) {
  // A per-turn override is already encoded by the provider adapter.
  if (request.operation === 'chat' && profile.reasoningEffort) {
    const body = request.body
    if (!('reasoning' in body || 'reasoning_effort' in body || 'output_config' in body))
      request = { ...request, body: { ...body, ...effortFields(profile.format, profile.reasoningEffort) } }
  }
  if (nativeModel) {
    return nativeDirect(profile, request, signal, consume).catch((error: unknown) => {
      if (error instanceof ModelResponseError) throw Error(failures[error.failure])
      throw error
    })
  }
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL('./local-transport.ts', import.meta.url), { type: 'module' })
    const stop = () => {
      clearTimeout(timer)
      worker.terminate()
      signal.removeEventListener('abort', cancel)
    }
    const fail = (error: unknown) => {
      stop()
      reject(error)
    }
    const cancel = () => fail(new DOMException('Cancelled', 'AbortError'))
    const timer = setTimeout(() => fail(Error(failures.timeout)), 44000)
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    worker.onerror = () => fail(Error(failures.network))
    let chain = Promise.resolve()
    worker.onmessage = ({ data }: MessageEvent<Frame | { failure: LocalFailure }>) => {
      chain = chain.then(async () => {
        if (signal.aborted) return
        // Only response frames cross the Aria API boundary.
        if ('failure' in data) throw Error(failures[data.failure])
        await consume(data)
        if (data.done) {
          stop()
          resolve()
        }
      })
      void chain.catch(fail)
    }
    worker.postMessage({ profile, request })
  })
}

export async function fetchModels(profile: ModelDraft, signal: AbortSignal) {
  const problem = connectionProblem(profile)
  if (problem) throw Error(problem)
  let names: string[] = []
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
    p.format === 'openai-responses' || p.format === 'codex'
      ? {
          instructions: 'Reply briefly.',
          input: [{ role: 'user', content: '请回复 OK' }],
          store: false,
          stream: true,
          max_output_tokens: Math.min(256, p.maxOutputTokens),
        }
      : {
          messages: [{ role: 'user', content: '请回复 OK' }],
          [p.format === 'openai' ? 'max_completion_tokens' : 'max_tokens']: Math.min(32, p.maxOutputTokens),
        }
  let raw = ''
  let stream = false
  await direct(p, { operation: 'chat', body }, new AbortController().signal, async (frame) => {
    if (frame.status !== 200) throw Error(connectionError(frame.status))
    stream = frame.stream
    raw += frame.data
  })
  try {
    if (p.format === 'openai-responses' || p.format === 'codex') {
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
      const job = await api<{ ticket?: string; draftVersion?: string; body: Record<string, unknown> }>(
        path + '/claim',
        { routeId },
      )
      if (!job.ticket) return
      let seq = 0
      const post = (frame: Frame) => api<void>(path + '/result', { ...frame, ticket: job.ticket, seq: seq++ })
      try {
        const item = await findLocal(target)
        if (!item || (job.draftVersion && job.draftVersion !== item.version))
          throw Error('本机模型已修改或移除，请重新选择。')
        const problem = localProblem(item.profile)
        if (problem) throw Error(problem)
        await direct(item.profile, { operation: 'chat', body: job.body }, controller.signal, async (frame) => {
          if (frame.status !== 200) onError(connectionError(frame.status))
          await post(frame)
        })
      } catch (error) {
        if (!controller.signal.aborted) {
          onError(error instanceof Error ? error.message : failures.network)
          await post({ status: 503, stream: false, done: true, data: '' })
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
