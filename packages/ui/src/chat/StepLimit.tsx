import { backdrop } from '../dialog'
import { useEffect, useRef, useState } from 'react'
import { Gauge } from 'lucide-react'
import { automaticStepLimit, maxStepLimit, validStepLimit } from '@aria/contracts/steps'

export function StepLimit({
  value,
  automatic,
  disabled,
  save,
}: {
  value: number | undefined
  automatic: number
  disabled: boolean
  save: (value: number | undefined) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState<string>()
  useEffect(() => {
    if (disabled) dialog.current?.close()
  }, [disabled])
  const valid = draft === undefined || (/^\d+$/.test(draft) && validStepLimit(Number(draft)))
  const label = '步数上限，' + (value === undefined ? '自动 ' + automatic : value) + ' 步'
  return (
    <>
      <button
        className="step-trigger"
        aria-haspopup="dialog"
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={() => {
          setDraft(value?.toString())
          dialog.current?.showModal()
        }}
      >
        <Gauge />
        <span>{value === undefined ? '自动步数' : value + ' 步'}</span>
      </button>
      <dialog
        onClick={(e) => {
          if (backdrop(e)) e.currentTarget.close()
        }}
        ref={dialog}
        aria-label="步数上限"
        className="step-dialog"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (disabled || !valid) return
            save(draft === undefined ? undefined : Number(draft))
            dialog.current?.close()
          }}
        >
          <h2>步数上限</h2>
          <p>每步包含一次决策，可能调用工具或生成回答。达到上限后会暂停，你可以继续执行或结束任务。</p>
          <div className="step-presets">
            {[undefined, 8, 16, 32, 64, 128].map((n) => (
              <button
                type="button"
                key={n ?? 'auto'}
                aria-pressed={draft === n?.toString()}
                onClick={() => setDraft(n?.toString())}
              >
                {n ?? '自动'}
              </button>
            ))}
          </div>
          <p>
            自动模式下普通对话 {automaticStepLimit(false)} 步，选定目录后 {automaticStepLimit(true)} 步。
          </p>
          <label>
            自定义步数
            <input
              inputMode="numeric"
              placeholder={'1–' + maxStepLimit}
              value={draft ?? ''}
              aria-invalid={!valid}
              onChange={(e) => setDraft(e.target.value)}
            />
          </label>
          {!valid && <span role="alert">请输入 1 到 {maxStepLimit} 的整数，或选择自动。</span>}
          <p>保存在本机，适用于当前工作区和助手的直连对话。从下一轮或继续执行时生效。</p>
          <div className="step-actions">
            <button type="button" onClick={() => dialog.current?.close()}>
              取消
            </button>
            <button className="primary" disabled={disabled || !valid}>
              保存
            </button>
          </div>
        </form>
      </dialog>
    </>
  )
}
