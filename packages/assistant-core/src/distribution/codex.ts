import { parseDocument } from 'yaml'
import type { CodexInfo, CodexPackage } from '@aria/contracts'
import { fingerprint } from '../platform/hash.js'
import type { InstalledPlugin } from '../modules/plugins/internal/manifest.js'

// Parse text snapshots only. Neither metadata nor a Markdown link can name a host file to open.
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('INVALID_CODEX_SKILL')
}
function yaml(text: string) {
  check(Buffer.byteLength(text) <= 32768)
  const doc = parseDocument(text, { uniqueKeys: true, stringKeys: true })
  check(!doc.errors.length && !doc.warnings.length)
  let value
  try {
    value = doc.toJS({ maxAliasCount: 0 })
  } catch {
    throw Error('INVALID_CODEX_SKILL')
  }
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value
}
function pathIn(path: unknown, dir: string): path is string {
  return (
    typeof path === 'string' &&
    path.startsWith(dir + '/') &&
    path.length <= 240 &&
    path.isWellFormed() &&
    !/[\\:\p{Cc}\p{Cf}]/u.test(path) &&
    path.split('/').every((part) => part.length && !part.startsWith('.'))
  )
}
function label(value: unknown, max: number) {
  check(
    typeof value === 'string' &&
      value.trim() &&
      value.length <= max &&
      !/[\p{Cc}\p{Cf}]/u.test(value.trim().replace(/[\r\n\t]/g, '')),
  )
  return value.trim().replace(/\s+/g, ' ')
}
function scriptTool(id: string, path: string, source: string): InstalledPlugin['tools'][number] {
  const js = /\.[cm]?js$/i.test(path)
  const toolId = id + '.script_' + fingerprint(path).slice(0, 12)
  return {
    id: toolId,
    permission: toolId,
    target: 'server',
    effect: 'read',
    egress: { kind: 'none' },
    longRunning: false,
    description:
      '执行技能脚本 ' +
      path +
      '。用户逐次确认。args 为独立命令行参数，stdin 为标准输入。如需授权目录中的文件，先用 files.read 逐个读取，再将本轮已读取的完整相对路径列在 files 数组中。' +
      (js ? '通过全局 files[相对路径] 读取文本。' : '文件副本按相对路径放在只读工作目录，命令行参数仍需单独传入。') +
      (js ? '若有 run(input) 函数，用 input 对象传参。' : '仅标准库或 Shell 内置命令。'),
    permissionReason: '运行 ' + path + '，仅本次有效。只可使用列出的文件副本，不能修改原文件或联网。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        args: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 4096, pattern: '^[^\\u0000]*$' } },
        stdin: { type: 'string', maxLength: 16384 },
        files: {
          type: 'array',
          maxItems: 8,
          uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 512 },
        },
        ...(js ? { input: { type: 'object' } } : {}),
      },
    },
    outputSchema: { type: 'object' },
    implementation: { kind: 'codex', path, source },
  }
}
export function parseCodex(input: CodexPackage, platform: 'desktop' | 'web' = 'web') {
  check(
    input.kind === 'codex-skill' &&
      Object.keys(input).every((k) => ['kind', 'files', 'scripts', 'sources'].includes(k)) &&
      (input.sources === undefined || Array.isArray(input.sources)) &&
      Array.isArray(input.files) &&
      Array.isArray(input.scripts) &&
      input.files.length + input.scripts.length <= 128,
  )
  const files = new Map<string, string>()
  for (const f of input.files) {
    check(
      f &&
        typeof f === 'object' &&
        Object.keys(f).length === 2 &&
        typeof f.text === 'string' &&
        f.text.isWellFormed() &&
        !f.text.includes('\0') &&
        !files.has(f.path),
    )
    check(
      f.path === 'SKILL.md' ||
        f.path === 'agents/openai.yaml' ||
        (pathIn(f.path, 'references') && /\.(md|mdx|txt|csv|json|ya?ml|rst)$/i.test(f.path)),
    )
    files.set(f.path, f.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'))
  }
  check(input.scripts.every((path) => pathIn(path, 'scripts')))
  const sources = new Map<string, string>()
  check((input.sources?.length ?? 0) <= 32)
  for (const file of input.sources ?? []) {
    check(
      file &&
        Object.keys(file).length === 2 &&
        input.scripts.includes(file.path) &&
        !sources.has(file.path) &&
        (/\.[cm]?js$/i.test(file.path) || (platform === 'desktop' && /\.(py|sh|bash)$/i.test(file.path))) &&
        typeof file.text === 'string' &&
        file.text.trim() &&
        file.text.isWellFormed() &&
        !file.text.includes('\0') &&
        Buffer.byteLength(file.text) <= 65536,
    )
    sources.set(file.path, file.text)
  }
  const markdown = files.get('SKILL.md')
  check(markdown && Buffer.byteLength(markdown) <= 128 * 1024)
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]+)$/.exec(markdown)
  check(match && match[2]!.trim())
  const header = yaml(match[1]!)
  const name = header.name
  check(typeof name === 'string' && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
  const description = label(header.description, 1024)
  const options = files.has('agents/openai.yaml') ? yaml(files.get('agents/openai.yaml')!) : {}
  check(
    options.policy === undefined ||
      (options.policy && typeof options.policy === 'object' && !Array.isArray(options.policy)),
  )
  const flag = options.policy?.allow_implicit_invocation
  check(flag === undefined || typeof flag === 'boolean')
  const display = label(options.interface?.display_name ?? name, 128)
  const body = match[2]!.trim()
  const scripts = new Set(input.scripts)
  for (const [path] of body.matchAll(/\bscripts\/[\p{L}\p{N}_./-]+/gu)) if (pathIn(path, 'scripts')) scripts.add(path)
  check(scripts.size <= 128)
  const refs = [...files.keys()].filter((p) => p.startsWith('references/')).sort()
  const codex: CodexInfo = {
    name,
    implicit: flag !== false,
    ...(sources.size ? { executable: [...sources.keys()].sort() } : {}),
    scripts: [...scripts].sort(),
    references: refs,
    externalTools: !!options.dependencies?.tools?.length,
  }
  const digest = fingerprint({
    ...(sources.size ? { sources: Object.fromEntries(sources) } : {}),
    kind: input.kind,
    files: Object.fromEntries(files),
    scripts: [...input.scripts].sort(),
  })
  const id = 'cx_' + fingerprint(name).slice(0, 20)
  const version = digest.slice(0, 12)
  const tools = [...sources].map(([path, source]) => scriptTool(id, path, source))
  const plugin: InstalledPlugin = {
    id,
    version,
    digest,
    tools,
    skills: [
      {
        id: id + '.run',
        name: display,
        description,
        instructions: body,
        examples: [],
        keywords: [name],
        toolIds: tools.map((t) => t.id),
        codex,
        references: Object.fromEntries(refs.map((p) => [p, files.get(p)!])),
      },
    ],
  }
  return {
    plugin,
    meta: { id, version, digest, name: display, description, bytes: Buffer.byteLength(JSON.stringify(input)) },
  }
}
