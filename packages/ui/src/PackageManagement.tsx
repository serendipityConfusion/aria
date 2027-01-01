import { useState } from 'react'
import type { RegistryPanel, RegistryAction, PackageReview } from '@aria/contracts'
import { SettingsDialog } from './SettingsDialog'
type Props = { panel: RegistryPanel; busy: boolean; change: (action: RegistryAction) => Promise<void> }
export function Versions({ panel, busy, change, item }: Props & { item: RegistryPanel['installed'][number] }) {
  const [remove, setRemove] = useState<'uninstall' | 'purge'>()
  const versions = panel.installed
    .filter((p) => p.id === item.id)
    .sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }))
  const used = versions.some((v) => v.usedBy?.length)
  return (
    <details>
      <summary>版本与卸载</summary>
      {versions.map((v) => (
        <p key={v.digest}>
          {v.version} · {v.usedBy?.map((a) => (a === 'main' ? '工作助手' : '生活助手')).join('、') || '未启用'} ·{' '}
          {new Date(v.publishedAt).toLocaleDateString()}
        </p>
      ))}
      {item.active &&
        item.skillSettings?.map((skill) => (
          <label className="auto-update" key={skill.id}>
            <input
              type="checkbox"
              disabled={busy}
              checked={skill.enabled}
              onChange={(e) =>
                void change({ kind: 'skill', digest: item.digest, skill: skill.id, enabled: e.target.checked })
              }
            />
            {skill.name}
          </label>
        ))}
      {item.active && !!item.skillSettings?.length && <p>同一助手切换版本时保留同标识技能的开关。工具仍需单独授权。</p>}
      {!!item.usedBy?.length && <p>请先在使用此版本的助手中停用。</p>}
      {!item.usedBy?.length && (
        <button disabled={busy} onClick={() => setRemove('uninstall')}>
          卸载此版
        </button>
      )}
      {!used && (
        <button disabled={busy} onClick={() => setRemove('purge')}>
          清理所有版本
        </button>
      )}
      {remove && (
        <SettingsDialog
          title={remove === 'purge' ? '清理所有版本？' : '卸载此版本？'}
          confirm
          busy={busy}
          close={() => setRemove(undefined)}
        >
          <p>
            {remove === 'purge'
              ? '删除此插件全部版本及两个助手的技能设置'
              : '删除 ' + item.version + ' 的安装副本' + (versions.length === 1 ? '及两个助手的技能设置' : '')}
            ，无法撤销。保留原文件、会话和审计记录。
          </p>
          <footer>
            <button disabled={busy} onClick={() => setRemove(undefined)}>
              取消
            </button>
            <button
              className="danger"
              disabled={busy}
              onClick={() =>
                void change({ kind: remove, digest: item.digest, versions: item.versions, confirm: true }).then(() =>
                  setRemove(undefined),
                )
              }
            >
              确认删除 {item.id}
            </button>
          </footer>
        </SettingsDialog>
      )}
    </details>
  )
}
export function Sources({ panel, busy, change }: Props) {
  return (
    <>
      {!!panel.sources?.length && (
        <details>
          <summary>管理仓库 · {panel.sources.length}</summary>
          <p>切换仓库会关闭各助手的自动更新。断开当前连接后可添加新仓库。</p>
          {panel.sources.map((s) => (
            <div className="release" key={s.origin + s.publicKey}>
              <div>
                <strong>{s.origin}</strong>
                <p>{s.publicKey}</p>
              </div>
              {panel.source?.origin === s.origin && panel.source.publicKey === s.publicKey ? (
                <span>正在使用</span>
              ) : (
                <>
                  <button disabled={busy} onClick={() => void change({ kind: 'connect', ...s })}>
                    验证并切换
                  </button>
                  <button disabled={busy} onClick={() => void change({ kind: 'forget', ...s })}>
                    移除地址
                  </button>
                </>
              )}
            </div>
          ))}
        </details>
      )}
      {!!panel.trusted?.length && (
        <details>
          <summary>可信发布者 · {panel.trusted.length}</summary>
          {panel.trusted.map((key) => (
            <details key={key}>
              <summary>
                {panel.installed.find((i) => i.publisher?.key === key)?.publisher?.name ?? '作者'} · {key.slice(-12)}
              </summary>
              <p>{key}</p>
              <p>撤销将为所有助手停用此公钥签署的插件。</p>
              <button disabled={busy} onClick={() => void change({ kind: 'revoke', key })}>
                确认撤销信任
              </button>
            </details>
          ))}
        </details>
      )}
    </>
  )
}
export function Review({ review, busy, change, cancel, panel }: Props & { review: PackageReview; cancel: () => void }) {
  const [checked, check] = useState(false)
  return (
    <section className="plugin-studio" aria-label="核对签名包">
      <h3>
        {review.id} · {review.version}
      </h3>
      <p>
        {review.publisher.name} ·{' '}
        {panel.trusted?.includes(review.publisher.key) ? '已信任此公钥' : '请通过其他渠道核对作者公钥'}
        。签名不能保证代码安全。
      </p>
      <p>{review.publisher.key}</p>
      <p>相对当前启用版新增 · {review.added.join('、') || '无'}</p>
      <p>移除 · {review.removed.join('、') || '无'}</p>
      <p>全部权限与导出 · {review.permissions.join('、') || '无'}</p>
      {review.files.map((f) => (
        <details key={f.path}>
          <summary>{f.path}</summary>
          <pre>{f.text}</pre>
        </details>
      ))}
      <label className="auto-update">
        <input type="checkbox" checked={checked} onChange={(e) => check(e.target.checked)} />
        已核对作者公钥、源码和权限变化，信任此发布者
      </label>
      <button
        disabled={!checked || busy}
        onClick={() =>
          void change({
            kind: 'accept',
            digest: review.digest,
            token: review.token,
            key: review.publisher.key,
            confirm: true,
          })
        }
      >
        确认安装，暂不启用
      </button>
      <button disabled={busy} onClick={cancel}>
        取消
      </button>
    </section>
  )
}
