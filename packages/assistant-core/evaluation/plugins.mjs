// Inspect explicit offline JSON packages only. Never open the user's Library.
import { lstat, readFile } from 'node:fs/promises'
import { validateArtifact, maxBytes } from '../dist/distribution/format.js'
import { DependencyResolver } from '../dist/modules/plugins/internal/dependencies.js'

const packages = []
const ids = new Set()
let active = true
for (const arg of process.argv.slice(2)) {
  if (arg === '--disabled') {
    active = false
    continue
  }
  const info = await lstat(arg)
  if (!info.isFile()) throw Error('请选择普通 JSON 文件')
  if (info.size > maxBytes) throw Error('PLUGIN_TOO_LARGE')
  const raw = await readFile(arg)
  if (raw.length > maxBytes) throw Error('PLUGIN_TOO_LARGE')
  const { plugin } = await validateArtifact(
    'plugin',
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)),
    true,
  )
  if (ids.has(plugin.id)) throw Error('只允许每个插件提供一个版本：' + plugin.id)
  ids.add(plugin.id)
  packages.push({ plugin, active })
}
if (!packages.length) throw Error('请指定本机插件 JSON 文件，可在未启用的文件前添加 --disabled')
const resolver = new DependencyResolver(packages)
console.log(
  JSON.stringify(
    packages.map(({ plugin, active }) => ({
      id: plugin.id,
      version: plugin.version,
      active,
      ...resolver.inspect(plugin),
    })),
    null,
    2,
  ),
)
