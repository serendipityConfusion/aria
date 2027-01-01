import { useCallback, useEffect, useRef, useState } from 'react'
import { api, damagedWorkspace, localCore, message, remote } from './api'

export const desktop = (window as Window & { __ARIA_DESKTOP__?: boolean }).__ARIA_DESKTOP__ === true
export const hasNativeSettings = () => desktop && localCore && !remote && !damagedWorkspace

type Phase = 'connecting' | 'online' | 'reconnecting'
type Connection = {
  name: string
  deviceId: string | null
  fingerprint: string
  status: string
  revision: number
  connection: {
    phase: Phase
    connectedAt: number | null
    lastReceivedAt: number | null
    syncedAt: number | null
    policy: { enabled: boolean } | null
    activity: { time: number; kind: 'connection' | 'policy'; label: string; detail: string }[]
  }
}

type Sections = {
  overview: { phase: Phase; version: string; folderCount: number; boundCount: number }
  devices: { phase: Phase; folders: { id: string; alias: string; bound: boolean }[] }
  connection: Connection
  models: { modelOrigins: string[] }
  about: { version: string }
}

type Change =
  | { action: 'addFolder'; alias: string; exclude: string[] }
  | { action: 'removeFolder'; id: string }
  | { action: 'revokeOrigin'; origin: string }

export function phaseLabel(phase: Phase) {
  return { online: '在线 · 策略已同步', reconnecting: '正在重连', connecting: '正在同步' }[phase]
}

// Rust checks the active settings category and local workspace again after
// each system prompt. The OS owns the file picker and destructive confirmations.
export function useDesktopSettings<K extends keyof Sections>(section: K) {
  const [state, set] = useState<Sections[K]>()
  const [error, fail] = useState('')
  const [pending, busy] = useState(false)
  const [notice, notify] = useState('')
  const generation = useRef(0)
  const locked = useRef(false)
  const refresh = useCallback(async () => {
    const id = ++generation.current
    try {
      const data = await api<Sections[K]>('desktop/settings/' + section)
      if (id !== generation.current) return false
      set(data)
      fail('')
      return true
    } catch {
      if (id !== generation.current) return
      set(undefined)
      fail('暂时无法读取本机状态，正在重试…')
    }
  }, [section])
  useEffect(() => {
    if (!hasNativeSettings()) return
    let ended = false
    let timer: number
    async function poll() {
      const ok = !locked.current && !document.hidden && (await refresh())
      if (!ended && (section !== 'about' || !ok)) timer = window.setTimeout(poll, section === 'overview' ? 5000 : 1800)
    }
    void poll()
    return () => {
      ended = true
      generation.current++
      clearTimeout(timer)
    }
  }, [section, refresh])
  async function change(body: Change) {
    if (!hasNativeSettings() || locked.current) return false
    locked.current = true
    busy(true)
    notify('')
    try {
      const done = await api<boolean>('desktop/settings/' + section, body)
      if (done) {
        notify(
          {
            addFolder: '已添加目录，可在对话中选择授权范围。',
            removeFolder: '已移除目录，磁盘文件保持不变。',
            revokeOrigin: '已撤销授权，下次连接会重新询问。',
          }[body.action],
        )
        await refresh()
      }
      return done
    } catch (e) {
      notify(message(e))
      return false
    } finally {
      locked.current = false
      busy(false)
    }
  }
  return { state, error, pending, notice, change }
}
