import { useEffect, useState } from 'react'
import { Check, Palette } from 'lucide-react'
import { QuickMenu } from './QuickMenu'
import './appearance.css'

const themes = [
  ['glacier', '冰川蓝'],
  ['teal', '松石青'],
  ['violet', '雾光紫'],
  ['night', '深海夜色'],
] as const

function current() {
  const root = document.documentElement
  return { theme: root.dataset.theme ?? 'glacier', simple: root.hasAttribute('data-simple') }
}

function AppearanceOptions() {
  const [{ theme, simple }, setOptions] = useState(current)
  const [temporary, setTemporary] = useState(false)
  useEffect(() => {
    const sync = () => setOptions(current())
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  function save(key: 'theme' | 'simple', value: string) {
    const root = document.documentElement
    if (key === 'theme') root.dataset.theme = value
    else root.toggleAttribute('data-simple', value === 'true')
    setOptions(current())
    try {
      localStorage.setItem('aria.' + key, value)
    } catch {
      setTemporary(true)
    }
  }
  return (
    <div className="appearance-options">
      <div className="appearance-heading">
        外观
        <button>完成</button>
      </div>
      <div className="theme-grid" role="radiogroup" aria-label="配色风格">
        {themes.map(([id, name]) => (
          <label key={id}>
            <input type="radio" name="theme" checked={theme === id} onChange={() => save('theme', id)} />
            <span className="theme-sample" data-theme={id} aria-hidden="true" />
            {name}
            {theme === id && <Check aria-hidden="true" />}
          </label>
        ))}
      </div>
      <label className="simple-option">
        精简首页
        <input type="checkbox" role="switch" checked={simple} onChange={() => save('simple', String(!simple))} />
      </label>
      <small>{temporary ? '无法保存到本机，刷新后将恢复原设置。' : '精简后隐藏插画、示例和工作流模板。'}</small>
    </div>
  )
}

export function Appearance() {
  return (
    <QuickMenu className="appearance-trigger" label="外观" alignEnd trigger={<Palette />}>
      <AppearanceOptions />
    </QuickMenu>
  )
}
