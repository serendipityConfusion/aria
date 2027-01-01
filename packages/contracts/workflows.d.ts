export const workflows: readonly { id: string; title: string; requires: 'calendar' | 'files'; text: string }[]

export type Role = 'plan' | 'execute' | 'review' | 'skill'
export type Stage = {
  role: Role
  prompt: string
  needs: number[]
  skill: string
  confirm: boolean
  acceptance?: string
  reviewRequired?: boolean
}
export type Template = { version: 1; name: string; stages: Stage[] }
export const maxStages: number
export function template(value: unknown): Template
export function parameters(t: Template): string[]
export function fill(prompt: string, values: Record<string, string>): string
export type Target = { binding: string; version: string; label: string; rate: number; skillVersion?: string }
export type Result = {
  text: string
  tokens: number | null
  conversation?: string
  acceptedAt?: number
  reused?: boolean
}
export type Review = Result & { id: string }
export type Flow = {
  id: string
  template: Template
  planVersion?: number
  executingPlan?: number
  values?: Record<string, string>
  replay?: { source: string; from: number; attempt: number }
  attempted?: boolean
  prompts: string[]
  criteria?: string[]
  targets: Target[]
  results: Result[]
  pendingReview?: Review
  revisions?: (Review & { index: number; feedback: string })[]
  status: 'confirm' | 'queued' | 'running' | 'paused' | 'check' | 'review' | 'stopped' | 'done'
  started: number
  minutes: number
  tokens: number
  cost: number
  conversation?: string
  reason?: string
  pause?: boolean
  note?: string
  noteSource?: string
  uncertain?: number
}
export type Experience = { id: string; source: string; text: string; created: number; edited?: number }
export type Board = { revision: number; templates: Template[]; runs: Flow[]; parallel: number }
export type StageRecord = { index: number; attempt: number; result: Result; feedback?: string; pending?: boolean }
export function firstEditable(run: Flow): number
export function matchesDraft(
  run: Flow,
  i: number,
  stage: Stage | undefined,
  target: Target | undefined,
  values: Record<string, string>,
): boolean
export function stageHistory(run: Flow): StageRecord[]
export function stageKey(run: Flow): { id: string; index: number; reviewId?: string; planVersion?: number }
export function inputFor(run: Flow, index?: number, attempt?: number): string
export function budget(run: Flow, now: number): string
export function totals(run: Flow): { tokens: number; cost: number; unknown: number }
export function projectSearch(notes: Experience[]): (query: string) => Promise<string[]>
