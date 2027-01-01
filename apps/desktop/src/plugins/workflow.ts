import { randomUUID } from 'node:crypto'
import type { Database } from '@aria/assistant-core/platform/db'
import { protect, unprotect } from '@aria/assistant-core/platform/sealed'
import { isId } from '@aria/assistant-core/platform/scope'
import {
  budget,
  firstEditable,
  inputFor,
  fill,
  matchesDraft,
  parameters,
  stageHistory,
  stageKey,
  template,
  type Board,
  type Experience,
  type Flow,
  type Result,
  type Target,
  type Template,
} from '@aria/contracts/workflows'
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
function advance(run: Flow, result: Result) {
  run.results.push(result)
  const next = run.template.stages[run.results.length]
  run.status = !next ? 'done' : next.confirm ? 'confirm' : run.pause ? 'paused' : 'queued'
  delete run.pause
  delete run.attempted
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
    async function configure(t: Template, from: number) {
      const stages = t.stages.slice(from)
      requireValid(
        Array.isArray(b.targets) &&
          b.targets.length === stages.length &&
          b.values &&
          typeof b.values === 'object' &&
          !Array.isArray(b.values),
      )
      const values = b.values as Record<string, string>
      const available = stages.some((s) => s.role === 'skill') ? await skills(assistant) : []
      const targets = b.targets.map(({ binding, version, label, rate }, index) => {
        const stage = stages[index]!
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
      return {
        targets,
        prompts: stages.map((s) => fill(s.prompt, values)),
        criteria: stages.map((s) => fill(s.acceptance ?? '', values)),
        values: Object.fromEntries(parameters({ ...t, stages }).map((key) => [key, values[key]!])),
      }
    }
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
          requireValid(runs.length < 50)
          const t = template(b.template)
          const config = await configure(t, 0)
          const note = notes.find((n) => project && n.project === project && n.id === b.note)
          requireValid(!b.note || note)
          runs.unshift({
            id: randomUUID(),
            template: t,
            ...config,
            status: 'confirm',
            results: [],
            started: Date.now(),
            ...limits(b, config.targets),
            ...(note && { note: note.text, noteSource: note.source }),
          })
          break
        }
        case 'edit': {
          // Only accept the mutable suffix. A paused in-flight stage may have
          // finished during editing, but the first editable index must be identical.
          requireValid(run && b.planVersion === run.planVersion && b.from === firstEditable(run))
          requireValid(run.status !== 'queued' && (run.status !== 'running' || run.pause))
          requireValid(Array.isArray(b.stages))
          const from = b.from
          const t = template({ ...run.template, stages: [...run.template.stages.slice(0, from), ...b.stages] })
          const config = await configure(t, from)
          const targets = [...run.targets.slice(0, from), ...config.targets]
          requireValid(!run.cost || targets.every((target, i) => run.results[i]?.reused || target.rate > 0))
          if (from === run.results.length) {
            // Never carry an old rework prompt to a replacement stage.
            if (b.keepDraft !== true || !matchesDraft(run, from, t.stages[from], targets[from], config.values)) {
              if (run.revisions) run.revisions = run.revisions.filter((r) => r.index !== from)
            }
            run.status = from === t.stages.length ? 'done' : 'confirm'
            delete run.reason
            delete run.pause
          } else if (run.status !== 'stopped') run.pause = true
          if (run.status === 'running') run.executingPlan ??= run.planVersion ?? 0
          run.planVersion = (run.planVersion ?? 0) + 1
          run.template = t
          run.targets = targets
          run.prompts = [...run.prompts.slice(0, from), ...config.prompts]
          run.criteria = [...run.prompts.slice(0, from).map((_, i) => run.criteria?.[i] ?? ''), ...config.criteria]
          const values = { ...run.values, ...config.values }
          run.values = Object.fromEntries(
            parameters(t)
              .filter((k) => Object.hasOwn(values, k))
              .map((k) => [k, values[k]!]),
          )
          break
        }
        case 'replay': {
          requireValid(run && runs.length < 50 && b.planVersion === run.planVersion && typeof b.continue === 'boolean')
          const record = stageHistory(run).find((row) => row.index === b.from && row.attempt === b.attempt)
          requireValid(record)
          const { index: from, attempt } = record
          const end = b.continue ? run.template.stages.length : from + 1
          const t = { ...run.template, stages: run.template.stages.slice(0, end) }
          // Derive all replay data from the stored results. No pending approval,
          // active tool session or subsequent output is inherited by the new run.
          const revisions = (run.revisions ?? []).filter((r) => r.index < from)
          revisions.push(...(run.revisions ?? []).filter((r) => r.index === from).slice(0, attempt))
          const values = Object.fromEntries(
            parameters(t).flatMap((k) => (run.values && Object.hasOwn(run.values, k) ? [[k, run.values[k]!]] : [])),
          )
          runs.unshift({
            id: randomUUID(),
            replay: { source: run.id, from, attempt },
            template: t,
            targets: run.targets.slice(0, end),
            prompts: run.prompts.slice(0, end),
            ...(run.criteria && { criteria: run.criteria.slice(0, end) }),
            values,
            status: 'confirm',
            started: Date.now(),
            minutes: run.minutes,
            tokens: run.tokens,
            cost: run.cost,
            results: run.results.slice(0, from).map((r) => ({ ...r, reused: true })),
            revisions: revisions.map((r) => ({ ...r, reused: true })),
            ...(run.note && { note: run.note, noteSource: run.noteSource! }),
          })
          break
        }
        case 'recover':
          if (!runs.some((r) => r.status === 'running')) return view(state)
          for (const r of runs)
            if (r.status === 'running') {
              delete r.executingPlan
              r.status = 'check'
              r.reason = '上次执行中断，请先核对回执'
            }
          break
        default: {
          requireValid(run && b.index === run.results.length && b.reviewId === stageKey(run).reviewId)
          // In-flight callbacks still own the locked stage after an edit. Older
          // previews, claims and approvals must never act on a replacement plan.
          requireValid(
            b.planVersion === run.planVersion ||
              (run.status === 'running' &&
                run.executingPlan === (b.planVersion ?? 0) &&
                ['attach', 'waiting', 'interrupt', 'finish'].includes(String(b.action))),
          )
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
              Object.assign(
                run,
                limits(
                  b,
                  run.targets.filter((_, i) => !run.results[i]?.reused),
                ),
              )
              break
            case 'approve':
              requireValid(stage && ['paused', 'confirm'].includes(run.status))
              delete run.reason
              run.status = 'queued'
              break
            case 'modelUnavailable':
              requireValid(run.status === 'queued')
              run.reason = '原模型已变化或暂时不可用，尚未发送。请检查本机模型或调整未执行阶段。'
              run.status = 'paused'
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
                run.reason = '技能版本已变化或不可用，请在未执行阶段中重新选择。'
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
              delete run.executingPlan
              run.status = 'check'
              run.reason = run.conversation ? '请在阶段对话中核对并处理，再读取结果' : '调用未完成，重试可能重复计费'
              break
            case 'retry':
              requireValid(run.status === 'check' && !run.conversation)
              run.attempted = true
              run.uncertain = (run.uncertain ?? 0) + 1
              run.status = 'confirm'
              delete run.pause
              delete run.reason
              break
            case 'accept':
            case 'reject': {
              requireValid(stage?.reviewRequired && run.status === 'review' && run.pendingReview)
              const review = run.pendingReview
              delete run.pendingReview
              if (b.action === 'accept') {
                const { id: _, ...result } = review
                advance(run, { ...result, acceptedAt: Date.now() })
              } else {
                requireValid(typeof b.feedback === 'string' && b.feedback.trim() && b.feedback.length <= 2000)
                run.revisions ??= []
                run.revisions.push({ ...review, index: i, feedback: b.feedback.trim() })
                // A skill may already have side effects. Keep its receipt and never resubmit it.
                run.status = stage.role === 'skill' || b.stop === true ? 'stopped' : 'confirm'
                delete run.pause
              }
              break
            }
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
              const result = {
                text,
                tokens: tokens as number | null,
                ...(run.conversation && { conversation: run.conversation }),
              }
              if (stage.reviewRequired) {
                run.pendingReview = { ...result, id: randomUUID() }
                run.status = 'review'
              } else advance(run, result)
              delete run.reason
              delete run.conversation
              delete run.executingPlan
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
