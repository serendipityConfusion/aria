import { Laptop } from 'lucide-react'

// Only the desktop chat webview intercepts this navigation. It exposes no device commands.
export const desktop = (window as Window & { __ARIA_DESKTOP__?: boolean }).__ARIA_DESKTOP__ === true
export const desktopManagement =
  desktop && (window as Window & { __ARIA_MANAGEMENT__?: boolean }).__ARIA_MANAGEMENT__ === true

export function openDevicePage(tab: 'overview' | 'files' | 'activity' = 'overview') {
  location.assign('/__aria_desktop__/device' + (tab === 'overview' ? '' : '/' + tab))
}

export function DeviceWindow({ compact = false, onModels }: { compact?: boolean; onModels?: () => void }) {
  if (!desktop && !onModels) return null
  return (
    <button
      className={compact ? 'device-shortcut' : 'device-window'}
      type="button"
      onClick={desktop ? () => openDevicePage() : onModels}
      title={desktop ? '管理这台 Mac 的连接、文件目录和模型' : '管理本机模型、服务端模型和默认设置'}
    >
      <Laptop />
      {compact ? '打开本机管理' : '本机管理'}
    </button>
  )
}
