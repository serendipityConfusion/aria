import { UsagePage } from './Usage'
import { useEffect, useRef, useState } from 'react'
import {
  Server,
  ArrowLeft,
  Bot,
  Bookmark,
  FoldVertical,
  Folder,
  History,
  Laptop,
  LayoutGrid,
  MessageSquare,
  Puzzle,
  SlidersHorizontal,
} from 'lucide-react'
import { PersonalPage, type Personal } from './plugins/memory'
import type { PickerControl } from './ModelPicker'
import { WorkspaceSettings } from './WorkspaceSettings'
import { PluginResources } from './PluginResources'
import { ModelManager, probeError } from './model-manager'
import { desktopManagement, DeviceWindow, openDevicePage } from './Desktop'
import { Devices } from './Devices'
import { PluginManager } from './PluginManager'
import type { ConversationModel, SessionInfo, PluginPanel } from '@aria/contracts'
import { api, assistant, message, localCore, remote } from './api'
import { spaceUrl, type SpacePage } from './space'
import '../../../packages/ui/management.css'

function DesktopManagementHeader({ back }: { back: () => void }) {
  return (
    <div className="management-head">
      <div className="management-bar">
        <button className="management-back" aria-label="返回对话" onClick={back}>
          <ArrowLeft />
          返回对话
        </button>
        <div className="management-identity">
          <img src="/aria.svg" alt="" />
          本机管理
        </div>
      </div>
      <nav className="management-tabs" aria-label="本机管理">
        <button onClick={() => openDevicePage('overview')}>
          <LayoutGrid />
          连接概览
        </button>
        <button onClick={() => openDevicePage('files')}>
          <Folder />
          文件目录
        </button>
        <button onClick={() => openDevicePage('activity')}>
          <History />
          设备活动
        </button>
        <button aria-current="page">
          <SlidersHorizontal />
          提供方管理
        </button>
      </nav>
    </div>
  )
}

const pages = {
  usage: { title: '本机使用统计', icon: History },
  personal: { title: '个人记忆', icon: Bookmark },
  workspace: { title: '账号与服务器', icon: Server },
  models: { title: '提供方管理', icon: SlidersHorizontal },
  devices: { title: '设备与权限', icon: Laptop },
  plugins: { title: '插件管理', icon: Puzzle },
}

export function Settings({
  personal,
  info,
  page,
  currentModel,
  picker,
  codex,
  chooseModel,
  localChanged,
  navigate,
  back,
  onSession,
  panel,
  onPanel,
}: {
  info: SessionInfo
  personal: Personal
  page: SpacePage
  currentModel: ConversationModel | undefined
  picker: PickerControl
  codex: boolean
  chooseModel: (id: string) => void
  localChanged: () => void
  navigate: (page: SpacePage) => void
  back: () => void
  onSession: (s: SessionInfo) => void
  panel: PluginPanel | undefined
  onPanel: (panel: PluginPanel) => void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const account = page === 'model-account'
  const section = page === 'resources' ? 'plugins' : account ? 'models' : page
  const { title } = pages[section]
  const local = section === 'models'
  const name = assistant === 'life' ? '生活助手' : '工作助手'
  useEffect(() => {
    heading.current?.closest('.space-scroll')?.scrollTo({ top: 0 })
    const original = document.title
    document.title = (page === 'resources' ? '资源中心 · ' : account ? '账号与服务器 · ' : '') + title + ' · Aria'
    if (!document.activeElement?.closest('.plugin-tabs, .model-tabs')) heading.current?.focus({ preventScroll: true })
    const escape = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !e.isComposing &&
        !e.defaultPrevented &&
        !e.repeat &&
        !document.querySelector('dialog:modal')
      )
        back()
    }
    window.addEventListener('keydown', escape)
    return () => {
      document.title = original
      window.removeEventListener('keydown', escape)
    }
  }, [page, title, back])
  function link(target: keyof typeof pages) {
    const { title, icon: Icon } = pages[target]
    return (
      <a
        href={spaceUrl(target)}
        aria-current={target === section ? 'page' : undefined}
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
    <main className={local ? 'space model-space' : 'space'} aria-labelledby="space-title">
      {local && desktopManagement ? (
        <DesktopManagementHeader back={back} />
      ) : (
        <div className="space-side">
          <div className="space-heading">
            <button onClick={back} aria-label="返回对话">
              <ArrowLeft />
              返回对话
            </button>
            <div className="space-identity">
              <span className="avatar" aria-hidden="true">
                {local ? <Laptop /> : '我'}
              </span>
              {local ? '本机管理' : '个人空间'}
            </div>
          </div>
          {local ? (
            <DeviceWindow compact />
          ) : (
            <nav aria-label="个人空间">
              <h2>公用配置</h2>
              {localCore && link('workspace')}
              {!remote && link('devices')}
              <h2>{name}</h2>
              {personal.enabled && link('personal')}
              {localCore && !remote && link('usage')}
              {link('plugins')}
            </nav>
          )}
        </div>
      )}
      <div className="space-scroll" key={section}>
        <div className="settings">
          <div className="space-title">
            <h1 tabIndex={-1} id="space-title" ref={heading}>
              {title}
            </h1>
            {page !== 'devices' && page !== 'workspace' && (
              <span>
                <Bot />
                {name}
              </span>
            )}
          </div>
          {page === 'usage' && localCore && !remote ? (
            <UsagePage personal={personal} />
          ) : page === 'personal' ? (
            personal.enabled ? (
              <PersonalPage personal={personal} back={back} />
            ) : (
              <p>
                个人记忆已停用。可在<button onClick={() => navigate('plugins')}>插件管理</button>中重新启用。
              </p>
            )
          ) : page === 'workspace' ? (
            <WorkspaceSettings />
          ) : local ? (
            <>
              {localCore && (
                <nav className="model-tabs" aria-label="模型设置分类">
                  <button aria-current={!account ? 'page' : undefined} onClick={() => navigate('models')}>
                    <Laptop /> 本机模型
                  </button>
                  <button aria-current={account ? 'page' : undefined} onClick={() => navigate('model-account')}>
                    <Server /> 账号与服务器
                  </button>
                </nav>
              )}
              {localCore && <WorkspaceSettings active={account} />}
              <ModelManager
                hidden={account}
                onSession={onSession}
                currentModel={currentModel}
                picker={picker}
                codex={codex}
                chooseModel={chooseModel}
                localChanged={localChanged}
                info={info}
              >
                <Models info={info} />
              </ModelManager>
            </>
          ) : page === 'devices' ? (
            <Devices key={info.modelRouteId} />
          ) : remote ? (
            <PluginManager panel={panel} onPanel={onPanel} />
          ) : (
            <PluginResources resources={page === 'resources'} navigate={navigate}>
              <PluginManager panel={panel} onPanel={onPanel} />
            </PluginResources>
          )}
        </div>
      </div>
    </main>
  )
}

function Models({ info }: { info: SessionInfo }) {
  const [testResult, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const check = async (target: 'main' | 'compact') => {
    setBusy(true)
    setResult('正在测试…')
    try {
      const result = await api<{ ok: true } | { ok: false; code: string }>('models/test', { target })
      const name = target === 'main' ? '对话入口' : '压缩入口'
      setResult(name + (result.ok ? '连接正常' : probeError(result.code)))
    } catch (e) {
      setResult(message(e))
    } finally {
      setBusy(false)
    }
  }
  const settings = info.settings!
  const { compact } = settings
  useEffect(() => setResult(''), [info.modelRouteId])
  if (info.profile === 'unconfigured') return <p>尚未配置默认模型。</p>
  return (
    <>
      <section className="active-models" aria-label="当前生效的模型">
        <div>
          <h3>
            <MessageSquare />
            对话模型
          </h3>
          <strong>{info.model}</strong>
          <p>
            {settings.destination === 'local' ? '本地演示' : settings.destination} ·{' '}
            {settings.proxied ? '通过代理' : '直连'}
          </p>
          <p>
            上下文窗口 {settings.contextWindow.toLocaleString()}，预留输出 {settings.maxOutputTokens.toLocaleString()}{' '}
            tokens
          </p>
          {info.profile !== 'demo' && (
            <button disabled={busy} onClick={() => void check('main')}>
              测试对话连接
            </button>
          )}
        </div>
        <div>
          <h3>
            <FoldVertical />
            压缩模型
          </h3>
          <strong>{compact.model || '未配置'}</strong>
          <p>
            {compact.destination === 'local' ? '本机' : compact.destination}
            {compact.proxied ? ' · 通过代理' : ''}
          </p>
          <p>
            达到 {Math.round(compact.triggerRatio * 100)}% 时压缩，优先保留最近 {compact.keepRecentTurns} 轮，摘要上限{' '}
            {compact.maxSummaryTokens} tokens
          </p>
          {compact.separate && compact.profile !== 'demo' && compact.profile !== 'unconfigured' && (
            <button disabled={busy} onClick={() => void check('compact')}>
              测试压缩连接
            </button>
          )}
        </div>
      </section>
      {(info.profile !== 'demo' || compact.profile !== 'demo') && (
        <p className="probe-result" role="status">
          {testResult || '测试仅发送固定短消息，可能产生少量费用。'}
        </p>
      )}
    </>
  )
}
