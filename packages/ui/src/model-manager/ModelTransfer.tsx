import { useRef, useState } from 'react'
import type { ModelDraft } from '@aria/contracts'
import { importModel } from './transfer'
import './transfer.css'

export function ModelTransfer({
  text,
  preview,
  cancel,
}: {
  text: string
  preview: (draft: ModelDraft) => void
  cancel: () => void
}) {
  const exporting = !!text
  const field = useRef<HTMLTextAreaElement>(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setError('')
      setCopied(true)
    } catch {
      field.current?.select()
      setError('请手动复制选中的配置。')
    }
  }
  function read() {
    try {
      preview(importModel(field.current?.value ?? ''))
    } catch (e) {
      setError(e instanceof Error ? e.message : '配置无效。')
    }
  }
  return (
    <section className="model-confirm model-transfer">
      <strong>{exporting ? '导出配置' : '导入配置'}</strong>
      <p>
        {exporting
          ? '仅包含提供方名称、默认模型、协议、API 根地址和预算。请确认地址和名称可以分享。'
          : '请粘贴无密钥配置。预览后可修改名称、核对地址并填写密钥。保存前不会创建入口。'}
      </p>
      <textarea
        ref={field}
        aria-label={exporting ? '无密钥模型配置' : '粘贴模型配置'}
        spellCheck={false}
        readOnly={exporting}
        defaultValue={text}
        onChange={() => setError('')}
      />
      {error && <p role="alert">{error}</p>}
      <div className="model-actions">
        {exporting ? (
          <button onClick={() => void copy()}>{copied ? '已复制' : '复制配置'}</button>
        ) : (
          <button onClick={read}>预览配置</button>
        )}
        <button onClick={cancel}>{exporting ? '关闭导出' : '取消导入'}</button>
      </div>
    </section>
  )
}
