import type { ModelAttempt } from './index.js'
export function validUnitPrice(value: unknown): value is string
export function amount(
  row: Pick<ModelAttempt, 'priceSnapshot' | 'inputTokens' | 'outputTokens' | 'usageState' | 'status'>,
): bigint | null
export function decimal(value: bigint): string
