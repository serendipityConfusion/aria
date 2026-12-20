import { useState } from 'react'
import type { PersonalItem } from '@aria/contracts'
import { hybridPersonal } from '@aria/contracts/personal'
import { api, message } from '../../api'
import { ref } from './useMemoryPlugin'

type Search = { engine: 'system' | 'compatible'; endpoint?: string; model?: string; apiKey?: string }
type EmbeddingProvider = (query: string, items: PersonalItem[], config: Search) => Promise<number[]>
const similarity: EmbeddingProvider = (query, items, config) =>
  api('personal/similarity', { ...config, query, items: items.map(ref) })

export function SemanticSearch({
  query,
  pool,
  checked,
  show,
}: {
  query: string
  pool: PersonalItem[]
  checked: PersonalItem[]
  show: (result: PersonalItem[] | undefined) => void
}) {
  const [enabled, setEnabled] = useState(false)
  const [external, setExternal] = useState(false)
  const [endpoint, setEndpoint] = useState('')
  const [model, setModel] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const items = external ? checked : pool
  const invalid =
    external && (!model.trim() || !endpoint.trim() || items.length > 32 || items.some((i) => i.origins?.length))
  async function search() {
    setBusy(true)
    setError('')
    show(undefined)
    try {
      const scores = await similarity(
        query,
        items,
        external
          ? { engine: 'compatible', endpoint: endpoint.trim(), model: model.trim(), apiKey: key }
          : { engine: 'system' },
      )
      show(hybridPersonal(items, query, scores, { limit: items.length }).map((hit) => hit.item))
    } catch (e) {
      setError(message(e) + ' 已保留关键词搜索结果。')
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="memory-semantic">
      <label className="memory-check">
        <input
          type="checkbox"
          disabled={busy}
          checked={enabled}
          onChange={(e) => {
            setEnabled(e.target.checked)
            show(undefined)
            setExternal(false)
            setKey('')
            setError('')
          }}
        />
        本次使用混合检索
      </label>
      {enabled && (
        <>
          <label className="memory-kind">
            嵌入模型
            <select
              value={external ? 'compatible' : 'system'}
              disabled={busy}
              onChange={(e) => {
                setExternal(e.target.value === 'compatible')
                show(undefined)
                setKey('')
                setError('')
              }}
            >
              <option value="system">macOS 中文模型（本机）</option>
              <option value="compatible">自带 OpenAI 兼容服务</option>
            </select>
          </label>
          {external ? (
            <>
              <p>
                请先勾选 1 至 32 条记忆。每次确认后，仅将上方搜索词和勾选的正文（各前 512
                字）发送给以下服务，不发送草稿、来源或标签。导入和合并的记忆仅支持本机模型。
              </p>
              <label className="memory-kind">
                端点
                <input
                  type="url"
                  disabled={busy}
                  placeholder="https://…/v1/embeddings"
                  value={endpoint}
                  onChange={(e) => {
                    setEndpoint(e.target.value)
                    setKey('')
                  }}
                />
              </label>
              <label className="memory-kind">
                模型
                <input disabled={busy} value={model} onChange={(e) => setModel(e.target.value)} />
              </label>
              <label className="memory-kind">
                API Key
                <input
                  type="password"
                  autoComplete="off"
                  disabled={busy}
                  placeholder="可选，仅本页面使用"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                />
              </label>
              {items.some((i) => i.origins?.length) && (
                <p role="alert">请取消勾选导入或合并的记忆，或切换到本机模型。</p>
              )}
              <details>
                <summary>核对将发送的 {items.length} 条正文</summary>
                {items.map((item) => (
                  <p key={item.id}>{Array.from(item.text).slice(0, 512).join('')}</p>
                ))}
              </details>
            </>
          ) : (
            <p>
              仅在点击下方按钮时，在这台 Mac 上比较搜索词和当前分类中 {items.length} 条记忆的前 512
              字。不会联网，也不会分析聊天草稿。
            </p>
          )}
          {query.length > 512 && <p role="alert">请将搜索词精简至 512 字以内。</p>}
          {error && <p role="alert">{error}</p>}
          <button
            className="memory-primary"
            disabled={busy || invalid || !items.length || !query.trim() || query.length > 512}
            onClick={search}
          >
            {busy ? '正在检索…' : external ? '确认发送到 ' + (endpoint || '指定服务') : '在本机检索'}
          </button>
        </>
      )}
    </section>
  )
}
