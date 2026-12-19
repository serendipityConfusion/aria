// If WebKit cannot load the first document, it keeps this local page alive.
const invoke = window.__TAURI__.core.invoke
const retry = document.querySelector('#retry')
const address = document.querySelector('#address')
const message = document.querySelector('#message')
const heading = document.querySelector('#title')
let timeout
function failed() {
  heading.textContent = '暂时无法打开对话'
  message.textContent = '请检查 Aria 服务是否已启动。你也可以在本机管理中查看连接状态。'
  retry.hidden = false
}
async function connect() {
  retry.hidden = true
  heading.textContent = '正在打开对话…'
  message.textContent = ''
  clearTimeout(timeout)
  timeout = setTimeout(failed, 4500)
  try {
    const target = await invoke('chat_target')
    address.textContent = target
    location.replace(target)
  } catch {
    clearTimeout(timeout)
    failed()
  }
}
retry.onclick = connect
document.querySelector('#manage').onclick = () => invoke('show_device')
void connect()
