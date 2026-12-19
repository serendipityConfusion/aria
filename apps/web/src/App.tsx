import { useEffect, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { SessionInfo } from '@aria/contracts'
import { ApiError, initializeWorkspace, message, remote, session } from './api'
import { WorkspaceSettings } from './WorkspaceSettings'
import { SignIn } from './SignIn'
import { Chat } from './chat'

export function App() {
  const [info, setInfo] = useState<SessionInfo>()
  const [failure, setFailure] = useState('')
  useEffect(() => {
    const refresh = () => {
      initializeWorkspace()
        .then(() => session())
        .then(setInfo)
        .catch((e) => setFailure(message(e)))
    }
    refresh()
    window.addEventListener('signed-out', refresh)
    const expired = () => setFailure(message(new ApiError('WORKSPACE_EXPIRED')))
    window.addEventListener('workspace-expired', expired)
    return () => {
      window.removeEventListener('signed-out', refresh)
      window.removeEventListener('workspace-expired', expired)
    }
  }, [])
  if (failure && remote)
    return (
      <main className="workspace-failure">
        <button onClick={() => location.reload()}>重新连接</button>
        <WorkspaceSettings failure={failure} />
      </main>
    )
  if (failure)
    return (
      <div className="loading">
        {failure}
        <button onClick={() => location.reload()}>重新连接</button>
      </div>
    )
  if (!info) return <LoaderCircle className="spin loading" />
  return info.authenticated ? (
    <Chat
      info={info}
      onSession={setInfo}
      leave={() => {
        session('logout', {})
          .then(setInfo)
          .catch((e) => setFailure(message(e)))
      }}
    />
  ) : (
    <SignIn info={info} enter={setInfo} />
  )
}
