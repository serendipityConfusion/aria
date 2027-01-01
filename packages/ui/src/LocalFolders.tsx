import { useState } from 'react'
import { FolderCheck, FolderPlus, X } from 'lucide-react'
import type { DeviceChange, DeviceStatus } from '@aria/contracts'
import { useDesktopSettings } from './desktop-settings'

export function LocalFolders({
  info,
  pending,
  change,
}: {
  info: DeviceStatus
  pending: DeviceChange | undefined
  change: (action: DeviceChange) => void
}) {
  const native = useDesktopSettings('devices')
  const [alias, setAlias] = useState('')
  const [excluded, setExcluded] = useState('')
  const [adding, add] = useState(false)
  const busy = !!pending || native.pending
  const roots = native.state?.folders ?? []
  async function chooseFolder() {
    if (busy || !alias.trim()) return
    const exclude = excluded
      .split(/[,，]/)
      .map((x) => x.trim())
      .filter(Boolean)
    if (await native.change({ action: 'addFolder', alias: alias.trim(), exclude })) {
      setAlias('')
      setExcluded('')
      add(false)
    }
  }
  return (
    <>
      <h3>
        <FolderCheck />
        文件目录
      </h3>
      <div className="device-box local-folders">
        {!native.state ? (
          <p role="status">{native.error || '正在读取本机目录…'}</p>
        ) : (
          <>
            <p>
              {roots.length
                ? '默认按会话授权。全局绑定后，未指定范围的会话也可以使用首个根目录。'
                : '尚未添加目录。也可以在聊天输入框旁点「授权目录」按会话添加。'}
            </p>
            {native.state.phase !== 'online' && <p role="status">目录正在同步。已有选择会保留，恢复后自动更新。</p>}
            {roots.map((root) => {
              const registered = info.roots?.find((r) => r.id === root.id)
              const synced = native.state?.phase === 'online' && info.device?.online && registered
              const bound = registered?.bound
              return (
                <div className="bound-root" key={root.id}>
                  <div>
                    <strong>{root.alias}</strong>
                    <p>{!synced ? '待同步' : bound ? '已绑定' : '按会话授权'}</p>
                  </div>
                  <div className="root-actions">
                    <button
                      disabled={busy || !synced || (!bound && !info.available)}
                      className={bound ? '' : 'grant'}
                      onClick={() =>
                        change({ kind: bound ? 'unbind' : 'bind', rootId: root.id, revision: info.revision })
                      }
                    >
                      {pending && 'rootId' in pending && pending.rootId === root.id
                        ? '正在更新…'
                        : bound
                          ? '解除目录绑定'
                          : '绑定文件目录'}
                    </button>
                    <button
                      className="remove-access"
                      disabled={busy}
                      aria-label={'移除目录 ' + root.alias}
                      onClick={() => void native.change({ action: 'removeFolder', id: root.id })}
                    >
                      移除目录
                    </button>
                  </div>
                </div>
              )
            })}
            {!!roots.length && (
              <p>解除绑定会撤销该目录下的会话授权。移除目录会同时从列表中删除该项，磁盘文件会保留。</p>
            )}
            <button
              className="add-folder"
              aria-expanded={adding}
              disabled={busy || roots.length >= 16}
              onClick={() => add(!adding)}
            >
              {adding ? <X /> : <FolderPlus />}
              {adding ? '取消添加' : '添加目录'}
            </button>
            {roots.length >= 16 && <p>已添加 16 个目录，请先移除不用的目录。</p>}
          </>
        )}
        {adding && (
          <form
            className="folder-entry"
            onSubmit={(e) => {
              e.preventDefault()
              void chooseFolder()
            }}
          >
            <label>
              目录别名
              <input
                value={alias}
                required
                maxLength={32}
                disabled={busy}
                onChange={(e) => setAlias(e.target.value)}
                placeholder="例如，项目资料"
              />
            </label>
            <label>
              排除的子目录名
              <input
                value={excluded}
                disabled={busy}
                onChange={(e) => setExcluded(e.target.value)}
                placeholder="私人，草稿"
              />
            </label>
            <p>排除项用逗号分隔。目录路径保留在这台 Mac，添加后可在对话中按需授权。</p>
            <button className="grant" disabled={busy || !alias.trim() || !native.state || roots.length >= 16}>
              选择目录…
            </button>
          </form>
        )}
        {native.notice && <p role="status">{native.notice}</p>}
      </div>
    </>
  )
}
