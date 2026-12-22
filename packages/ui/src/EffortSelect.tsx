import type { ReasoningEffort } from '@aria/contracts'
import { effortsFor } from '@aria/contracts/reasoning'

export function EffortSelect({
  format,
  value,
  change,
  disabled,
}: {
  format: string
  value: ReasoningEffort | undefined
  change: (value: ReasoningEffort | undefined) => void
  disabled: boolean
}) {
  const options = effortsFor(format)
  if (!options.length) return null
  return (
    <select
      aria-label="Model reasoning effort"
      disabled={disabled}
      value={value ?? ''}
      onChange={(e) => change(options.find((v) => v === e.target.value))}
    >
      <option value="">Default</option>
      {options.map((option) => (
        <option key={option} value={option}>
          {option}
        </option>
      ))}
    </select>
  )
}
