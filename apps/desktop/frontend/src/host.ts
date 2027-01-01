import { nativeDirect } from './native-model'
import { installHost, ApiError } from '@aria/ui/host'

const host = window as Window & {
  __TAURI__?: { core: { invoke<T = { data: unknown; error?: string }>(name: string, args: unknown): Promise<T> } }
}
installHost({
  kind: 'desktop',
  direct: nativeDirect,
  async saveDiagram(format, data) {
    const core = host.__TAURI__?.core
    if (!core) throw new ApiError('LOCAL_CORE_UNAVAILABLE')
    return core.invoke<boolean>('save_diagram', { format, data })
  },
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
