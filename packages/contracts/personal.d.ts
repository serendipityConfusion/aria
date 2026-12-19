import type { PersonalKind } from './index.js'
export const personalKinds: Readonly<Record<PersonalKind, string>>
export const personalMaxItems: number
export const personalMaxChars: number
export function withinPersonalBudget(items: readonly { text: string }[]): boolean

export const memoryPluginId: 'aria-memory'
