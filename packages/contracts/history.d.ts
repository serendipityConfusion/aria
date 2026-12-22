export type HistoryChange = { archived: boolean } | { title: string }
export const maxConversationTitle: number
export function historyChange(value: unknown): HistoryChange
