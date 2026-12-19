/** 所有业务操作的作用域。服务端从已认证身份取得，不接受模型或客户端自报。 */
export type Scope = Readonly<{ userId: string; assistantId: string; conversationId: string }>

const ID = /^[A-Za-z0-9._:-]{1,128}$/

export function isId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value)
}

export function isScope(value: unknown): value is Scope {
  if (!value || typeof value !== 'object') return false
  const s = value as Record<string, unknown>
  return isId(s.userId) && isId(s.assistantId) && isId(s.conversationId)
}

export function sameScope(a: Scope, b: Scope): boolean {
  return a.userId === b.userId && a.assistantId === b.assistantId && a.conversationId === b.conversationId
}
