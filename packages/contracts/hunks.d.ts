import type { ScratchChange } from './index.js'
export function hunks(change: ScratchChange): { line: number; before: string; after: string }[]
