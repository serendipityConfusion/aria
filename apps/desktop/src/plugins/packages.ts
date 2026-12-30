import { ImportPreviews, type Library } from '@aria/assistant-core/distribution/client'
import { studio } from '@aria/assistant-core/distribution/studio'
import type { WorkspaceRequest } from '@aria/contracts'
export function packageProvider(
  library: Library,
  settings: (id: string) => Record<string, 'ready' | 'conflict'>,
  assertWorkspace: () => void,
) {
  const pending = new ImportPreviews()
  async function request({ assistant: assistantId, url, method, body: raw }: WorkspaceRequest) {
    const body = raw as Record<string, unknown>
    assertWorkspace()
    if (url === 'library/studio' && method === 'POST') {
      const result = await studio(body)
      assertWorkspace()
      return result
    }
    const withSystem = (panel: import('@aria/contracts').RegistryPanel) => {
      const available = settings(assistantId)
      if (Object.keys(available).length) panel.system = available
      if (available.shell) panel.shell = available.shell
      return panel
    }
    switch (method + ' ' + url) {
      case 'POST library/preview': {
        if (typeof body?.raw !== 'string') throw Error('INVALID_MESSAGE')
        const preview = await library.previewLocal(body.raw, assistantId)
        assertWorkspace()
        pending.add(assistantId, 'local', preview, body.raw, body.batch ?? undefined)
        return preview
      }
      case 'POST library/confirm': {
        const selected = pending.take(assistantId, 'local', body)
        if (selected) return withSystem(await library.installBatch(assistantId, selected.items, selected.enable))
        return
      }
      case 'GET library':
        return withSystem(library.panel(assistantId))
      case 'POST library':
        return library
          .change(assistantId, body as import('@aria/contracts').RegistryAction)
          .then((result) => ({ ...result, panel: withSystem(result.panel) }))
    }
    throw Error('INVALID_MESSAGE')
  }
  return {
    request,
    matches: (url: string) => ['library', 'library/confirm', 'library/preview', 'library/studio'].includes(url),
    clear: () => {
      pending.clear()
      library.clearReview()
    },
  }
}
