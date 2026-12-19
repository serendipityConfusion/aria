export const personalKinds = Object.freeze({
  profile: '个人资料',
  preference: '偏好',
  memory: '记忆',
  knowledge: '知识库',
  todo: '待办',
})

export const personalMaxItems = 8
export const personalMaxChars = 6000
export function withinPersonalBudget(items) {
  return items.length <= personalMaxItems && items.reduce((n, item) => n + item.text.length, 0) <= personalMaxChars
}

export const memoryPluginId = 'aria-memory'
