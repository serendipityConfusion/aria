// Check repository-relative inline links without relying on generated build output.
// Run from the repository root. Keep untracked, non-ignored guides visible before commit.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { posix as path } from 'node:path'

const files = new Set(
  execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter((file) => file && existsSync(file)),
)
const documents = new Map()
for (const file of files) {
  if (!file.endsWith('.md')) continue
  const headings = new Set()
  let fence = ''
  const lines = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => {
      const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1]
      if (fence) {
        if (marker?.startsWith(fence) && line.trim() === marker) fence = ''
        return ''
      }
      if (marker) {
        fence = marker
        return ''
      }
      const title = line.match(/^#{1,6}\s+(.+)$/)?.[1]
      if (title) {
        const base = title
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '')
          .replaceAll(' ', '-')
        let slug = base
        for (let i = 1; headings.has(slug); i++) slug = base + '-' + i
        headings.add(slug)
      }
      return line
    })
  documents.set(file, { headings, lines })
}

let count = 0
for (const [file, { lines }] of documents) {
  for (const [index, line] of lines.entries()) {
    const retired = line.match(/旧版手册索引|旧版升级提示|P1\s*#8(?!\d)|新版\s*M[34]\b/)
    if (retired && (file === 'README.md' || file.startsWith('docs/'))) {
      console.error(`${file}:${index + 1} → 已废弃的文档引用「${retired[0]}」`)
      process.exitCode = 1
    }
    for (const [, href] of line.matchAll(/\]\(([^)]+)\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) continue
      count++
      const [relative, anchor] = href.split('#')
      const target = relative ? path.join(path.dirname(file), decodeURIComponent(relative)) : file
      const prefix = target.replace(/\/$/, '') + '/'
      const found = files.has(target) || [...files].some((name) => name.startsWith(prefix))
      if (
        !found ||
        (anchor && target.endsWith('.md') && !documents.get(target)?.headings.has(decodeURIComponent(anchor)))
      ) {
        console.error(`${file}:${index + 1} → ${href}`)
        process.exitCode = 1
      }
    }
  }
}
console.log(`已检查 ${documents.size} 份 Markdown，${count} 处本地链接`)
