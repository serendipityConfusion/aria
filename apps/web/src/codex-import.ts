import type { CodexPackage } from '@aria/contracts'
import { ApiError, message } from './api'

const limit = 1024 * 1024
type Entry = { name: string; size: number; read: () => Promise<Uint8Array> }
function check(ok: unknown): asserts ok {
  if (!ok) throw new ApiError('INVALID_CODEX_SKILL')
}
function bounded(bytes: number) {
  if (bytes > limit) throw new ApiError('PLUGIN_TOO_LARGE')
}

// No extraction to disk. Only decompress accepted text entries, with a streaming output bound.
async function archive(file: File, budget: Budget) {
  const { BlobReader, ZipReader } = await import('@zip.js/zip.js/index-native.js')
  const reader = new ZipReader(new BlobReader(file), { useWebWorkers: false, checkSignature: true })
  try {
    const entries: Entry[] = []
    for await (const entry of reader.getEntriesGenerator()) {
      check(!entry.encrypted && !entry.symlink)
      if (entry.directory) continue
      check(entries.length < 16384)
      entries.push({
        name: entry.filename,
        size: entry.uncompressedSize,
        async read() {
          bounded(entry.uncompressedSize)
          const bytes = new Uint8Array(entry.uncompressedSize)
          let offset = 0
          await entry.getData(
            new WritableStream<Uint8Array>({
              write(chunk) {
                check(offset + chunk.length <= bytes.length)
                bytes.set(chunk, offset)
                offset += chunk.length
              },
            }),
          )
          check(offset === bytes.length)
          return bytes
        },
      })
    }
    return await collect(entries, budget, file.name)
  } finally {
    await reader.close()
  }
}

type Budget = { remaining: number; count: number }
type Item = { label: string; pkg: CodexPackage } | { label: string; error: string }
function failed(label: string, e: unknown): Item {
  return { label, error: message(e instanceof ApiError ? e : new ApiError('INVALID_CODEX_SKILL')) }
}
async function collect(entries: Entry[], budget: Budget, archiveName = ''): Promise<Item[]> {
  const groups = new Map<string, Entry[]>()
  const visible = entries.filter((e) => {
    const parts = e.name.split('/')
    check(
      e.name.length <= 1024 && !/[\\:\p{Cc}\p{Cf}]/u.test(e.name) && parts.every((p) => p && p !== '.' && p !== '..'),
    )
    return !parts.some((p) => p.startsWith('.') || p === '__pycache__' || p === '__MACOSX')
  })
  for (const e of visible) if (/(^|\/)SKILL\.md$/.test(e.name)) groups.set(e.name.slice(0, -8), [])
  check(groups.size)
  if (groups.size > budget.count) throw new ApiError('PLUGIN_TOO_LARGE')
  budget.count -= groups.size
  // Assign each file to its closest skill root, including when one skill is nested in another.
  for (const e of visible) {
    let prefix = e.name.slice(0, e.name.lastIndexOf('/') + 1)
    while (prefix && !groups.has(prefix)) prefix = prefix.slice(0, prefix.lastIndexOf('/', prefix.length - 2) + 1)
    groups.get(prefix)?.push({ ...e, name: e.name.slice(prefix.length) })
  }
  const items: Item[] = []
  for (const [prefix, files] of groups) {
    const label = [archiveName, prefix.slice(0, -1)].filter(Boolean).join(' · ') || 'SKILL.md'
    try {
      items.push({ label, pkg: await snapshot(files, budget) })
    } catch (e) {
      items.push(failed(label, e))
    }
  }
  return items
}
async function snapshot(entries: Entry[], budget: Budget) {
  const pkg: CodexPackage = { kind: 'codex-skill', files: [], scripts: [], sources: [] }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const paths = new Set<string>()
  let total = 0
  for (const e of entries) {
    const path = e.name
    check(!paths.has(path))
    paths.add(path)
    const script = path.startsWith('scripts/')
    if (script) pkg.scripts.push(path)
    if (
      script
        ? /\.[cm]?js$/i.test(path) && e.size <= 65536
        : path === 'SKILL.md' ||
          path === 'agents/openai.yaml' ||
          /^references\/.+\.(md|mdx|txt|csv|json|ya?ml|rst)$/i.test(path)
    ) {
      bounded((total += e.size))
      if ((budget.remaining -= e.size) < 0) throw new ApiError('PLUGIN_TOO_LARGE')
      const text = decoder.decode(await e.read())
      if (!script) pkg.files.push({ path, text })
      else if (text.trim() && !text.includes('\0')) pkg.sources!.push({ path, text })
    }
    check(pkg.files.length + pkg.scripts.length <= 128)
  }
  bounded(new TextEncoder().encode(JSON.stringify(pkg)).length)
  return pkg
}
export async function codexPackages(files: File[]): Promise<Item[]> {
  const budget = { remaining: 16 * limit, count: 128 }
  if (files.length > 16384) throw new ApiError('PLUGIN_TOO_LARGE')
  if (files.every((f) => !f.webkitRelativePath)) {
    if (files.length > 128 || files.reduce((sum, f) => sum + f.size, 0) > 16 * limit)
      throw new ApiError('PLUGIN_TOO_LARGE')
    const items: Item[] = []
    for (const file of files) {
      try {
        if (/\.zip$/i.test(file.name)) {
          items.push(...(await archive(file, budget)))
          continue
        }
        check(file.name === 'SKILL.md')
        items.push(...(await collect([entry(file)], budget)))
      } catch (e) {
        items.push(failed(file.name, e))
      }
    }
    return items
  }
  return collect(files.map(entry), budget)
}
function entry(file: File): Entry {
  return {
    name: file.webkitRelativePath || file.name,
    size: file.size,
    read: async () => new Uint8Array(await file.arrayBuffer()),
  }
}
