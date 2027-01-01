import type { ModelDraft, ModelFormat, ReasoningCapabilities, ReasoningEffort, ReasoningSettings } from './index.js'
type WireFormat = Exclude<ModelFormat, 'codex'>
export type ReasoningTarget = Pick<ModelDraft, 'model' | 'baseUrl' | 'reasoning'> & { format: string }
export type ModelReasoning = ReasoningCapabilities & { source: 'manual' | 'provider' | 'catalog' | 'unknown' }

export function serviceAt(baseUrl: string): { name: string; root: string; formats: WireFormat[] } | undefined
export function codexRequestEffort(effort?: string, ultraEffort?: string): string
export function effortsFor(format: string): ReasoningEffort[]
export function relayEfforts(format: string): ReasoningEffort[]
export function validReasoning(format: string, config: unknown): config is ReasoningSettings['reasoning']
export function advertisedReasoning(item: unknown, format: string, baseUrl: string): ReasoningCapabilities | undefined
export function reasoningFor(target: ReasoningTarget): ModelReasoning
export const minThinkingTokens: number
export function thinkingBudget(effort: string | undefined, controls?: ReasoningCapabilities): number
export function effortIssue(
  controls: ReasoningCapabilities,
  effort: string | undefined,
  maxOutputTokens: number,
): 'unsupported' | 'budget' | undefined
export function effortFields(
  format: string,
  effort?: ReasoningEffort,
  baseUrl?: string,
  options?: ReasoningCapabilities,
  maxTokens?: number,
): Record<string, unknown>
