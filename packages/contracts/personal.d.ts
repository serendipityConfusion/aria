import type { PersonalImport, PersonalItem, PersonalKind } from './index.js'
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

export const personalCapacity: number
export const personalBytes: number
export const personalBatch: number
export function personalSize(items: readonly PersonalItem[]): number
export function personalFits(items: readonly PersonalItem[]): boolean
export function importedItem(entry: PersonalImport, id: string, version: string, now: number): PersonalItem
export function previewImports(
  items: readonly PersonalItem[],
  entries: PersonalImport[],
  usedBytes?: number,
): { count: number; bytes: number }
export function splitPersonalFile(title: string, raw: string): PersonalImport[]
export function weeklyReview(items: readonly PersonalItem[], now: number): string
export function hybridPersonal(
  items: readonly PersonalItem[],
  query: string,
  scores: readonly number[],
  options?: { limit?: number },
): PersonalHit[]
export function recallPersonal(
  items: readonly PersonalItem[],
  query: string,
  scores: readonly number[],
  options?: { exclude?: readonly string[]; threshold?: number },
): PersonalHit[]
