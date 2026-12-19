import type { PersonalItem, PersonalKind } from './index.js'
export const personalKinds: Readonly<Record<PersonalKind, string>>
export const personalMaxItems: number
export const personalMaxChars: number
export function withinPersonalBudget(items: readonly { text: string }[]): boolean

export const memoryPluginId: 'aria-memory'

export type PersonalHit = { item: PersonalItem; score: number }
export function searchPersonal(
  items: readonly PersonalItem[],
  query: string,
  options?: { kind?: PersonalKind | 'all'; limit?: number },
): PersonalHit[]
export function relatedPersonal(
  items: readonly PersonalItem[],
  text: string,
  options?: { exclude?: readonly string[]; limit?: number; minScore?: number },
): PersonalHit[]
