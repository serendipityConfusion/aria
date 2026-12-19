import type { ReasoningEffort } from './index.js'
export function codexRequestEffort(effort?: string, ultraEffort?: string): string
export function codexGatewayEfforts(native?: string[]): string[]
export function effortsFor(format: string): ReasoningEffort[]
export function effortFields(
  format: string,
  effort?: ReasoningEffort,
): {
  reasoning_effort?: ReasoningEffort
  reasoning?: { effort: ReasoningEffort }
  output_config?: { effort: ReasoningEffort }
}
