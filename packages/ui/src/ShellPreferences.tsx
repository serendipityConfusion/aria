import { useState } from 'react'
import type { ShellSettings } from '@aria/contracts'
import { api } from './api'
export function ShellPreferences() {
  const [value, set] = useState<ShellSettings>()
  const [variables, edit] = useState('')
  const [busy, lock] = useState(false)
  const [status, note] = useState('')
  async function load(save: boolean) {
    if (busy) return
    lock(true)
    note('')
    try {
      const env: Record<string, string> = {}
      for (const line of variables.split('\n').filter(Boolean)) {
        const [key, value, ...rest] = line.split('=')
        if (!key || !value || rest.length || Object.hasOwn(env, key)) throw Error('INVALID_INPUT')
        env[key] = value
      }
      const next = await api<ShellSettings>('shell/settings', save ? { ...value, env } : undefined)
      edit(
        Object.entries(next.env)
          .map((pair) => pair.join('='))
          .join('\n'),
      )
      set(next)
      note(save ? '已保存。之前的命令申请需重新核对。' : '')
    } catch {
      note('无法读取或保存。请核对变量名、值和超时范围。')
    } finally {
      lock(false)
    }
  }
  return (
    <div className="shell-settings">
      {!value ? (
        <button disabled={busy} onClick={() => void load(false)}>
          配置运行环境
        </button>
      ) : (
        <>
          <label>
            目录命令超时（5–600 秒）
            <input
              type="number"
              min={5}
              max={600}
              value={value.timeout}
              onChange={(e) => set({ ...value, timeout: Number(e.target.value) })}
            />
          </label>
          <label>
            PATH 搜索顺序
            <select
              value={value.path}
              onChange={(e) => set({ ...value, path: e.target.value === 'brew' ? 'brew' : 'system' })}
            >
              <option value="brew">Homebrew 优先</option>
              <option value="system">系统优先</option>
            </select>
          </label>
          <p>
            每行一个变量，例如 CI=true。支持
            CI、NODE_ENV、PYTHONUTF8、NO_COLOR、RUST_BACKTRACE、TZ、LANG。值会出现在审批中，请勿填写密钥。
          </p>
          <textarea aria-label="构建环境变量" value={variables} onChange={(e) => edit(e.target.value)} />
          <button disabled={busy} onClick={() => void load(true)}>
            保存运行环境
          </button>
        </>
      )}
      {(busy || status) && <p role="status">{busy ? '正在处理…' : status}</p>}
    </div>
  )
}
