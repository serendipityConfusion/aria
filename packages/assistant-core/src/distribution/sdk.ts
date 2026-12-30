import { shellPlugin } from './shell.js'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { stringify } from 'yaml'
import { DependencyResolver } from '../modules/plugins/internal/dependencies.js'
import { parsePlugin, type InstalledPlugin } from '../modules/plugins/internal/manifest.js'
import { stableStringify } from '../platform/hash.js'
import { validateArtifact, maxBytes, type PluginPackage } from './format.js'

export type { PluginPackage }
export type PluginTarget = 'desktop' | 'registry'
export type Starter = 'skill' | 'script' | 'consumer'
export function starter(id: string, kind: Starter = 'skill'): PluginPackage {
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(id) || !['skill', 'script', 'consumer'].includes(kind))
    throw Error('INVALID_PLUGIN_ID')
  const script = kind === 'script'
  const tool = id + '.count'
  const manifest = {
    schemaVersion: kind === 'skill' ? 1 : 2,
    id,
    version: '1.0.0',
    skills: [
      {
        id: id + '.run',
        name: id,
        description: '整理输入内容',
        instructions: 'skills/run.md',
        keywords: [id],
        ...(script && { tools: [tool] }),
        ...(kind === 'consumer' && { dependencies: [{ tool: 'counter.count', range: '^1.0.0' }] }),
      },
    ],
    ...(script && {
      exports: [tool],
      tools: [{ id: tool, target: 'server', effect: 'read', permission: tool, egress: { kind: 'none' } }],
    }),
  }
  const files = [
    { path: 'manifest.yaml', text: stringify(manifest) },
    {
      path: 'skills/run.md',
      text: kind === 'skill' ? '将输入整理成简短清单，保留待确认事项。\n' : '调用计数工具统计用户提供的文本长度。\n',
    },
  ]
  if (script) {
    const schema = (key: string, type: string) => ({
      type: 'object',
      properties: { [key]: { type } },
      required: [key],
      additionalProperties: false,
    })
    files.push(
      {
        path: 'tools/' + tool + '.json',
        text:
          JSON.stringify(
            {
              description: '统计文本长度',
              permissionReason: '在隔离脚本中统计用户提供的文本',
              implementation: { kind: 'script', path: 'scripts/count.js' },
              inputSchema: schema('text', 'string'),
              outputSchema: schema('count', 'integer'),
            },
            null,
            2,
          ) + '\n',
      },
      { path: 'scripts/count.js', text: 'function run({text}) { return {count: [...text].length} }\n' },
    )
  }
  return { files }
}
export async function scaffold(directory: string, id: string, kind: Starter) {
  const pkg = starter(id, kind)
  await validateArtifact('plugin', pkg, kind !== 'skill')
  await mkdir(directory)
  for (const file of pkg.files) {
    const path = join(directory, file.path)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, file.text, { flag: 'wx' })
  }
}

async function text(file: string, limit: number) {
  const info = await lstat(file)
  if (!info.isFile() || info.size > limit) throw Error('INVALID_PACKAGE_FILE')
  return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file))
}
// Only follow references accepted by the runtime manifest parser. Ignore unrelated files.
export async function readPackage(path: string): Promise<PluginPackage> {
  const root = resolve(path)
  const info = await lstat(root)
  if (info.isFile()) return JSON.parse(await text(root, maxBytes))
  if (!info.isDirectory()) throw Error('INVALID_PACKAGE_FILE')
  const files = new Map<string, string>()
  let bytes = 0
  const parsed = await parsePlugin(async (file, limit) => {
    if (files.has(file)) return files.get(file)!
    if (!/^(manifest\.yaml|(?:skills|scripts|tools)\/[a-z0-9_.-]+)$/.test(file)) throw Error('INVALID_PACKAGE_FILE')
    const full = join(root, file)
    if (!(await lstat(dirname(full))).isDirectory()) throw Error('INVALID_PACKAGE_FILE')
    const value = await text(full, limit)
    bytes += Buffer.byteLength(value)
    if (bytes > maxBytes || files.size >= 128) throw Error('PACKAGE_TOO_LARGE')
    files.set(file, value)
    return value
  }, true)
  if (!parsed.ok) throw Error(parsed.errors.map((e) => e.file + ' ' + (e.field ?? '') + ' ' + e.message).join('\n'))
  return { files: [...files].map(([path, text]) => ({ path, text })) }
}
export async function checkPackage(pkg: PluginPackage, target: PluginTarget, dependencies: PluginPackage[] = []) {
  if (target !== 'registry' && target !== 'desktop') throw Error('INVALID_TARGET')
  const { meta, plugin } = await validateArtifact('plugin', pkg, target === 'desktop')
  if (!plugin) throw Error('INVALID_PACKAGE')
  const selected = new Map<string, InstalledPlugin>([[plugin.id, plugin]])
  const resolved: { id: string; version: string; digest: string }[] = []
  for (const item of dependencies) {
    const result = await validateArtifact('plugin', item, true)
    const dep = result.plugin!
    resolved.push({ id: dep.id, version: dep.version, digest: result.meta.digest })
    if (selected.has(dep.id)) throw Error('DUPLICATE_PLUGIN: ' + dep.id)
    selected.set(dep.id, dep)
  }
  const packages = [...selected.values()]
  if (target === 'desktop' && !selected.has('shell')) packages.push(shellPlugin('main'))
  const resolver = new DependencyResolver(packages.map((plugin) => ({ plugin, active: true })))
  const references = [...selected.values()].flatMap((p) => resolver.inspect(p).references)
  const compatible = references.every((r) => r.optional || r.status === 'restricted')
  return {
    target,
    ...meta,
    compatible,
    exports: plugin.exports ?? [],
    references,
    dependencies: resolved.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  }
}

type Report = Awaited<ReturnType<typeof checkPackage>>
function lockData(report: Report) {
  if (!report.compatible) throw Error('INCOMPATIBLE_DEPENDENCIES ' + JSON.stringify(report.references))
  return { schemaVersion: 1, plugin: report.id, target: report.target, dependencies: report.dependencies }
}
export async function writeLock(path: string, report: Report) {
  await writeFile(path, stableStringify(lockData(report)) + '\n', { flag: 'wx', mode: 0o600 })
}
export async function verifyLock(path: string, report: Report) {
  if (stableStringify(JSON.parse(await text(path, maxBytes))) !== stableStringify(lockData(report)))
    throw Error('DEPENDENCY_LOCK_MISMATCH')
}
export async function packPlugin(
  input: string,
  output: string,
  target: PluginTarget,
  dependencies: string[] = [],
  lock?: string,
) {
  const pkg = await readPackage(input)
  const report = await checkPackage(pkg, target, await Promise.all(dependencies.map(readPackage)))
  if (!report.compatible) throw Error('INCOMPATIBLE_DEPENDENCIES ' + JSON.stringify(report.references))
  if (lock) await verifyLock(lock, report)
  await writeFile(output, stableStringify(pkg), { flag: 'wx', mode: 0o600 })
  return report
}
