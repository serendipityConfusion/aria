export const workflows: readonly { id: string; title: string; requires: 'calendar' | 'files'; text: string }[]

export type Role = 'plan' | 'execute' | 'review' | 'skill'
export type Stage = { role: Role; prompt: string; needs: number[]; skill: string; confirm: boolean }
export type Template = { version: 1; name: string; stages: Stage[] }
export function template(value: unknown): Template
export function parameters(t: Template): string[]
export function fill(prompt: string, values: Record<string, string>): string
export type Target = { binding: string; version: string; label: string; rate: number; skillVersion?: string }
export type Result = { text: string; tokens: number | null; conversation?: string }
export type Flow = {
  id: string
  template: Template
  prompts: string[]
  targets: Target[]
  results: Result[]
  status: 'confirm' | 'queued' | 'running' | 'paused' | 'check' | 'done'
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
export function inputFor(run: Flow): string
export function budget(run: Flow, now: number): string
export function totals(run: Flow): { tokens: number; cost: number; unknown: number }
export function projectSearch(notes: Experience[]): (query: string) => Promise<string[]>
