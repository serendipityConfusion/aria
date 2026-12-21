// Loaded before first paint by both the chat and the native management window.
;(() => {
  function restore() {
    try {
      const theme = localStorage.getItem('aria.theme')
      document.documentElement.dataset.theme = ['teal', 'violet', 'night'].includes(theme) ? theme : 'glacier'
      document.documentElement.toggleAttribute('data-simple', localStorage.getItem('aria.simple') === 'true')
    } catch {
      // Storage can be blocked. The default palette is defined in CSS.
    }
  }
  restore()
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === 'aria.theme' || event.key === 'aria.simple') restore()
  })
})()
