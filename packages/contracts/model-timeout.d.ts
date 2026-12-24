export const defaultTimeoutSeconds: number
export const maxTimeoutSeconds: number
export function validTimeout(value: unknown): value is number
export function timedModelFetch(transport: typeof fetch, seconds?: number): typeof fetch
