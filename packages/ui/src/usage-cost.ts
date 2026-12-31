import type { ModelAttempt } from '@aria/contracts'
type Meter = Pick<
  ModelAttempt,
  'inputTokens' | 'outputTokens' | 'priceSnapshot' | 'usageState' | 'usageReason' | 'status'
>
const explanations = {
  no_usage: '服务商未完整回报',
  incomplete: '响应截断',
  cancelled: '已取消',
  timeout: '请求超时',
  invalid_response: '响应无效',
  interrupted: '请求中断',
}
export function missing(r: Meter) {
  if (r.status === 'sent') return '请求进行中'
  if (r.inputTokens != null && r.outputTokens != null) return ''
  const reason = r.usageReason ? explanations[r.usageReason] : '未记录原因'
  return (r.inputTokens != null || r.outputTokens != null ? '部分回报' : '用量未知') + ' · ' + reason
}
// Prices are decimal strings per million tokens, with at most six fractional digits.
function units(value: string) {
  const [integer, fraction = ''] = value.split('.')
  return BigInt(integer! + fraction.padEnd(6, '0'))
}
export function amount(r: Meter) {
  const p = r.priceSnapshot
  if (!p || missing(r)) return null
  return BigInt(r.inputTokens!) * units(p.input) + BigInt(r.outputTokens!) * units(p.output)
}
export function decimal(n: bigint) {
  const digits = n.toString().padStart(13, '0')
  return (digits.slice(0, -12) + '.' + digits.slice(-12)).replace(/\.?0+$/, '')
}
export function costLabel(r: Meter) {
  const value = amount(r)
  return value === null
    ? '费用未知 · ' + (missing(r) || '未设置单价')
    : '估算 ' + decimal(value) + ' ' + r.priceSnapshot!.currency
}
