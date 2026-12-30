// Matches PROJECT_TEXT_BUDGET in the desktop file worker.
export const projectTextBudget = 64 * 1024 * 1024

export function fitsWriteBudget(content: string, prefix = '') {
  return Buffer.byteLength(prefix) + Buffer.byteLength(content) <= projectTextBudget
}
