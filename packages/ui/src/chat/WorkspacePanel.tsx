import { useState } from 'react'
import type {
  ProjectStatus,
  RepoState,
  ProjectOptions,
  ShellSettings,
  ScratchChange,
  ToolInventory,
} from '@aria/contracts'
import { api } from '../api'
import { WritePreview } from '../Devices'

function changeLabel(row: ScratchChange, changes: ScratchChange[]) {
  const text = row.after ?? row.before
  if (text && (row.after === null || row.before === null)) {
    const created = changes.filter((x) => x.before === null && x.after === text)
    const deleted = changes.filter((x) => x.after === null && x.before === text)
    if (created.length === 1 && deleted.length === 1)
      return row.after === null ? '改名为 ' + created[0]!.name : '原名 ' + deleted[0]!.name
  }
  return row.after === null ? '删除' : row.before === null ? '新增' : '修改'
}
type Tree = { files: { kind?: string; path: string; line?: number }[]; next?: string; truncated: boolean }
type Snapshot = { changes: ScratchChange[]; digest: string; committed?: string }
export function WorkspacePanel({
  id,
  version,
  taskId,
  root,
  update,
}: {
  update: (next: ProjectStatus) => void
  id: string
  version: number
  taskId: string | undefined
  root: string
}) {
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
  const [error, fail] = useState('')
  function call<T>(action: string, data: object = {}) {
    return api<T>('conversations/' + encodeURIComponent(id) + '/project', { version, taskId, action, ...data })
  }
  async function run(action: string, path = '', after = '') {
    if (pending) return
    if (action === 'git' && !repo && confirm !== 'trust') {
      setTab('trust')
      ask('trust')
      return
    }
    lock(true)
    tell('')
    fail('')
    ask('')
    try {
      if (action === 'list' || action === 'search') {
        const next = await call<Tree>(action, { path, after })
        show(next)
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
        const env: Record<string, string> = {}
        for (const line of variables.split('\n').filter(Boolean)) {
          const [k, v, ...tail] = line.split('=')
          if (!k || !v || tail.length || Object.hasOwn(env, k)) throw Error()
          env[k] = v
        }
        await call('save', { settings: { ...config, env }, instructions: notes, confirm: true })
        tell('已保存，后续目录命令使用本项目设置。')
      } else if (action === 'git') {
        const state = await call<RepoState>('git')
        git(state)
        setTab(action)
        view(undefined)
      } else if (action === 'checkpoint') {
        const data = await call<Snapshot>(action)
        review(data)
        describe(
          '更新 ' +
            data.changes
              .slice(0, 3)
              .map((x) => x.name)
              .join('、') +
            (data.changes.length > 3 ? ' 等文件' : ''),
        )
        setTab(action)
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
    } catch {
      fail(
        action === 'save'
          ? '保存失败，请结束当前任务并核对变量、工具版本和超时。'
          : action === 'git'
            ? '请授权已提交过的 Git 仓库根目录，目录排除规则、自定义钩子、过滤器等配置不支持 Git。'
            : action === 'checkpoint'
              ? '任务结束后可查看本轮检查点。请核对目录和变更大小。'
              : action === 'read'
                ? '只支持 64 KiB 以内的普通文本。'
                : '操作未确认。请核对目录、原有修改、暂存区和远端状态，再刷新。',
      )
    } finally {
      lock(false)
    }
  }
  return (
    <details className="project-panel">
      <summary>
        项目工作区 · <bdi>{root}</bdi>
      </summary>
      <fieldset disabled={pending}>
        <div className="work-actions">
          {[
            ['list', '文件'],
            ['options', '运行环境'],
            ['git', 'Git'],
            ['checkpoint', '任务检查点'],
          ].map(([action, title]) => (
            <button type="button" key={action} onClick={() => void run(action!)}>
              {title}
            </button>
          ))}
        </div>
        {tab === 'trust' && (
          <>
            <p>只在信任仓库及其配置时继续。Git 会读取仓库状态和历史。提交与推送均需另行确认。</p>
            <button onClick={() => void run('git')}>信任并查看 Git</button>
          </>
        )}
        {tab === 'files' && (
          <>
            <label>
              搜索文件名或内容
              <input value={query} onChange={(e) => search(e.target.value)} />
            </label>
            <button disabled={!query.trim()} onClick={() => void run('search', query.trim())}>
              搜索项目
            </button>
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
            <label>
              PATH 优先级
              <select
                value={config.path}
                onChange={(e) => configure({ ...config, path: e.target.value === 'brew' ? 'brew' : 'system' })}
              >
                <option value="brew">Homebrew</option>
                <option value="system">系统</option>
              </select>
            </label>
            <label>
              目录命令超时（秒）
              <input
                type="number"
                min={5}
                max={600}
                value={config.timeout}
                onChange={(e) => configure({ ...config, timeout: Number(e.target.value) })}
              />
            </label>
            <label>
              构建变量，每行 KEY=value，勿填密钥
              <textarea value={variables} onChange={(e) => edit(e.target.value)} />
            </label>
            <p>所选工具链目录允许读取和执行，每类选一个。</p>
            {inventory.managed.map((key) => (
              <label key={key}>
                <input
                  type="checkbox"
                  checked={config.managed?.includes(key) ?? false}
                  onChange={(e) =>
                    configure({
                      ...config,
                      managed: [
                        ...(config.managed ?? []).filter((x) => x.split('/')[0] !== key.split('/')[0]),
                        ...(e.target.checked ? [key] : []),
                      ],
                    })
                  }
                />
                {key}
              </label>
            ))}
            <label>
              <input
                type="checkbox"
                checked={!!config.build}
                onChange={(e) => configure({ ...config, build: e.target.checked })}
              />
              允许构建副本生成单个 64 MiB 以内的文件
            </label>
            <label>
              <input
                type="checkbox"
                checked={!!config.gradle}
                onChange={(e) => configure({ ...config, gradle: e.target.checked })}
              />
              Gradle 单进程构建，临时命令可绑定 UDP 文件锁端口，禁止外联
            </label>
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
            {patch.changes.map((x) => (
              <details key={x.name}>
                <summary>
                  {x.name} · {changeLabel(x, patch.changes)}
                </summary>
                {x.after === null ? (
                  <pre>{x.before}</pre>
                ) : (
                  <WritePreview
                    preview={{ mode: x.before === null ? 'create' : 'replace', before: x.before, after: x.after }}
                  />
                )}
              </details>
            ))}
            {!!patch.changes.length && (
              <>
                <button onClick={() => ask('rollback')}>回滚本轮写回</button>
                {!repo ? (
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
      {error && <p role="alert">{error}</p>}
    </details>
  )
}
