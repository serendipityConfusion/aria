// Prices per million tokens with six decimal places give 10^-12 currency units per token.
export function validUnitPrice(value) {
  return typeof value === 'string' && /^(0|[1-9]\d{0,8})(\.\d{1,6})?$/.test(value)
}
function units(value) {
  const [integer, fraction = ''] = value.split('.')
  return BigInt(integer + fraction.padEnd(6, '0'))
}
function validCount(n) {
  return Number.isInteger(n) && n >= 0 && n <= 2147483647
}
export function amount({ priceSnapshot: p, inputTokens, outputTokens, status, usageState }) {
  if (
    !p ||
    status === 'sent' ||
    (usageState != null && usageState !== 'reported') ||
    !validCount(inputTokens) ||
    !validCount(outputTokens) ||
    !validUnitPrice(p.input) ||
    !validUnitPrice(p.output) ||
    typeof p.currency !== 'string' ||
    !/^[A-Z]{3}$/.test(p.currency)
  )
    return null
  return BigInt(inputTokens) * units(p.input) + BigInt(outputTokens) * units(p.output)
}
export function decimal(n) {
  const digits = n.toString().padStart(13, '0')
  return (digits.slice(0, -12) + '.' + digits.slice(-12)).replace(/\.?0+$/, '')
}
