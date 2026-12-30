import { createPublicKey, verify } from 'node:crypto'
import { parsePlugin, type InstalledPlugin } from '../modules/plugins/internal/manifest.js'
import { fingerprint, stableStringify } from '../platform/hash.js'
import type { ModelTemplate, RegistryRelease, Publisher } from '@aria/contracts'
import { bundledPlugins, systemPlugins } from '@aria/contracts/system-plugins'
import { isIP } from 'node:net'

export type PluginPackage = { files: { path: string; text: string }[] }
export type DesktopBundle = {
  format: 'aria-desktop-v1'
  publisher: Publisher
  package: PluginPackage
  signature: string
}
export type Artifact = PluginPackage | ModelTemplate | DesktopBundle
export type Catalog = { schemaVersion: 1; registry: string; revision: number; releases: RegistryRelease[] }
export type SignedCatalog = { catalog: Catalog; signature: string }
export const maxBytes = 1024 * 1024
const version = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
const identifier = /^[a-z][a-z0-9_-]{0,63}$/
const exact = (obj: object, keys: string[]) =>
  !!obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every((k) => keys.includes(k))
const label = (s: string) =>
  typeof s === 'string' && s.trim() === s && s.length > 0 && s.length <= 160 && !/[\u0000-\u001f]/.test(s)
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('INVALID_PACKAGE')
}
function validateTemplate(t: ModelTemplate) {
  check(
    exact(t, ['schemaVersion', 'id', 'version', 'name', 'format', 'baseUrl', 'candidates']) &&
      t.schemaVersion === 1 &&
      label(t.name) &&
      label(t.id) &&
      identifier.test(t.id) &&
      label(t.version) &&
      version.test(t.version) &&
      ['openai', 'openai-responses', 'anthropic'].includes(t.format),
  )
  if (t.baseUrl !== undefined) {
    const u = typeof t.baseUrl === 'string' && URL.parse(t.baseUrl)
    check(
      u &&
        u.protocol === 'https:' &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        u.hostname.includes('.') &&
        !isIP(u.hostname) &&
        !u.hostname.includes(':') &&
        !/\.(localhost|local|internal|lan|home|corp|test)\.?$/i.test(u.hostname) &&
        /^[a-z0-9._/-]*$/i.test(u.pathname) &&
        t.baseUrl.length <= 512,
    )
  }
  check(Array.isArray(t.candidates) && t.candidates.length > 0 && t.candidates.length <= 100)
  const names = new Set()
  for (const c of t.candidates) {
    check(
      exact(c, ['name', 'contextWindow', 'maxOutputTokens']) &&
        label(c.name) &&
        !names.has(c.name) &&
        Number.isSafeInteger(c.contextWindow) &&
        c.contextWindow >= 1024 &&
        c.contextWindow <= 10000000 &&
        Number.isSafeInteger(c.maxOutputTokens) &&
        c.maxOutputTokens > 0 &&
        c.maxOutputTokens < c.contextWindow,
    )
    names.add(c.name)
  }
}
async function validatePlugin(pkg: PluginPackage, local = false) {
  check(exact(pkg, ['files']) && Array.isArray(pkg.files) && pkg.files.length <= 128)
  const files = new Map<string, string>()
  for (const f of pkg.files) {
    check(
      exact(f, ['path', 'text']) &&
        typeof f.path === 'string' &&
        (/^(manifest\.yaml|skills\/[a-z][a-z0-9_-]*\.md)$/.test(f.path) ||
          (local && /^(tools\/[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.json|scripts\/[a-z][a-z0-9_-]*\.js)$/.test(f.path))) &&
        typeof f.text === 'string' &&
        !f.text.includes('\0') &&
        !files.has(f.path),
    )
    files.set(f.path, f.text)
  }
  const used = new Set<string>()
  const result = await parsePlugin(async (path, max) => {
    const text = files.get(path)
    check(text !== undefined && Buffer.byteLength(text) <= max)
    used.add(path)
    return text
  }, local)
  check(result.ok && used.size === files.size && (local || !result.plugin.tools.length))
  check(!bundledPlugins.includes(result.plugin.id) && result.plugin.id !== 'weather')
  return result.plugin
}

function publisherValid(p: Publisher) {
  return (
    exact(p, ['name', 'key', 'category', 'tags']) &&
    label(p.name) &&
    label(p.category) &&
    label(p.key) &&
    Array.isArray(p.tags) &&
    p.tags.length <= 12 &&
    p.tags.every(label)
  )
}
export function permissions(plugin: InstalledPlugin) {
  return [
    ...new Set([
      ...plugin.tools.map(
        (t) => t.id + ' · ' + (t.implementation?.kind === 'https' ? t.implementation.url : '隔离脚本'),
      ),
      ...plugin.skills.flatMap((s) => [
        ...s.toolIds.filter((id) => !plugin.tools.some((t) => t.id === id)),
        ...(s.dependencies ?? []).map((d) => d.tool + ' ' + d.range + (d.optional ? ' 可选' : '')),
      ]),
      ...(plugin.exports ?? []).map((t) => '导出 ' + t),
    ]),
  ].sort()
}
function verifyBundle(bundle: DesktopBundle) {
  check(
    exact(bundle, ['format', 'publisher', 'package', 'signature']) &&
      bundle.format === 'aria-desktop-v1' &&
      publisherValid(bundle.publisher),
  )
  const { signature, ...body } = bundle
  const key = createPublicKey({ key: Buffer.from(body.publisher.key, 'base64'), type: 'spki', format: 'der' })
  check(
    key.asymmetricKeyType === 'ed25519' &&
      key.export({ type: 'spki', format: 'der' }).toString('base64') === body.publisher.key &&
      typeof signature === 'string' &&
      Buffer.from(signature, 'base64').toString('base64') === signature &&
      verify(null, Buffer.from(stableStringify(body)), key, Buffer.from(signature, 'base64')),
  )
}
export async function validateArtifact(kind: string, payload: Artifact, local = false) {
  const bytes = Buffer.byteLength(stableStringify(payload))
  check(bytes <= maxBytes)
  const digest = fingerprint(payload)
  if (kind === 'plugin' || kind === 'desktop') {
    const bundle = kind === 'desktop' ? (payload as DesktopBundle) : undefined
    if (bundle) verifyBundle(bundle)
    const plugin: InstalledPlugin = await validatePlugin(
      bundle ? bundle.package : (payload as PluginPackage),
      local || !!bundle,
    )
    if (bundle) check(!systemPlugins.some((p) => p.id === plugin.id))
    const first = plugin.skills[0] ?? { name: plugin.id, description: plugin.tools[0]!.description }
    check(version.test(plugin.version) && label(first.name))
    return {
      meta: {
        ...(bundle && { publisher: bundle.publisher, permissions: permissions(plugin) }),
        id: plugin.id,
        version: plugin.version,
        name: first.name,
        description: first.description.slice(0, 320),
        bytes,
        digest,
      },
      plugin,
    }
  }
  check(kind === 'model-template')
  const template = payload as ModelTemplate
  validateTemplate(template)
  return {
    meta: {
      id: template.id,
      version: template.version,
      name: template.name,
      description:
        template.format + ' · ' + (template.baseUrl ?? '需补充地址') + ' · ' + template.candidates.length + ' 个模型',
      bytes,
      digest,
    },
    template,
  }
}

export function verifyCatalog(data: SignedCatalog, key: string) {
  try {
    const pub = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' })
    const { catalog, signature } = data
    check(
      pub.asymmetricKeyType === 'ed25519' &&
        pub.export({ type: 'spki', format: 'der' }).toString('base64') === key &&
        verify(null, Buffer.from(stableStringify(catalog)), pub, Buffer.from(signature, 'base64')),
    )
    check(
      catalog.schemaVersion === 1 &&
        catalog.registry === fingerprint(key) &&
        Number.isSafeInteger(catalog.revision) &&
        catalog.revision >= 0 &&
        Array.isArray(catalog.releases),
    )
    const ids = new Set<string>()
    for (const entry of catalog.releases) {
      const ref = [entry.kind, entry.id, entry.version].join('/')
      check(
        !ids.has(ref) &&
          ['plugin', 'model-template', 'desktop'].includes(entry.kind) &&
          (entry.kind === 'desktop'
            ? !!entry.publisher &&
              publisherValid(entry.publisher) &&
              Array.isArray(entry.permissions) &&
              entry.permissions.every((v) => typeof v === 'string')
            : entry.publisher === undefined && entry.permissions === undefined) &&
          label(entry.id) &&
          identifier.test(entry.id) &&
          label(entry.version) &&
          version.test(entry.version) &&
          label(entry.name) &&
          typeof entry.description === 'string' &&
          /^[a-f0-9]{64}$/.test(entry.digest) &&
          Number.isSafeInteger(entry.bytes) &&
          entry.bytes > 0 &&
          entry.bytes <= maxBytes,
      )
      check(
        entry.withdrawn === undefined ||
          (typeof entry.withdrawn === 'string' && entry.withdrawn.trim() && entry.withdrawn.length <= 240),
      )
      ids.add(ref)
    }
    return catalog
  } catch {
    throw Error('REGISTRY_SIGNATURE')
  }
}
