import { useState } from 'react'
import { Activity, Clock3, Laptop, ShieldCheck } from 'lucide-react'
import { phaseLabel, useDesktopSettings } from './desktop-settings'
import { CopyButton } from './CopyButton'
import './device-settings.css'

const date = (time: number | null) => (time ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : '—')
function elapsed(time: number | null) {
  if (!time) return '—'
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000))
  if (!minutes) return '不足 1 分钟'
  return (minutes >= 60 ? Math.floor(minutes / 60) + ' 小时 ' : '') + (minutes % 60) + ' 分钟'
}

export function DeviceConnection() {
  const { state, error } = useDesktopSettings('connection')
  const [filter, choose] = useState('all')
  if (!state) return <p role="status">{error || '正在读取设备状态…'}</p>
  const { connection: c } = state
  const online = c.phase === 'online'
  const events = c.activity.filter(
    (event) => (event.kind === 'connection' || event.kind === 'policy') && (filter === 'all' || event.kind === filter),
  )
  return (
    <div className="connection-page">
      <section className="device-box">
        <div className="device-name">
          <Laptop />
          <div>
            <strong>{state.name || '本机 Mac'}</strong>
            <p>本机私有管道</p>
          </div>
          <span data-online={online} role="status">
            {phaseLabel(c.phase)}
          </span>
        </div>
        {!online && <p>{state.status}。已选择的目录会保留，连接恢复后自动同步。</p>}
        <dl className="connection-metrics">
          <div>
            <dt>在线时长</dt>
            <dd>{online ? elapsed(c.connectedAt) : '—'}</dd>
          </div>
          <div>
            <dt>策略版本</dt>
            <dd>{online && c.policy ? 'v' + state.revision : '待同步'}</dd>
          </div>
          <div>
            <dt>助手级授权</dt>
            <dd>{online && c.policy ? (c.policy.enabled ? '已开启' : '已关闭') : '待同步'}</dd>
          </div>
        </dl>
        <details>
          <summary>连接详情</summary>
          <dl className="connection-details">
            <dt>设备 ID</dt>
            <dd>
              <code>{state.deviceId || '—'}</code>
              {state.deviceId && <CopyButton label="复制设备 ID" text={state.deviceId} />}
            </dd>
            <dt>本机指纹</dt>
            <dd>
              <code>{state.fingerprint.match(/.{1,4}/g)?.join(' ')}</code>
              <CopyButton label="复制本机指纹" text={state.fingerprint} />
            </dd>
            <dt>本次上线</dt>
            <dd>{online ? date(c.connectedAt) : '—'}</dd>
            <dt>最近通信</dt>
            <dd>{date(c.lastReceivedAt)}</dd>
            <dt>上次策略同步</dt>
            <dd>{date(c.syncedAt)}</dd>
          </dl>
        </details>
      </section>
      <section aria-label="设备活动">
        <h3>
          <Activity />
          设备活动
        </h3>
        <p>仅保留本次运行最近 50 条连接和策略记录。工具调用可在对话的「调用链路」中查看。</p>
        <div className="activity-filters" role="group" aria-label="筛选设备活动">
          {Object.entries({ all: '全部', connection: '连接', policy: '策略' }).map(([key, label]) => (
            <button key={key} aria-pressed={filter === key} onClick={() => choose(key)}>
              {label}
            </button>
          ))}
        </div>
        {events.length ? (
          <ol className="device-box connection-events">
            {events.map((item, i) => (
              <li key={i}>
                {item.kind === 'connection' ? <Clock3 /> : <ShieldCheck />}
                <span>
                  {item.label}
                  {item.detail && ' · ' + item.detail}
                </span>
                <time>{date(item.time)}</time>
              </li>
            ))}
          </ol>
        ) : (
          <p>暂无设备活动</p>
        )}
      </section>
    </div>
  )
}

export function ConnectionGrants() {
  const { state, error, pending, notice, change } = useDesktopSettings('models')
  return (
    <section className="model-section connection-grants" aria-label="连接授权">
      <h3>
        <ShieldCheck />
        连接授权
      </h3>
      {!!state?.modelOrigins.length && (
        <>
          <p>这台 Mac 已允许直连以下模型服务。撤销后，下次连接时会重新询问，已保存的模型配置会保留。</p>
          <div className="device-box">
            {state.modelOrigins.map((origin) => (
              <div className="origin-grant" key={origin}>
                <span>{origin}</span>
                <button
                  className="remove-access"
                  disabled={pending}
                  aria-label={'撤销授权 ' + origin}
                  onClick={() => void change({ action: 'revokeOrigin', origin })}
                >
                  撤销授权
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      {!state && <p role="status">{error || '正在读取连接授权…'}</p>}
      {state && !state.modelOrigins.length && <p>尚未授权任何模型服务。</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}

export function AboutAria() {
  const { state, error } = useDesktopSettings('about')
  return (
    <section className="device-box aria-about">
      <img src="./aria.svg" alt="" width="56" height="56" />
      <div>
        <h3>Aria</h3>
        <p>Mac 桌面版</p>
        <p role="status">{state ? '版本 ' + state.version : error || '正在读取版本…'}</p>
      </div>
      {state && <CopyButton label="复制版本号" text={state.version} />}
    </section>
  )
}
