import { backdrop } from '../dialog'
import { useRef } from 'react'
import { Check, SlidersHorizontal, X } from 'lucide-react'
import type { ProjectMode } from '@aria/contracts'

export const modes = {
  auto: ['自动', '默认只读，修改或运行前先选择本任务模式'],
  explain: ['解释', '只读分析，回答问题，不运行命令'],
  plan: ['规划', '只读分析，列出实施步骤，不运行命令'],
  verify: ['只测试', '按要求在临时副本编译或测试，不修改源项目'],
  modify: ['允许修改', '按要求编辑授权文件，可运行受支持的验证命令'],
} satisfies Record<ProjectMode, [string, string]>

export function ProjectModePicker({
  value,
  change,
  disabled,
}: {
  value: ProjectMode
  change: (mode: ProjectMode) => void
  disabled: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, detail] = modes[value]
  return (
    <>
      <button
        type="button"
        className="mode-trigger"
        aria-haspopup="dialog"
        aria-label={'项目任务模式，' + name}
        title={name + ' · ' + detail}
        disabled={disabled}
        onClick={() => {
          dialog.current?.showModal()
          dialog.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus()
        }}
      >
        <SlidersHorizontal />
        {name}
      </button>
      <dialog
        onClick={(e) => {
          if (backdrop(e)) e.currentTarget.close()
        }}
        ref={dialog}
        className="step-dialog mode-dialog"
        aria-label="项目任务模式"
      >
        <div className="mode-heading">
          <h2>项目任务模式</h2>
          <button type="button" aria-label="关闭" onClick={() => dialog.current?.close()}>
            <X />
          </button>
        </div>
        <p>随下一条消息生效，任务结束后恢复自动。仅限制项目操作，仍需目录授权，并遵守消息里的限制。</p>
        {(Object.keys(modes) as ProjectMode[]).map((mode) => (
          <button
            type="button"
            key={mode}
            className="mode-option"
            aria-pressed={mode === value}
            disabled={disabled}
            onClick={() => {
              change(mode)
              dialog.current?.close()
            }}
          >
            <span>
              {modes[mode][0]}
              <small>{modes[mode][1]}</small>
            </span>
            {mode === value && <Check />}
          </button>
        ))}
      </dialog>
    </>
  )
}
