import type { Template } from '@aria/contracts/workflows'
import { SaveMessage } from '../flows/SaveMessage'
import { useMemo, useState } from 'react'
import { HistoryRow } from './HistoryRow'
import { MessageActions, useMessageActions } from './MessageActions'
import { RunCenter } from './RunCenter'
import { WorkspacePanel } from './WorkspacePanel'
import { ShellProgress } from './ShellProgress'
import { localCore, remote } from '../api'
import { statusFailure } from './task-prompt'
import { ExecutionResults, type Results } from '../trace/ExecutionResults'
import { ProjectGuide } from './ProjectGuide'
import { ProjectProgress } from './ProjectProgress'
import type { RefObject, ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { ChatSnapshot } from '@aria/contracts'
import { HandoffHistory } from '../handoff/HandoffHistory'
import type { Transfer } from '../handoff/useHandoff'
import { Answer } from '../Answer'
import { CalendarCard } from '../CalendarCard'
import { Approval, FilePicker, FileRecovery } from '../Devices'
import { Timeline } from '../Progress'
import { MemoryReferences, type Personal } from '../plugins/memory'

type Task = NonNullable<ChatSnapshot['task']>

export function ChatMessages({
  reuseTemplate,
  regenerate,
  input,
  fill,
  drawer,
  closeProject,
  openProject,
  refreshProject,
  updateProject,
  transfer,
  id,
  snapshot,
  error,
  personal,
  title,
  draft,
  write,
  card,
  choices,
  running,
  deviceWaiting,
  waiting,
  canRetry,
  sending,
  hasSettings,
  send,
  openDirectory,
  openDevices,
  bottom,
  summary,
  results,
}: {
  reuseTemplate: (t: Template) => void
  regenerate: (value: string) => Promise<void>
  input: string
  fill: (text: string, branch: boolean) => void
  drawer: 'manage' | 'checkpoint' | 'rollback' | undefined
  closeProject: () => void
  openProject: ((view: 'checkpoint' | 'rollback') => void) | undefined
  refreshProject: () => void
  updateProject: (status: NonNullable<ChatSnapshot['project']>) => void
  transfer: Transfer
  id: string
  snapshot: ChatSnapshot | undefined
  error: string
  personal: Personal
  title: string
  draft: string | null
  write: Task['write']
  card: Task['permission']
  choices: Task['fileChoices']
  running: boolean
  deviceWaiting: boolean
  waiting: boolean
  canRetry: boolean
  sending: boolean
  hasSettings: boolean
  send: (value: string) => Promise<void>
  openDirectory: () => void
  openDevices: () => void
  results: Results
  summary: (turn: string) => ReactNode
  bottom: RefObject<HTMLDivElement | null>
}) {
  const attempt =
    localCore && !remote && running
      ? snapshot?.events.findLast((e) => e.taskId === snapshot.task?.taskId && e.type.startsWith('tool.'))
      : undefined
  const messages = useMemo(
    () => new Map(snapshot?.messages.map((m, index) => [m.seq, { m, defer: index < snapshot.messages.length - 24 }])),
    [snapshot?.messages],
  )
  const disabled =
    sending || !!draft || !!(snapshot?.task && !['completed', 'failed', 'cancelled'].includes(snapshot.task.status))
  const [saving, save] = useState<string>()
  const actions = useMessageActions(snapshot?.messages ?? [], input, fill, regenerate, disabled)
  return (
    <>
      {snapshot && actions.dialog}
      {snapshot && saving !== undefined && (
        <SaveMessage
          reuse={reuseTemplate}
          conversation={id}
          scope={snapshot.fileScope}
          content={saving}
          close={() => save(undefined)}
        />
      )}
      {id && !snapshot && !error && <LoaderCircle className="spin loading" />}
      {snapshot && (
        <article aria-live="polite">
          <HandoffHistory transfer={transfer} summary={summary} />
          <Timeline
            activeFailure={transfer.frozen ? undefined : statusFailure(snapshot)?.seq}
            key={id}
            events={snapshot.events}
            renderMessage={(seq) => {
              const row = messages.get(seq)
              if (!row) return null
              const { m, defer } = row
              const saveMessage = localCore && !remote && !transfer.frozen ? () => save(m.content) : undefined
              return (
                <HistoryRow findId={String(seq)} defer={defer} turn={m.role === 'user' ? String(seq) : undefined}>
                  {() =>
                    m.role === 'user' ? (
                      <>
                        <div className="user" data-find={m.seq} data-turn={m.seq}>
                          <p>{m.content}</p>
                        </div>
                        <MessageActions
                          save={saveMessage}
                          message={m}
                          act={disabled ? undefined : (action) => actions.start(m, action)}
                        />
                        {summary(String(m.seq))}
                      </>
                    ) : (
                      <>
                        <Answer
                          findId={String(seq)}
                          text={m.content}
                          actions={
                            <MessageActions
                              save={saveMessage}
                              message={m}
                              act={disabled ? undefined : (action) => actions.start(m, action)}
                            />
                          }
                          remember={
                            personal.enabled
                              ? () =>
                                  personal.capture(m.content, {
                                    engine: 'chat',
                                    conversation: id,
                                    message: String(seq),
                                    title,
                                  })
                              : undefined
                          }
                        />
                        <MemoryReferences personal={personal} refs={m.personalRefs} />
                      </>
                    )
                  }
                </HistoryRow>
              )
            }}
          />
          {localCore && !remote && running && <RunCenter items={[]} current={id} select={() => {}} />}
          {drawer &&
            snapshot.project &&
            snapshot.fileScope?.state === 'selected' &&
            snapshot.fileScope.directories?.length === 1 && (
              <WorkspacePanel
                initial={drawer}
                close={closeProject}
                update={updateProject}
                key={id + ':' + snapshot.fileScope.version + ':' + snapshot.task?.taskId}
                id={id}
                version={snapshot.fileScope.version}
                taskId={snapshot.task?.taskId}
                root={snapshot.fileScope.directories[0]!.alias + '/' + snapshot.fileScope.directories[0]!.path}
              />
            )}
          {snapshot.project &&
            snapshot.fileScope &&
            snapshot.task &&
            ['modify', 'verify'].includes(snapshot.task.projectMode ?? '') &&
            ['running', 'waiting_permission', 'waiting_input', 'waiting_device'].includes(snapshot.task.status) && (
              <ProjectGuide
                key={
                  snapshot.task.taskId + ':' + snapshot.fileScope.version + ':' + (snapshot.project.guidance?.id ?? '')
                }
                taskId={snapshot.task.taskId}
                id={id}
                version={snapshot.fileScope.version}
                status={snapshot.project}
              />
            )}
          {snapshot.project ? (
            <ProjectProgress
              key={id + ':' + snapshot.task?.taskId + ':' + snapshot.fileScope?.version}
              id={id}
              openProject={
                snapshot.task && ['completed', 'failed', 'cancelled'].includes(snapshot.task.status)
                  ? openProject
                  : undefined
              }
              refreshProject={refreshProject}
              updateProject={updateProject}
              taskState={snapshot.task?.status}
              status={snapshot.project}
              modify={snapshot.task?.projectMode === 'modify' && snapshot.task.status === 'completed'}
              results={results}
              busy={running || waiting || deviceWaiting || !!card || !!write || sending}
            />
          ) : (
            <ExecutionResults results={results} />
          )}
          {attempt?.type === 'tool.attempt' && attempt.taskId && String(attempt.data.toolId).startsWith('shell.') && (
            <ShellProgress
              key={String(attempt.data.callId)}
              id={id}
              taskId={attempt.taskId}
              callId={String(attempt.data.callId)}
            />
          )}
          {draft && <Answer text={draft} streaming />}
          {choices && <FilePicker key={choices.callId} choices={choices} send={send} sending={sending} />}
          {waiting && canRetry && hasSettings && !choices && (
            <FileRecovery
              directorySelected={snapshot.fileScope?.state === 'selected'}
              openDirectory={openDirectory}
              send={send}
              sending={sending}
              events={snapshot.events}
              openDevices={openDevices}
            />
          )}
          {write && <CalendarCard key={write.callId} card={write} id={id} />}
          {card && <Approval key={card.requestId} card={card} id={id} />}
          <div ref={bottom} />
        </article>
      )}
    </>
  )
}
