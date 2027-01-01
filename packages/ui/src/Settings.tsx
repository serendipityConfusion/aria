import { TokenCapacity } from './model-manager/TokenCapacity'
import { UsagePage } from './Usage'
import { useEffect, useRef, useState } from 'react'
import {
  Server,
  ArrowLeft,
  Bot,
  FoldVertical,
  Folder,
  History,
  Laptop,
  LayoutGrid,
  MessageSquare,
  SlidersHorizontal,
} from 'lucide-react'
import { PersonalPage, type Personal } from './plugins/memory'
import type { PickerControl } from './ModelPicker'
import { WorkspaceSettings } from './WorkspaceSettings'
import { PluginResources } from './PluginResources'
import { ModelManager, probeError } from './model-manager'
import { openDevicePage } from './Desktop'
import { Devices } from './Devices'
import { PluginManager } from './PluginManager'
import type { ConversationModel, SessionInfo, PluginPanel } from '@aria/contracts'
import { api, assistant, message, localCore, remote } from './api'
import type { SpacePage } from './space'
import { settingsPages, settingsGroups, SettingsNavigation, SettingsOverview } from './SettingsNavigation'
import '../management.css'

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

export function Settings({
  personal,
  info,
  page,
  management,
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
  management: boolean
  currentModel: ConversationModel | undefined
  picker: PickerControl
  codex: boolean
  chooseModel: (id: string) => void
  localChanged: () => void
  navigate: (page: SpacePage, fromManagement?: boolean) => void
  back: () => void
  onSession: (s: SessionInfo) => void
  panel: PluginPanel | undefined
  onPanel: (panel: PluginPanel) => void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const active = page === 'extensions' || page === 'mcp' || page === 'resources' ? 'plugins' : page
  const account = page === 'workspace'
  // Keep the model editor and non-sensitive login fields mounted when switching between them.
  const section = account && !remote ? 'models' : active
  const { title } = settingsPages[management ? 'models' : active]
  const name = assistant === 'life' ? '生活助手' : '工作助手'
  const groups = settingsGroups(name, personal.enabled)
  useEffect(() => {
    heading.current?.closest('.space-scroll')?.scrollTo({ top: 0 })
    const original = document.title
    document.title =
      (page === 'extensions'
        ? '高级管理 · '
        : page === 'mcp'
          ? 'MCP · '
          : page === 'resources'
            ? '资源中心 · '
            : account && management
              ? '账号与服务器 · '
              : '') +
      title +
      ' · Aria'
    if (!document.activeElement?.closest('.plugin-tabs, .model-tabs, .space-category'))
      heading.current?.focus({ preventScroll: true })
    return () => {
      document.title = original
    }
  }, [page, title, management, account])
  return (
    <main className={management ? 'space model-space' : 'space'} aria-labelledby="space-title">
      {management ? (
        <DesktopManagementHeader back={back} />
      ) : (
        <SettingsNavigation active={active} groups={groups} navigate={navigate} back={back} />
      )}
      <div className="space-scroll" key={section}>
        <div className="settings">
          <div className="space-title">
            <h1 tabIndex={-1} id="space-title" ref={heading}>
              {title}
            </h1>
            {page !== 'devices' && page !== 'workspace' && page !== 'settings' && (
              <span>
                <Bot />
                {name}
              </span>
            )}
          </div>
          {page === 'settings' ? (
            <SettingsOverview groups={groups} navigate={navigate} info={info} saved={picker.saved} />
          ) : page === 'usage' && localCore && !remote ? (
            <UsagePage personal={personal} />
          ) : page === 'personal' ? (
            personal.enabled ? (
              <PersonalPage personal={personal} back={back} />
            ) : (
              <p>
                个人记忆已停用。可在<button onClick={() => navigate('plugins')}>插件</button>中重新启用。
              </p>
            )
          ) : account && remote ? (
            <WorkspaceSettings />
          ) : section === 'models' ? (
            <>
              {localCore && management && (
                <nav className="model-tabs" aria-label="模型设置分类">
                  <button aria-current={!account ? 'page' : undefined} onClick={() => navigate('models', true)}>
                    <Laptop /> 本机直连
                  </button>
                  <button aria-current={account ? 'page' : undefined} onClick={() => navigate('workspace', true)}>
                    <Server /> 账号与服务器
                  </button>
                </nav>
              )}
              {localCore && <WorkspaceSettings active={account} />}
              <ModelManager
                hidden={account}
                management={management}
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
            <PluginResources page={page} navigate={navigate}>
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
  const [testing, setTesting] = useState<'main' | 'compact'>()
  const [failed, setFailed] = useState(false)
  const check = async (target: 'main' | 'compact') => {
    if (testing) return
    setTesting(target)
    setFailed(false)
    setResult('正在测试…')
    try {
      const result = await api<{ ok: true } | { ok: false; code: string }>('models/test', { target })
      const name = target === 'main' ? '对话入口' : '压缩入口'
      setFailed(!result.ok)
      setResult(name + (result.ok ? '连接正常' : probeError(result.code)))
    } catch (e) {
      setFailed(true)
      setResult(message(e))
    } finally {
      setTesting(undefined)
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
            上下文窗口 <TokenCapacity tokens={settings.contextWindow} />
            ，预留输出 <TokenCapacity tokens={settings.maxOutputTokens} /> tokens
          </p>
          {info.profile !== 'demo' && (
            <button disabled={!!testing} onClick={() => void check('main')}>
              {testing === 'main' ? '正在测试…' : '测试对话连接'}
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
            <button disabled={!!testing} onClick={() => void check('compact')}>
              {testing === 'compact' ? '正在测试…' : '测试压缩连接'}
            </button>
          )}
        </div>
      </section>
      {(info.profile !== 'demo' || compact.profile !== 'demo') && (
        <p className="probe-result" role={failed && testResult ? 'alert' : 'status'}>
          {testResult || '测试仅发送固定短消息，可能产生少量费用。'}
        </p>
      )}
    </>
  )
}
