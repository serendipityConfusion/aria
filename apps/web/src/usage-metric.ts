import type { LocalMetric } from '@aria/contracts'
import { api, localCore, remote, damagedWorkspace } from './api'

export function recordUsage(metric: LocalMetric) {
  if (localCore && !remote && !damagedWorkspace) void api('usage', { metric }).catch(() => {})
}
