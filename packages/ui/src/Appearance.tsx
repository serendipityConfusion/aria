import { useEffect, useState } from 'react'
import { Check, Palette } from 'lucide-react'
import { QuickMenu } from './QuickMenu'
import './appearance.css'

const themes = [
  ['glacier', '暖纸墨蓝'],
  ['teal', '松石青'],
  ['violet', '雾光紫'],
  ['night', '深海夜色'],
] as const

const margins = ['最窄', '较窄', '标准', '较宽', '最宽']
const defaults = { messageSize: 14, messageMargin: 1 }
const readingOptions = [
  { key: 'messageSize', label: '对话字号', reset: '恢复默认字号', min: 13, max: 20 },
  { key: 'messageMargin', label: '左右留白', reset: '恢复默认留白', min: 0, max: margins.length - 1 },
] as const

function current() {
  const root = document.documentElement
  return {
    theme: root.dataset.theme ?? 'glacier',
    simple: root.hasAttribute('data-simple'),
    messageSize: Number.parseInt(root.style.getPropertyValue('--fs-message'), 10) || defaults.messageSize,
    messageMargin: Number(root.dataset.messageMargin ?? defaults.messageMargin),
  }
}

function AppearanceOptions() {
  const [options, setOptions] = useState(current)
  const { theme, simple } = options
  const [temporary, setTemporary] = useState(false)
  useEffect(() => {
    const sync = () => setOptions(current())
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  function save(key: keyof typeof options, value: string) {
    const root = document.documentElement
    if (key === 'theme') root.dataset.theme = value
    else if (key === 'messageSize') root.style.setProperty('--fs-message', value ? value + 'px' : '')
    else if (key === 'messageMargin') {
      if (value) root.dataset.messageMargin = value
      else delete root.dataset.messageMargin
    } else root.toggleAttribute('data-simple', value === 'true')
    setOptions(current())
    try {
      if (value) localStorage.setItem('aria.' + key, value)
      else localStorage.removeItem('aria.' + key)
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
      {readingOptions.map(({ key, label, reset, min, max }) => {
        const value = options[key]
        const text = key === 'messageSize' ? value + ' px' : margins[value]
        return (
          <div className="reading-option" key={key}>
            <label htmlFor={key}>{label}</label>
            <span>{text}</span>
            <button
              type="button"
              aria-label={reset}
              disabled={value === defaults[key]}
              onClick={(event) => {
                event.stopPropagation()
                save(key, '')
              }}
            >
              恢复默认
            </button>
            <input
              id={key}
              type="range"
              min={min}
              max={max}
              value={value}
              aria-valuetext={key === 'messageSize' ? value + ' 像素' : text}
              onChange={(event) => save(key, event.target.value)}
            />
          </div>
        )
      })}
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
