import { localCore } from './api'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Copy, Check, FileText, FolderCheck, Laptop, ShieldCheck } from 'lucide-react'
import type {
  DeviceChange,
  DeviceSetupReason,
  DeviceStatus,
  PermissionCard,
  PermissionChoice,
  PermissionAction,
  FileChoices,
  TimelineEvent,
} from '@aria/contracts'
import { api, assistant, message } from './api'
import { hasNativeSettings } from './desktop-settings'
import { LocalFolders } from './LocalFolders'
import { SettingsDialog } from './SettingsDialog'
import { pendingId, permissionTitle } from './trace/pending'

const events: Record<string, string> = {
  'settings.changed': '权限或绑定配置已更新',
  'device.code': '已生成配对码',
  'device.rejected': '配对码校验失败',
  'device.paired': '已确认配对',
  'device.revoked': '已撤销设备',
  'device.calendar': '电脑更新了日历',
  'directory.requested': '已请求在 Mac 上选择目录',
  'directory.browsed': '已浏览文件目录',
  'directory.selected': '已设置会话读取目录',
  'directory.pruned': '已移除失效的会话目录授权',
  'directory.disabled': '已关闭会话文件读取',
  'device.root': '电脑更新了目录',
  'calendar.bound': '已绑定日历',
  'calendar.unbound': '已解除日历绑定',
  'device.bound': '已绑定目录',
  'device.unbound': '已解除绑定',
  'permission.directory': '写入沿用会话目录授权',
  'permission.shell.once': 'Shell · 仅允许本次',
  'permission.shell.task': 'Shell · 本任务内授权，最长 1 小时',
  'permission.shell.always': 'Shell · 信任项目 24 小时',
  'permission.shell.denied': 'Shell · 已拒绝',
  'permission.shell.used': 'Shell · 已派发命令',
  'permission.revoked': '已撤销授权',
}
const name = (id: string) => (id === 'life' ? '生活助手' : '工作助手')
const fingerprint = (s: string) => s.match(/.{4}/g)?.join(' ')
const setupReasons: Record<DeviceSetupReason, string> = {
  CALENDAR_UNBOUND: '请升级并打开 Mac 版 Aria，首次使用时系统会请求访问日历',
  DEVICE_NOT_PAIRED: '尚未配对个人电脑',
  ROOT_NOT_SELECTED: '请在聊天输入框旁添加并授权目录',
  FILES_UNBOUND: '通用文件工具尚未启用',
  DIRECTORY_REQUIRED: '请在聊天输入框旁选择本会话可读取的目录',
  ROOT_NOT_BOUND: '请在聊天输入框旁为本会话授权目录',
  DEVICE_TOOL_UNBOUND: '服务端尚未启用周报读取工具',
  SEARCH_UNBOUND: '服务端尚未启用周报检索工具',
}
export function setupMessage(reason: unknown) {
  return typeof reason === 'string' && Object.hasOwn(setupReasons, reason)
    ? setupReasons[reason as DeviceSetupReason]
    : undefined
}
function SampleReport() {
  return (
    <a
      className="report-example"
      href={localCore ? '/assistant/examples/第%2050%20周.md' : '/examples/第%2050%20周.md'}
      download="第 50 周.md"
    >
      下载示例周报
    </a>
  )
}
type FileActions = { send: (text: string) => Promise<void>; sending: boolean }
function fileSize(size: number) {
  return size < 1024
    ? size + ' B'
    : size < 1048576
      ? (size / 1024).toFixed(1) + ' KiB'
      : (size / 1048576).toFixed(1) + ' MiB'
}
function FileRow({
  file,
  canRead,
  choose,
  sending,
}: {
  file: FileChoices['files'][number]
  canRead: boolean
  choose: () => void
  sending: boolean
}) {
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState(false)
  const { path, size, modified, line } = file
  const reason = !canRead ? '仅检索' : file.pathOnly ? '仅路径' : ''
  async function copy() {
    try {
      await navigator.clipboard.writeText(path)
      setCopied(true)
      setError(false)
    } catch {
      setError(true)
    }
  }
  return (
    <div className="file-row">
      <FileText />
      <div className="file-info">
        <span>{path}</span>
        <small>
          {line && <b>第 {line} 行 · </b>}
          {size !== undefined && fileSize(size) + ' · '}
          <time dateTime={new Date(modified).toISOString()}>
            {new Date(modified).toLocaleString('zh-CN', { hour12: false })}
          </time>
        </small>
        {error && <small role="alert">复制失败，请手动选择路径。</small>}
      </div>
      <div className="file-actions">
        {reason ? (
          <small>{reason}</small>
        ) : (
          <button disabled={sending} onClick={choose} aria-label={'读取 ' + path}>
            读取
          </button>
        )}
        <button onClick={copy} aria-label={'复制路径 ' + path} title={copied ? '已复制' : '复制相对路径'}>
          {copied ? <Check /> : <Copy />}
        </button>
      </div>
    </div>
  )
}
export function FilePicker({ choices, send, sending }: { choices: FileChoices } & FileActions) {
  const { files, callId, truncated, unmatched, canRead } = choices
  const generic = choices.toolId === 'files.search'
  return (
    <section className="report-help" data-pending={pendingId.files(callId)} aria-label="文件检索结果">
      <strong>
        {files.length ? '找到 ' + files.length + ' 份文件' : unmatched ? '没有找到匹配的文件' : '未找到可用文件'}
      </strong>
      {truncated && <p>仅显示部分结果。部分目录或大文件可能未检索，请缩小范围或按文件名查找。</p>}
      {files.length ? (
        <>
          <p>
            按修改时间从新到旧排列。
            {canRead ? '点击「读取」将选中的文本交给对话模型。' : '当前只启用检索，可复制相对路径。'}
          </p>
          <div className="file-list">
            {files.map((file, index) => (
              <FileRow
                key={file.path}
                file={file}
                canRead={canRead}
                sending={sending}
                choose={() => void send('/choose ' + callId + ' ' + index)}
              />
            ))}
          </div>
        </>
      ) : (
        <p>
          {generic
            ? '请检查授权目录，或改用其他关键词。'
            : '请确认授权目录中有 64 KiB 以内的 .md 文件，或改用其他关键词。'}
        </p>
      )}
      {generic && (
        <p>
          <code>count *</code> 统计文件数 · <code>find *.pdf</code> 按名称查找 · <code>grep 关键词</code> 检索路径和文本
        </p>
      )}
      {unmatched && (
        <button disabled={sending} onClick={() => void send(generic ? 'find *' : '列出周报目录里的文件')}>
          查看目录中的文件
        </button>
      )}
    </section>
  )
}
export function FileRecovery({
  directorySelected,
  events,
  openDirectory,
  openDevices,
  send,
  sending,
}: {
  directorySelected: boolean
  events: readonly TimelineEvent[]
  openDirectory: () => void
  openDevices: () => void
} & FileActions) {
  const step = events.findLast((e) => e.type === 'step.failed' || e.type === 'step.started')
  if (step?.type !== 'step.failed') return null
  const calendar = events.findLast(
    (e) =>
      e.stepId === step.stepId &&
      String(e.data.toolId).startsWith('calendar.') &&
      (e.type === 'tool.denied' || e.type === 'tool.result'),
  )
  if (calendar) {
    const code = String(calendar.data.reason ?? calendar.data.code)
    const help: Record<string, string> = {
      CALENDAR_ACCESS_DENIED: '请在 Mac「系统设置 → 隐私与安全性 → 日历」中允许 Aria 完全访问，然后重试。',
      CALENDAR_RESTRICTED: '这台 Mac 限制了日历访问，请检查屏幕使用时间或设备管理策略。',
      CALENDAR_ACCESS_TIMEOUT: '请先处理 Mac 上的日历权限提示，再重试。如未弹窗，请打开最新打包的 Aria 应用。',
      CALENDAR_UNAVAILABLE: '请在 Mac 日历应用中检查目标日历是否存在且可写。使用系统默认日历时，请检查默认日历设置。',
      CALENDAR_CHANGED: '默认日历已改变，这次没有写入。请重新提交日程并确认。',
      DEVICE_OFFLINE: localCore
        ? '本机工具离线，请重开 Aria 后重试。'
        : '旧设备已离线。新版 Aria 仅在 Mac 本机工作区提供日历。',
      DEVICE_NOT_PAIRED: localCore ? '本机工具尚未就绪，请稍后重试。' : '请在 Mac 本机工作区使用日历。',
    }
    const hint = help[code] ?? setupMessage(code)
    if (!hint) return null
    return (
      <section className="report-help" aria-label="日历访问帮助">
        <p>{hint}</p>
        {code === 'DEVICE_NOT_PAIRED' && <button onClick={openDevices}>打开目录与权限</button>}
      </section>
    )
  }
  const event = events.findLast(
    (e) =>
      e.stepId === step.stepId &&
      [
        'reports.read',
        'reports.search',
        'files.read',
        'files.search',
        'files.list',
        'files.stat',
        'files.count',
      ].includes(String(e.data.toolId)) &&
      (e.type === 'tool.denied' || e.type === 'tool.result'),
  )
  if (!event) return null
  const generic = String(event.data.toolId).startsWith('files.')
  const missing =
    event.data.code === 'FILE_NOT_FOUND' || event.data.code === 'NOT_TEXT' || event.data.code === 'FILE_TOO_LARGE'
  const update = event.data.code === 'DEVICE_UPDATE_REQUIRED'
  if (
    ['DIRECTORY_REQUIRED', 'ROOT_NOT_SELECTED', 'ROOT_NOT_BOUND'].includes(String(event.data.reason)) ||
    event.data.code === 'ROOT_CHANGED'
  )
    return directorySelected && event.data.code !== 'ROOT_CHANGED' ? (
      <section className="report-help" aria-label="会话读取范围">
        <p role="status">目录已授权。点击「重试当前步骤」或补充消息继续。</p>
      </section>
    ) : (
      <section className="report-help" aria-label="会话读取范围">
        <p>
          {event.data.code === 'ROOT_CHANGED'
            ? '原目录已变更，请重新确认读取范围。'
            : '选择目录后可重试当前步骤或补充消息，原任务会保留。'}
        </p>
        <button className="grant" disabled={sending} onClick={openDirectory}>
          选择会话目录
        </button>
        <button onClick={openDevices}>打开目录与权限</button>
      </section>
    )
  if (!missing && !update && event.type !== 'tool.denied') return null
  return (
    <section className="report-help" aria-label={generic ? '文件读取帮助' : '周报读取帮助'}>
      {missing && !generic && event.data.code !== 'FILE_NOT_FOUND' ? (
        <>
          <p>周报读取支持 64 KiB 以内的 UTF-8 Markdown 文件。</p>
          <button disabled={sending} onClick={() => void send('查找周报')}>
            重新查找周报
          </button>
        </>
      ) : missing && generic ? (
        <>
          <p>
            {event.data.code === 'FILE_TOO_LARGE'
              ? '文件过大，请用关键词检索相关段落，或拆分文件后重新选择。'
              : '可按名称查找所有类型的文件，可读取 UTF-8 纯文本。'}
          </p>
          <button disabled={sending} onClick={() => void send('find *')}>
            查看目录中的文件
          </button>
        </>
      ) : missing ? (
        <>
          <button className="grant" disabled={sending} onClick={() => void send('查找周报')}>
            自动查找周报
          </button>
          <p>
            也可以直接发送实际文件名或相对路径，例如 <code>2026/周报.md</code>。请保留空格和 .md 后缀，不要加目录别名。
          </p>
          <p>使用示例时，将「第 50 周.md」保存到授权目录顶层，再发送「总结周报 第 50 周.md」。</p>
          <SampleReport />
        </>
      ) : (
        <p>
          {update
            ? '请从菜单栏退出旧版 Aria，再打开新版桌面端并重试。'
            : event.data.reason === 'FILES_UNBOUND'
              ? '请在服务端启用 files 插件，并将 ' + String(event.data.toolId) + ' 加入 ARIA_TOOL_BINDINGS。'
              : event.data.reason === 'SEARCH_UNBOUND'
                ? '请将 reports.search 和 reports.read 加入 ARIA_TOOL_BINDINGS，重启后确认目录绑定。'
                : event.data.reason === 'DEVICE_TOOL_UNBOUND'
                  ? '请在服务端配置中将 reports.read 加入 ARIA_TOOL_BINDINGS，重启后检查目录绑定。'
                  : '在「目录与权限」中核对设备状态、目录和数据去向，确认绑定后回到这里重试。'}
        </p>
      )}
      <button onClick={openDevices}>打开目录与权限</button>
    </section>
  )
}
function FolderCapabilities({ state }: { state: DeviceStatus }) {
  const { device, enabled } = state
  return (
    <>
      {state.fileSearchEnabled && (
        <p>
          允许检索目录及子目录中的各类文件名和 UTF-8 文本内容。电脑返回相对路径、大小、修改时间和命中行号。
          {!state.fileReadEnabled && '通用检索未启用读取，候选不会交给模型。'}
        </p>
      )}
      {state.fileReadEnabled && <p>允许读取 UTF-8 文本文件。</p>}
      {((state.fileSearchEnabled && state.fileReadEnabled) || state.searchEnabled) && (
        <p>
          在会话中选择目录后，模型可以按需浏览目录、查询属性、检索、统计和选读文本。只列目录时不自动读取正文。
          {enabled ? '未授权的文件会逐份申请读取权限。' : '已绑定范围内无需逐份确认。'}
        </p>
      )}
      {state.reportReadEnabled && (
        <p>周报插件可{state.searchEnabled ? '检索和' : ''}读取 64 KiB 以内的 Markdown 周报。</p>
      )}
      {device?.online &&
        (((state.fileReadEnabled || state.fileSearchEnabled) && !state.filesSupported) ||
          (state.searchEnabled && !state.searchSupported)) && (
          <p>此电脑需升级桌面端以支持已启用的工具。请从菜单栏退出 Aria，再打开新版。</p>
        )}
      {(state.fileReadEnabled || state.reportReadEnabled) && <p>默认接收方为 {state.destination}</p>}
      {!enabled && <p>工作与生活助手均能使用上述已绑定的能力，无需单独申请。</p>}
      {!state.available && !localCore && <p>请先在服务端启用 files 插件并绑定 files.search 或 files.read。</p>}
    </>
  )
}

function FolderGuidance({ state, bound }: { state: DeviceStatus; bound: boolean }) {
  return bound ? (
    <>
      {state.fileSearchEnabled && state.filesSupported && (
        <p>试试「列出目录下的文件」「find *.pdf」或「grep 订单退款」。</p>
      )}
      {state.fileReadEnabled && state.filesSupported && <p>指定文本路径可以直接发送「读取文件 src/main.ts」。</p>}
      {state.reportReadEnabled && (
        <p>
          <SampleReport /> · 将示例保存到绑定目录，再发送「总结周报 第 50 周.md」。
        </p>
      )}
    </>
  ) : (
    state.available && (
      <p>未全局绑定的目录可在会话内单独授权。{!state.device?.online && '请等待电脑上线并同步策略。'}</p>
    )
  )
}

export function Devices() {
  const [state, setState] = useState<DeviceStatus>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState<DeviceChange>()
  const busy = !!pending
  const [confirm, setConfirm] = useState<DeviceChange>()
  const version = useRef(0)
  async function refresh() {
    const i = ++version.current
    const info = await api<DeviceStatus>('devices')
    if (i !== version.current) return
    setState(info)
  }
  useEffect(() => {
    const poll = () => refresh().catch((e) => setError(message(e)))
    void poll()
    const timer = window.setInterval(poll, 1200)
    return () => {
      clearInterval(timer)
      version.current++
    }
  }, [])
  const [notice, setNotice] = useState('')
  async function change(action: DeviceChange) {
    if (busy) return
    setPending(action)
    setNotice('')
    setError('')
    try {
      await api('devices/change', action)
      setNotice(action.kind === 'revokeGrant' ? '已撤销授权，下次使用需重新核对。' : '已更新目录与权限设置。')
      setConfirm(undefined)
      await refresh()
    } catch (e) {
      setError(message(e))
    } finally {
      setPending(undefined)
    }
  }
  if (!state) return <section role={error ? 'alert' : 'status'}>{error || '正在读取权限与设备…'}</section>
  const { device, enabled, bound, revision } = state
  const roots = state.roots ?? (device?.root ? [{ ...device.root, bound }] : [])
  const history = state.history.filter((item) => Object.hasOwn(events, item.event))
  return (
    <section className="devices">
      {hasNativeSettings() ? (
        <>
          <LocalFolders info={state} pending={pending} change={change} />
          {device && roots.length > 0 && (
            <details className="folder-capabilities">
              <summary>目录访问说明</summary>
              <FolderCapabilities state={state} />
              <FolderGuidance state={state} bound={roots.some((r) => r.bound)} />
            </details>
          )}
        </>
      ) : (
        <>
          <h3>
            <Laptop />
            个人电脑
          </h3>
          {!device && localCore ? (
            <p>正在启动本机工具…</p>
          ) : !device ? (
            <p>此工作区没有已连接的电脑。请在 Mac 本机工作区使用文件和日历工具。</p>
          ) : (
            <>
              <strong>{device.name}</strong> · {device.online ? '在线 · 策略已同步' : '离线或等待同步'}
              <p>
                指纹 <code>{fingerprint(device.fingerprint)}</code>
              </p>
              <div className="device-box">
                <strong>
                  <FolderCheck />
                  {roots.length ? '文件目录' : '尚未选择目录'}
                </strong>
                {!roots.length ? (
                  <p>在聊天输入框旁点「读取目录」，即可添加并授权本会话。</p>
                ) : (
                  <>
                    <FolderCapabilities state={state} />
                    <p>
                      只给单个会话授权时，在聊天输入框旁选择目录即可。此处为全局绑定，首个根目录可供未设置范围的默认模型会话使用。解除绑定会撤销该目录下的会话授权。
                    </p>
                    {roots.map((root) => (
                      <div key={root.id} className="bound-root">
                        <strong>{root.alias}</strong>
                        <button
                          disabled={busy || (!root.bound && (!device.online || !state.available))}
                          className={root.bound ? '' : 'grant'}
                          onClick={() => change({ kind: root.bound ? 'unbind' : 'bind', rootId: root.id, revision })}
                        >
                          {pending && 'rootId' in pending && pending.rootId === root.id
                            ? root.bound
                              ? '正在解除…'
                              : '正在绑定…'
                            : root.bound
                              ? '解除目录绑定'
                              : '绑定文件目录'}
                        </button>
                      </div>
                    ))}
                    <FolderGuidance state={state} bound={roots.some((r) => r.bound)} />
                  </>
                )}
              </div>
              {!localCore && (
                <button disabled={busy} onClick={() => setConfirm({ kind: 'revoke', deviceId: device.id, revision })}>
                  撤销电脑
                </button>
              )}
            </>
          )}
        </>
      )}
      <h3>
        <ShieldCheck />
        助手级授权 · {enabled ? '已开启' : '已关闭'}
      </h3>
      <p>
        {enabled
          ? '工作与生活助手分别申请检索、读取和日历权限。检索授权仅覆盖相同条件，读取授权仅覆盖指定文件。'
          : '只使用已启用的工具和已授权的资源。开启后，两位助手需要分别申请工具权限。'}
      </p>
      <button
        disabled={busy}
        onClick={() =>
          enabled
            ? setConfirm({ kind: 'permissions', enabled: false, revision })
            : change({ kind: 'permissions', enabled: true, revision })
        }
      >
        {pending?.kind === 'permissions' && pending.enabled
          ? '正在开启…'
          : enabled
            ? '关闭助手级授权'
            : '开启助手级授权'}
      </button>
      {confirm && (
        <SettingsDialog
          title={confirm.kind === 'revoke' ? '撤销电脑？' : '关闭助手级授权？'}
          confirm
          busy={busy}
          close={() => setConfirm(undefined)}
        >
          <p>
            {confirm.kind === 'revoke'
              ? '撤销后将断开电脑并停止使用本机工具。新版桌面端无法重新配对。'
              : '关闭后工作、生活助手都可使用已启用的工具和已授权的本机资源。创建日程仍须逐次确认。旧申请和授权会失效，重新开启需要重新申请。'}
          </p>
          {error && <p role="alert">{error}</p>}
          <footer>
            <button disabled={busy} onClick={() => setConfirm(undefined)}>
              取消
            </button>
            <button className="danger" disabled={busy} onClick={() => change(confirm)}>
              {pending === confirm ? '正在处理…' : confirm.kind === 'revoke' ? '确认撤销' : '确认关闭'}
            </button>
          </footer>
        </SettingsDialog>
      )}
      {notice && (
        <p role="status" className="action-notice">
          {notice}
        </p>
      )}
      {enabled && <h3>当前授权 · {state.grants.length}</h3>}
      {enabled &&
        state.grants.map((g) => (
          <div key={g.grantId} className="device-box">
            <strong>
              {name(g.assistantId)} · {g.toolId}
            </strong>
            <p>{g.resource}</p>
            {g.expires && (
              <small>
                授权 {g.grantId} · {g.choice === 'always' ? '可信项目' : '本任务'} ·{' '}
                {new Date(g.expires).toLocaleString()} 到期 · 已派发 {g.uses ?? 0} 次
                {g.lastUsed && ' · 最近 ' + new Date(g.lastUsed).toLocaleString()}
              </small>
            )}
            <button disabled={busy} onClick={() => change({ kind: 'revokeGrant', grantId: g.grantId, revision })}>
              {pending?.kind === 'revokeGrant' && pending.grantId === g.grantId
                ? '正在撤销…'
                : g.choice === 'always'
                  ? g.expires
                    ? '撤销项目信任'
                    : '撤销持续授权'
                  : g.choice === 'task'
                    ? '撤销任务授权'
                    : '撤销本次授权'}
            </button>
          </div>
        ))}
      {!confirm && error && <p role="alert">{error}</p>}
      <details>
        <summary>配置与设备记录 · 策略 {revision}</summary>
        {history.length === 0 && <p>暂无记录</p>}
        {history.map((item, i) => (
          <p key={i}>
            {new Date(item.time).toLocaleString()} · {item.assistantId ? name(item.assistantId) + ' · ' : ''}
            {events[item.event]} · v{item.revision}
            {item.reference && <small> · {item.reference}</small>}
          </p>
        ))}
      </details>
    </section>
  )
}
// Compare complete lines without allocating an array for every line in a large file.
function changedLines(before: string, after: string) {
  let start = 0,
    line = 1
  for (let i = 0; i < Math.min(before.length, after.length) && before[i] === after[i]; i++) {
    if (before[i] === '\n') {
      start = i + 1
      line++
    }
  }
  let suffix = 0
  const max = Math.min(before.length, after.length) - start
  for (let i = 1; i <= max && before.at(-i) === after.at(-i); i++) {
    const a = before.length - i,
      b = after.length - i
    if ((a === start || before[a - 1] === '\n') && (b === start || after[b - 1] === '\n')) suffix = i
  }
  return {
    line,
    changed: after.slice(start, after.length - suffix),
    removed: before.slice(start, before.length - suffix),
  }
}

export function WritePreview({ preview }: { preview: NonNullable<PermissionCard['writePreview']> }) {
  const { before, after, mode } = preview
  const [full, setFull] = useState(false)
  const { line, changed, removed } = useMemo(() => changedLines(before ?? '', after), [before, after])
  const bytes = useMemo(() => new Blob([after]).size, [after])
  return (
    <section className="write-preview" aria-label="写入预览">
      <div className="write-preview-heading">
        <b>{{ create: '新建文件', append: '追加内容', replace: '替换全文' }[mode]}</b>
        <span>UTF-8 · {bytes} 字节</span>
        {before !== null && (
          <button type="button" onClick={() => setFull(!full)}>
            {full ? '查看差异' : '查看完整新内容'}
          </button>
        )}
      </div>
      {before === null || full ? (
        <pre>{after}</pre>
      ) : (
        <pre aria-label="内容差异">
          {line > 1 && (
            <span>
              第 {line} 行起{'\n'}
            </span>
          )}
          {removed && <del>{removed}</del>}
          {changed && <ins>{changed}</ins>}
        </pre>
      )}
      <small>
        {after.endsWith('\n') ? '结尾有换行' : '结尾无换行'} ·{' '}
        {mode === 'create' ? '已存在同名文件时停止' : '原文件内容变化时停止'}
      </small>
    </section>
  )
}
function shellPreview(args?: string) {
  if (!args) return
  try {
    const { command, stdin } = JSON.parse(args)
    if (typeof command === 'string' && command.trim() && typeof stdin === 'string') return { command, stdin }
  } catch {
    return
  }
}
export function Approval({
  card,
  id,
  onAction,
}: {
  card: PermissionCard
  id: string
  onAction?: (action: PermissionAction) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const shell = card.shellRequest ? shellPreview(card.arguments) : undefined
  const ids = useRef(new Map<PermissionChoice, string>())
  const [choicePending, setChoicePending] = useState<PermissionChoice>()
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    setExpired(Date.now() >= card.expiresAt)
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, card.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [card.expiresAt])
  async function decide(choice: PermissionChoice) {
    if (busy || (choice !== 'deny' && Date.now() >= card.expiresAt)) return
    setChoicePending(choice)
    const actionId = ids.current.get(choice) ?? crypto.randomUUID()
    ids.current.set(choice, actionId)
    setBusy(true)
    try {
      const action: PermissionAction = {
        actionId,
        choice,
        requestId: card.requestId,
        revision: card.revision,
        ...(choice === 'once' && (card.writePreview || card.scriptPreview) && card.writeDigest
          ? { writeDigest: card.writeDigest }
          : {}),
      }
      if (onAction) await onAction(action)
      else await api('conversations/' + encodeURIComponent(id) + '/permission', action)
    } catch (e) {
      setError(message(e))
      setBusy(false)
    }
  }
  return (
    <section className="approval" data-pending={pendingId.permission(card)} aria-label={permissionTitle(card)}>
      <strong>
        <ShieldCheck />
        {name(assistant)}
        {permissionTitle(card)}
      </strong>
      <p>{card.resource}</p>
      {card.shellRequest && (
        <p>
          {card.toolId === 'shell.network'
            ? '允许对外联网，命令和输入可能发送到其他服务。'
            : card.toolId === 'shell.scratch'
              ? '可读取同一任务上次留下的临时文件。写回原目录需另行确认。'
              : '禁止联网。'}
          {card.reusableShell ? '限时授权后相同命令可重复运行。' : '整段命令将执行一次。'}输出和错误信息会发给当前模型。
        </p>
      )}
      {card.toolId === 'files.write' && <p>确认后会修改原目录中的文件。请核对路径和差异。</p>}
      {card.toolId === 'files.write' &&
        (card.writePreview ? (
          <WritePreview preview={card.writePreview} />
        ) : (
          <p role="alert">预览已失效，请重新提交。</p>
        ))}
      {card.scriptRequest &&
        (card.scriptPreview ? (
          <>
            <strong>
              {card.scriptPreview.path} · v{card.scriptPreview.version}
            </strong>
            <pre className="approval-params">{card.scriptPreview.source}</pre>
            {card.scriptFiles?.length ? (
              <>
                <strong>只读文件副本 · 当前会话已读取</strong>
                <pre className="approval-params">{card.scriptFiles.join('\n')}</pre>
              </>
            ) : (
              <p>本次不提供目录文件。</p>
            )}
            <strong>本次参数</strong>
          </>
        ) : (
          <p role="alert">脚本预览已失效，请重新提交。</p>
        ))}
      {card.shellRequest ? (
        shell ? (
          <>
            <strong>完整 Shell 命令</strong>
            <pre dir="ltr" className="approval-params">
              {shell.command}
            </pre>
            <strong>标准输入 · {new TextEncoder().encode(shell.stdin).length} 字节</strong>
            {shell.stdin && (
              <pre dir="ltr" className="approval-params">
                {JSON.stringify(shell.stdin)}
              </pre>
            )}
          </>
        ) : (
          <p role="alert">命令预览已失效，请重新提交。</p>
        )
      ) : (
        card.arguments && <pre className="approval-params">{card.arguments}</pre>
      )}
      <p>
        {card.purpose} · {card.operationId ?? card.toolId}
      </p>
      <p>数据去向 · {card.destination}</p>
      <p>
        仅限以上范围，{new Date(card.expiresAt).toLocaleTimeString()} 前有效。
        {onAction ? '可以拒绝申请或停止当前任务。' : '发送新消息将取消本次申请。'}
      </p>
      {card.reusableExtension && <p>仅复用同一隔离脚本版本、参数、目录、助手和接收方的授权。可在目录与权限撤销。</p>}
      {card.reusableShell && <p>仅复用以上完全相同的只读命令、目录、助手和接收方。可在目录与权限撤销。</p>}
      {expired && <p role="status">申请已过期，请重新发起任务。</p>}
      {busy && <p role="status">{choicePending === 'deny' ? '正在拒绝申请…' : '正在提交确认，请等待执行回执…'}</p>}
      <div>
        {(['once', 'task', 'always', 'deny'] as const)
          .filter(
            (choice) =>
              card.reusableShell ||
              !card.onceOnly ||
              choice === 'once' ||
              choice === 'deny' ||
              card.reusableExtension === 'project' ||
              (card.reusableExtension === 'task' && choice === 'task'),
          )
          .map((choice, i) => (
            <button
              key={choice}
              aria-busy={busy && choicePending === choice}
              className={i === 0 ? 'grant' : ''}
              disabled={
                busy ||
                (expired && choice !== 'deny') ||
                (card.shellRequest && (!shell || Date.now() >= card.expiresAt) && choice !== 'deny') ||
                (card.scriptRequest &&
                  (!card.scriptPreview || !card.writeDigest || Date.now() >= card.expiresAt) &&
                  choice !== 'deny') ||
                (card.toolId === 'files.write' && (!card.writePreview || !card.writeDigest) && choice !== 'deny')
              }
              onClick={() => decide(choice)}
            >
              {
                {
                  once: card.shellRequest
                    ? '运行一次'
                    : card.scriptRequest
                      ? '确认运行'
                      : card.toolId === 'files.write'
                        ? '确认写入'
                        : '仅本次',
                  task: card.reusableShell || card.reusableExtension ? '本任务内 · 最长 1 小时' : '本任务内',
                  always: card.reusableShell || card.reusableExtension ? '信任此项目 24 小时' : '持续允许',
                  deny: '拒绝',
                }[choice]
              }
            </button>
          ))}
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
