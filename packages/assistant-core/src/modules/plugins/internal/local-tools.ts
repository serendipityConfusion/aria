import { endpoint } from '../../../platform/outbound.js'
import type { Egress, LocalImplementation } from '../contract/index.js'

export const reusable = new Set([
  'clock.now',
  'files.search',
  'files.read',
  'reports.read',
  'reports.search',
  'calendar.free_busy',
  'calendar.create',
])

// Local contracts accept bounded, flat JSON records. Never compile arbitrary schemas from a package.
function record(value: unknown, keys?: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (!keys || Object.keys(value).every((k) => keys.includes(k)))
  )
}
export function localSchema(value: unknown) {
  if (
    !record(value, ['type', 'properties', 'additionalProperties', 'required']) ||
    value.type !== 'object' ||
    value.additionalProperties !== false ||
    !record(value.properties) ||
    Object.keys(value.properties).length > 24 ||
    !Array.isArray(value.required)
  )
    return false
  const props = value.properties
  if (!value.required.every((k) => typeof k === 'string' && Object.hasOwn(props, k))) return false
  return Object.entries(props).every(
    ([k, v]) =>
      /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(k) &&
      !['constructor', 'prototype', 'toString'].includes(k) &&
      record(v, ['type', 'description', 'minimum', 'maximum', 'maxLength', 'minLength', 'enum']) &&
      ['string', 'number', 'integer', 'boolean'].includes(String(v.type)) &&
      typeof v.type === 'string' &&
      (v.description === undefined || (typeof v.description === 'string' && v.description.length <= 512)) &&
      (v.enum === undefined ||
        (Array.isArray(v.enum) &&
          v.enum.length <= 64 &&
          v.enum.every((x) => ['string', 'number', 'boolean'].includes(typeof x)))) &&
      ['minimum', 'maximum', 'maxLength', 'minLength'].every((key) => v[key] === undefined || Number.isFinite(v[key])),
  )
}

export async function implementation(
  raw: unknown,
  t: { id: string; target: string; effect: string; permission: string; egress?: Egress; longRunning?: boolean },
  read: (file: string, max: number) => Promise<string | null>,
): Promise<LocalImplementation> {
  if (t.target !== 'server' || t.effect !== 'read' || t.permission !== t.id || t.longRunning)
    throw Error('INVALID_LOCAL_PLUGIN')
  if (
    record(raw, ['kind', 'program']) &&
    raw.kind === 'cli' &&
    (raw.program === 'git' || raw.program === 'jq') &&
    t.egress?.kind === 'none'
  ) {
    return { kind: 'cli', program: raw.program }
  }
  if (
    record(raw, ['kind', 'path']) &&
    raw.kind === 'script' &&
    typeof raw.path === 'string' &&
    /^scripts\/[a-z][a-z0-9_-]*\.js$/.test(raw.path) &&
    t.egress?.kind === 'none'
  ) {
    const source = await read(raw.path, 65536)
    if (source?.trim()) return { kind: 'script', path: raw.path, source }
  }
  if (
    record(raw, ['kind', 'url']) &&
    raw.kind === 'https' &&
    typeof raw.url === 'string' &&
    raw.url.length <= 512 &&
    t.egress?.kind === 'third_party' &&
    t.egress.hosts.length === 1
  ) {
    const { url } = endpoint(raw.url, [])
    if (
      url.protocol === 'https:' &&
      url.href === raw.url &&
      !url.port &&
      url.hostname.includes('.') &&
      url.hostname === t.egress.hosts[0] &&
      !url.hostname.endsWith('.local') &&
      !url.hostname.endsWith('.internal')
    )
      return { kind: 'https', url: url.href }
  }
  throw Error('INVALID_LOCAL_PLUGIN')
}
