import { useEffect, useRef, useState } from 'react'
import { FolderOpen, FileUp, Search } from 'lucide-react'
import type { CodexInfo, RegistryPanel } from '@aria/contracts'
import { api, localCore, message } from './api'

export type Candidate = { source: string; folder: string }
export function CodexImport({ busy, choose }: { busy: boolean; choose: (item: Candidate[] | File[]) => void }) {
  const file = useRef<HTMLInputElement>(null)
  const dir = useRef<HTMLInputElement>(null)
  const [items, setItems] = useState<Candidate[]>()
  const [picked, setPicked] = useState<Candidate[]>([])
  const [filter, setFilter] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  async function discover() {
    if (items) {
      setItems(undefined)
      return
    }
    setLoading(true)
    setPicked([])
    setFilter('')
    setError('')
    try {
      setItems(await api<Candidate[]>('library/codex'))
    } catch (e) {
      setError(message(e))
    } finally {
      setLoading(false)
    }
  }
  function selected(input: HTMLInputElement) {
    const files = Array.from(input.files ?? [])
    input.value = ''
    if (files.length) choose(files)
  }
  const found = items?.filter((c) => c.folder.toLowerCase().includes(filter.trim().toLowerCase()))
  return (
    <section className="codex-import" aria-label="导入 Codex 技能">
      <h3>Codex 技能</h3>
      <p>
        {localCore
          ? '从 ~/.codex/skills 或 ~/.agents/skills 选择已有技能，也可在下方选择技能文件夹。'
          : '选择含一个或多个技能的文件夹、多个 ZIP 或 SKILL.md。预览会将技能说明、调用策略、文本参考资料、脚本名和可执行的 JavaScript 源码发送至当前 Aria 服务。'}
      </p>
      <details>
        <summary>运行权限与导入限制</summary>
        <p>
          启用后可输入 $技能名，也可按描述匹配。{localCore ? '支持 Python、Shell 和 JavaScript' : '支持隔离 JavaScript'}
          ，每次运行前需核对源码和参数并确认。
          {!localCore && '单独选择 SKILL.md 不含参考资料和调用策略。'}每个技能上限 1 MiB，每批最多 128 个、16 MiB。
        </p>
      </details>
      {localCore ? (
        <div>
          <button disabled={busy || loading} onClick={() => void discover()}>
            <Search />
            {loading ? '查找中…' : items ? '收起列表' : '查找本机 Codex 技能'}
          </button>
        </div>
      ) : (
        <div>
          <input
            hidden
            type="file"
            aria-label="选择技能包"
            multiple
            accept=".md,.zip"
            ref={file}
            onChange={(e) => selected(e.currentTarget)}
          />
          <input
            hidden
            type="file"
            aria-label="选择技能文件夹"
            ref={(el) => {
              dir.current = el
              el?.setAttribute('webkitdirectory', '')
            }}
            onChange={(e) => selected(e.currentTarget)}
          />
          <button disabled={busy} onClick={() => dir.current?.click()}>
            <FolderOpen />
            选择技能文件夹
          </button>
          <button disabled={busy} onClick={() => file.current?.click()}>
            <FileUp />
            选择 ZIP 或 SKILL.md
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {found && (
        <>
          <input
            type="search"
            aria-label="搜索本机技能"
            value={filter}
            placeholder="按文件夹名搜索"
            onChange={(e) => setFilter(e.target.value)}
          />
          {found.length ? (
            <>
              <div>
                <button
                  disabled={busy}
                  onClick={() =>
                    setPicked(
                      found.every((c) => picked.includes(c))
                        ? picked.filter((c) => !found.includes(c))
                        : [...new Set([...picked, ...found])].slice(0, 128),
                    )
                  }
                >
                  {found.every((c) => picked.includes(c)) ? '取消全选' : '全选匹配项'}
                </button>
                <button disabled={busy || !picked.length} onClick={() => choose(picked)}>
                  预览已选（{picked.length}）
                </button>
              </div>
              <ul className="codex-list">
                {found.map((c) => (
                  <li key={c.source + '/' + c.folder}>
                    <label>
                      <input
                        type="checkbox"
                        aria-label={'选择 ' + c.source + '/' + c.folder}
                        disabled={busy || (!picked.includes(c) && picked.length >= 128)}
                        checked={picked.includes(c)}
                        onChange={(e) => setPicked(e.target.checked ? [...picked, c] : picked.filter((i) => i !== c))}
                      />
                      <span>
                        {c.folder}
                        <small>~/{c.source}/skills</small>
                      </span>
                    </label>
                    <button disabled={busy} onClick={() => choose([c])}>
                      预览
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>没有找到匹配的技能，可直接选择包含 SKILL.md 的文件夹。</p>
          )}
        </>
      )}
    </section>
  )
}

export function CodexDetails({ info }: { info: CodexInfo }) {
  return (
    <>
      <p>
        <code>{'$' + info.name}</code> · {info.implicit ? '可按描述自动匹配' : '仅显式调用'}
      </p>
      {info.references.length > 0 && (
        <details>
          <summary>按需读取 · {info.references.length} 份参考资料</summary>
          <p>{info.references.join('、')}</p>
        </details>
      )}
      {info.scripts.length > 0 && (
        <details>
          <summary>
            脚本依赖 · {info.executable?.length ?? 0} / {info.scripts.length} 可运行
          </summary>
          {!!info.executable?.length && <p>每次运行前核对源码、参数和本轮只读文件。脚本不能直接修改原文件。</p>}
          {info.scripts.map((path) => (
            <p key={path}>
              {path} · {info.executable?.includes(path) ? '逐次确认' : '仅记录名称'}
            </p>
          ))}
        </details>
      )}
      {info.externalTools && <p>技能声明了外部工具依赖，本次不接入。</p>}
    </>
  )
}

export function SkillSuggestions({ query, select }: { query: string; select: (name: string) => void }) {
  const [skills, setSkills] = useState<RegistryPanel['installed']>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    api<RegistryPanel>('library')
      .then((p) => {
        if (active) setSkills(p.installed.filter((s) => s.active && s.codex))
      })
      .catch((e) => {
        if (active) setError(message(e))
      })
    return () => {
      active = false
    }
  }, [])
  const found = skills?.filter((s) => s.codex!.name.startsWith(query) || s.name.toLowerCase().includes(query))
  return (
    <div className="commands skill-options" aria-label="已启用的 Codex 技能">
      {error ||
        (!found
          ? '正在读取技能…'
          : !found.length
            ? '没有匹配的技能，可在「设置 → 插件」中导入并启用。'
            : found.map((s) => (
                <button key={s.id} title={s.description} onClick={() => select(s.codex!.name)}>
                  {'$' + s.codex!.name}
                  <span>{s.name === s.codex!.name ? s.description : s.name}</span>
                </button>
              )))}
    </div>
  )
}
