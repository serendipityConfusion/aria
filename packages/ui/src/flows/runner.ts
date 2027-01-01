import { inputFor, stageKey, type Board, type Flow, type Result } from '@aria/contracts/workflows'
import type { ChatSnapshot, ConversationModel, ModelPanel, ModelDraft, SessionInfo } from '@aria/contracts'
import { api, assistant, sendMessage } from '../api'
import { conversationEvents } from '../conversation-events'
import type { LocalDraft } from '../model-drafts'
import { direct, findLocal, localChange, localListener, localProblem } from '../local-model'

export const roles = { plan: '规划', execute: '执行（仅文本）', review: '只读评审', skill: '技能与工具' }
const changed = 'aria-workflows-' + assistant
export async function board(body?: unknown) {
  const state = await api<Board>('workflows', body)
  if (body) {
    window.dispatchEvent(new Event(changed))
    if (typeof BroadcastChannel !== 'undefined') {
      const bus = new BroadcastChannel(changed)
      bus.postMessage(state.revision)
      bus.close()
    }
  }
  return state
}

async function readOnly(p: ModelDraft, role: keyof typeof roles, input: string): Promise<Result> {
  const system =
    {
      plan: '拆解目标，给出步骤、风险和验收条件。',
      execute: '依据任务和给定资料生成交付草案。',
      review: '独立核对草案，列出证据、遗漏和修改建议。',
      skill: '',
    }[role] + '只输出文本，不执行操作，不声称调用过工具。'
  const messages = [{ role: 'user', content: input }]
  const max = Math.min(4096, p.maxOutputTokens)
  const body =
    p.format === 'openai-responses'
      ? { instructions: system, input: messages, store: false, stream: true, max_output_tokens: max }
      : p.format === 'anthropic'
        ? { system, messages, max_tokens: max }
        : { messages: [{ role: 'system', content: system }, ...messages], max_completion_tokens: max }
  let raw = '',
    stream = false
  await direct(p, { operation: 'chat', body }, AbortSignal.timeout((p.timeoutSeconds ?? 180) * 1000), async (frame) => {
    if (frame.status !== 200) throw Error()
    raw += frame.data
    stream = frame.stream
  })
  const response = stream
    ? raw
        .split('\n')
        .filter((line) => line.startsWith('data:') && line.includes('response.completed'))
        .map((line) => JSON.parse(line.slice(5)))
        .find((event) => event.type === 'response.completed')?.response
    : JSON.parse(raw)
  let text: string
  if (p.format === 'openai') {
    const choice = response.choices[0]
    if (choice.finish_reason !== 'stop') throw Error()
    text = choice.message.content
  } else if (p.format === 'anthropic') {
    if (response.stop_reason !== 'end_turn') throw Error()
    text = response.content
      .filter((c: { type: string }) => c.type === 'text')
      .map((c: { text: string }) => c.text)
      .join('\n')
  } else {
    if (response.status !== 'completed') throw Error()
    text = response.output
      .flatMap((m: { content?: { text: string }[] }) => m.content?.map((c) => c.text) ?? [])
      .join('\n')
  }
  const usage = response.usage
  const counts =
    p.format === 'openai'
      ? [usage?.prompt_tokens, usage?.completion_tokens]
      : [usage?.input_tokens, usage?.output_tokens]
  return { text, tokens: counts.every((n) => Number.isSafeInteger(n) && n >= 0) ? counts[0] + counts[1] : null }
}

export function receipt(run: Flow) {
  return board({ action: 'finish', ...stageKey(run) })
}
async function execute(run: Flow, item: LocalDraft) {
  const key = stageKey(run)
  const { index } = key
  const stage = run.template.stages[index]!
  const target = run.targets[index]!
  const input = inputFor(run)
  if (stage.role !== 'skill') {
    const result = await readOnly(item.profile, stage.role, input)
    return board({ ...key, action: 'finish', ...result })
  }
  if (input.length > 32000) throw Error()
  const [panel, session] = await Promise.all([api<ModelPanel>('models'), api<SessionInfo>('session')])
  const created = await api<{ conversationId: string; conversationModel: ConversationModel }>('conversations', {
    model: { ...localChange(item), confirm: true, revision: panel.revision, modelRouteId: session.modelRouteId },
  })
  const { conversationId: conversation, conversationModel: model } = created
  if (model.id !== target.binding || !model.modelRouteId) throw Error()
  await board({ ...key, action: 'attach', conversation })
  const url = 'conversations/' + conversation
  const send = (text: string) =>
    sendMessage(conversation, { clientMessageId: crypto.randomUUID(), text }, model.modelRouteId)
  await send('/skill ' + stage.skill)
  const turn = localListener(url, target.binding, false, () => {})
  const stream = conversationEvents(url, 0)
  stream.addEventListener('model.local', turn.receive)
  try {
    await send(input)
    window.dispatchEvent(new Event('handoff-changed'))
    let waiting = false
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const snap = await api<ChatSnapshot>(url)
      if (snap.task?.status === 'completed') return await receipt({ ...run, conversation })
      const pending =
        snap.task?.status === 'waiting_permission' ||
        snap.task?.status === 'waiting_confirmation' ||
        snap.task?.status === 'reconciling'
      if (pending !== waiting) {
        waiting = pending
        await board({ ...key, action: 'waiting', waiting })
      }
      if (!pending && (snap.task?.status !== 'running' || snap.task.stepBudget?.continueId)) throw Error()
    }
  } finally {
    stream.close()
    turn.stop()
  }
}

// The host serializes claims. The window lock also protects recovery on reload.
export function schedule(update: (v: Board) => void, fail: () => void) {
  const controller = new AbortController()
  const { signal } = controller
  const jobs = new Set<Promise<void>>()
  let owner = false
  const bus = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(changed)
  bus?.addEventListener('message', () => {
    if (!owner && !signal.aborted) void board().then(update, fail)
  })
  async function own() {
    if (signal.aborted) return
    let dirty = true
    let resume: (() => void) | undefined
    const wake = () => {
      dirty = true
      resume?.()
    }
    owner = true
    bus?.addEventListener('message', wake)
    window.addEventListener(changed, wake)
    signal.addEventListener('abort', wake)
    let recover = true
    try {
      while (!signal.aborted) {
        if (!dirty)
          await new Promise<void>((resolve) => {
            const timeout = window.setTimeout(resolve, 60000)
            resume = () => {
              clearTimeout(timeout)
              resolve()
            }
          })
        if (signal.aborted) break
        dirty = false
        try {
          let state = await board()
          if (recover && state.runs.some((r) => r.status === 'running')) state = await board({ action: 'recover' })
          recover = false
          if (signal.aborted) break
          update(state)
          const available = state.parallel - state.runs.filter((r) => r.status === 'running').length
          if (available <= 0) continue
          for (const next of state.runs
            .filter((r) => r.status === 'queued')
            .reverse()
            .slice(0, available)) {
            if (signal.aborted) break
            const key = stageKey(next)
            const target = next.targets[key.index]!
            const item = await findLocal(target.binding).catch(() => undefined)
            if (signal.aborted) break
            // A stale replay binding has not sent anything. Leave it editable
            // rather than recording an interrupted (possibly billed) request.
            if (!item || item.version !== target.version || localProblem(item.profile)) {
              update(await board({ action: 'modelUnavailable', ...key }))
              continue
            }
            const claimed = await board({ action: 'claim', ...key })
            update(claimed)
            const run = claimed.runs.find((r) => r.id === next.id)
            if (run?.status !== 'running') continue
            const job = execute(run, item)
              .catch(() => board({ action: 'interrupt', ...key }))
              .then(update, fail)
              .finally(() => jobs.delete(job))
            jobs.add(job)
          }
        } catch {
          fail()
        }
      }
    } finally {
      window.removeEventListener(changed, wake)
      bus?.removeEventListener('message', wake)
      await Promise.allSettled(jobs)
    }
  }
  if (navigator.locks)
    void navigator.locks.request(changed, { signal }, own).catch(() => {
      if (!signal.aborted) fail()
    })
  else void own().catch(fail)
  return () => {
    bus?.close()
    controller.abort()
  }
}
