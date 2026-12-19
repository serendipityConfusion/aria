import { useState } from 'react'
import { KeyRound, LoaderCircle } from 'lucide-react'
import type { SessionInfo } from '@aria/contracts'
import { login, message } from './api'
import { Brand } from './Brand'

export function SignIn({ info, enter }: { info: SessionInfo; enter: (value: SessionInfo) => void }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <main className="signin">
      <section className="landscape" aria-hidden="true">
        <Brand />
        <div className="sun" />
        <div className="mountains" />
      </section>
      <section className="login">
        <form
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError('')
            try {
              enter(await login(info.registered, code.trim()))
            } catch (err) {
              setError(message(err))
            } finally {
              setBusy(false)
            }
          }}
        >
          <Brand />
          <h1>{info.registered ? '欢迎回来' : '你好，我是 Aria'}</h1>
          <p>
            {info.registered
              ? '使用通行密钥，继续上次的对话。'
              : '首次使用，请输入启动终端中 ARIA_SETUP 后的绑定码，再用本机指纹、面容或 PIN 创建通行密钥。'}
          </p>
          {!info.registered && (
            <label>
              初始绑定码
              <input
                autoFocus
                required
                autoComplete="off"
                type="password"
                placeholder="输入一次性绑定码"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </label>
          )}
          <button className="primary" disabled={busy}>
            {busy ? <LoaderCircle className="spin" /> : <KeyRound />}
            {info.registered ? '使用通行密钥登录' : '创建通行密钥'}
          </button>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="footnote">
            {info.profile === 'demo' ? '本地演示' : info.model ? '对话模型 · ' + info.model : '未配置模型'}
            ，登录后可查看模型入口和工具设置。
          </div>
        </form>
      </section>
    </main>
  )
}
