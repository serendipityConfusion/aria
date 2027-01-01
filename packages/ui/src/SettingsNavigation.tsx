import { useEffect, useState } from 'react'
import {
  ArrowLeft,
  Bookmark,
  ChevronRight,
  History,
  Folder,
  Info,
  Radio,
  LayoutGrid,
  Puzzle,
  Server,
  SlidersHorizontal,
} from 'lucide-react'
import type { DeviceStatus, ModelChoice, SessionInfo } from '@aria/contracts'
import { api, localCore, remote } from './api'
import { retiredDefaultLabel, retiredGateway, savedModelName } from './model-preferences'
import { spaceUrl, type SpacePage } from './space'
import { hasNativeSettings, phaseLabel, useDesktopSettings } from './desktop-settings'
import { useLocalDay } from './useLocalDay'

export const settingsPages = {
  settings: { title: '设置概览', icon: LayoutGrid },
  models: { title: '模型', icon: SlidersHorizontal },
  devices: { title: '目录与权限', icon: Folder },
  workspace: { title: '账号与服务器', icon: Server },
  connection: { title: '设备与连接', icon: Radio },
  about: { title: '关于 Aria', icon: Info },
  plugins: { title: '插件', icon: Puzzle },
  personal: { title: '个人记忆', icon: Bookmark },
  usage: { title: '用量', icon: History },
}
type Category = keyof typeof settingsPages
type Detail = Exclude<Category, 'settings'>
type Group = { title: string; items: Detail[] }
type Navigation = { groups: Group[]; navigate: (page: SpacePage) => void }

// The overview, sidebar and compact picker share visibility, order and destinations.
export function settingsGroups(assistant: string, memory: boolean): Group[] {
  const workspace: Detail[] = remote ? [] : ['models', 'devices']
  if (localCore) workspace.push('workspace')
  if (hasNativeSettings()) workspace.push('connection')
  const tools: Detail[] = ['plugins']
  if (memory && !remote) tools.push('personal')
  if (localCore && !remote) tools.push('usage')
  const groups: Group[] = [
    { title: remote ? '远端工作区' : localCore ? '本机工作区' : 'Web 工作区', items: workspace },
    { title: assistant, items: tools },
  ]
  if (hasNativeSettings()) groups.push({ title: '应用', items: ['about'] })
  return groups
}

export function SettingsNavigation({
  groups,
  active,
  navigate,
  back,
}: Navigation & { active: Category; back: () => void }) {
  function link(target: Category) {
    const { title, icon: Icon } = settingsPages[target]
    return (
      <a
        key={target}
        href={spaceUrl(target)}
        aria-current={target === active ? 'page' : undefined}
        onClick={(e) => {
          if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
          e.preventDefault()
          navigate(target)
        }}
      >
        <Icon />
        {title}
      </a>
    )
  }
  return (
    <div className="space-side">
      <div className="space-heading">
        <button onClick={back} aria-label="返回对话">
          <ArrowLeft />
          返回对话
        </button>
        <select
          className="space-category"
          aria-label="设置分类"
          value={active}
          onChange={(e) => navigate(e.target.value as Category)}
        >
          {!remote && <option value="settings">{settingsPages.settings.title}</option>}
          {active === 'personal' && !groups.some((group) => group.items.includes('personal')) && (
            <option value="personal" disabled>
              个人记忆已停用
            </option>
          )}
          {groups.map(({ title, items }) => (
            <optgroup key={title} label={title}>
              {items.map((item) => (
                <option key={item} value={item}>
                  {settingsPages[item].title}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      <nav aria-label="设置">
        {!remote && link('settings')}
        {groups.map(({ title, items }) => (
          <div key={title}>
            <h2>{title}</h2>
            {items.map(link)}
          </div>
        ))}
      </nav>
    </div>
  )
}

function modelSummary(info: SessionInfo, saved: ModelChoice | null) {
  if (retiredGateway(saved)) return retiredDefaultLabel
  if (saved?.providerId === 'unavailable') return '默认模型不可用'
  if (saved?.providerId === 'legacy') return '已设置新对话默认模型'
  if (saved) return '新对话默认 · ' + savedModelName(saved)
  if (info.profile === 'demo') return '本地演示'
  return info.model ? '跟随助手 · ' + info.model : '未设置默认模型'
}

function directorySummary({ device, roots, bound }: DeviceStatus) {
  if (!device) return localCore ? '本机工具未连接' : '未连接电脑'
  if (!device.online) return '电脑离线'
  const folders = roots ?? (device.root ? [{ bound }] : [])
  return folderSummary(folders.length, folders.filter((folder) => folder.bound).length)
}

function folderSummary(total: number, attached: number) {
  if (!total) return '尚未选择目录'
  return total + ' 个目录 · ' + (attached ? attached + ' 个已绑定' : '按会话授权')
}

export function SettingsOverview({
  groups,
  navigate,
  info,
  saved,
}: Navigation & { info: SessionInfo; saved: ModelChoice | null }) {
  const [devices, setDevices] = useState('正在读取…')
  const [usage, setUsage] = useState('正在读取…')
  const { state: mac, error: macError } = useDesktopSettings('overview')
  const today = useLocalDay()
  useEffect(() => {
    if (remote) return
    let active = true
    if (!hasNativeSettings())
      void api<DeviceStatus>('devices')
        .then(directorySummary)
        .then((summary) => {
          if (active) setDevices(summary)
        })
        .catch(() => {
          if (active) setDevices('暂时无法读取目录')
        })
    if (localCore) {
      setUsage('正在读取…')
      void api<number>('usage/today')
        .then((n) => {
          if (active) setUsage('今天 ' + n.toLocaleString() + ' 次直连请求')
        })
        .catch(() => {
          if (active) setUsage('暂时无法读取用量')
        })
    }
    return () => {
      active = false
    }
  }, [today])
  const summaries: Record<Detail, string> = {
    models: modelSummary(info, saved),
    devices: mac
      ? mac.phase === 'online'
        ? folderSummary(mac.folderCount, mac.boundCount)
        : '待同步'
      : macError
        ? '暂时无法读取目录'
        : devices,
    workspace: '使用本机工作区',
    connection: mac ? phaseLabel(mac.phase) : macError ? '暂时无法读取状态' : '正在读取…',
    about: mac?.version ? '版本 ' + mac.version : '应用信息',
    plugins: localCore ? '已安装插件、资源中心、MCP' : '已安装插件、资源中心',
    personal: '已启用',
    usage,
  }
  return (
    <div className="settings-home">
      {groups.map(({ title, items }) => (
        <section key={title}>
          <h2>{title}</h2>
          <div className="settings-list">
            {items.map((item) => {
              const { title: label, icon: Icon } = settingsPages[item]
              return (
                <button key={item} onClick={() => navigate(item)}>
                  <Icon />
                  <strong>{label}</strong>
                  <small>{summaries[item]}</small>
                  <ChevronRight />
                </button>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}
