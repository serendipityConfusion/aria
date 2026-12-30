import { useState } from 'react'
import { api, message } from './api'
type Draft = { files: { path: string; text: string }[] }
type Report = { id: string; version: string; scripts: string[]; permissions: string[] }
export function PluginStudio() {
  const [id, setId] = useState('counter')
  const [template, setTemplate] = useState('script')
  const [draft, setDraft] = useState<Draft>()
  const [report, setReport] = useState<Report>()
  const [selected, select] = useState(0)
  const [params, setParams] = useState('{"text":"Aria"}')
  const [busy, setBusy] = useState(false)
  const [logs, setLogs] = useState<string[]>([])
  const [error, warn] = useState('')
  const file = draft?.files[selected]
  function log(row: string) {
    setLogs((previous) => [new Date().toLocaleTimeString() + ' · ' + row, ...previous].slice(0, 20))
  }
  async function request(kind: 'create' | 'check' | 'run', tool?: string) {
    if (busy) return
    setBusy(true)
    warn('')
    try {
      if (kind === 'create') {
        const next = await api<Draft>('library/studio', { kind, id, template })
        select(0)
        setDraft(next)
        setReport(undefined)
        setLogs([])
      } else if (kind === 'check') {
        const result = await api<Report>('library/studio', { kind, pkg: draft })
        setReport(result)
        log('格式检查通过 · ' + result.id + ' ' + result.version)
      } else {
        const result = await api('library/studio', {
          kind,
          tool,
          pkg: draft,
          params: JSON.parse(params),
          confirm: true,
        })
        log(tool + ' · ' + JSON.stringify(result))
      }
    } catch (e) {
      const reason = e instanceof SyntaxError ? '参数需要有效的 JSON' : message(e)
      warn(reason)
      log('失败 · ' + reason)
    } finally {
      setBusy(false)
    }
  }
  async function open(file?: File) {
    if (!file || busy) return
    setBusy(true)
    warn('')
    try {
      if (file.size > 1048576) throw new Error('INVALID_PACKAGE')
      const pkg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()))
      const result = await api<Report>('library/studio', { kind: 'check', pkg })
      select(0)
      setDraft(pkg)
      setReport(result)
      setLogs([])
    } catch {
      warn('请选择不超过 1 MiB 的有效插件 JSON 源包。请先在源码目录修正格式错误。')
    } finally {
      setBusy(false)
    }
  }
  function save() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(draft)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = report!.id + '-' + report!.version + '.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <section className="plugin-studio" aria-label="插件开发">
      <details>
        <summary>插件开发 · 创建与调试</summary>
        <p>草稿和最近 20 条调试记录仅在此页保留。离开前请导出。调试只运行当前隔离脚本，不调用外部工具或模型。</p>
        {!draft ? (
          <div>
            <label>
              插件标识
              <input value={id} onChange={(e) => setId(e.target.value)} />
            </label>
            <label>
              起始模板
              <select value={template} onChange={(e) => setTemplate(e.target.value)}>
                <option value="skill">纯文本技能</option>
                <option value="script">隔离脚本</option>
                <option value="consumer">跨包引用</option>
              </select>
            </label>
            <button disabled={busy || !id} onClick={() => void request('create')}>
              创建草稿
            </button>
            <label>
              继续编辑已有插件包
              <input
                type="file"
                accept=".json"
                disabled={busy}
                onChange={(e) => {
                  void open(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
            </label>
          </div>
        ) : (
          <>
            <label>
              编辑文件
              <select disabled={busy} value={selected} onChange={(e) => select(Number(e.target.value))}>
                {draft.files.map((f, i) => (
                  <option key={f.path} value={i}>
                    {f.path}
                  </option>
                ))}
              </select>
            </label>
            <textarea
              aria-label="插件源码"
              rows={11}
              spellCheck={false}
              disabled={busy}
              value={file?.text}
              onChange={(e) => {
                setReport(undefined)
                setDraft({ files: draft.files.map((f, i) => (i === selected ? { ...f, text: e.target.value } : f)) })
              }}
            />
            <button disabled={busy} onClick={() => void request('check')}>
              检查清单与契约
            </button>
            {report && (
              <>
                <button disabled={busy} onClick={save}>
                  导出插件包
                </button>
                <p>{report.permissions.join('、') || '未声明工具'}</p>
                {!!report.scripts.length && (
                  <label>
                    测试参数 JSON
                    <textarea rows={3} disabled={busy} value={params} onChange={(e) => setParams(e.target.value)} />
                  </label>
                )}
                {report.scripts.map((t) => (
                  <button key={t} disabled={busy} onClick={() => void request('run', t)}>
                    隔离运行 {t}
                  </button>
                ))}
              </>
            )}
            <details>
              <summary>放弃草稿</summary>
              <button
                disabled={busy}
                onClick={() => {
                  setDraft(undefined)
                  setLogs([])
                  warn('')
                }}
              >
                确认清空草稿
              </button>
            </details>
          </>
        )}
        {busy && <p role="status">处理中…</p>}
        {error && <p role="alert">{error}</p>}
        {!!logs.length && (
          <>
            <button onClick={() => setLogs([])}>清除日志</button>
            <pre aria-label="调试日志">{logs.join('\n')}</pre>
          </>
        )}
      </details>
    </section>
  )
}
