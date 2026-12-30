import type { Clock } from '../../../platform/clock.js'
import type { Database } from '../../../platform/db.js'
import { fingerprint } from '../../../platform/hash.js'
import { isScope, type Scope } from '../../../platform/scope.js'
import type { AccessDecision, AccessPolicy } from '../../access/contract/index.js'
import type { HistoryReader } from '../../conversations/contract/index.js'
import type { SummaryModel } from '../../models/contract/index.js'
import type {
  CompactRequest,
  CompactionReport,
  ContextManager,
  ModelBudget,
  PrepareContext,
  PrepareResult,
} from '../contract/index.js'
import { fitSelectedFiles } from './file-excerpts.js'
import { assemble, countInput, manifestOf, type Material } from './assemble.js'
import { buildSummaryPrompt, parseSummary, renderSummary, seqSets, SUMMARY_TEMPLATE, type Summary } from './summary.js'
import { invalidateAll, latestSummary, maxRevision, saveSummaries, type NewSummary } from './summary-store.js'
import { conservativeCounter, countMessages, type TokenCounter } from './tokens.js'
import { groupTurns, splitForCompaction, type Turn } from './turns.js'

export type ContextConfig = Readonly<{
  triggerRatio: number
  keepRecentTurns: number
  maxSummaryTokens: number
  summaryBudget?: ModelBudget
}>
export const DEFAULT_CONTEXT_CONFIG: ContextConfig = { triggerRatio: 0.8, keepRecentTurns: 3, maxSummaryTokens: 1200 }

type State = Material & { historyRevision: number; policyRevision: number }
type Outcome = Omit<CompactionReport, 'beforeTokens' | 'afterTokens'>

function validBudget(b: ModelBudget): boolean {
  return (
    Number.isSafeInteger(b.contextWindow) &&
    Number.isSafeInteger(b.maxOutputTokens) &&
    b.maxOutputTokens > 0 &&
    b.maxOutputTokens < b.contextWindow
  )
}

export class ContextService implements ContextManager {
  constructor(
    private readonly db: Database,
    private readonly history: HistoryReader,
    private readonly access: AccessPolicy,
    private readonly model: SummaryModel,
    private readonly clock: Clock,
    private readonly config: ContextConfig = DEFAULT_CONTEXT_CONFIG,
    private readonly counter: TokenCounter = conservativeCounter,
  ) {
    if (
      !Number.isSafeInteger(config.maxSummaryTokens) ||
      config.maxSummaryTokens <= 0 ||
      (config.summaryBudget &&
        (!validBudget(config.summaryBudget) || config.maxSummaryTokens > config.summaryBudget.maxOutputTokens))
    )
      throw Error('INVALID_SUMMARY_BUDGET')
    if (!(config.triggerRatio > 0 && config.triggerRatio < 1)) throw new Error('INVALID_TRIGGER_RATIO')
    if (!Number.isSafeInteger(config.keepRecentTurns) || config.keepRecentTurns < 0)
      throw new Error('INVALID_KEEP_RECENT_TURNS')
  }

  async prepare(input: PrepareContext): Promise<PrepareResult> {
    this.db.forbidTransaction('ContextManager.prepare')
    if (!isScope(input.scope) || !validBudget(input.budget)) throw new Error('INVALID_PREPARE_INPUT')
    const policy = await this.allowed(input.scope, input.budget.profileId)
    if (policy === null) return { ok: false, code: 'ACCESS_DENIED' }
    let state = await this.load(input.scope, input.throughMessageSeq, policy, input.budget.profileId)
    if (!state) return { ok: false, code: 'NOT_FOUND' }
    const inputBudget = input.budget.contextWindow - input.budget.maxOutputTokens
    const trigger = Math.floor(inputBudget * this.config.triggerRatio)
    let messages = assemble(input, state)
    let tokens = countInput(this.counter, messages, input.tools)
    // Optional discovery hints must not force a paid history summarization.
    while (input.purpose === 'intent' && input.codex?.length && tokens >= trigger) {
      input = { ...input, codex: input.codex.slice(0, Math.floor(input.codex.length / 2)) }
      messages = assemble(input, state)
      tokens = countInput(this.counter, messages, input.tools)
    }
    let compaction: CompactionReport | null = null
    let excerpted = false
    const hasFiles = input.results.some((r) => r.selected || r.fileExcerpt)
    // A large file alone should not cause a paid summary of unrelated recent turns.
    const fitFiles = () => {
      if (tokens <= inputBudget || !hasFiles) return
      const fitted = fitSelectedFiles(input, state!, inputBudget, this.counter)
      if (fitted) {
        messages = fitted.messages
        tokens = fitted.tokens
        excerpted = true
      }
    }
    fitFiles()
    // 同一轮的工具回执会增加输入长度，但不会增加可压缩的历史。
    const older =
      !excerpted && !input.skipCompact && tokens >= trigger ? this.olderTurns(state, tokens > inputBudget) : []
    if (older.length) {
      await input.onCompactStart?.()
      const before = tokens
      let outcome = await this.compactFrom(input.scope, input.budget, state, older, input.signal)
      for (const retry of [false, true]) {
        if (outcome.status !== 'completed') break
        state = (await this.load(input.scope, input.throughMessageSeq, policy, input.budget.profileId))!
        messages = assemble(input, state)
        tokens = countInput(this.counter, messages, input.tools)
        if (retry || tokens <= inputBudget) break
        // 保留区缩到只剩当前输入所在的一轮，再额外压缩一次，不循环。
        const more = splitForCompaction(groupTurns(state.recent), 1).older
        if (!more.length) break
        outcome = await this.compactFrom(input.scope, input.budget, state, more, input.signal)
      }
      compaction = { ...outcome, beforeTokens: before, afterTokens: tokens }
    }
    if (compaction?.status === 'completed') fitFiles()
    if (tokens > inputBudget) return { ok: false, code: 'BUDGET_EXCEEDED', ...(compaction ? { compaction } : {}) }
    return {
      ok: true,
      messages,
      ...(excerpted ? { excerpted } : {}),
      inputTokens: tokens,
      inputBudget,
      summaryRevision: state.summaryRevision,
      policyRevision: policy.policyRevision,
      manifest: manifestOf(input, state, messages),
      compaction,
    }
  }

  async compact(input: CompactRequest): Promise<CompactionReport> {
    this.db.forbidTransaction('ContextManager.compact')
    if (!isScope(input.scope) || !validBudget(input.budget)) throw new Error('INVALID_COMPACT_INPUT')
    const policy = await this.allowed(input.scope, input.budget.profileId)
    if (policy === null) return { status: 'failed', reason: 'ACCESS_DENIED', beforeTokens: 0, afterTokens: 0 }
    const state = await this.load(input.scope, input.throughMessageSeq, policy, input.budget.profileId)
    if (!state) return { status: 'failed', reason: 'NOT_FOUND', beforeTokens: 0, afterTokens: 0 }
    const before = this.historyTokens(state)
    const older = splitForCompaction(groupTurns(state.recent), input.urgent ? 1 : this.config.keepRecentTurns).older
    if (!older.length)
      return { status: 'skipped', reason: 'NOTHING_TO_COMPACT', beforeTokens: before, afterTokens: before }
    await input.onCompactStart?.()
    const outcome = await this.compactFrom(input.scope, input.budget, state, older, input.signal)
    const after =
      outcome.status === 'completed'
        ? this.historyTokens((await this.load(input.scope, input.throughMessageSeq, policy, input.budget.profileId))!)
        : before
    return { ...outcome, beforeTokens: before, afterTokens: after }
  }

  async removeConversation(scope: Scope) {
    await this.db
      .requireTransaction('context_summaries.removeConversation')
      .query('DELETE FROM context_summaries WHERE conversation_id=$1 AND user_id=$2 AND assistant_id=$3', [
        scope.conversationId,
        scope.userId,
        scope.assistantId,
      ])
  }

  invalidate(scope: Scope, reason: string): Promise<void> {
    return invalidateAll(this.db, this.clock, scope, reason)
  }

  private async allowed(scope: Scope, profileId: string): Promise<AccessDecision | null> {
    const d = await this.access.check({ scope, operation: 'model_input', profileId })
    return d.decision === 'allow' ? d : null
  }

  private historyTokens(state: State): number {
    const summary = state.summary ? [{ role: 'system' as const, content: renderSummary(state.summary) }] : []
    return countMessages(this.counter, [...summary, ...state.recent.map((m) => ({ role: m.role, content: m.content }))])
  }

  /** 读取有效摘要及其后的原文。摘要的历史版本或权限版本已变化、或覆盖到本轮输入时不再使用。 */
  private async load(
    scope: Scope,
    throughSeq: number,
    { policyRevision, modelDirectories }: AccessDecision,
    profileId: string,
  ): Promise<State | null> {
    const policy = { policyRevision, ...(modelDirectories ? { modelDirectories } : {}) }
    const row = await latestSummary(this.db, scope)
    if (row && row.profile_id === profileId) {
      const res = await this.history.read({ scope, afterSeq: row.through_message_seq, throughSeq })
      if (!res.ok) return null
      if (
        row.history_revision === res.historyRevision &&
        row.policy_revision === policyRevision &&
        row.through_message_seq < throughSeq
      ) {
        return {
          summary: row.summary,
          summaryRevision: row.revision,
          recent: res.messages,
          historyRevision: res.historyRevision,
          ...policy,
        }
      }
    }
    const res = await this.history.read({ scope, throughSeq })
    if (!res.ok) return null
    return {
      summary: null,
      summaryRevision: null,
      recent: res.messages,
      historyRevision: res.historyRevision,
      ...policy,
    }
  }

  private olderTurns(state: State, overBudget: boolean) {
    const turns = groupTurns(state.recent)
    // 只有超出硬预算且按正常策略无候选时，才从一开始就缩小保留区。
    const keep = overBudget && turns.length <= this.config.keepRecentTurns ? 1 : this.config.keepRecentTurns
    return splitForCompaction(turns, keep).older
  }

  private async compactFrom(
    scope: Scope,
    budget: ModelBudget,
    state: State,
    remaining: Turn[],
    signal?: AbortSignal,
  ): Promise<Outcome> {
    const target = this.config.summaryBudget ?? budget
    const window = target.contextWindow - Math.min(this.config.maxSummaryTokens, target.maxOutputTokens)
    let previous: Summary | null = state.summary
    const expected = await maxRevision(this.db, scope)
    const drafts: NewSummary[] = []
    const done = (reason: string): Outcome => ({ status: 'failed', reason })
    while (remaining.length > 0) {
      if (signal?.aborted) return done('CANCELLED')
      let n = remaining.length
      while (n > 0 && countMessages(this.counter, buildSummaryPrompt(previous, remaining.slice(0, n))) > window) n--
      if (n === 0) return done('TURN_TOO_LONG')
      const batch = remaining.slice(0, n)
      const prompt = buildSummaryPrompt(previous, batch)
      const batchMessages = batch.flatMap((t) => t.messages)
      this.db.forbidTransaction('SummaryModel.summarize')
      if (this.config.summaryBudget) {
        const gate = await this.access.check({ scope, operation: 'compact_input', profileId: target.profileId })
        if (gate.decision !== 'allow' || gate.policyRevision !== state.policyRevision) return done('ACCESS_CHANGED')
      }
      const res = await this.model.summarize({
        ...(signal ? { signal } : {}),
        ref: { ...scope, profileId: target.profileId },
        messages: prompt,
        maxOutputTokens: Math.min(this.config.maxSummaryTokens, target.maxOutputTokens),
        manifest: {
          purpose: 'compact',
          templateVersion: SUMMARY_TEMPLATE,
          throughMessageSeq: batch.at(-1)!.endSeq,
          messageSeqs: batchMessages.map((m) => m.seq),
          ...(drafts.length
            ? { summaryRevision: expected + drafts.length }
            : state.summaryRevision
              ? { summaryRevision: state.summaryRevision }
              : {}),
          factsHash: fingerprint({}),
          toolVersions: [],
          resultRefs: [],
          runtime: {},
          contentHash: fingerprint(prompt),
        },
      })
      if (signal?.aborted) return done('CANCELLED')
      if (!res.ok) return done(res.code)
      const sets = seqSets(previous, batchMessages)
      const parsed = parseSummary(res.text, sets.user, sets.any)
      if (!parsed.ok) return done(`INVALID_SUMMARY: ${parsed.reason}`)
      if (this.counter.count(renderSummary(parsed.summary)) > this.config.maxSummaryTokens)
        return done('SUMMARY_TOO_LONG')
      // 保存前复核：权限版本和历史版本都不能在压缩期间变化。
      const policy = await this.allowed(scope, budget.profileId)
      if (policy?.policyRevision !== state.policyRevision) return done('ACCESS_CHANGED')
      const check = await this.history.read({ scope, afterSeq: batch.at(-1)!.endSeq, throughSeq: batch.at(-1)!.endSeq })
      if (!check.ok || check.historyRevision !== state.historyRevision) return done('HISTORY_CHANGED')
      drafts.push({
        through_message_seq: batch.at(-1)!.endSeq,
        history_revision: state.historyRevision,
        policy_revision: state.policyRevision,
        profile_id: budget.profileId,
        summary: parsed.summary,
      })
      previous = parsed.summary
      remaining = remaining.slice(n)
    }
    if (signal?.aborted) return done('CANCELLED')
    const saved = await saveSummaries(this.db, this.clock, scope, expected, drafts)
    if (saved === null) return done('CONCURRENT_COMPACTION')
    return { status: 'completed', coveredThroughSeq: drafts.at(-1)!.through_message_seq, summaryRevision: saved }
  }
}
