import type {
  PublicKeyCredentialRequestOptionsJSON,
  PublicKeyCredentialCreationOptionsJSON,
} from '@simplewebauthn/browser'
import type { WorkspaceStatus, Workspace, SessionInfo } from '@aria/contracts'

type Host = {
  __ARIA_LOCAL_CORE__?: boolean
  __TAURI__?: { core: { invoke: (name: string, args: unknown) => Promise<{ data: unknown; error?: string }> } }
}
const host = window as Window & Host
export const localCore = host.__ARIA_LOCAL_CORE__ === true
export let remote: Workspace | null = null
export let damagedWorkspace = false
let initialized = false
export async function initializeWorkspace() {
  if (!localCore || initialized) return
  const status = await api<WorkspaceStatus>('workspace')
  remote = status.remote
  damagedWorkspace = !!status.damaged
  initialized = true
}

export const assistant = new URLSearchParams(location.search).get('assistant') === 'life' ? 'life' : 'main'
export function scoped(url: string) {
  return assistant === 'life' ? url + (url.includes('?') ? '&' : '?') + 'assistant=life' : url
}
let current: SessionInfo | undefined
const messages: Record<string, string> = {
  CODEX_GATEWAY_CHANGED: '本机模型已移除，或地址、凭据等配置已更改。请在新对话中重新选择。',
  CODEX_GATEWAY_LOCKED: '首条消息发送后不能更换模型服务。请新建对话。',
  CODEX_GATEWAY_DENIED: '模型服务地址未获确认，请检查模型配置。',
  CODEX_GATEWAY_NETWORK: '无法连接模型服务或服务暂时不可用，请检查网络和地址。',
  CODEX_GATEWAY_AUTH: '模型服务拒绝访问，请检查 API Key 和模型权限。',
  CODEX_GATEWAY_LIMIT: '模型服务限流或额度不足，请检查用量后重试。',
  CODEX_GATEWAY_REDIRECT: '模型服务要求重定向，已停止。请核对并填写最终地址。',
  CODEX_GATEWAY_PATH: '模型服务未提供该 Responses 路径或模型，请检查基础地址和模型名称。',
  CODEX_GATEWAY_REQUEST: '模型服务拒绝了 Responses 请求，请检查模型和工具调用参数是否受支持。',
  CODEX_GATEWAY_PROTOCOL: '模型服务未接受 Responses 流式请求，请检查地址、模型及协议支持。',
  CODEX_GATEWAY_TOOLS: '未收到完整的 Responses 工具调用，请确认模型支持流式函数调用。',
  CODEX_OUTDATED: '本机 Codex CLI 版本过低，请按启动提示升级后重新打开 Aria。',
  CODEX_MISSING: '未找到本机 Codex CLI，请安装并登录后重新打开 Aria。',
  CODEX_PROJECT: '请选择具体的可信项目文件夹。选择超过十分钟后需重新授权。',
  CODEX_TIMEOUT: '未收到 Codex 回执，请先核对任务进展再决定是否重试。',
  CODEX_RPC_FAILED: 'Codex 未接受请求，请检查当前任务是否仍在执行。',
  CODEX_OFFLINE: '与本机 Codex 的连接已断开，请检查任务记录。',
  CODEX_BUSY: 'Codex 正在处理任务或配置，请等待完成后再试。',
  CODEX_IMAGES: '请添加有效的 PNG、JPEG 或 WebP 图片，最多 4 张，共 10 MiB。',
  CODEX_POLICY: 'Codex 返回的项目或权限与配置不符，已停止。',
  CODEX_CLIPBOARD: '无法复制命令，请检查系统剪贴板后再试。',
  CODEX_ACCOUNT: '独立账号操作未完成，请检查 Codex 版本、配置和浏览器授权后重试。',
  CODEX_INSTALL: '未确认安装结果。请刷新插件列表，核对安装状态和 Codex 策略后再试。',
  CODEX_APPS: '无法读取应用。请检查 Codex 版本、账号和应用权限。',
  CODEX_LINK: '无法打开应用连接页。请刷新应用列表后重试。',
  CODEX_OAUTH: '授权未完成或已超时，请重新检测服务后再试。',
  CODEX_SETTINGS: '模型、推理强度或 MCP 服务不可用，请刷新后重新选择。',
  CODEX_SKILL_CHANGED: '所选技能已变更或停用，请重新选择技能。',
  REGISTRY_ORIGIN: '仅支持 HTTPS 或本机回环地址。Web 端请检查 ARIA_REGISTRY_ORIGINS。',
  REGISTRY_SIGNATURE: '目录签名或公钥不匹配，请核对资源地址和签名公钥。',
  REGISTRY_REPLAY: '资源目录版本回退或内容不一致，已保留原目录。',
  REGISTRY_OFFLINE: '无法连接资源中心，已安装的技能仍可使用。',
  RELEASE_UNAVAILABLE: '版本已下架或不可用，请检查更新。',
  IMMUTABLE_VERSION: '本机已有同名的其他来源或同版本的不同内容。',
  INVALID_CODEX_SKILL:
    '无法导入 Codex 技能。请选择包含 SKILL.md 的技能包，检查 UTF-8 编码、name、description 和调用策略，移除链接或重复文件。',
  INVALID_LOCAL_PLUGIN: '请选择有效的 Aria 插件。请核对清单、技能、工具契约和脚本，移除链接或未引用的文件。',
  PLUGIN_TOO_LARGE: '单个技能或插件包上限 1 MiB，批量导入最多 128 个、合计 16 MiB。',
  PLUGIN_ALREADY_INSTALLED: '该版本已安装，可在「已安装插件」中启用。',
  PLUGIN_PREVIEW_EXPIRED: '安装预览已过期，请重新选择插件。',
  INVALID_PACKAGE: '内容不符合规范或摘要不符，未安装。',
  LOCAL_CORE_UNAVAILABLE: '本机助手未启动，请重新打开 Aria。不会切换到 Web 服务。',
  INVALID_CONNECTION: '请输入服务器的 HTTPS 网址。本机测试可用 http://localhost:3210。',
  CONNECTION_DENIED: '用户名或密码不正确，请检查服务器账号。',
  CONNECTION_FAILED: '无法连接远端工作区，请检查网址、网络和服务端的账号配置。',
  INVALID_ACCOUNT: '请填写有效的用户名和密码。',
  WORKSPACE_EXPIRED: '登录已失效，请重新登录服务器。',
  WORKSPACE_CHANGED: '工作区已切换，请刷新后重试。',
  MODEL_REQUIRED: '请先选择会话模型。',
  DIRECTORY_PICK_FAILED: '未能添加目录。请选择可访问的普通文件夹，或先关闭其他目录选择窗口。',
  DIRECTORY_PICK_TIMEOUT: '选择已超时，请关闭 Mac 上的选择窗口后重试。',
  DIRECTORY_LIMIT: '已添加 16 个目录。请先在 Mac 本机管理中移除不用的目录。',
  DIRECTORY_OVERLAP: '目录范围重复，请只保留父目录或选择不同的子目录。',
  DIRECTORY_CHANGED: '读取范围已在其他窗口变更。消息未发送，请核对当前目录。',
  ROOT_CHANGED: '目录已移动或替换，请重新选择。',
  DEVICE_UPDATE_REQUIRED: '请升级配对的 Mac 客户端后重试。',
  INVALID_INPUT: '请检查时间、时长和标题，提醒时间也必须晚于现在。',
  CALENDAR_ACCESS_DENIED: '请在 Mac 系统设置中允许 Aria 访问日历。',
  CALENDAR_UNAVAILABLE: '请检查系统默认日历是否可写。',
  CALENDAR_CHANGED: '默认日历已更改，请重新预检。',
  PRECONDITION_CHANGED: '该时段已被占用或已过期，请调整时间。',
  CALENDAR_ACCESS_TIMEOUT: '请处理系统日历授权提示后重试。',
  PERMISSION_DENIED: '当前权限不允许此操作，请检查工具和资源绑定。',
  PROFILE_CHANGED: '模型已在其他窗口变更。消息未发送，请核对当前模型后再发送。',
  MODEL_TEST_FAILED: '连接测试失败，已保留原入口。请测试连接并核对配置。',
  INVALID_MODEL_CONFIG: '请检查模型名称、协议、版本和上下文预算。',
  INVALID_ENDPOINT: '请使用有效的 HTTP(S) 地址，不含认证信息、查询参数或片段。',
  ENDPOINT_DENIED:
    '地址未获服务端放行。公网模型请检查 ARIA_ALLOWED_MODEL_ORIGINS，内网或回环地址请检查 ARIA_ALLOWED_PRIVATE_ORIGINS，自定义代理请检查 ARIA_ALLOWED_PROXY_ORIGINS。',
  INVALID_PROXY_AUTH: '代理认证需要用户名和密码。',
  MODEL_KEY_REQUIRED: '请为此地址输入 API Key，已有凭据只能在原入口使用。',
  DUPLICATE_MODEL_NAME: '入口名称已存在，请换一个名称。',
  MODEL_IN_USE: '此模型仍在使用，请先选择替代模型。',
  MODEL_PROTECTED: '这段对话包含受保护的本机数据，请新建对话使用其他模型。',
  MODEL_UNAVAILABLE: '此会话的模型已不可用，请重新选择模型。',
  MODEL_BUSY: '当前有任务正在运行，请在完成或停止后再切换。',
  WRITE_PENDING: '日程正在执行或等待核对，请先核实结果。',
  STALE_REVISION: '策略或任务已变化，请查看最新状态。',
  PAIR_EXPIRED: '配对已失效，请生成新码。',
  DEVICE_OFFLINE: '电脑尚未同步策略，请等待连接后重试。',
  PERMISSIONS_DISABLED: '助手级授权已关闭，原申请已失效。',
  AUDIT_FAILED: '审计记录保存失败，已阻止本次操作。',
  AUTH_EXPIRED: '请退出后重新验证通行密钥，再修改设置。',
  ALREADY_PAIRED: '已配对一台电脑，请先撤销原设备。',
  AUTH_FAILED: '验证未通过，请核对绑定码或通行密钥。',
  FORBIDDEN: '请求校验未通过，请刷新页面后重试。',
  LOCAL_CSRF_STALE: '服务已重启，请刷新页面并确认模型配置后重试。',
  RATE_LIMITED: '尝试次数过多，请稍后再试。',
  SKILL_UNAVAILABLE: '未找到该技能，或它尚未启用。',
  DELETING: '这段对话正在删除，请稍后重试。',
  NOT_FOUND: '没有找到这段对话。',
  RETRY_UNAVAILABLE: '这一步已经处理过，请查看最新进度。',
  PLUGIN_DISABLED: '插件已停用，请在插件管理中重新启用。',
  PERSONAL_CHANGED: '记忆已在其他地方更新或删除，请核对最新内容后重试。',
  PERSONAL_LIMIT: '每次最多附带 8 条记忆，合计不超过 6000 字。',
  INVALID_EMBEDDING: '请核对模型、搜索范围和完整的 /embeddings 地址。仅支持 HTTPS 或本机回环 HTTP。',
  EMBEDDING_UNAVAILABLE: '嵌入模型不可用，请检查系统中文模型或自带服务的设置。',
  EMBEDDING_DENIED: '已取消发送。',
  PERSONAL_MUTED: '已对本对话停用这条记忆，请先恢复。',
  PERSONAL_FULL: '当前助手的记忆空间已满，请先删除部分内容。',
  INVALID_MESSAGE: '请输入有效的消息。',
  ID_REUSED: '消息标识已使用，请刷新对话。',
}
export class ApiError extends Error {
  constructor(readonly code: string) {
    super(messages[code] ?? '请求未完成，请稍后重试。')
  }
}

export async function api<T>(url: string, body?: unknown): Promise<T> {
  const response = await request(url, body === undefined ? 'GET' : 'POST', body)
  return response.status === 204 ? (undefined as T) : response.json()
}

export async function removeConversation(id: string) {
  await request('conversations/' + encodeURIComponent(id), 'DELETE')
}

export async function sendMessage(
  id: string,
  body: import('@aria/contracts').StepOptions & {
    clientMessageId: string
    text: string
    personal?: import('@aria/contracts').PersonalSelection
    reasoningEffort?: import('@aria/contracts').ReasoningEffort
  },
  modelRouteId: string | undefined,
  fileVersion?: number,
) {
  await request('conversations/' + encodeURIComponent(id) + '/messages', 'POST', body, true, modelRouteId, fileVersion)
}

async function request(
  url: string,
  method: 'GET' | 'POST' | 'DELETE',
  body?: unknown,
  allowRefresh = true,
  modelRouteId?: string,
  fileVersion?: number,
): Promise<Response> {
  if (localCore) {
    const core = host.__TAURI__?.core
    if (!core) throw new ApiError('LOCAL_CORE_UNAVAILABLE')
    const result = await core
      .invoke('assistant_request', {
        payload: { assistant, url, method, body, modelRouteId, fileVersion, workspaceId: remote?.id },
      })
      .catch(() => {
        throw new ApiError('LOCAL_CORE_UNAVAILABLE')
      })
    if (result.error === 'WORKSPACE_EXPIRED' && url !== 'workspace')
      window.dispatchEvent(new Event('workspace-expired'))
    if (result.error) throw new ApiError(result.error)
    return result.data === null ? new Response(null, { status: 204 }) : new Response(JSON.stringify(result.data))
  }
  const previous = current
  const headers = new Headers()
  if (method !== 'GET') headers.set('X-CSRF-Token', previous?.csrf ?? '')
  if (fileVersion) headers.set('X-Aria-Directory', String(fileVersion))
  if (modelRouteId) headers.set('X-Aria-Model', modelRouteId)
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  const response = await fetch('/api/' + scoped(url), {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    // 仅在服务端明确拒绝、尚未调用业务方法时续用新令牌。网络错误不重发。
    if (
      allowRefresh &&
      response.status === 403 &&
      error.code === 'LOCAL_CSRF_STALE' &&
      previous?.authMode === 'local'
    ) {
      const fresh = await api<SessionInfo>('session')
      if (
        fresh.authMode === 'local' &&
        fresh.settings?.configurationId === previous.settings?.configurationId &&
        fresh.profile === previous.profile &&
        fresh.model === previous.model &&
        fresh.csrf !== previous.csrf
      ) {
        current = fresh
        return request(url, method, body, false, modelRouteId, fileVersion)
      }
    }
    if (response.status === 401 && !url.startsWith('auth/')) window.dispatchEvent(new Event('signed-out'))
    throw new ApiError(error.code ?? 'REQUEST_ERROR')
  }
  return response
}

export async function session(action: 'session' | 'logout' | 'auth/verify' = 'session', body?: unknown) {
  const result = await api<SessionInfo>(action, body)
  current = result
  return result
}

export async function login(registered: boolean, code: string) {
  const { startAuthentication, startRegistration } = await import('@simplewebauthn/browser')
  const answer = registered
    ? await startAuthentication({ optionsJSON: await api<PublicKeyCredentialRequestOptionsJSON>('auth/options', {}) })
    : await startRegistration({
        optionsJSON: await api<PublicKeyCredentialCreationOptionsJSON>('auth/options', { code }),
      })
  return session('auth/verify', answer)
}
export function message(error: unknown) {
  if (error instanceof DOMException) return '验证已取消或设备不支持通行密钥，请重试。'
  return error instanceof Error && error.message !== 'Failed to fetch'
    ? error.message
    : '服务暂时无法连接，请稍后重试。'
}
