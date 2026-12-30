import { PluginFields } from '../PluginFields'
import { parseEnvironment, systemPlugins } from '@aria/contracts/system-plugins'
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X, Files, GitBranch, Terminal, History } from 'lucide-react'
import { backdrop } from '../dialog'
import type {
  ProjectStatus,
  RepoState,
  ProjectOptions,
  ShellSettings,
  ScratchChange,
  ToolInventory,
} from '@aria/contracts'
import { api, ApiError } from '../api'
import { ChangeBrowser } from './ChangeBrowser'
const sections: Record<string, readonly [typeof Files, string]> = {
  list: [Files, '浏览目录、搜索和预览文本'],
  git: [GitBranch, '检查分支、历史和差异'],
  options: [Terminal, '配置工具链和项目说明'],
  checkpoint: [History, '逐文件核对、撤销或提交'],
} as const

const failures: Record<string, string> = {
  list: '无法读取目录，请检查目录授权。',
  search: '无法搜索，请检查目录授权和搜索范围。',
  read: '无法预览，请检查目录授权和文件是否为 UTF-8 纯文本。',
  options: '无法读取运行环境，请检查本机连接。',
  save: '保存失败，请结束当前任务并核对变量、工具版本和超时。',
  reset: '恢复结果未确认，请重新打开运行环境核对设置。',
  git: '请授权已提交过的 Git 仓库根目录，目录排除规则、自定义钩子、过滤器等配置不支持 Git。',
  diff: '无法读取差异，请重新查看 Git 状态。',
  checkpoint: '任务结束后可查看本轮检查点。请核对目录和变更大小。',
  rollback: '回滚结果未确认。请检查文件是否再次修改，并重新核对检查点。',
  commit: '提交结果未确认。请先检查 Git 历史，避免重复提交。',
  push: '推送结果未确认。请先检查远端状态，避免重复推送。',
}
type Tree = { files: { kind?: string; path: string; line?: number }[]; next?: string; truncated: boolean }
type Snapshot = { changes: ScratchChange[]; digest: string; committed?: string }
export function WorkspacePanel({
  initial,
  close,
  id,
  version,
  taskId,
  root,
  update,
}: {
  initial: 'manage' | 'checkpoint' | 'rollback'
  close: () => void
  update: (next: ProjectStatus) => void
  id: string
  version: number
  taskId: string | undefined
  root: string
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const opened = useRef(false)
  useLayoutEffect(() => {
    const node = dialog.current!
    const trigger = document.activeElement
    node.showModal()
    if (!opened.current && initial !== 'manage') void run(initial === 'rollback' ? 'previewRollback' : 'checkpoint')
    opened.current = true
    return () => {
      node.close()
      if (trigger instanceof HTMLElement && trigger.isConnected && trigger !== document.body)
        trigger.focus({ preventScroll: true })
      else if (document.activeElement === document.body)
        document.querySelector<HTMLButtonElement>('.directory-trigger')?.focus({ preventScroll: true })
    }
  }, [])
  const [tab, setTab] = useState('')
  const [tree, show] = useState<Tree>()
  const [folder, enter] = useState('')
  const [query, search] = useState('')
  const [doc, view] = useState<{ name: string; text: string }>()
  const [inventory, tools] = useState<ToolInventory>()
  const [config, configure] = useState<ShellSettings>()
  const [variables, edit] = useState('')
  const [notes, include] = useState(false)
  const [repo, git] = useState<RepoState>()
  const [patch, review] = useState<Snapshot>()
  const [message, describe] = useState('')
  const [pending, lock] = useState(false)
  const [confirm, ask] = useState('')
  const [notice, tell] = useState('')
  const [retry, setRetry] = useState<{ action: string; path: string; after: string; label: string }>()
  const [searched, setSearched] = useState('')
  const [error, fail] = useState('')
  function call<T>(action: string, data: object = {}) {
    return api<T>('conversations/' + encodeURIComponent(id) + '/project', { version, taskId, action, ...data })
  }
  async function run(action: string, path = '', after = '') {
    if (pending) return
    setRetry(undefined)
    tell('')
    fail('')
    view(undefined)
    if (action === 'git' && !repo) {
      setTab('trust')
      ask('')
      return
    }
    if (action === 'trust') action = 'git'
    lock(true)
    ask('')
    try {
      if (action === 'list' || action === 'search') {
        const next = await call<Tree>(action, { path, after })
        show(next)
        setSearched(action === 'search' ? path : '')
        enter(action === 'list' ? path : '')
        view(undefined)
        setTab('files')
      } else if (action === 'read' || action === 'diff') {
        const { text } = await call<{ text: string }>(action, { path })
        view({ text, name: path || '已跟踪文件与 HEAD 的差异' })
      } else if (action === 'options') {
        const [info, value, defaults] = await Promise.all([
          api<ToolInventory>('shell/tools'),
          call<ProjectOptions>('options'),
          api<ShellSettings>('shell/settings'),
        ])
        const current = value.settings ?? defaults
        configure(current)
        include(!!value.instructions)
        edit(
          Object.entries(current.env)
            .map((x) => x.join('='))
            .join('\n'),
        )
        tools(info)
        setTab(action)
      } else if (action === 'reset') {
        await call('reset', { confirm: true })
        setTab('')
        configure(undefined)
        include(false)
        tell('已恢复助手默认环境，停止自动附带项目说明。')
      } else if (action === 'save') {
        const env = parseEnvironment(variables)
        await call('save', { settings: { ...config, env }, instructions: notes, confirm: true })
        tell('已保存，后续目录命令使用本项目设置。')
      } else if (action === 'git') {
        const state = await call<RepoState>('git')
        git(state)
        setTab(action)
        view(undefined)
      } else if (action === 'checkpoint' || action === 'previewRollback') {
        const data = await call<Snapshot>('checkpoint')
        review(data)
        if (action === 'previewRollback' && data.changes.length) ask('rollback')
        describe(
          '更新 ' +
            data.changes
              .slice(0, 3)
              .map((x) => x.name)
              .join('、') +
            (data.changes.length > 3 ? ' 等文件' : ''),
        )
        setTab('checkpoint')
      } else if (action === 'rollback' || action === 'commit' || action === 'push') {
        if (action === 'rollback') {
          update(await call<ProjectStatus>(action, { digest: patch?.digest, confirm: true }))
          review(undefined)
          git(undefined)
          setTab('')
          tell('已回滚本轮写回，建议重新验证。')
          return
        }
        const result = await call<{ head: string }>(action, {
          digest: patch?.digest,
          confirm: true,
          message,
          head: repo?.head,
          branch: repo?.branch,
          remote: repo?.remote,
        })

        tell((action === 'commit' ? '已提交 ' : '已推送 ') + result.head)
        if (repo) git({ ...repo, head: result.head })
        if (patch) review({ ...patch, committed: result.head })
      }
    } catch (error) {
      if (['list', 'search', 'read', 'diff', 'options', 'checkpoint', 'previewRollback', 'git'].includes(action)) {
        setRetry({ action: action === 'previewRollback' ? 'checkpoint' : action, path, after, label: '重新读取' })
        if (action === 'git') {
          git(undefined)
          setTab('trust')
          ask('')
          setRetry(undefined)
        }
        if (action === 'checkpoint' || action === 'previewRollback') {
          review(undefined)
          setTab('')
        }
      } else if (['rollback', 'commit', 'push'].includes(action)) {
        review(undefined)
        git(undefined)
        setTab('')
        setRetry({ action: 'checkpoint', path: '', after: '', label: '重新核对检查点' })
      }
      const code = error instanceof ApiError ? error.code : ''
      fail(
        code === 'FILE_CHANGED'
          ? '文件内容或写回记录已变化，请核对当前文件后再操作。'
          : code === 'ROOT_CHANGED' || code === 'STALE_REVISION'
            ? '目录授权或任务已变化，请返回对话重新核对。'
            : (failures[action === 'previewRollback' ? 'checkpoint' : action] ?? '操作结果未确认，请先核对项目状态。'),
      )
    } finally {
      lock(false)
    }
  }
  return createPortal(
    <dialog
      ref={dialog}
      className="project-panel"
      aria-label="项目管理"
      onCancel={(e) => {
        e.preventDefault()
        if (!pending) close()
      }}
      onClick={(e) => {
        if (!pending && backdrop(e)) close()
      }}
    >
      <header>
        <div>
          <h2>项目管理</h2>
          <bdi>{root}</bdi>
        </div>
        <button type="button" aria-label="关闭项目管理" disabled={pending} onClick={close}>
          <X />
        </button>
      </header>
      <fieldset disabled={pending}>
        <nav aria-label="项目工具" className={tab ? 'work-actions project-nav' : 'project-nav project-home'}>
          {systemPlugins
            .filter((p) => p.tab)
            .map(({ tab: action, name: title }) => {
              const [Icon, hint] = sections[action!] ?? [Files, title]
              return (
                <button
                  type="button"
                  key={action}
                  aria-label={title}
                  aria-pressed={
                    action === 'list'
                      ? tab === 'files'
                      : action === 'git'
                        ? tab === 'trust' || tab === 'git'
                        : tab === action
                  }
                  onClick={() => void run(action!)}
                >
                  <Icon size={16} />
                  {title}
                  {!tab && <small>{hint}</small>}
                </button>
              )
            })}
        </nav>

        {tab === 'trust' && (
          <>
            <p>只在信任仓库及其配置时继续。Git 会读取仓库状态和历史。提交与推送均需另行确认。</p>
            <button onClick={() => void run('trust')}>信任并查看 Git</button>
          </>
        )}
        {tab === 'files' && (
          <>
            <label>
              搜索文件名或内容
              <input
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && query.trim()) {
                    e.preventDefault()
                    void run('search', query.trim())
                  }
                }}
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <button disabled={!query.trim()} onClick={() => void run('search', query.trim())}>
              搜索项目
            </button>
            <div className="work-actions">
              {(folder || searched) && (
                <button type="button" onClick={() => void run('list')}>
                  返回根目录
                </button>
              )}
              <bdi>{searched ? '搜索结果 · ' + searched : folder || root}</bdi>
            </div>
            {folder && (
              <button onClick={() => void run('list', folder.split('/').slice(0, -1).join('/'))}>上级目录</button>
            )}
            <div className="work-tree">
              {tree?.files.map((file, i) => (
                <button key={i} onClick={() => void run(file.kind === 'directory' ? 'list' : 'read', file.path)}>
                  {file.kind === 'directory' ? '▸ ' : ''}
                  {file.path}
                  {file.line ? ' · ' + file.line : ''}
                </button>
              ))}
            </div>
            {!tree?.files.length && <p>没有可显示的文件</p>}
            {tree?.next && <button onClick={() => void run('list', folder, tree.next)}>下一页</button>}
            {tree?.truncated && <p>仅显示部分结果，请缩小范围。</p>}
          </>
        )}
        {tab === 'options' && config && inventory && (
          <>
            <p>
              设置会应用到此助手在该目录运行的项目命令和 Shell
              目录副本，包括自动测试。发现的程序仍受沙箱限制，缺失时请安装或选择对应工具链。
            </p>
            <details>
              <summary>本机 CLI 检测</summary>
              {inventory.tools.map((t) => (
                <p key={t.name}>
                  {t.name} · {t.paths.join('、') || '未在标准 PATH 找到'}
                </p>
              ))}
            </details>
            <PluginFields
              value={config}
              change={configure}
              variables={{ env: variables }}
              edit={(_, text) => edit(text)}
              inventory={inventory}
            />
            <label>
              <input type="checkbox" checked={notes} onChange={(e) => include(e.target.checked)} />
              测试或修改时将 AGENTS.md 和 README.md 的开头提供给当前模型
            </label>
            <details>
              <summary>离线安装依赖</summary>
              <p>仅在临时副本中运行，先准备本地依赖包。缓存随副本清理，安装失败时核对锁文件和本地包版本。</p>
              <pre>
                {
                  'npm ci --offline --ignore-scripts --no-audit\npnpm install --offline --ignore-scripts --frozen-lockfile\npython3 -m pip install --no-index --find-links=vendor --target=deps -r requirements.txt'
                }
              </pre>
            </details>
            <button onClick={() => void run('save')}>保存项目设置</button>
            <button onClick={() => void run('reset')}>恢复助手默认环境并关闭项目说明</button>
          </>
        )}
        {tab === 'git' && repo && (
          <>
            <strong>
              {repo.branch || '分离 HEAD'} · {repo.head.slice(0, 10)}
            </strong>
            <pre>{repo.status || '工作区干净'}</pre>
            <button onClick={() => void run('diff')}>查看 Git 差异</button>
            <details>
              <summary>最近提交</summary>
              <pre>{repo.history}</pre>
            </details>
            <p>提交前请先查看任务检查点。仅支持可信仓库。</p>
          </>
        )}
        {(tab === 'files' || tab === 'git') && doc && (
          <details open>
            <summary>{doc.name}</summary>
            <pre>{doc.text || '无内容'}</pre>
          </details>
        )}
        {tab === 'checkpoint' && patch && (
          <>
            <strong>本轮保留的写回 · {patch.changes.length} 项</strong>
            {!!patch.changes.length && <ChangeBrowser key={patch.digest} changes={patch.changes} />}
            {!!patch.changes.length && (
              <>
                {confirm !== 'rollback' && <button onClick={() => ask('rollback')}>撤销本轮</button>}
                {confirm === 'rollback' ? null : !repo ? (
                  <p>提交前请打开 Git 核对分支，再返回检查点。</p>
                ) : !repo.cleanIndex || !repo.branch ? (
                  <p>请先处理暂存内容并切换到本地分支。</p>
                ) : (
                  <>
                    <p>
                      当前分支 {repo.branch} · {repo.head.slice(0, 10)}
                    </p>
                    {patch.committed === repo.head ? (
                      <>
                        <p>{repo.remote || '需要无内嵌凭据的 HTTPS origin'}</p>
                        <button disabled={!repo.remote} onClick={() => ask('push')}>
                          推送此提交
                        </button>
                      </>
                    ) : (
                      <>
                        <label>
                          提交说明
                          <input
                            maxLength={150}
                            value={message}
                            onChange={(e) => {
                              ask('')
                              describe(e.target.value)
                            }}
                          />
                        </label>
                        <button disabled={!message.trim()} onClick={() => ask('commit')}>
                          提交本轮写回
                        </button>
                      </>
                    )}
                  </>
                )}
                {confirm && (
                  <div role="alert">
                    <p>
                      {confirm === 'push'
                        ? '会将当前分支及此前未推送的提交发送至所示远端。'
                        : confirm === 'rollback'
                          ? '恢复本轮写回前的文本，删除本轮新增文件。不会改写 Git 历史。'
                          : '仅提交上述文件，包含任务前已有改动时会拒绝。使用独立索引，不执行钩子或签名。'}
                    </p>
                    {confirm !== 'push' && (
                      <>
                        <strong>涉及全部 {patch.changes.length} 项，筛选仅影响预览</strong>
                        <ul>
                          {patch.changes.map((x) => (
                            <li key={x.name}>
                              <bdi>{x.name}</bdi>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                    <button onClick={() => void run(confirm)}>
                      确认{confirm === 'push' ? '推送' : confirm === 'rollback' ? '回滚' : '提交'}
                    </button>
                    <button onClick={() => ask('')}>取消</button>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </fieldset>
      {pending && <p role="status">正在处理…</p>}
      {notice && <p role="status">{notice}</p>}
      {error && (
        <div role="alert">
          {error}{' '}
          {retry && (
            <button type="button" onClick={() => void run(retry.action, retry.path, retry.after)}>
              {retry.label}
            </button>
          )}
        </div>
      )}
    </dialog>,
    document.body,
  )
}
