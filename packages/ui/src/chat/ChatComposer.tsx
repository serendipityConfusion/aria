import { type ConnectionIssue, Feedback, guardPaste } from './Feedback'
import { projectIntent, conflictingProjectActions } from '@aria/contracts/project-intent'
import { composing } from '../dialog'
import { TaskStatus } from './TaskStatus'
import { uncertainCommand, type TaskPrompt } from './task-prompt'
import type { ComponentProps, RefObject } from 'react'
import { ArrowUp, ChevronRight, FoldVertical, LoaderCircle } from 'lucide-react'
import type {
  ChatSnapshot,
  ConversationModel,
  ConversationModelChange,
  FileScopeChange,
  PluginPanel,
  ProjectMode,
  ReasoningEffort,
  Workspace,
} from '@aria/contracts'
import { automaticStepLimit } from '@aria/contracts/steps'
import { HandoffBanner } from '../handoff/HandoffBanner'
import { isLocal, unavailableLocalModel } from '../local-model'
import { ProjectModePicker, modes } from './ProjectModePicker'
import { StepLimit } from './StepLimit'
import { DirectoryPicker, FilePluginNotice } from '../DirectoryPicker'
import { ModelPicker, type PickerControl } from '../ModelPicker'
import { SkillSuggestions } from '../CodexSkills'
import { MemoryBadge, type Personal } from '../plugins/memory'
import type { SpacePage } from '../space'

type Task = NonNullable<ChatSnapshot['task']>
type DirectoryPlugins = ComponentProps<typeof DirectoryPicker>['plugins']

export function ChatComposer({
  prompt,
  handoff,
  requests,
  projectMode,
  changeMode,
  stepLimit,
  saveStepLimit,
  error,
  clearError,
  warn,
  canRetry,
  sending,
  send,
  deviceWaiting,
  choices,
  remote,
  directoryVersion,
  panel,
  running,
  write,
  card,
  enableFileSetting,
  regular,
  text,
  setText,
  personal,
  field,
  loading,
  locked,
  desktop,
  waiting,
  writing,
  clock,
  available,
  weather,
  page,
  id,
  noModel,
  conversationModel,
  demo,
  fallback,
  inspectHandoff,
  picker,
  snapshot,
  disconnected,
  selectModel,
  openDevices,
  openProject,
  profile,
  effort,
  modelPicker,
  refreshScope,
  directoryPicker,
  filePlugins,
  directoryDraft,
  selectDirectory,
  destinations,
  localCore,
  needsModel,
}: {
  prompt: TaskPrompt | undefined
  handoff: import('react').ReactNode
  requests: readonly import('@aria/contracts').ModelAttempt[]
  projectMode: ProjectMode
  changeMode: (mode: ProjectMode) => void
  stepLimit: number | undefined
  saveStepLimit: (value: number | undefined) => void
  error: string
  clearError: () => void
  warn: (reason: string) => void
  canRetry: boolean
  sending: boolean
  send: (value: string, upgrade?: 'modify' | 'verify') => Promise<void>
  deviceWaiting: boolean
  choices: boolean
  remote: Workspace | null
  directoryVersion: number | undefined
  panel: PluginPanel | undefined
  running: boolean
  write: Task['write']
  card: Task['permission']
  enableFileSetting: (id: string, onError?: (message: string) => void) => Promise<void>
  regular: (value: string) => boolean
  text: string
  setText: (value: string) => void
  personal: Personal
  field: RefObject<HTMLTextAreaElement | null>
  loading: boolean
  locked: boolean
  desktop: boolean
  waiting: boolean
  writing: boolean | undefined
  clock: boolean | undefined
  available: (id: string) => boolean | undefined
  weather: boolean | undefined
  page: SpacePage | null
  id: string
  noModel: boolean
  conversationModel: ConversationModel | undefined
  demo: boolean
  fallback: string
  inspectHandoff: (id: string) => void
  picker: PickerControl
  snapshot: ChatSnapshot | undefined
  disconnected: ConnectionIssue
  selectModel: (
    change: ConversationModelChange | undefined,
    effort: ReasoningEffort | undefined,
    target: import('../model-options').Option,
  ) => Promise<void>
  openDevices: () => void
  openProject: (() => void) | undefined
  profile: string
  effort: ReasoningEffort | undefined
  modelPicker: RefObject<{ open: () => void } | null>
  refreshScope: () => void
  directoryPicker: RefObject<{ open: () => void } | null>
  filePlugins: DirectoryPlugins
  directoryDraft: import('../DirectoryPicker').DraftControl | undefined
  selectDirectory: (change: FileScopeChange) => Promise<void>
  destinations: string[]
  localCore: boolean
  needsModel: (input: string) => boolean
}) {
  const offline = !!disconnected
  const context = picker.taskHint
  const ratio = context?.budget ? context.used / context.budget : 0
  const tooLarge =
    !!context?.budget && context.draftSize > context.budget && regular(text) && !text.startsWith('/') && !noModel
  const nearingLimit = !!context && ratio >= context.threshold
  const budget = snapshot?.task?.stepBudget
  const { transfer } = picker
  const { frozen } = transfer
  const pickerDisabled = sending || loading || (!!id && !snapshot) || transfer.pickerLocked
  const input = text.trim()
  const missingModel = !!input && needsModel(input)
  const unknown = uncertainCommand(snapshot)
  const sendDisabled =
    (!!unknown && !['/stop', '/new'].includes(input)) ||
    frozen ||
    sending ||
    loading ||
    locked ||
    (!!id && !snapshot) ||
    !input ||
    missingModel

  function modelNote() {
    if (loading) return '正在核对新对话默认模型…'
    if (profile === 'unconfigured') {
      if (!localCore || remote) return '未选择模型，消息不会发送。'
      if (!missingModel) return null
      return (
        <button className="select-before-send" onClick={() => modelPicker.current?.open()} disabled={pickerDisabled}>
          选择模型后发送消息
        </button>
      )
    }
    if (conversationModel?.profile === 'unavailable') {
      if (!isLocal(conversationModel.id)) return '当前模型不可用，请重新选择。'
      return error === unavailableLocalModel ? null : unavailableLocalModel
    }
    return destinations.length ? '对话或摘要将发送至 ' + destinations.join('、') + '。' : '本地演示不会调用外部模型。'
  }
  const savedMode = snapshot?.task?.projectMode ?? 'auto'
  const files = directoryDraft?.value?.scope ?? snapshot?.fileScope
  const directories = files?.state === 'selected' ? (files.directories ?? []) : []
  const upgrade = prompt?.upgrade
  const last = requests.reduce<(typeof requests)[number] | undefined>(
    (a, b) => (!a || a.startedAt <= b.startedAt ? b : a),
    undefined,
  )
  const plugin = panel?.plugins.find((p) => p.id === 'files')
  const enabled = panel
    ? (plugin?.tools ?? []).filter((t) => plugin?.enabled && t.enabled && t.bound).map((t) => t.id)
    : undefined
  const readable = enabled?.includes('files.read')
  const writable = readable && enabled?.includes('files.search')
  const paused = budget?.continueId
  function taskLockReason() {
    if (unknown) return '请先核对命令结果'
    if (write || card) return '请先处理上方确认请求'
    if (choices) return '请先选择文件或补充关键词'
    if (deviceWaiting) return '等待设备回执后可调整'
    if (running) return '任务运行中，结束后可调整'
  }
  const taskLock = taskLockReason()
  const settingsLock = frozen
    ? '交接期间暂不可调整任务设置'
    : sending
      ? '正在发送，请稍候'
      : loading || (!!id && !snapshot)
        ? '正在读取对话设置'
        : taskLock
  const settingsLocked = !!settingsLock
  const suggestion =
    localCore &&
    !remote &&
    !settingsLocked &&
    !paused &&
    !waiting &&
    !upgrade &&
    !page &&
    projectMode === 'auto' &&
    directories.length &&
    input &&
    input.length <= 500 &&
    regular(text) &&
    !input.startsWith('/') &&
    !input.startsWith('$') &&
    !input.includes('\n') &&
    !input.includes('`') &&
    !conflictingProjectActions(input)
      ? projectIntent(input).mode
      : undefined
  const lockReason = settingsLock ?? (paused && localCore && !remote ? '暂停期间只能调整下一段步数' : undefined)
  const sendReason = !sendDisabled
    ? ''
    : unknown
      ? '请先核对命令结果'
      : locked
        ? '正在核对日程回执'
        : frozen
          ? '请先完成交接'
          : sending
            ? '正在发送…'
            : loading || (!!id && !snapshot)
              ? '正在读取对话设置'
              : !input
                ? '请输入消息'
                : '请先选择可用模型'
  const automatic = automaticStepLimit(files?.state === 'selected')
  return (
    <div className="dock">
      {handoff}
      <HandoffBanner
        reopen={pickerDisabled ? undefined : () => modelPicker.current?.open()}
        inspect={inspectHandoff}
        transfer={transfer}
      />
      <Feedback key={id} error={error} clear={clearError} disconnected={disconnected} retry={refreshScope} />
      {upgrade && (
        <div className="step-pause" data-tone="waiting" data-pending={prompt.id} role="group" aria-label={prompt.label}>
          <div>
            <strong>自动模式只读</strong>
            <span>
              {upgrade === 'modify' ? '允许按要求写入授权目录，单目录可离线运行验证' : '只在离线副本验证，不修改源项目'}
            </span>
          </div>
          <div className="step-actions">
            <button disabled={sending || loading || locked} onClick={() => void send('/stop')}>
              结束任务
            </button>
            <button
              className="primary"
              disabled={sending || loading || locked || noModel}
              onClick={() => void send('继续', upgrade)}
            >
              {modes[upgrade][0]}并继续
            </button>
          </div>
        </div>
      )}
      {paused && prompt && (
        <div className="step-pause" data-tone="paused" data-pending={prompt.id} role="group" aria-label={prompt.label}>
          <div role="status">
            <strong>已达到 {budget.limit} 步上限，任务已暂停</strong>
            <span>
              继续后最多再执行 {stepLimit ?? automatic} 步，可在「任务设置」调整。
              {localCore && !remote && '暂停期间模式已锁定。'}发送新消息将结束原任务。
            </span>
          </div>
          <div className="step-actions">
            <button disabled={sending} onClick={() => void send('/stop')}>
              结束任务
            </button>
            <button className="primary" disabled={settingsLocked || noModel} onClick={() => void send('/continue')}>
              继续执行
            </button>
          </div>
        </div>
      )}
      {!page && !upgrade && (!frozen || (running && transfer.status?.status === 'pending')) && !paused && snapshot && (
        <TaskStatus
          snapshot={snapshot}
          draft={text}
          setDraft={setText}
          busy={sending || loading || locked}
          local={localCore && !remote}
          locked={!!taskLock}
          stoppable={running && !locked}
          retry={() => void send('/retry')}
          stop={() => void send('/stop')}
          restore={projectMode !== savedMode ? () => changeMode(savedMode) : undefined}
        />
      )}
      {!frozen && !remote && directoryVersion !== undefined && panel && (
        <FilePluginNotice
          panel={panel}
          disabled={sending || running || deviceWaiting || !!write || !!card}
          enable={enableFileSetting}
        />
      )}
      {!page && (
        <div
          role="group"
          aria-label="任务设置"
          className="task-settings"
          aria-describedby={lockReason ? 'task-lock' : undefined}
        >
          <details key={id} className="task-options">
            <summary>
              任务设置{nearingLimit && !noModel && <span>上下文约 {Math.round(ratio * 100)}%</span>}
              {localCore && !remote && <span>{modes[projectMode][0]}</span>}
              {stepLimit !== undefined && <span>{stepLimit} 步</span>}
            </summary>
            <div className="task-options-body">
              {!!context?.budget && !noModel && (
                <div className="context-meter">
                  <progress
                    aria-label="上下文估算"
                    max={context.budget}
                    value={Math.min(context.used, context.budget)}
                  />
                  <span>
                    上下文约 {Math.round(ratio * 100)}% · 剩余约{' '}
                    {Math.max(0, context.budget - context.used).toLocaleString()} tokens
                  </span>
                  <small>
                    按消息和草稿估算，已预留输出。系统提示与工具可能占用额外空间。
                    {nearingLimit && (id ? '建议压缩上下文或缩短输入。' : '建议缩短输入。')}
                  </small>
                </div>
              )}
              <div className="task-actions">
                {localCore && !remote && (
                  <ProjectModePicker
                    key={'mode-' + id}
                    value={projectMode}
                    change={changeMode}
                    disabled={settingsLocked || !!paused}
                  />
                )}

                <StepLimit value={stepLimit} automatic={automatic} disabled={settingsLocked} save={saveStepLimit} />
                {!frozen && id && !noModel && !unknown && !write && !running && !card && !deviceWaiting && (
                  <button
                    aria-label="压缩上下文"
                    title="压缩上下文"
                    className="compact-action"
                    disabled={sending}
                    onClick={() => void send('/compact')}
                  >
                    <FoldVertical />
                    <span className="label">压缩上下文</span>
                  </button>
                )}
              </div>
              {localCore && !remote && directories.length > 0 && (
                <details className="task-boundary">
                  <summary>权限范围 · {directories.length} 个目录</summary>
                  <dl>
                    <dt>授权范围</dt>
                    <dd>{directories.map((d) => [d.alias, d.path].filter(Boolean).join('/')).join('、')}</dd>
                    <dt>文件工具</dt>
                    <dd>
                      {enabled
                        ? enabled
                            .map((id) => (id === 'files.read' ? '读取' : id === 'files.search' ? '搜索' : id))
                            .join('、') || '未启用'
                        : '待核对工具设置'}
                    </dd>
                    <dt>并行读取</dt>
                    <dd>{conversationModel?.profile === 'openai' ? '最多 4 个独立只读查询' : '按顺序调用'}</dd>
                    <dt>写入上限</dt>
                    <dd>
                      {projectMode !== 'modify' || writable === false
                        ? '禁止'
                        : writable
                          ? '按要求新建、追加或替换文本，不能删除或移动'
                          : '需启用读取与搜索'}
                    </dd>
                    <dt>运行上限</dt>
                    <dd>
                      {directories.length !== 1
                        ? '多目录无项目验证、差异和撤销'
                        : !['verify', 'modify'].includes(projectMode) || readable === false
                          ? '禁止'
                          : '仅单目录离线编译与测试，需启用读取，输出会发给模型'}
                    </dd>
                    <dt>接收方</dt>
                    <dd>
                      {[conversationModel?.model || conversationModel?.name, ...destinations]
                        .filter(Boolean)
                        .join(' · ') || '请核对模型设置'}
                    </dd>
                    <dt>待确认</dt>
                    <dd>{card || write ? '在对话中核对授权卡片' : upgrade ? '选择本任务模式' : '无待确认操作'}</dd>
                    <dt>最近请求</dt>
                    <dd>
                      {last
                        ? [
                            last.model,
                            last.destination,
                            last.status,
                            (last.resultRefs?.length ?? 0) + ' 条工具结果引用',
                          ].join(' · ')
                        : '暂无请求记录'}
                    </dd>
                  </dl>
                  <p>
                    显示本会话最近请求和所选模式的权限上限。发送后生效，仍遵守消息限制。需要预览时请说“写入前先确认”。
                  </p>
                </details>
              )}
            </div>
          </details>
          {suggestion &&
            (suggestion !== 'explain' ||
              /读取|解释|分析|查看|搜索|只读|文件|项目|目录|代码|\b(?:read|explain|search)\b/iu.test(input)) && (
              <div className="mode-advice">
                {suggestion === 'verify' && directories.length !== 1 ? (
                  '只测试需要单个目录，请先调整目录范围。'
                ) : readable === false || (suggestion === 'modify' && writable === false) ? (
                  '请先在权限范围核对文件工具。'
                ) : suggestion === 'explain' ? (
                  '自动 · 只读分析，不运行命令'
                ) : (
                  <>
                    <button type="button" onClick={() => changeMode(suggestion)}>
                      本轮使用「{modes[suggestion][0]}」
                    </button>
                    <span>
                      {suggestion === 'modify' && directories.length > 1
                        ? '可编辑多个目录，无法验证或撤销'
                        : modes[suggestion][1]}
                    </span>
                  </>
                )}
              </div>
            )}
          {lockReason && (
            <small id="task-lock" className={taskLock || paused ? 'task-lock-detail' : undefined}>
              {lockReason}
            </small>
          )}
        </div>
      )}
      {tooLarge && (
        <div className="sync-notice" role="status">
          <span>草稿预计已超出输入容量。请拆分内容或选择更大窗口的模型。</span>
          <button disabled={pickerDisabled} onClick={() => modelPicker.current?.open()}>
            查看可用模型
          </button>
        </div>
      )}
      <div className="composer">
        {!frozen && regular(text) && <MemoryBadge personal={personal} disabled={sending} text={text} />}
        <textarea
          ref={field}
          autoFocus={desktop}
          aria-label="发送消息"
          title={remote ? '按 / 查看命令，Shift + Enter 换行' : '按 / 查看命令，按 $ 选择技能，Shift + Enter 换行'}
          disabled={locked}
          readOnly={loading || frozen}
          aria-busy={loading}
          maxLength={32000}
          value={text}
          rows={2}
          placeholder={
            unknown
              ? '请先核对命令结果，草稿会保留…'
              : paused
                ? '发送新消息将结束已暂停的任务…'
                : choices
                  ? '输入 grep 关键词，或从上方选择文件…'
                  : waiting
                    ? '补充信息，继续刚才的任务…'
                    : remote
                      ? '输入消息，或输入 / 查看命令'
                      : '输入消息，按 / 查看命令'
          }
          onPaste={(e) => guardPaste(e, warn)}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !composing(e.nativeEvent)) {
              e.preventDefault()
              if (!sendDisabled) void send(text)
            }
          }}
        />
        {!frozen && !remote && /^\$[a-z0-9-]*$/i.test(text) && (
          <SkillSuggestions
            query={text.slice(1).toLowerCase()}
            select={(name) => {
              setText('$' + name + ' ')
              field.current?.focus()
            }}
          />
        )}
        {!frozen && !unknown && text === '/' && (
          <div className="commands">
            {[
              ['/new', '结束当前任务'],
              ['/compact', '压缩历史'],
              ...(writing ? [['/skill writing.polish', '指定邮件润色']] : []),
              ...(available('plugin') ? [['/skill plugin.create', '指定创建插件']] : []),
              ...(clock ? [['/skill clock.city', '指定世界时钟']] : []),
              ...(available('files')
                ? [
                    ['/skill files.lookup', '指定文件检索'],
                    ['count *', '统计授权目录中的文件数'],
                  ]
                : []),
              ...(available('reports') ? [['/skill reports.weekly', '指定周报摘要']] : []),
              ...(available('calendar') ? [['/skill calendar.schedule', '指定日程安排']] : []),
              ...(weather ? [['/skill weather.city', '指定实时天气']] : []),
              ...(paused ? [['/continue', '继续执行']] : []),
              ...(canRetry ? [['/retry', '重试当前步骤']] : []),
              ['/stop', '停止处理'],
            ]
              .filter(([cmd]) => !paused || !cmd?.startsWith('/skill'))
              .map(([cmd, label]) => (
                <button key={cmd} onClick={() => setText(cmd!)}>
                  {cmd}
                  <span>{label}</span>
                  <ChevronRight />
                </button>
              ))}
          </div>
        )}
        <div className="controls">
          {(!page || page === 'models') && (
            <ModelPicker
              ref={modelPicker}
              key={page ?? id}
              control={picker}
              direct={{
                current: conversationModel,
                effort,
                change: selectModel,
                hasHistory: !!snapshot?.messages.length,
                blocked: deviceWaiting || !!write || !!card || choices,
              }}
              fallback={loading ? '读取默认模型…' : demo ? '本地演示' : fallback}
              disabled={pickerDisabled}
              active={running || waiting || deviceWaiting || !!write || !!card}
              offline={offline}
            />
          )}
          {!page && !remote && (
            <DirectoryPicker
              refreshScope={refreshScope}
              ref={directoryPicker}
              plugins={filePlugins}
              key={'dir-' + id}
              draft={directoryDraft}
              current={snapshot?.fileScope}
              defaultAllowed={conversationModel?.deviceAllowed !== false}
              disabled={frozen || sending || loading || (!id && profile === 'unavailable') || (!!id && !snapshot)}
              active={
                running ||
                deviceWaiting ||
                !!write ||
                !!card ||
                (waiting && !!(choices || paused || snapshot?.task?.stepId))
              }
              stop={(canRetry || paused) && !write && !card ? () => send('/stop') : undefined}
              select={selectDirectory}
              manage={openDevices}
              project={openProject}
            />
          )}
          {!running && !card && !write && !deviceWaiting && !waiting && (
            <span className="key-hint">Shift + Enter 换行</span>
          )}
          <button
            className="send"
            aria-label="发送"
            title={sendReason || '发送'}
            aria-busy={sending}
            aria-describedby={sendReason ? 'send-reason' : undefined}
            disabled={sendDisabled}
            onClick={() => void send(text)}
          >
            {sending ? <LoaderCircle className="spin" /> : <ArrowUp />}
          </button>
        </div>
      </div>
      <div className="note">
        {remote && (
          <>
            远端 · {remote.username} · {remote.origin}　
          </>
        )}
        {sendReason && (
          <span id="send-reason" className={input && !missingModel && !loading ? 'send-reason' : 'sr-only'}>
            {sendReason}{' '}
          </span>
        )}
        {modelNote()}
        {weather ? '天气查询会向 Open-Meteo 发送城市坐标。' : ''}
      </div>
    </div>
  )
}
