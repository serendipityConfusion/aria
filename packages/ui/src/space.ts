// The Mac webview permits same-origin navigation at / only. Keep the current
// chat and assistant in the URL, and keep draft text out of history entirely.
import { localCore, remote } from './api'
import { desktopManagement } from './Desktop'
export type SpacePage =
  | 'settings'
  | 'usage'
  | 'personal'
  | 'workspace'
  | 'models'
  | 'devices'
  | 'plugins'
  | 'resources'
  | 'mcp'
  | 'extensions'
export function currentPage(): SpacePage | null {
  const params = new URLSearchParams(location.search)
  const page = params.get('page')
  const tab = params.get('tab')
  if (localCore && !remote && page === 'plugins' && (tab === 'mcp' || tab === 'extensions')) return tab
  // Old bookmarks open the nested catalog. Account workspaces cannot access local resources.
  if (page === 'library' || (page === 'plugins' && params.get('tab') === 'resources'))
    return remote ? 'plugins' : 'resources'
  if (localCore && page === 'workspace') return 'workspace'
  if (remote && page && page !== 'plugins') return 'workspace'
  if (localCore && page === 'models' && tab === 'workspace') return 'workspace'
  if (localCore && page === 'usage') return 'usage'
  if (localCore && page === 'personal') return 'personal'
  if (page === 'settings') return 'settings'
  return page === 'models' || page === 'devices' || page === 'plugins' ? page : null
}

// Only a handoff from the native device view uses its management tabs.
// A shared URL or bookmark always opens in regular settings.
export function currentSpace() {
  const page = currentPage()
  const management =
    desktopManagement && !remote && (page === 'models' || page === 'workspace') && history.state?.management === true
  return { page, management }
}

export function spaceUrl(page: SpacePage | null, management = false) {
  const url = new URL(location.href)
  if (page === 'workspace' && management) {
    url.searchParams.set('page', 'models')
    url.searchParams.set('tab', 'workspace')
  } else if (page === 'resources' || page === 'mcp' || page === 'extensions') {
    url.searchParams.set('page', 'plugins')
    url.searchParams.set('tab', page)
  } else {
    url.searchParams.delete('tab')
    if (page) url.searchParams.set('page', page)
    else url.searchParams.delete('page')
  }
  return url.pathname + url.search
}

export function pushPage(page: SpacePage, management = false) {
  const current = currentSpace()
  if (current.page === page && current.management === management) return
  // Only rewind entries created from a chat in this tab. A direct link has no
  // originating chat entry, even when the browser has an earlier site in history.
  const depth = current.page ? history.state?.spaceDepth : 0
  history.pushState(
    { spaceDepth: typeof depth === 'number' ? depth + 1 : null, management },
    '',
    spaceUrl(page, management),
  )
}

export function returnToChat() {
  const depth = history.state?.spaceDepth
  if (Number.isSafeInteger(depth) && depth > 0 && depth < history.length) {
    history.go(-depth)
    return
  }
  history.replaceState(null, '', spaceUrl(null))
}
