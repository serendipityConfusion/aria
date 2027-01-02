export const hiddenTraceText: string
export const traceTextLimit: number
export function traceText(value: string): string
export function publicReasoning(
  value: string,
  kind: 'summary' | 'text',
): import('./index.js').TraceReasoning | undefined
