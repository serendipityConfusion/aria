import { nativeDirect } from './native-model'
import { installHost, ApiError } from '@aria/ui/host'

const host = window as Window & {
  __TAURI__?: { core: { invoke(name: string, args: unknown): Promise<{ data: unknown; error?: string }> } }
}
installHost({
  kind: 'desktop',
  direct: nativeDirect,
  async request(input, workspaceId) {
    const { url } = input
    const core = host.__TAURI__?.core
    if (!core) throw new ApiError('LOCAL_CORE_UNAVAILABLE')
    const result = await core
      .invoke('assistant_request', {
        payload: { ...input, workspaceId },
      })
      .catch(() => {
        throw new ApiError('LOCAL_CORE_UNAVAILABLE')
      })
    if (result.error === 'WORKSPACE_EXPIRED' && url !== 'workspace')
      window.dispatchEvent(new Event('workspace-expired'))
    if (result.error) throw new ApiError(result.error)
    return result.data === null ? new Response(null, { status: 204 }) : new Response(JSON.stringify(result.data))
  },
})
