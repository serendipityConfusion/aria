Object.defineProperty(window, '__ARIA_LOCAL_CORE__', { value: true })

// Read the bundled stylesheet after appearance.js restores the saved theme.
// Watch the applied theme so temporary selections work even without storage.
window.addEventListener('DOMContentLoaded', () => {
  const root = document.documentElement
  function syncFrame() {
    const style = getComputedStyle(root)
    window.__TAURI__.core
      .invoke('set_window_appearance', {
        canvas: style.getPropertyValue('--canvas').trim(),
        theme: root.dataset.theme ?? 'glacier',
      })
      .catch(() => console.warn('无法同步窗口配色'))
  }
  syncFrame()
  new MutationObserver(syncFrame).observe(root, { attributeFilter: ['data-theme'] })
})
