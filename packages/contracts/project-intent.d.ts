import type { ProjectMode } from './index.js'
export function projectIntent(
  query: string,
  selected?: ProjectMode,
): { mode: Exclude<ProjectMode, 'auto'>; write: boolean; run: boolean }
export function conflictingProjectActions(query: string): boolean
export function development(query: string): boolean
