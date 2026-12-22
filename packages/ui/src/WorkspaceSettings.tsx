import { useEffect, useState } from 'react'
import { Laptop, Server, LogOut } from 'lucide-react'
import { api, damagedWorkspace, remote, message } from './api'

export function WorkspaceSettings({ failure, active = true }: { failure?: string; active?: boolean }) {
  const [origin, setOrigin] = useState(remote?.origin ?? '')
  const [username, setUsername] = useState(remote?.username ?? '')
  const [password, setPassword] = useState('')
  const [showLogin, setShowLogin] = useState(!remote && !failure)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Keep non-sensitive fields while the user checks a model in the adjacent tab.
  useEffect(() => {
    if (!active) setPassword('')
  }, [active])
  if (!active) return null
  async function change(logout: boolean) {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      await api('workspace', logout ? { logout: true } : { origin: origin.trim(), username: username.trim(), password })
      location.replace(location.pathname)
    } catch (e) {
      setError(message(e))
      setBusy(false)
    } finally {
      setPassword('')
    }
  }
  return (
    <section className="account-settings" aria-label="工作区">
      <div className="workspace-status">
        {remote ? <Server /> : <Laptop />}
        <div>
          <strong>{remote ? '远端工作区 · ' + remote.username : '本机工作区'}</strong>
          <p>{remote ? remote.origin : '无需登录。会话和模型保存在这台 Mac。'}</p>
        </div>
      </div>
      {failure && <p role="alert">{failure}</p>}
      {(remote || damagedWorkspace) && (
        <>
          {remote && <p>远端会话、插件和模型由服务器管理。退出后可继续使用本机会话。</p>}
          <button type="button" className="workspace-logout" disabled={busy} onClick={() => void change(true)}>
            <LogOut />
            {damagedWorkspace ? '清除失效登录并使用本机' : '退出登录并返回本机'}
          </button>
        </>
      )}
      {failure && !showLogin && (
        <button type="button" disabled={busy} onClick={() => setShowLogin(true)}>
          <Server />
          重新登录服务器
        </button>
      )}
      {showLogin && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void change(false)
          }}
        >
          <h2>{remote ? '重新登录' : '登录服务器'}</h2>
          <p>仅使用远端工作区时需要填写。请使用管理员创建的账号，本机历史、目录和密钥不会上传。</p>
          <label>
            服务器网址
            <input
              name="origin"
              type="url"
              required
              placeholder="https://aria.example.com"
              autoCapitalize="none"
              spellCheck={false}
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
            />
          </label>
          <label>
            用户名
            <input
              name="username"
              autoComplete="username"
              required
              maxLength={64}
              autoCapitalize="none"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </label>
          <label>
            密码
            <input
              name="password"
              type="password"
              required
              autoComplete="current-password"
              maxLength={1024}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <p>登录状态在本机加密保存，最长 7 天。Aria 不保存密码。</p>
          <button className="primary" disabled={busy || !origin.trim() || !username.trim() || !password}>
            {busy ? '正在登录…' : '登录并切换工作区'}
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {!failure && <p>切换工作区会清空未发送的草稿。</p>}
    </section>
  )
}
