import { createRoot } from 'react-dom/client'
import { App } from './App'
import { Migration } from './Migration'
import './style.css'
import './settings.css'
import './conversation.css'

createRoot(document.getElementById('root')!).render(
  (window as Window & { __ARIA_MIGRATION__?: boolean }).__ARIA_MIGRATION__ === true ? <Migration /> : <App />,
)
