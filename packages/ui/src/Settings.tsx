import { TokenCapacity } from './model-manager/TokenCapacity'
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
import { desktopManagement, openDevicePage } from './Desktop'
import { Devices } from './Devices'
import { PluginManager } from './PluginManager'
import type { ConversationModel, SessionInfo, PluginPanel } from '@aria/contracts'
import { api, assistant, message, localCore, remote } from './api'
import { spaceUrl, type SpacePage } from './space'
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

const pages = {
  settings: { title: '设置首页', icon: LayoutGrid },
  usage: { title: '用量', icon: History },
  personal: { title: '个人记忆', icon: Bookmark },
  workspace: { title: '账号与服务器', icon: Server },
  models: { title: '模型', icon: SlidersHorizontal },
  devices: { title: '目录与权限', icon: Laptop },
  plugins: { title: '插件', icon: Puzzle },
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
  const section =
    page === 'extensions' || page === 'mcp' || page === 'resources' ? 'plugins' : account ? 'models' : page
  const active = account && !desktopManagement ? 'workspace' : section
  const { title } = pages[active]
  const local = section === 'models'
  const name = assistant === 'life' ? '生活助手' : '工作助手'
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
            : account && desktopManagement
              ? '账号与服务器 · '
              : '') +
      title +
      ' · Aria'
    if (!document.activeElement?.closest('.plugin-tabs, .model-tabs')) heading.current?.focus({ preventScroll: true })
    return () => {
      document.title = original
    }
  }, [page, title])
  function link(target: keyof typeof pages) {
    const destination = target === 'workspace' && !remote && localCore ? 'model-account' : target
    const { title, icon: Icon } = pages[target]
    return (
      <a
        href={spaceUrl(destination)}
        aria-current={target === active ? 'page' : undefined}
        onClick={(e) => {
          if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
          e.preventDefault()
          navigate(destination)
        }}
      >
        <Icon />
        {title}
      </a>
    )
  }
  return (
    <main className={local && desktopManagement ? 'space model-space' : 'space'} aria-labelledby="space-title">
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
              {remote ? (
                '设置'
              ) : (
                <button onClick={() => navigate('settings')} aria-current={page === 'settings' ? 'page' : undefined}>
                  <LayoutGrid />
                  设置首页
                </button>
              )}
            </div>
          </div>
          <nav aria-label="设置">
            <h2>{remote ? '远端工作区' : localCore ? '本机工作区' : 'Web 工作区'}</h2>
            {!remote && link('models')}
            {!remote && link('devices')}
            {localCore && link('workspace')}
            <h2>{name}</h2>
            {link('plugins')}
            {personal.enabled && link('personal')}
            {localCore && !remote && link('usage')}
          </nav>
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
          {page === 'settings' ? (
            <div className="settings-home">
              {(
                [
                  ['models', '接入模型、设置默认模型和高级参数'],
                  ['plugins', '管理插件权限，查找可安装的插件和更新'],
                  ['devices', '授权文件目录，管理已连接的设备'],
                  ['personal', '查看和整理助手记住的信息'],
                  ['workspace', '管理账号和服务器连接'],
                  ['usage', '查看模型请求和用量记录'],
                ] as const
              ).map(([target, description]) => {
                if (
                  (!localCore && (target === 'workspace' || target === 'usage')) ||
                  (target === 'personal' && !personal.enabled)
                )
                  return null
                const { title, icon: Icon } = pages[target]
                return (
                  <button key={target} onClick={() => navigate(target === 'workspace' ? 'model-account' : target)}>
                    <Icon />
                    <span>
                      <strong>{title}</strong>
                      <small>{description}</small>
                    </span>
                  </button>
                )
              })}
              {localCore && (
                <button onClick={() => navigate('mcp')}>
                  <Puzzle />
                  <span>
                    <strong>MCP 与自定义工具</strong>
                    <small>连接服务、导入配置或测试本机 CLI</small>
                  </span>
                </button>
              )}
            </div>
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
          ) : page === 'workspace' ? (
            <WorkspaceSettings />
          ) : local ? (
            <>
              {localCore && desktopManagement && (
                <nav className="model-tabs" aria-label="模型设置分类">
                  <button aria-current={!account ? 'page' : undefined} onClick={() => navigate('models')}>
                    <Laptop /> 本机直连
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
