// Loaded before first paint by both the chat and the native management window.
;(() => {
  function restore(key = null) {
    try {
      const root = document.documentElement
      if (key === null || key === 'aria.theme') {
        const theme = localStorage.getItem('aria.theme')
        root.dataset.theme = ['teal', 'violet', 'night'].includes(theme) ? theme : 'glacier'
      }
      if (key === null || key === 'aria.simple') {
        root.toggleAttribute('data-simple', localStorage.getItem('aria.simple') === 'true')
      }
      if (key === null || key === 'aria.messageSize') {
        const size = Number(localStorage.getItem('aria.messageSize'))
        root.style.setProperty('--fs-message', Number.isInteger(size) && size >= 13 && size <= 20 ? size + 'px' : '')
      }
      if (key === null || key === 'aria.messageMargin') {
        const margin = localStorage.getItem('aria.messageMargin')
        if (margin && /^[0-4]$/.test(margin)) root.dataset.messageMargin = margin
        else delete root.dataset.messageMargin
      }
    } catch {
      // Storage can be blocked. The defaults are defined in CSS.
    }
  }
  restore()
  window.addEventListener('storage', (event) => restore(event.key))
})()
