import type { ComponentProps, RefObject } from 'react'
import { ArrowUp, ChevronRight, FoldVertical, LoaderCircle, Square, X } from 'lucide-react'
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
import { ProjectModePicker } from './ProjectModePicker'
import { StepLimit } from './StepLimit'
import { DirectoryPicker, FilePluginNotice } from '../DirectoryPicker'
import { ModelPicker, type PickerControl } from '../ModelPicker'
import { SkillSuggestions } from '../CodexSkills'
import { MemoryBadge, type Personal } from '../plugins/memory'
import type { SpacePage } from '../space'

type Task = NonNullable<ChatSnapshot['task']>
type DirectoryPlugins = ComponentProps<typeof DirectoryPicker>['plugins']

export function ChatComposer({
  handoff,
  projectMode,
  changeMode,
  stepLimit,
  saveStepLimit,
  error,
  clearError,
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
  picker,
  snapshot,
  offline,
  selectModel,
  openDevices,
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
  handoff: import('react').ReactNode
  projectMode: ProjectMode
  changeMode: (mode: ProjectMode) => void
  stepLimit: number | undefined
  saveStepLimit: (value: number | undefined) => void
  error: string
  clearError: () => void
  canRetry: boolean
  sending: boolean
  send: (value: string) => Promise<void>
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
  picker: PickerControl
  snapshot: ChatSnapshot | undefined
  offline: boolean
  selectModel: (
    change: ConversationModelChange | undefined,
    effort: ReasoningEffort | undefined,
    target: import('../model-options').Option,
  ) => Promise<void>
  openDevices: () => void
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
  const budget = snapshot?.task?.stepBudget
  const { transfer } = picker
  const { frozen } = transfer
  const pickerDisabled = sending || loading || (!!id && !snapshot) || transfer.pickerLocked
  const input = text.trim()
  const missingModel = !!input && needsModel(input)
  const sendDisabled = frozen || sending || loading || locked || (!!id && !snapshot) || !input || missingModel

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
  const paused = budget?.continueId
  const automatic = automaticStepLimit((directoryDraft?.value?.scope ?? snapshot?.fileScope)?.state === 'selected')
  return (
    <div className="dock">
      {handoff}
      <HandoffBanner transfer={transfer} />
      {error && (
        <div className="error" role="alert">
          {error}
          <button onClick={clearError}>
            <X />
          </button>
        </div>
      )}
      {paused && !frozen && (
        <div className="step-pause">
          <div role="status">
            <strong>已达到 {budget.limit} 步上限，任务已暂停</strong>
            <span>继续后最多再执行 {stepLimit ?? automatic} 步，可在下方调整。</span>
          </div>
          <div className="step-actions">
            <button disabled={sending} onClick={() => void send('/stop')}>
              结束任务
            </button>
            <button className="primary" disabled={sending || noModel} onClick={() => void send('/continue')}>
              继续执行
            </button>
          </div>
        </div>
      )}
      {!frozen && !paused && (canRetry || ((waiting || deviceWaiting) && !card && !write)) && (
        <div className="retry-actions">
          {canRetry && projectMode !== savedMode ? (
            <button disabled={sending} onClick={() => changeMode(savedMode)}>
              恢复原模式以重试
            </button>
          ) : (
            canRetry && (
              <button disabled={sending} onClick={() => void send('/retry')}>
                {deviceWaiting ? '电脑已连接，继续' : choices ? '重新检索' : '重试当前步骤'}
              </button>
            )
          )}
          <button disabled={sending || loading || locked} onClick={() => void send('/stop')}>
            结束任务
          </button>
        </div>
      )}
      {!frozen && !remote && directoryVersion !== undefined && panel && (
        <FilePluginNotice
          panel={panel}
          disabled={sending || running || deviceWaiting || !!write || !!card}
          enable={enableFileSetting}
        />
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
            paused
              ? '发送新消息将结束已暂停的任务…'
              : choices
                ? '输入 grep 关键词，或从上方选择文件…'
                : waiting
                  ? '补充信息，继续刚才的任务…'
                  : remote
                    ? '输入消息，或输入 / 查看命令'
                    : '输入消息，按 / 查看命令'
          }
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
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
        {!frozen && text === '/' && (
          <div className="commands">
            {[
              ['/new', '结束当前任务'],
              ['/compact', '压缩历史'],
              ...(writing ? [['/skill writing.polish', '指定邮件润色']] : []),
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
            />
          )}
          {!page && localCore && !remote && (
            <ProjectModePicker
              key={'mode-' + id}
              value={projectMode}
              change={changeMode}
              disabled={
                frozen ||
                sending ||
                loading ||
                running ||
                deviceWaiting ||
                !!paused ||
                !!choices ||
                !!write ||
                !!card ||
                (!!id && !snapshot)
              }
            />
          )}
          {!page && (
            <StepLimit
              value={stepLimit}
              automatic={automatic}
              disabled={frozen || sending || loading}
              save={saveStepLimit}
            />
          )}
          <span className={running || card || write || deviceWaiting || waiting ? 'task-hint' : 'key-hint'}>
            {write
              ? write.phase === 'prepared'
                ? '等待确认'
                : write.phase === 'reconciling'
                  ? '待核对'
                  : '等待回执'
              : card
                ? '等待授权'
                : deviceWaiting
                  ? '等待电脑上线'
                  : paused
                    ? '已暂停'
                    : waiting
                      ? '等待补充'
                      : running
                        ? '正在处理'
                        : 'Shift + Enter 换行'}
          </span>
          {!frozen && id && !noModel && !write && !running && !card && !deviceWaiting && (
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
          {running && !locked && (
            <button className="stop" disabled={sending} onClick={() => void send('/stop')}>
              <Square />
              停止
            </button>
          )}
          <button className="send" aria-label="发送" disabled={sendDisabled} onClick={() => void send(text)}>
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
        {modelNote()}
        {weather ? '天气查询会向 Open-Meteo 发送城市坐标。' : ''}
      </div>
    </div>
  )
}
