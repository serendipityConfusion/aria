const $ = (id) => document.getElementById(id)
const invoke = window.__TAURI__.core.invoke
const views = [...document.querySelectorAll('.management-tabs [data-view]')]
const filters = [...document.querySelectorAll('[data-filter]')]
let web = false
let state
let busy = false
let filter = 'all'
let historyKey = ''
let refreshId = 0
const text = (id, value) => {
  if ($(id).textContent !== value) $(id).textContent = value
}
function date(ms, full = false) {
  if (!ms) return '—'
  const d = new Date(ms)
  const clock = d.toLocaleTimeString('zh-CN', { hour12: false })
  return full ? d.toLocaleDateString('zh-CN') + ' ' + clock : clock
}
function elapsed(since) {
  if (!since) return '—'
  const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000))
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
}
function showView(id, focus = false) {
  for (const button of views) {
    const selected = button.dataset.view === id
    $(button.dataset.view).hidden = !selected
    if (selected) {
      button.setAttribute('aria-current', 'page')
      text('view-title', button.textContent.trim())
    } else button.removeAttribute('aria-current')
  }
  document.querySelector('main').scrollTop = 0
  text('error', '')
  if (focus) $('view-title').focus({ preventScroll: true })
}
for (const button of document.querySelectorAll('[data-view]')) {
  button.onclick = () => {
    if (!button.hasAttribute('aria-current')) showView(button.dataset.view, true)
  }
}
function renderEvents(id, entries) {
  const rows = entries.map((event) => {
    const row = document.createElement('li')
    row.dataset.kind = event.kind
    const icons = { connection: 'laptop', policy: 'shield' }
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    const use = document.createElementNS(icon.namespaceURI, 'use')
    use.setAttribute('href', '#' + icons[event.kind] + '-icon')
    icon.append(use)
    const detail = document.createElement('small')
    detail.textContent = event.detail
    const label = document.createElement('span')
    label.textContent = event.label
    const time = document.createElement('time')
    time.dateTime = new Date(event.time).toISOString()
    time.textContent = date(event.time, id === 'history')
    time.title = date(event.time, true)
    row.append(icon, label, detail, time)
    return row
  })
  if (!rows.length) {
    const empty = document.createElement('li')
    empty.textContent = '暂无设备活动'
    rows.push(empty)
  }
  $(id).replaceChildren(...rows)
}
function renderActivity(activity) {
  const entries = activity.filter((e) => e.kind === 'connection' || e.kind === 'policy')
  const key = filter + JSON.stringify(entries)
  if (historyKey === key) return
  historyKey = key
  renderEvents('recent', entries.slice(0, 3))
  renderEvents(
    'history',
    entries.filter((e) => filter === 'all' || e.kind === filter),
  )
}
for (const button of filters) {
  button.onclick = () => {
    filter = button.dataset.filter
    for (const item of filters) item.setAttribute('aria-pressed', String(item === button))
    renderActivity(state?.connection.activity ?? [])
  }
}
let folderKey = ''
function folderStatus(folders, policy) {
  const boundCount = folders.filter((f) => f.bound).length
  const bound = !!policy && !!folders.length && boundCount === folders.length
  const alias = folders.length > 1 ? folders.length + ' 个文件目录' : folders[0]?.alias
  const label = '目录'
  const status = !alias
    ? '未选择'
    : !policy
      ? '待同步'
      : bound
        ? '已绑定'
        : boundCount
          ? boundCount + ' 个已绑定'
          : '按会话授权'
  const display = alias || '选择' + label
  text('folder-name', display)
  text('alias', alias || '尚未选择' + label)
  for (const id of ['folder-status', 'folder-binding']) {
    text(id, status)
    $(id).dataset.state = bound ? 'bound' : alias ? 'waiting' : 'empty'
  }
  const key = JSON.stringify([folders, !!policy])
  if (key !== folderKey) {
    folderKey = key
    $('folder-list').replaceChildren(
      ...folders.map((f) => {
        const row = document.createElement('div')
        row.className = 'folder-row'
        if (folders.length > 1) {
          const title = document.createElement('span')
          title.textContent = f.alias
          const hint = document.createElement('small')
          hint.textContent = !policy ? '待同步' : f.bound ? '已绑定' : '按会话授权'
          title.append(hint)
          row.append(title)
        }
        const remove = document.createElement('button')
        remove.className = 'danger'
        remove.textContent = '移除目录'
        if (folders.length > 1) remove.setAttribute('aria-label', '移除目录 ' + f.alias)
        remove.onclick = () =>
          confirmChange(
            '移除目录',
            '将停止访问「' + f.alias + '」，已选择它的会话需重新选择。磁盘文件会保留。',
            'unbind',
            { id: f.id },
          )
        row.append(remove)
        return row
      }),
    )
  }
  text('folder-action', (alias ? '添加' : '选择') + label)
  text('choose', alias ? '添加目录…' : '选择目录…')
  let description
  if (!alias) description = '在对话输入框旁点「读取目录」，即可添加并授权目录。'
  else if (!policy) description = '已保留本机选择，连接恢复并同步策略后可查看绑定状态。'
  else if (!bound) description = '在聊天输入框旁选择目录，确认后仅对该会话生效。此处可移除目录或设置排除项。'
  else {
    const allowed = { fileSearch: '检索文件', fileRead: '读取文本', search: '检索周报', reportRead: '读取周报' }
    const tools = Object.entries(allowed)
      .filter(([key]) => policy[key])
      .map(([, title]) => title)
    description = tools.length
      ? '已启用' + tools.join('、') + '。' + (policy.enabled ? '各助手需单独申请权限。' : '')
      : '当前策略没有启用相关工具。'
  }
  text('folder-access', description)
}
let originKey = ''
function renderModelOrigins(origins) {
  const key = JSON.stringify(origins)
  if (key === originKey) return
  originKey = key
  $('model-grants').hidden = !origins.length
  $('model-origins').replaceChildren(
    ...origins.map((origin) => {
      const row = document.createElement('div')
      row.className = 'folder-row'
      const label = document.createElement('span')
      label.textContent = origin
      const revoke = document.createElement('button')
      revoke.className = 'danger'
      revoke.textContent = '撤销授权'
      revoke.setAttribute('aria-label', '撤销授权 ' + origin)
      revoke.onclick = () =>
        confirmChange('撤销授权', `下次连接 ${origin} 时会重新询问。已保存的模型配置会保留。`, 'revoke_model_origin', {
          origin,
        })
      row.append(label, revoke)
      return row
    }),
  )
}
function render(next) {
  renderModelOrigins(next.local ? (next.modelOrigins ?? []) : [])
  if (next.local || next.sharing !== undefined) {
    $('tool-source').hidden = false
    $('sharing').hidden = !web
    $('disconnect').hidden = !web
    $('open-web').hidden = !web
    $('setup').hidden = !web || !next.sharing
    text('sharing', next.sharing ? '暂停共享' : '本次运行启用 Web 工具共享')
    text(
      'sharing-help',
      web
        ? 'Web 工具共享使用单独的配对和目录。每次启动默认暂停，与远端工作区登录相互独立。'
        : '目录、授权与活动均保存在这台 Mac。登录服务器后使用独立的远端工作区。',
    )
  }
  const first = !state
  const changed = state?.paired !== next.paired
  state = next
  const { paired, connection: c } = state
  const fingerprint = state.fingerprint.match(/.{4}/g)?.join(' ') ?? ''
  $('startup').hidden = true
  $('setup').hidden = paired || next.sharing === false
  $('connected').hidden = !paired
  $('files-paired').hidden = !paired
  $('files-unpaired').hidden = paired
  $('status').hidden = !paired
  $('open-web').disabled = busy || !paired
  if (!first && changed) {
    $('info').close()
    $('confirm').close()
    $('code').value = ''
  }
  if (!paired) {
    $('notice').hidden = true
    if (first && state.url) {
      $('url').value = state.url
      $('name').value = state.name
    }
    const waiting = c.phase !== 'unpaired'
    $('pair').hidden = waiting
    $('pending').hidden = !waiting
    text('pair-note', !waiting && state.status !== '未配对' ? state.status : '')
    text('pair-status', c.phase === 'pending' ? '等待确认配对' : c.phase === 'reconnecting' ? '正在重连' : '正在连接')
    text(
      'pair-help',
      c.phase === 'reconnecting'
        ? state.status + '。请检查服务地址和网络。'
        : '在对话窗口或网页核对下方指纹，确认一致后点击「确认配对」。',
    )
    text('pending-name', state.name)
    text('pending-url', state.url)
    text('pair-fingerprint', fingerprint)
    if (changed) {
      historyKey = ''
      $('folder').reset()
      filter = 'all'
      for (const button of filters) button.setAttribute('aria-pressed', String(button.dataset.filter === 'all'))
    }
    renderActivity(c.activity ?? [])
    return
  }
  const online = state.sharing !== false && c.phase === 'online'
  const policy = online ? c.policy : null
  text(
    'status',
    state.sharing === false
      ? '已暂停'
      : online
        ? '在线 · 策略已同步'
        : c.phase === 'reconnecting'
          ? '正在重连'
          : '同步中',
  )
  $('status').classList.toggle('offline', !online)
  $('notice').hidden = online
  text(
    'notice',
    state.sharing === false
      ? '已保留 Web 配对，启动时默认暂停工具共享。'
      : c.phase === 'reconnecting'
        ? state.status + '。本机选择将保留，恢复后自动同步。'
        : state.status,
  )
  text('device-name', state.name)
  text('address', state.url)
  $('address').title = state.url
  text('version', 'Aria v' + state.version)
  text('uptime', elapsed(c.connectedAt))
  text('received', date(c.lastReceivedAt))
  $('received').title = date(c.lastReceivedAt, true)
  text('revision', policy ? 'v' + state.revision : '—')
  text('permissions', policy ? (policy.enabled ? '已开启' : '已关闭') : '—')
  text('endpoint', state.url)
  text(
    'transport',
    state.local ? '本机私有管道' : new URL(state.url).protocol === 'wss:' ? 'WSS · TLS 加密' : 'WS · 本机回环',
  )
  text('device-id', state.deviceId)
  text('fingerprint', fingerprint)
  text('since', date(c.connectedAt, true))
  text('last-message', date(c.lastReceivedAt, true))
  text('sync', date(c.syncedAt, true))
  folderStatus(state.folders ?? (state.alias ? [{ alias: state.alias, bound: policy?.folderBound }] : []), policy)
  renderActivity(c.activity ?? [])
}
async function refresh() {
  const id = ++refreshId
  try {
    const next = await invoke('status', { web })
    if (id === refreshId) render(next)
  } catch (e) {
    if (id !== refreshId) return
    if (state?.paired)
      render({
        ...state,
        status: '无法读取本机状态',
        connection: { ...state.connection, phase: 'reconnecting', policy: null, connectedAt: null },
      })
    else text('startup', '无法读取本机状态，正在重试…')
  }
}
async function run(cmd, data) {
  if (busy) return
  busy = true
  text('error', '')
  const actions = document.querySelectorAll('form button, #cancel-pair, #open-web, #tool-mode, #sharing, .danger')
  for (const button of actions) button.disabled = true
  try {
    const result = await invoke(cmd, ['choose', 'unbind'].includes(cmd) ? { ...data, web } : data)
    await refresh()
    return { result }
  } catch (e) {
    text('error', String(e))
  } finally {
    busy = false
    for (const button of actions) button.disabled = false
    $('open-web').disabled = !state?.paired
  }
}
$('pair').onsubmit = (e) => {
  e.preventDefault()
  const code = $('code').value
  $('code').value = ''
  void run('pair', { url: $('url').value.trim(), name: $('name').value.trim(), code })
}
$('open-workspace').onclick = () => run('show_workspace')
for (const button of document.querySelectorAll('.open-models')) button.onclick = () => run('show_models')
for (const button of document.querySelectorAll('.return-chat')) button.onclick = () => run('show_chat')
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.isComposing && !event.repeat && !document.querySelector('dialog[open]')) {
    event.preventDefault()
    void run('show_chat')
  }
})
$('open-web').onclick = () => run('open_web')
$('cancel-pair').onclick = () => run('cancel_pair')
$('folder').onsubmit = (e) => {
  e.preventDefault()
  void run('choose', {
    alias: $('label').value.trim(),
    exclude: $('exclude')
      .value.split(/[,，]/)
      .map((x) => x.trim())
      .filter(Boolean),
  }).then((saved) => {
    if (saved) {
      $('label').value = ''
      $('exclude').value = ''
    }
  })
}
$('details').onclick = () => {
  text('copy-result', '')
  $('info').showModal()
}
$('close').onclick = () => $('info').close()
for (const button of document.querySelectorAll('[data-copy]')) {
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText($(button.dataset.copy).textContent)
      text('copy-result', '已复制')
    } catch {
      text('copy-result', '请选中文字后手动复制。')
    }
  }
}
function confirmChange(title, description, cmd, data) {
  $('info').close()
  text('confirm-title', title + '？')
  text('consequence', description)
  text('proceed', '确认' + title)
  $('confirm').showModal()
  $('proceed').onclick = () => {
    $('confirm').close()
    void run(cmd, data)
  }
}
$('cancel').onclick = () => $('confirm').close()
$('disconnect').onclick = () =>
  confirmChange(
    '断开配对',
    '将清除 Web 配对和共享给 Web 的目录选择，不影响本机对话和目录。服务端设备记录需在「个人空间 → 设备与权限」中撤销。',
    'disconnect',
  )

$('tool-mode').onchange = () => {
  web = $('tool-mode').value === 'web'
  state = undefined
  for (const name of ['connected', 'setup', 'notice', 'status', 'files-paired', 'files-unpaired', 'sharing'])
    $(name).hidden = true
  $('startup').hidden = false
  text('startup', '正在读取状态…')
  historyKey = ''
  renderActivity([])
  $('folder').reset()
  $('info').close()
  $('confirm').close()
  folderKey = ''
  showView('overview')
  void refresh()
}
$('sharing').onclick = () => {
  if (state?.sharing) void run('share_web', { enabled: false })
  else
    confirmChange('启用 Web 工具共享', '已配对的 Web 可在原授权范围内调用工具。启用至本次退出为止。', 'share_web', {
      enabled: true,
    })
}
async function poll() {
  await refresh()
  setTimeout(poll, 1000)
}
void poll()
