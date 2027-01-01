import type { WorkspaceRequest, SessionInfo, LocalModelChunk, ModelDraft } from '@aria/contracts'

import type { LocalRequest } from './local-response'

export type DirectModel = (
  profile: ModelDraft,
  request: LocalRequest,
  signal: AbortSignal,
  consume: (frame: Omit<LocalModelChunk, 'ticket' | 'seq'>) => Promise<void>,
) => Promise<void>

export type UiHost = {
  direct: DirectModel
  saveDiagram?: (format: 'svg' | 'png', data: string) => Promise<boolean>
  kind: 'desktop' | 'browser'
  request(input: WorkspaceRequest, workspaceId: string | undefined): Promise<Response>
  onSession?(session: SessionInfo): void
  events?: (url: string) => EventSource
}
let active: UiHost | undefined
export function installHost(host: UiHost) {
  if (active) throw Error('宿主已初始化')
  active = host
}
export function uiHost() {
  if (!active) throw Error('宿主未初始化')
  return active
}

const messages: Record<string, string> = {
  CONTEXT_TOO_LONG: '上下文容量不足，请在任务设置中压缩历史，或缩短输入后再发送。',
  BUDGET_EXCEEDED: '输入超出模型预算，请缩小文件范围、缩短消息或选择更大窗口的模型。',
  TURN_TOO_LONG: '单轮内容超出压缩模型容量，请拆分内容或切换更大窗口的模型。',
  FILE_TOO_LARGE: '文件过大，请按关键词检索相关段落或拆分文件。',
  HANDOFF_DIRECTORY: '这段对话已授权目录。请先在目录选择器中点「不读取文件」，再更换模型。',
  HANDOFF_LOCKED: '当前交接状态不允许此操作，请核对关联对话和首条消息的发送状态。',
  HANDOFF_RECIPIENT: '无法核实接收方，请检查模型和提供方配置后重新选择。',
  HANDOFF_CAPABILITY: '无法确认本机 Codex 支持将交接摘要作为未受信任的资料。请检查 CLI 或选择普通直连模型。',
  HANDOFF_BLOCKED: '请先核对原任务、审批和写入结果，再重新预览。',
  HANDOFF_EMPTY: '没有可安全交接的内容，请保留至少一段原话。',
  HANDOFF_BUDGET: '模型上下文空间不足，请减少交接内容或选择更大的窗口。',
  CODEX_GATEWAY_RETIRED: '原 Codex 网关已停用，请重新选择模型。',
  CODEX_GATEWAY_CHANGED: '本机模型已移除，或地址、凭据等配置已更改。请在新对话中重新选择。',
  CODEX_GATEWAY_LOCKED: '当前会话已绑定模型服务，请在模型选择器中切换或交接。',
  CODEX_GATEWAY_DENIED: '模型服务地址未获确认，请检查模型配置。',
  CODEX_GATEWAY_NETWORK: '无法连接模型服务或服务暂时不可用，请检查网络和地址。',
  CODEX_GATEWAY_AUTH: '模型服务拒绝访问，请检查 API Key 和模型权限。',
  CODEX_GATEWAY_LIMIT: '模型服务限流或额度不足，请检查用量后重试。',
  CODEX_GATEWAY_REDIRECT: '模型服务要求重定向，已停止。请核对并填写最终地址。',
  CODEX_GATEWAY_PATH: '模型服务未提供该 Responses 路径或模型，请检查基础地址和模型名称。',
  CODEX_GATEWAY_REQUEST: '模型服务拒绝了 Responses 请求，请检查模型和工具调用参数是否受支持。',
  CODEX_GATEWAY_PROTOCOL: '模型服务未接受 Responses 流式请求，请检查地址、模型及协议支持。',
  CODEX_GATEWAY_TOOLS: '未收到完整的 Responses 工具调用，请确认模型支持流式函数调用。',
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
  INVALID_PLUGIN_ID: '插件标识请用小写字母开头，只使用小写字母、数字和下划线，最长 32 个字符。',
  STUDIO_INPUT: '测试参数与输入契约不符，请检查字段名和类型。',
  STUDIO_OUTPUT: '脚本结果与输出契约不符，请检查返回对象。',
  STUDIO_FAILED: '脚本运行失败，请检查语法、run 函数和运行时间。',
  PLUGIN_IN_USE: '请先在使用该版本的所有助手中停用，再卸载。',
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
  DIRECTORY_LIMIT: '已添加 16 个目录。请先在「设置 → 目录与权限」移除不用的目录。',
  DIRECTORY_EXISTS: '此目录已经添加，原有设置已保留。',
  DIRECTORY_ALIAS_EXISTS: '目录别名已被使用，请换一个别名。',
  DIRECTORY_INVALID: '请选择普通文件夹。别名和排除项不能以点开头，也不能包含冒号或路径分隔符。',
  DIRECTORY_OVERLAP: '目录范围重复，请只保留父目录或选择不同的子目录。',
  DIRECTORY_CHANGED: '读取范围已在其他窗口变更。消息未发送，请核对当前目录。',
  ROOT_CHANGED: '目录已移动或替换，请重新选择。',
  DEVICE_UPDATE_REQUIRED: '当前设备不支持此操作，请使用 Mac 本机工作区。',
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
  INVALID_REASONING_EFFORT: '当前模型无法使用这个推理强度，请重新选择档位或检查最大输出设置。',
  INVALID_ENDPOINT: '请使用有效的 HTTP(S) 地址，不含认证信息、查询参数或片段。',
  ENDPOINT_DENIED:
    '地址未获服务端放行。公网模型请检查 ARIA_ALLOWED_MODEL_ORIGINS，内网或回环地址请检查 ARIA_ALLOWED_PRIVATE_ORIGINS，自定义代理请检查 ARIA_ALLOWED_PROXY_ORIGINS。',
  INVALID_PROXY_AUTH: '代理认证需要用户名和密码。',
  MODEL_KEY_REQUIRED: '请为此地址输入 API Key，已有凭据只能在原入口使用。',
  DUPLICATE_MODEL_NAME: '提供方名称已存在，请换一个名称。',
  MODEL_IN_USE: '此模型仍在使用，请先选择替代模型。',
  MODEL_PROTECTED: '这段对话包含受保护的本机数据，请新建对话使用其他模型。',
  MODEL_UNAVAILABLE: '此会话的模型已不可用，请重新选择模型。',
  MODEL_BUSY: '当前有任务正在运行，请在完成或停止后再切换。',
  WRITE_PENDING: '日程正在执行或等待核对，请先核实结果。',
  STALE_REVISION: '策略或任务已变化，请查看最新状态。',
  DEVICE_OFFLINE: '电脑尚未同步策略，请等待连接后重试。',
  PERMISSIONS_DISABLED: '助手级授权已关闭，原申请已失效。',
  AUDIT_FAILED: '审计记录保存失败，已阻止本次操作。',
  AUTH_FAILED: '验证未通过，请检查连接配置。',
  FORBIDDEN: '请求校验未通过，请刷新页面后重试。',
  LOCAL_CSRF_STALE: '服务已重启，请刷新页面并确认模型配置后重试。',
  RATE_LIMITED: '尝试次数过多，请稍后再试。',
  SKILL_UNAVAILABLE: '未找到该技能，或它尚未启用。',
  DELETING: '这段对话正在删除，请稍后重试。',
  NOT_FOUND: '没有找到这段对话。',
  RETRY_UNAVAILABLE: '这一步已经处理过，请查看最新进度。',
  PLUGIN_DISABLED: '插件已停用，请在「设置 → 插件」中重新启用。',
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
