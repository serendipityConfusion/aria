import type { ProjectMode } from './index.js'
export function requestsPluginCreation(query: string): boolean
export function pluginSaveRequest(query: string): string | undefined
export function projectIntent(
  query: string,
  selected?: ProjectMode,
  skillId?: string,
): { mode: Exclude<ProjectMode, 'auto'>; write: boolean; run: boolean }
export function conflictingProjectActions(query: string): boolean
export function development(query: string): boolean
