import type { ReasoningEffort } from '@aria/contracts'
import { effortsFor } from '@aria/contracts/reasoning'

export function EffortSelect({
  format,
  value,
  change,
  disabled,
  temporary = false,
  saved,
}: {
  format: string
  value: ReasoningEffort | undefined
  change: (value: ReasoningEffort | undefined) => void
  disabled: boolean
  temporary?: boolean
  saved?: ReasoningEffort | undefined
}) {
  const options = effortsFor(format)
  if (!options.length) return null
  const label = temporary ? 'Chat reasoning effort' : 'Model reasoning effort'
  return (
    <select
      aria-label={label}
      className={temporary ? 'chat-effort' : ''}
      title={temporary ? '仅本对话临时调整，刷新后恢复模型设置。较高强度可能增加耗时和费用。' : label}
      disabled={disabled}
      value={value ?? ''}
      onChange={(e) => change(options.find((v) => v === e.target.value))}
    >
      <option value="">Default{temporary && saved && ' · ' + saved}</option>
      {options.map((option) => (
        <option key={option} value={option}>
          {option}
        </option>
      ))}
    </select>
  )
}
