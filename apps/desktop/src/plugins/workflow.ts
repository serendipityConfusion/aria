import { randomUUID } from 'node:crypto'
import type { Database } from '@aria/assistant-core/platform/db'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'
import { isId } from '@aria/assistant-core/platform/scope'
import { budget, inputFor, fill, template, type Board, type Experience, type Target } from '@aria/contracts/workflows'
import type { ChatSnapshot, WorkspaceRequest, ModelAttempt } from '@aria/contracts'

type State = Board & { notes: (Experience & { project: string })[] }
function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error('INVALID_MESSAGE')
}
function amount(n: unknown) {
  requireValid(typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1e10)
  return n
}
function limits(b: Record<string, unknown>, targets: Target[]) {
  const cost = amount(b.cost)
  requireValid(!cost || targets.every((t) => t.rate > 0))
  return { cost, tokens: amount(b.tokens), minutes: amount(b.minutes) }
}
function projectKey(s: ChatSnapshot) {
  const scope = s.fileScope
  requireValid(scope?.state === 'selected' && !scope.pruned)
  requireValid(scope.directories?.length === 1)
  const d = scope.directories[0]!
  return JSON.stringify([d.rootId, d.path, d.identity])
}
export async function workflowProvider(
  db: Database,
  key: Buffer,
  assertWorkspace: () => void,
  snapshot: (assistant: string, id: string) => Promise<ChatSnapshot>,
  attempts: (assistant: string, id: string) => Promise<readonly ModelAttempt[]>,
  skills: (assistant: string) => Promise<{ id: string; version: string }[]>,
) {
  await db
    .sql()
    .query('CREATE TABLE IF NOT EXISTS desktop_workflows(assistant text PRIMARY KEY, payload jsonb NOT NULL)')
  async function request({ assistant, method, body }: WorkspaceRequest) {
    assertWorkspace()
    const b = body as Record<string, unknown>
    async function projectForRequest() {
      if (!b?.project) return
      requireValid(isId(b.project))
      const s = await snapshot(assistant, b.project)
      requireValid(s.fileScope?.version === b.projectVersion)
      return projectKey(s)
    }
    const read = async () => {
      const row = (
        await db
          .sql()
          .query<{ payload: Record<string, unknown> }>('SELECT payload FROM desktop_workflows WHERE assistant=$1', [
            assistant,
          ])
      ).rows[0]
      const state: State = row
        ? JSON.parse(unprotect(key, assistant, row.payload))
        : { revision: 0, parallel: 2, runs: [], templates: [], notes: [] }
      assertWorkspace()
      return state
    }
    const view = ({ notes: _, ...board }: State) => board
    if (method === 'GET') return view(await read())
    requireValid(method === 'POST' && b)
    return db.transaction(async () => {
      const project = await projectForRequest()
      if (b.action === 'notes') {
        requireValid(project)
        return (await read()).notes.filter((n) => n.project === project).map(({ project: _, ...n }) => n)
      }
      const state = await read()
      const { runs, templates, notes } = state
      const run = runs.find((r) => r.id === b.id)
      switch (b.action) {
        case 'save': {
          const t = template(b.template)
          requireValid(templates.length < 100 && !templates.some((x) => x.name === t.name))
          templates.unshift(t)
          break
        }
        case 'forgetTemplate':
          state.templates = templates.filter((t) => t.name !== b.name)
          break
        case 'parallel':
          requireValid(b.parallel === 1 || b.parallel === 2 || b.parallel === 3)
          state.parallel = b.parallel
          break
        case 'quoteNote':
        case 'editNote':
        case 'forget': {
          const index = notes.findIndex((n) => n.project === project && n.id === b.id)
          const note = notes[index]
          requireValid(project && note)
          if (b.action === 'quoteNote') return note.text
          if (b.action === 'forget') {
            notes.splice(index, 1)
            break
          }
          const manual = ['偏好', '技术栈', '常用命令'].includes(note.source)
          requireValid(typeof b.text === 'string' && b.text.trim() && b.text.length <= (manual ? 2000 : 32000))
          // An old preview must never silently refer to edited content in another window.
          notes.splice(index, 1)
          notes.unshift({ ...note, id: randomUUID(), text: b.text.trim(), edited: Date.now() })
          break
        }
        case 'projectNote': {
          requireValid(project && notes.length < 200)
          requireValid(b.category === '偏好' || b.category === '技术栈' || b.category === '常用命令')
          requireValid(typeof b.text === 'string' && b.text.trim() && b.text.length <= 2000)
          notes.unshift({ id: randomUUID(), project, source: b.category, text: b.text.trim(), created: Date.now() })
          break
        }
        case 'remember': {
          requireValid(project && run && notes.length < 200 && typeof b.index === 'number')
          const result = run.results[b.index]
          requireValid(result)
          notes.unshift({
            id: randomUUID(),
            project,
            source: run.template.name + ' · 阶段 ' + (b.index + 1) + ' · ' + run.id,
            text: result.text,
            created: Date.now(),
          })
          break
        }
        case 'start': {
          const t = template(b.template)
          requireValid(
            runs.length < 50 &&
              Array.isArray(b.targets) &&
              b.targets.length === t.stages.length &&
              b.values &&
              typeof b.values === 'object',
          )
          const available = t.stages.some((s) => s.role === 'skill') ? await skills(assistant) : []
          const targets = b.targets.map(({ binding, version, label, rate }, index) => {
            const stage = t.stages[index]!
            const selected = available.find((s) => s.id === stage.skill)
            requireValid(stage.role !== 'skill' || selected)
            requireValid(
              typeof binding === 'string' &&
                binding.startsWith('local:') &&
                isId(binding.slice(6)) &&
                isId(version) &&
                typeof label === 'string' &&
                label.length <= 1024,
            )
            return { binding, version, label, rate: amount(rate), ...(selected && { skillVersion: selected.version }) }
          })
          const note = notes.find((n) => project && n.project === project && n.id === b.note)
          requireValid(!b.note || note)
          runs.unshift({
            id: randomUUID(),
            template: t,
            targets,
            prompts: t.stages.map((s) => fill(s.prompt, b.values as Record<string, string>)),
            status: 'confirm',
            results: [],
            started: Date.now(),
            ...limits(b, targets),
            ...(note && { note: note.text, noteSource: note.source }),
          })
          break
        }
        case 'recover':
          if (!runs.some((r) => r.status === 'running')) return view(state)
          for (const r of runs)
            if (r.status === 'running') {
              r.status = 'check'
              r.reason = '上次执行中断，请先核对回执'
            }
          break
        default: {
          requireValid(run && b.index === run.results.length)
          const i = run.results.length
          const stage = run.template.stages[i]
          switch (b.action) {
            case 'remove':
              requireValid(run.status !== 'running')
              state.runs = runs.filter((r) => r !== run)
              break
            case 'pause':
              requireValid(run.status === 'queued' || run.status === 'running')
              if (run.status === 'running') run.pause = true
              else run.status = 'paused'
              break
            case 'limits':
              Object.assign(run, limits(b, run.targets))
              break
            case 'approve':
              requireValid(stage && ['paused', 'confirm'].includes(run.status))
              delete run.reason
              run.status = 'queued'
              break
            case 'claim': {
              requireValid(
                run.status === 'queued' && runs.filter((r) => r.status === 'running').length < state.parallel,
              )
              if (
                stage?.role === 'skill' &&
                !(await skills(assistant)).some(
                  (s) => s.id === stage.skill && s.version === run.targets[i]?.skillVersion,
                )
              ) {
                run.reason = '技能版本已变化或不可用，请重新选择并创建任务。'
                run.status = 'paused'
                break
              }
              const reason = budget(run, Date.now())
              if (reason) {
                run.reason = reason
                run.status = 'paused'
              } else run.status = 'running'
              break
            }
            case 'attach':
              requireValid(
                run.status === 'running' && stage?.role === 'skill' && !run.conversation && isId(b.conversation),
              )
              run.conversation = b.conversation
              break
            case 'waiting':
              requireValid(run.status === 'running' && run.conversation && typeof b.waiting === 'boolean')
              if (b.waiting) run.reason = '请打开阶段对话处理授权或核对回执，完成后自动继续。'
              else delete run.reason
              break
            case 'interrupt':
              requireValid(run.status === 'running')
              run.status = 'check'
              run.reason = run.conversation ? '请在阶段对话中核对并处理，再读取结果' : '调用未完成，重试可能重复计费'
              break
            case 'retry':
              requireValid(run.status === 'check' && !run.conversation)
              run.uncertain = (run.uncertain ?? 0) + 1
              run.status = 'confirm'
              delete run.pause
              delete run.reason
              break
            case 'finish': {
              requireValid(run.status === 'running' || (run.status === 'check' && run.conversation))
              let { text, tokens } = b
              if (run.conversation) {
                const snap = await snapshot(assistant, run.conversation)
                const last = snap.messages.at(-1)
                const first = snap.events.find((e) => e.type === 'message.created' && e.data.role === 'user')
                requireValid(
                  snap.task?.status === 'completed' &&
                    first?.taskId === snap.task.taskId &&
                    last?.role === 'assistant' &&
                    snap.messages[0]?.content.trim() === inputFor(run).trim() &&
                    snap.conversationModel?.id === run.targets[i]?.binding &&
                    snap.task.skill?.id === stage?.skill &&
                    snap.task.skill?.version === run.targets[i]?.skillVersion,
                )
                const calls = await attempts(assistant, run.conversation)
                tokens =
                  calls.length && calls.every((c) => c.inputTokens !== null && c.outputTokens !== null)
                    ? calls.reduce((n, c) => n + c.inputTokens! + c.outputTokens!, 0)
                    : null
                text = last.content
              }
              requireValid(
                typeof text === 'string' &&
                  text.trim() &&
                  text.length <= 32000 &&
                  (tokens === null || (Number.isSafeInteger(tokens) && Number(tokens) >= 0)),
              )
              requireValid(stage && (stage.role === 'skill') === !!run.conversation)
              run.results.push({
                text,
                tokens: tokens as number | null,
                ...(run.conversation && { conversation: run.conversation }),
              })
              const next = run.template.stages[i + 1]
              run.status = !next ? 'done' : next.confirm ? 'confirm' : run.pause ? 'paused' : 'queued'
              delete run.pause
              delete run.reason
              delete run.conversation
              break
            }
            default:
              throw Error('INVALID_MESSAGE')
          }
        }
      }
      state.revision++
      const raw = JSON.stringify(state)
      requireValid(Buffer.byteLength(raw) <= 8 * 1024 * 1024)
      assertWorkspace()
      await db
        .sql()
        .query(
          'INSERT INTO desktop_workflows VALUES($1,$2) ON CONFLICT(assistant) DO UPDATE SET payload=excluded.payload',
          [assistant, JSON.stringify(protect(key, assistant, raw))],
        )
      assertWorkspace()
      return view(state)
    })
  }
  return { request, matches: (url: string) => url === 'workflows' }
}
