// Check shared commit baseline and desktop versions across documentation.
// Resolve the repository root from this file so the script works from any cwd.
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const BASELINE_DOCUMENTS = [
  'docs/roadmap.md',
  'docs/capabilities.md',
  'docs/architecture/overview.md',
  'docs/delivery.md',
]
export const DESKTOP_FILES = [
  'apps/desktop/package.json',
  'apps/desktop/src-tauri/Cargo.toml',
  'apps/desktop/src-tauri/tauri.conf.json',
  'docs/development/release.md',
]

const COMMIT_HASH = /^[0-9a-f]{7}$/
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/

export function parseBaseline(text) {
  return text.match(/(?:实现基线|代码基线)\s*`([^`\s]+)`/)?.[1] ?? null
}

export function parseDependencyUpdate(text) {
  return text.match(/含依赖更新\s*`([^`\s]+)`/)?.[1] ?? null
}

export function parseReleaseVersion(text) {
  return text.match(/当前桌面代码基线为\s*`?([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)`?/)?.[1] ?? null
}

export function parseJsonVersion(text) {
  try {
    const version = JSON.parse(text).version
    return typeof version === 'string' ? version : null
  } catch {
    return null
  }
}

export function parseCargoPackageVersion(text) {
  let packageSection = false
  for (const line of text.split(/\r?\n/)) {
    const section = line.match(/^\s*\[([^\]]+)\]\s*$/)
    if (section) {
      packageSection = section[1] === 'package'
      continue
    }
    if (!packageSection) continue
    const version = line.match(/^\s*version\s*=\s*"([^"]+)"/)
    if (version) return version[1]
  }
  return null
}

export function commitExists(root, hash) {
  try {
    execFileSync('git', ['-C', root, 'cat-file', '-e', `${hash}^{commit}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function chooseReference(values) {
  const counts = new Map()
  for (const value of values.values()) counts.set(value, (counts.get(value) ?? 0) + 1)
  let reference = ''
  let best = 0
  for (const [value, count] of counts) {
    if (count > best) {
      reference = value
      best = count
    }
  }
  return reference
}

function recordMismatches(values, label, errors) {
  if (values.size === 0) return null
  const reference = chooseReference(values)
  const referenceFile = [...values].find(([, value]) => value === reference)[0]
  for (const [file, value] of values) {
    if (value !== reference) errors.push(`${file}：${label}「${value}」与 ${referenceFile} 的「${reference}」不一致`)
  }
  return reference
}

export function checkConsistency({
  root = ROOT,
  read = (file) => readFileSync(resolve(root, file), 'utf8'),
  hasCommit = (hash) => commitExists(root, hash),
} = {}) {
  const errors = []
  const baselines = new Map()
  const updates = new Map()
  for (const file of BASELINE_DOCUMENTS) {
    const text = read(file)
    const baseline = parseBaseline(text)
    if (baseline === null) errors.push(`${file}：未找到「实现基线」或「代码基线」后的反引号提交哈希`)
    else if (!COMMIT_HASH.test(baseline)) errors.push(`${file}：实现基线「${baseline}」不是 7 位提交哈希`)
    else baselines.set(file, baseline)

    const update = parseDependencyUpdate(text)
    if (update === null) errors.push(`${file}：未找到「含依赖更新」后的反引号提交哈希`)
    else if (!COMMIT_HASH.test(update)) errors.push(`${file}：依赖更新「${update}」不是 7 位提交哈希`)
    else updates.set(file, update)
  }

  const baseline = recordMismatches(baselines, '实现基线', errors)
  const dependencyUpdate = recordMismatches(updates, '依赖更新', errors)
  for (const [label, hash] of [['实现基线', baseline], ['依赖更新', dependencyUpdate]]) {
    if (hash !== null && !hasCommit(hash)) errors.push(`${label} ${hash} 在仓库中不存在（浅克隆需拉取完整历史）`)
  }

  const versions = new Map()
  for (const file of DESKTOP_FILES) {
    const text = read(file)
    let version
    if (file.endsWith('.json')) version = parseJsonVersion(text)
    else if (file.endsWith('.toml')) version = parseCargoPackageVersion(text)
    else version = parseReleaseVersion(text)
    if (version === null) {
      const label = file.endsWith('.json')
        ? '无法从 JSON 读取 version'
        : file.endsWith('.toml')
          ? '未找到 [package] 的 version'
          : '未找到「当前桌面代码基线为 X」'
      errors.push(`${file}：${label}`)
    } else if (!SEMVER.test(version)) errors.push(`${file}：桌面版本「${version}」格式无效`)
    else versions.set(file, version)
  }
  const version = recordMismatches(versions, '桌面版本', errors)

  return { errors, baseline, dependencyUpdate, version }
}

function main() {
  let result
  try {
    result = checkConsistency({ root: ROOT })
  } catch (error) {
    console.error(`文档一致性检查失败：${error.message}`)
    process.exitCode = 1
    return
  }
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(error)
    process.exitCode = 1
    return
  }
  console.log(
    `已检查 ${BASELINE_DOCUMENTS.length} 份文档的基线 ${result.baseline}（依赖更新 ${result.dependencyUpdate}）与桌面版本 ${result.version} 一致`,
  )
}

function invokedDirectly() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (invokedDirectly()) main()
