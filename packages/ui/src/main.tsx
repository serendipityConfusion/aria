import { createRoot } from 'react-dom/client'
import { App } from './App'
import './style.css'
import './settings.css'
import './conversation.css'

export function mount() {
  createRoot(document.getElementById('root')!).render(<App />)
}
