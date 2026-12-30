import { useDirectoryShortcuts } from './directory-shortcuts'
import { backdrop } from './dialog'
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderX,
  Star,
  History,
  Settings2,
  X,
} from 'lucide-react'
import type {
  ConversationFiles,
  DeviceStatus,
  DirectoryPage,
  FileScopeChange,
  PluginPanel,
  RootInfo,
} from '@aria/contracts'
import { api, ApiError, assistant, localCore, message, remote } from './api'
import { useAnchoredPicker } from './useAnchoredPicker'

export type FilePlugins = {
  panel: PluginPanel | undefined
  refresh: () => Promise<void>
  enable: (id: string, onError?: (message: string) => void) => Promise<void>
}

export type DirectoryDraft = { change: FileScopeChange; scope: ConversationFiles }
export type DraftControl = {
  value: DirectoryDraft | undefined
  set: (value: DirectoryDraft | undefined) => void
}

type Props = {
  draft?: DraftControl | undefined
  plugins: FilePlugins
  ref?: Ref<{ open: () => void }>
  refreshScope?: () => void
  current: ConversationFiles | undefined
  defaultAllowed: boolean
  codexDestination?: string
  disabled: boolean
  active: boolean
  stop: (() => Promise<void>) | undefined
  select: (change: FileScopeChange) => Promise<void>
  project?: (() => void) | undefined
  manage: () => void
}
type Choice = NonNullable<ConversationFiles['directories']>[number]
const display = (d: Choice) => [d.alias, d.path].filter(Boolean).join('/')
const target = ({ rootId, path, identity }: Choice) => ({ rootId, path, identity })
type Location = { root: RootInfo; path: string }

function filePluginIssue(panel: PluginPanel) {
  const plugin = panel.plugins.find((p) => p.id === 'files')
  const read = plugin?.tools.find((t) => t.id === 'files.read')
  const search = plugin?.tools.find((t) => t.id === 'files.search')
  // Each click changes only the named switch. Re-enabling a plugin preserves tool opt-outs.
  if (plugin && !plugin.enabled && (read?.bound || search?.bound))
    return { id: plugin.id, label: '文件检索', reason: '「文件检索」插件已停用，无法读取文件。' }
  if (read?.bound && !read.enabled)
    return { id: read.id, label: '文件读取', reason: '文件读取已关闭，模型无法查看文件内容。' }
  if (search?.bound && !search.enabled)
    return { id: search.id, label: '文件搜索', reason: '文件搜索已关闭，模型无法浏览目录。' }
  if (!read?.bound) return { reason: '未配置文件读取工具。' }
  if (!search?.bound) return { reason: '未配置文件搜索工具。' }
}

export function FilePluginNotice({
  panel,
  disabled,
  enable,
  inPicker = false,
}: {
  inPicker?: boolean
  panel: PluginPanel
  disabled: boolean
  enable: (id: string) => Promise<void>
}) {
  const issue = filePluginIssue(panel)
  if (!issue) return null
  const { id, label, reason } = issue
  return (
    <div className="file-plugin-notice">
      <div role="status">
        {!inPicker && '目录已授权，但'}
        {reason}
        {id && (
          <small>
            启用后对{panel.assistantId === 'life' ? '生活助手' : '工作助手'}的所有对话生效，不会扩大目录范围。
          </small>
        )}
      </div>
      {id && (
        <button type="button" disabled={disabled} onClick={() => void enable(id)}>
          启用{label}
        </button>
      )}
    </div>
  )
}

export function DirectoryPicker({
  plugins,
  ref,
  current: persisted,
  draft,
  refreshScope,
  defaultAllowed,
  disabled,
  active,
  stop,
  select,
  manage,
  project,
  codexDestination,
}: Props) {
  const current = draft?.value?.scope ?? persisted
  const [open, setOpen] = useState(false)
  const { trigger, dialog } = useAnchoredPicker(open, setOpen)
  useImperativeHandle(ref, () => ({ open: () => trigger.current?.click() }), [trigger])
  const [selected, setSelected] = useState<Choice[]>([])
  const initialChoices = useRef<Choice[]>([])
  const [version, setVersion] = useState(0)
  const [status, setStatus] = useState<DeviceStatus>()
  const [unavailable, setUnavailable] = useState<string[]>([])
  const [location, setLocation] = useState<Location>()
  const [page, setPage] = useState<DirectoryPage>()
  const [loading, setLoading] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(0)
  const saved = current?.directories ?? []
  const changed = selected.length !== saved.length || selected.some((d, i) => d.identity !== saved[i]?.identity)
  const multi = status?.multipleDirectoriesSupported
  const candidate =
    location && page
      ? { rootId: location.root.id, alias: location.root.alias, path: location.path, identity: page.identity }
      : undefined
  const included = candidate && selected.some((d) => d.identity === candidate.identity)
  const overlaps =
    candidate &&
    selected.some(
      (d) =>
        d.rootId === candidate.rootId &&
        (!d.path ||
          !candidate.path ||
          d.path === candidate.path ||
          d.path.startsWith(candidate.path + '/') ||
          candidate.path.startsWith(d.path + '/')),
    )
  const next = candidate && !included ? [...selected, candidate] : selected
  const limit = next.length > 16
  const label =
    saved.length > 1
      ? saved.length + ' 个目录'
      : current?.state === 'disabled'
        ? '不读文件'
        : current?.state === 'revoked'
          ? '目录失效'
          : current?.path?.split('/').at(-1) || current?.root?.alias || '授权目录'
  const summary = saved.length
    ? saved.map(display).join('、')
    : current?.root
      ? [current.root.alias, current.path].filter(Boolean).join(' / ')
      : label
  const direct = status?.conversationDirectoriesSupported
  const roots = status?.roots?.filter((r) => direct || r.bound) ?? []
  const scopedOnly = location && !status?.roots.some((r) => r.id === location.root.id && r.bound)
  // Read the switch and confirmation revision from the same policy snapshot.
  const adding = next.some((d) => !saved.some((s) => s.identity === d.identity))
  const enableWithGrant =
    status?.filePluginDisabled &&
    (status.fileReadEnabled || status.fileSearchEnabled) &&
    (draft || !saved.length || adding || (location && !changed))
  function grantLabel(count: number) {
    if (saving) return '保存中…'
    if (enableWithGrant) return count > 1 ? '授权 ' + count + ' 个目录并启用文件检索' : '授权并启用文件检索'
    if (!location || count > 1) return '授权 ' + count + ' 个目录'
    return scopedOnly ? '仅授权本会话' : '确认使用此目录'
  }
  const shortcuts = useDirectoryShortcuts(open ? status?.device?.id : undefined)
  const places = shortcuts.entries.flatMap((entry) => {
    const root = roots.find((r) => r.id === entry.rootId)
    return root ? [{ ...entry, root }] : []
  })
  const online = status?.device?.online && status.directoriesSupported
  const hint = !status
    ? '正在获取目录…'
    : !status.roots
      ? '请重启新版 Aria 服务。'
      : !status.device
        ? localCore
          ? '本机工具正在启动，请稍后重试。'
          : '请在 Mac 本机工作区选择目录。'
        : !status.available
          ? localCore
            ? '请在「设置 → 插件」中启用文件工具。'
            : '请先在服务端启用文件工具。'
          : !status.device.online
            ? localCore
              ? '本机工具离线，请重开 Aria 后重试。'
              : 'Mac 离线，连接后可添加或浏览目录。'
            : !direct
              ? '更新 Mac 客户端和服务后，可在此添加并授权目录。'
              : ''
  const { refresh } = plugins
  useEffect(() => {
    if (!open) return
    void refresh()
    let disposed = false
    api<DeviceStatus>('devices')
      .then((s) => {
        if (disposed) return
        setStatus(s)
        if (localCore && !remote && s.device?.online && s.roots) {
          if (saved.some((d) => d.path || !s.roots.some((root) => root.id === d.rootId))) refreshScope?.()
        }
      })
      .catch((e) => {
        if (!disposed) setError(message(e))
      })
    return () => {
      disposed = true
      request.current++
    }
  }, [open, refresh])
  // Narrow the original grant only. Keep edits made while the snapshot was in flight.
  useEffect(() => {
    if (!open || !status?.device?.online || !current?.pruned || current.version <= version) return
    const original = initialChoices.current
    const remaining = current.directories ?? []
    if (
      remaining.length >= original.length ||
      remaining.some((d) => !original.some((old) => old.identity === d.identity))
    )
      return
    const expired = new Set(
      original.filter((d) => !remaining.some((item) => item.identity === d.identity)).map((d) => d.identity),
    )
    initialChoices.current = remaining
    setSelected((items) => items.filter((item) => !expired.has(item.identity)))
    setVersion(current.version)
  }, [open, status, current, version])
  async function reloadPolicy(key = request.current) {
    try {
      const next = await api<DeviceStatus>('devices')
      if (key !== request.current) return
      if (next.device?.id !== status?.device?.id) throw Error('设备已变化，请重新打开目录选择。')
      setStatus(next)
      return next
    } catch (e) {
      if (key !== request.current) return
      setStatus(undefined)
      setError(message(e))
    }
  }
  async function enablePlugin(id: string) {
    if (saving || active || choosing || loading || disabled || !status) return
    setSaving(true)
    setError('')
    try {
      await plugins.enable(id, setError)
      await reloadPolicy()
    } finally {
      setSaving(false)
    }
  }
  async function choose() {
    if (!status?.device || choosing || active || saving) return
    const key = ++request.current
    setChoosing(true)
    setError('')
    try {
      const { rootId } = await api<{ rootId: string | null }>('devices/choose-directory', { revision: status.revision })
      if (!rootId) return
      // A new local choice reconnects with an authenticated inventory. Never
      // infer a selection from list order, an alias, or a different Mac.
      for (let i = 0; i < 32 && key === request.current; i++) {
        const next = await api<DeviceStatus>('devices')
        if (key !== request.current) return
        if (next.device?.id !== status.device.id) throw Error('设备已变化，请重新打开目录选择。')
        const root = next.roots.find((r) => r.id === rootId)
        if (next.device.online && next.conversationDirectoriesSupported && root) {
          setStatus(next)
          setChoosing(false)
          await browse({ root, path: '' }, false, next)
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 350))
      }
      if (key === request.current) throw Error('Mac 还未同步所选目录，请稍后重新打开。')
    } catch (e) {
      if (key === request.current) setError(message(e))
    } finally {
      if (key === request.current) setChoosing(false)
    }
  }
  async function browse(next?: Location, more = false, device = status) {
    const key = ++request.current
    setError('')
    setLocation(next)
    if (!more) setPage(undefined)
    setLoading(!!next)
    if (!next || !device) return
    try {
      const result = await api<DirectoryPage>('devices/directories', {
        rootId: next.root.id,
        path: next.path,
        revision: device.revision,
        ...(device.conversationDirectoriesSupported ? { forConversation: true } : {}),
        ...(more ? { after: page?.names.at(-1) } : {}),
      })
      if (key !== request.current) return
      if (more && page && result.identity !== page.identity) {
        setPage(undefined)
        throw Error('目录已替换，请返回上级重新进入。')
      }
      setPage(more && page ? { ...result, names: [...page.names, ...result.names] } : result)
    } catch (e) {
      if (key !== request.current) return
      setError(message(e))
      if (e instanceof ApiError && e.code === 'ROOT_CHANGED') {
        setPage(undefined)
        const inventory = await reloadPolicy(key)
        if (key !== request.current) return
        setLocation(undefined)
        if (!next.path && inventory?.roots.some((root) => root.id === next.root.id)) {
          setUnavailable((ids) => [...ids, next.root.id])
          setError('无法确认目录是否仍存在，已保留记录。重新打开目录选择可重试。')
        }
        if (inventory?.device?.online && localCore && !remote) {
          const ids = new Set(inventory.roots.map((root) => root.id))
          setSelected((items) => items.filter((item) => ids.has(item.rootId)))
          refreshScope?.()
        }
      }
    } finally {
      if (key === request.current) setLoading(false)
    }
  }
  async function apply(choices: Choice[]) {
    const [first, ...additional] = choices.map(target)
    const directory = first ?? null
    if (!status || saving || active || disabled) return
    setError('')
    setSaving(true)
    try {
      const change: FileScopeChange = {
        directory,
        ...(directory && enableWithGrant ? { enableFilePlugin: true } : {}),
        ...(additional.length ? { additional } : {}),
        ...(directory && direct ? { forConversation: true } : {}),
        confirm: true,
        revision: status.revision,
        version,
      }
      if (draft) {
        if (change.enableFilePlugin) {
          const key = request.current
          const latest = await api<DeviceStatus>('devices')
          if (request.current !== key) return
          if (latest.revision !== change.revision || latest.device?.id !== status.device?.id)
            throw new ApiError('STALE_REVISION')
        }
        const root = choices[0]
        draft.set({
          change,
          scope: root
            ? {
                version: 0,
                state: 'selected',
                directories: choices,
                root: { id: root.rootId, alias: root.alias },
                path: root.path,
              }
            : { version: 0, state: 'disabled' },
        })
      } else await select(change)
      shortcuts.remember(choices)
      setOpen(false)
    } catch (e) {
      setError(message(e))
      if (e instanceof ApiError && e.code === 'STALE_REVISION') await Promise.all([refresh(), reloadPolicy()])
    } finally {
      setSaving(false)
    }
  }
  function back() {
    if (!location) return
    void browse(
      location.path ? { root: location.root, path: location.path.split('/').slice(0, -1).join('/') } : undefined,
    )
  }
  return (
    <>
      <button
        ref={trigger}
        className="directory-trigger"
        disabled={disabled}
        title={draft?.value ? summary + ' · 首次发送时生效' : summary}
        aria-label={'会话读取目录 · ' + summary}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-state={current?.state}
        onClick={() => {
          initialChoices.current = saved
          setSelected(saved)
          setVersion(current?.version ?? 0)
          setStatus(undefined)
          setUnavailable([])
          setError('')
          setLocation(undefined)
          setPage(undefined)
          setLoading(false)
          setChoosing(false)
          setOpen(true)
        }}
      >
        {current?.state === 'selected' ? <FolderOpen /> : current ? <FolderX /> : <Folder />}
        <span>
          {!current && !codexDestination ? (
            <>
              <span className="directory-verb">授权</span>目录
            </>
          ) : (
            label
          )}
        </span>
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            className="model-picker directory-picker"
            aria-label="会话读取目录"
            onCancel={(e) => {
              e.preventDefault()
              if (!saving && !choosing) setOpen(false)
            }}
            onClick={(e) => {
              if (!(saving || choosing) && backdrop(e)) setOpen(false)
            }}
          >
            <div className="picker-heading">
              {location && (
                <button aria-label="返回上级目录" disabled={saving} onClick={back}>
                  <ArrowLeft />
                </button>
              )}
              <strong>
                {location ? [location.root.alias, location.path].filter(Boolean).join(' / ') : '会话读取目录'}
              </strong>
              {shortcuts.active && candidate && (
                <button
                  type="button"
                  aria-label={shortcuts.starred(candidate) ? '取消收藏目录' : '收藏目录'}
                  aria-pressed={shortcuts.starred(candidate)}
                  disabled={saving}
                  onClick={() =>
                    shortcuts.toggle(
                      candidate,
                      roots.map((r) => r.id),
                    )
                  }
                >
                  <Star fill={shortcuts.starred(candidate) ? 'currentColor' : 'none'} />
                </button>
              )}
              {project && !location && !changed && (
                <button
                  type="button"
                  aria-haspopup="dialog"
                  disabled={saving || choosing}
                  onClick={() => {
                    setOpen(false)
                    project()
                  }}
                >
                  项目管理
                </button>
              )}
              <button aria-label="关闭目录选择" disabled={saving || choosing} onClick={() => setOpen(false)}>
                <X />
              </button>
            </div>
            {enableWithGrant ? (
              <div className="file-plugin-notice" role="status">
                <div>
                  {draft ? '首次发送时' : '授权时'}将启用「文件检索」。
                  <small>
                    插件对{assistant === 'life' ? '生活助手' : '工作助手'}
                    的所有对话生效。目录仅授权本对话，读取和搜索开关保持原设置。
                  </small>
                </div>
              </div>
            ) : (
              status &&
              plugins.panel && (
                <FilePluginNotice
                  inPicker
                  panel={plugins.panel}
                  disabled={disabled || active || saving || loading || choosing}
                  enable={enablePlugin}
                />
              )
            )}
            {!location && !selected.length && !changed && (
              <p>
                {current?.root
                  ? '当前范围 · ' + summary
                  : current?.state === 'disabled'
                    ? '当前会话已关闭文件访问。'
                    : current?.state === 'revoked'
                      ? '原目录已失效，请重新选择。'
                      : defaultAllowed && status?.bound && status.device?.root
                        ? '默认范围 · ' + status.device.root.alias
                        : roots.length
                          ? multi
                            ? '选择目录或子目录，可同时授权多个。'
                            : '选择一个目录，或进入它的子目录。'
                          : '尚未设置本会话的读取范围。'}
              </p>
            )}
            {!!selected.length && (
              <section className="directory-selections" aria-label="已选目录">
                <p>
                  {changed ? '待保存' : '已选'} · {selected.length} 个目录
                </p>
                <div>
                  {selected.map((d) => (
                    <button
                      type="button"
                      key={d.identity}
                      aria-label={'移除 ' + display(d)}
                      title={display(d)}
                      disabled={disabled || saving || choosing || active}
                      onClick={() => {
                        setSelected(selected.filter((item) => item.identity !== d.identity))
                        setError('')
                      }}
                    >
                      <span>{display(d)}</span>
                      <X />
                    </button>
                  ))}
                </div>
              </section>
            )}
            {hint && !error && <p>{hint}</p>}
            {!location && direct && online && status?.available && (
              <>
                <button
                  className="add-directory"
                  disabled={disabled || active || saving || choosing}
                  onClick={() => void choose()}
                >
                  <FolderPlus />
                  {choosing ? '等待 Mac 选择…' : '从 Mac 添加目录'}
                </button>
                <p role="status">
                  {localCore
                    ? choosing
                      ? '请在本机选择目录，回到这里确认。'
                      : '添加只会保存到本机列表，不会授权读取。确认后才会告知模型本对话所选目录。'
                    : choosing
                      ? '请在已连接的 Mac 上选择或取消。选好后回到这里确认。'
                      : '目录名和浏览的子目录名会同步到服务端，绝对路径留在 Mac。添加后仍需确认才能读取。'}
                </p>
              </>
            )}
            <div className="picker-list directory-list" key={location?.root.id + ':' + location?.path}>
              {shortcuts.failure && <p role="alert">{shortcuts.failure}</p>}
              {!location && places.length > 0 && (
                <>
                  {[true, false].map((starred) => {
                    const rows = places.filter((e) => e.starred === starred)
                    const title = starred ? '收藏目录' : '最近选择'
                    return (
                      rows.length > 0 && (
                        <details key={title} open className="directory-shortcuts">
                          <summary>
                            {title} · {rows.length}
                          </summary>
                          {rows.map(({ root, path }) => {
                            const name = [root.alias, path].filter(Boolean).join('/')
                            return (
                              <div key={JSON.stringify([root.id, path])} className="directory-place">
                                <button
                                  type="button"
                                  aria-label={title + ' · ' + name}
                                  disabled={
                                    !online || saving || choosing || !status?.available || unavailable.includes(root.id)
                                  }
                                  onClick={() => void browse({ root, path })}
                                >
                                  {starred ? <Folder /> : <History />}
                                  <span>{name}</span>
                                  <ChevronRight />
                                </button>
                                {starred && (
                                  <button
                                    type="button"
                                    aria-label={'取消收藏 · ' + name}
                                    onClick={() => shortcuts.toggle({ rootId: root.id, path })}
                                  >
                                    <Star fill="currentColor" />
                                  </button>
                                )}
                              </div>
                            )
                          })}
                          {!starred && (
                            <button type="button" onClick={shortcuts.clear}>
                              清除最近选择
                            </button>
                          )}
                        </details>
                      )
                    )
                  })}
                  <small>全部目录</small>
                </>
              )}
              {!location ? (
                roots.map((root) => (
                  <button
                    key={root.id}
                    disabled={!online || saving || choosing || !status?.available || unavailable.includes(root.id)}
                    onClick={() => void browse({ root, path: '' })}
                  >
                    <Folder />
                    <span>{root.alias}</span>
                    {unavailable.includes(root.id) ? (
                      <small>暂不可用</small>
                    ) : (
                      !root.bound && <small aria-hidden="true">按会话授权</small>
                    )}
                    {selected.some((d) => d.rootId === root.id) && <Check />}
                    <ChevronRight />
                  </button>
                ))
              ) : (
                <>
                  {page?.names.map((name) => {
                    const path = [location.path, name].filter(Boolean).join('/')
                    return (
                      <button key={name} disabled={saving} onClick={() => void browse({ root: location.root, path })}>
                        <Folder />
                        <span title={name}>{name}</span>
                        {selected.some((d) => d.rootId === location.root.id && d.path === path) && <Check />}
                        <ChevronRight />
                      </button>
                    )
                  })}
                  {page && !page.names.length && <p>没有可浏览的子目录，可直接选择当前目录。</p>}
                  {page?.more && (
                    <button disabled={loading || saving} onClick={() => void browse(location, true)}>
                      加载更多目录
                    </button>
                  )}
                  {loading && <p role="status">正在读取子目录…</p>}
                </>
              )}
            </div>
            {active ? (
              <div className="picker-impact">
                <p>请先完成或停止当前任务，再修改读取范围。</p>
                {stop && (
                  <button className="add-directory" disabled={disabled} onClick={() => void stop()}>
                    结束任务并继续选择
                  </button>
                )}
              </div>
            ) : (
              <div className="picker-impact">
                <p>
                  {draft && '首次发送时生效，未发送不会保存新会话。'}
                  {codexDestination ? (
                    <>{codexDestination} 可读取文件，并按要求直接写入文本。</>
                  ) : (
                    <>
                      目录名和相对路径会发给模型，文件内容按需发送。切换模型后沿用授权。
                      {localCore && !remote
                        ? '自动模式只读，「允许修改」可按要求直接写入。'
                        : '授权包含按任务权限写入文本。'}
                    </>
                  )}
                  {localCore && !remote && !codexDestination && next.length > 1 && '多目录不支持项目验证、差异和撤销。'}
                </p>
                <details>
                  <summary>授权范围与数据去向</summary>
                  {codexDestination ? (
                    <p>
                      授权仅限当前对话。可按需获取相对路径、文件属性和正文。移除授权不会清除已有对话内容，也不影响已关联项目的权限。
                    </p>
                  ) : (
                    <>
                      <p>
                        即使未读文件，本会话的模型也会收到所选目录名和相对子路径。绝对路径留在
                        Mac。路径、属性、内容和对话可能发给后续模型及压缩模型。关闭读取不会清除已有对话内容。
                      </p>
                      <p>可浏览、检索、统计和选读。写入支持新建、追加或替换文本。如需预览，请说“写入前先确认”。</p>
                      {localCore && !remote && next.length <= 1 && (
                        <p>
                          请只授权可信项目。「只测试」或「允许修改」可在单目录离线副本运行编译和测试，输出会发给当前模型。副本不含隐藏配置和符号链接，依赖网络的项目可能验证失败。
                        </p>
                      )}
                    </>
                  )}
                </details>
              </div>
            )}
            {overlaps && !included && (
              <p role="status">已选范围与此目录重叠。可先移除上方的重叠项，或继续进入子目录。</p>
            )}
            {limit && <p role="status">每个会话最多选择 16 个目录。</p>}
            {error && <p role="alert">{error}</p>}
            <div className="picker-actions">
              {location && multi ? (
                <button
                  disabled={disabled || active || saving || loading || !candidate || limit || !!overlaps}
                  onClick={() => {
                    setSelected(next)
                    void browse()
                  }}
                >
                  {included ? '已在列表中' : '加入并继续'}
                </button>
              ) : hint && status ? (
                <button
                  disabled={saving || choosing}
                  onClick={() => {
                    setOpen(false)
                    manage()
                  }}
                >
                  <Settings2 />
                  目录与权限
                </button>
              ) : (
                <button disabled={saving || choosing} onClick={() => setOpen(false)}>
                  取消
                </button>
              )}
              {location ? (
                <button
                  className="apply-model"
                  disabled={
                    disabled ||
                    active ||
                    saving ||
                    !online ||
                    !page ||
                    loading ||
                    limit ||
                    (!!overlaps && !included) ||
                    (next.length > 1 && !multi)
                  }
                  onClick={() => void apply(next)}
                >
                  {grantLabel(next.length)}
                </button>
              ) : changed && selected.length ? (
                <button
                  className="apply-model"
                  disabled={disabled || active || saving || choosing || !online || (selected.length > 1 && !multi)}
                  onClick={() => void apply(selected)}
                >
                  {grantLabel(selected.length)}
                </button>
              ) : (
                <button
                  disabled={disabled || active || saving || choosing || !status?.roots || current?.state === 'disabled'}
                  onClick={() => void apply([])}
                >
                  {saving ? '正在保存…' : '不读取文件'}
                </button>
              )}
            </div>
          </dialog>,
          document.body,
        )}
    </>
  )
}
