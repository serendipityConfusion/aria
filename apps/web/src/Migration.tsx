import { useEffect, useState } from 'react'
import { listDrafts, type LocalDraft } from './model-drafts'

export function Migration() {
  const [items, setItems] = useState<LocalDraft[]>()
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  useEffect(() => {
    listDrafts()
      .then(setItems)
      .catch(() => setStatus('旧版加密存储不可用，请在新版手动添加入口。'))
  }, [])
  async function copy(item: LocalDraft) {
    setBusy(true)
    try {
      const host = window as unknown as Window & {
        __TAURI__: { core: { invoke: (name: string, args: object) => Promise<void> } }
      }
      await host.__TAURI__.core.invoke('import_draft', { item })
      setStatus('已导入「' + item.profile.name + '」，请回到本机提供方管理中选择。')
      setItems(items?.filter((x) => x.localId !== item.localId))
    } catch (e) {
      setStatus(String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="legacy-import">
      <h2>导入旧版模型</h2>
      <p>
        {location.origin} ·
        选中一个入口后，请在系统窗口中核对服务地址。只复制到本机，保留原配置。自定义代理需在本机重新设置。
      </p>
      {items?.map((item) => (
        <section key={item.localId}>
          <strong>{item.profile.name}</strong>
          <p>
            {item.profile.model} · {item.profile.baseUrl}
          </p>
          <button className="primary" disabled={busy || !!item.profile.proxy} onClick={() => void copy(item)}>
            {item.profile.proxy ? '请手动配置代理' : '导入到本机'}
          </button>
        </section>
      ))}
      {items?.length === 0 && !status && <p>此站点没有可导入的模型。你可以关闭窗口，在本机手动添加。</p>}
      <p role="status">{status}</p>
    </main>
  )
}
