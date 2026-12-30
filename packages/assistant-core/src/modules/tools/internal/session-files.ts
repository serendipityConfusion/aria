import { asksDirectoryScope } from '../../../platform/directory-scope.js'
import { createHash } from 'node:crypto'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { FileFilter, FileWritePreview } from '@aria/contracts'
import type { SessionModelTool } from '../contract/index.js'
import { safePath } from './file-provider.js'

// Public model arguments deliberately omit device, root, conversation and grant identifiers.
const path = { type: 'string', maxLength: 512 }
const relativePath = { ...path, minLength: 1 }
const extension = { type: 'string', pattern: '^(?:\\.?[A-Za-z0-9_+-]{1,32})?$' }
const ajv = new Ajv2020({ strict: true, ownProperties: true })
function define(id: string, description: string, properties: Record<string, object>, required: string[] = []) {
  const inputSchema = { type: 'object', properties, required, additionalProperties: false }
  return {
    view: { id, version: '1.0.0', description: id + ' · ' + description, inputSchema },
    validate: ajv.compile(inputSchema),
  }
}
const write = define(
  'files.write',
  '在会话已授权目录中提交 UTF-8 文本。要求先确认时，此调用只生成预览，用户批准后才写入。仅按用户明确的写入要求操作。create 仅新建，replace 提交完整新正文，append 只传新增内容。后两种须先在本轮 files.read 同一路径。父目录必须存在，最终文件最多 64 KiB。',
  {
    relativePath,
    mode: { type: 'string', enum: ['create', 'replace', 'append'] },
    content: { type: 'string', minLength: 1, maxLength: 65536 },
  },
  ['relativePath', 'mode', 'content'],
)
const definitions = [
  define(
    'files.list',
    '浏览授权目录的一层。path 留空从顶层开始，继续同一目录时把 next 原样传给 after。返回相对路径和类型。',
    { path, after: relativePath },
  ),
  define(
    'files.search',
    '在授权范围递归搜索。keyword 是字面量，mode 为 name 时只查路径，any 也查文本。extension 可选。最多 64 项，truncated 时不可当作全部。',
    { keyword: { type: 'string', maxLength: 128 }, mode: { type: 'string', enum: ['name', 'any'] }, extension },
    ['keyword'],
  ),
  define('files.stat', '查询一个相对路径的类型、文件字节数和修改时间（毫秒），不读正文。', { relativePath }, [
    'relativePath',
  ]),
  define('files.count', '递归统计全部授权目录中的文件和子目录数量。extension 只筛选文件，不含通配符。', { extension }),
  define('files.read', '按返回的完整相对路径读取一个 UTF-8 文本文件（最大 64 KiB）。', { relativePath }, [
    'relativePath',
  ]),
]
export function fileCapabilities(search: boolean, read: boolean, query: string, writable = false): SessionModelTool[] {
  if (
    asksDirectoryScope(query) ||
    /(?:不要|禁止|无需|不用|别)(?:再|自动)?(?:访问|扫描|查找|检索|搜索|使用文件|调用工具|查看目录|浏览目录|遍历目录|用工具|使用工具|操作文件|扫描文件)/u.test(
      query,
    )
  )
    return []
  const metadataOnly =
    /(?:只|仅)(?:需|要)?(?:看|列|查|显示|返回|给)?(?:出)?(?:项目结构|目录|文件名|路径|结构)|(?:不要|禁止|无需|不用|别|不)(?:再|自动)?(?:读|打开|查看文件|传输|发送)/u.test(
      query,
    )
  const views = definitions.flatMap(({ view }) => {
    if (view.id === 'files.read') return read && !metadataOnly ? [view] : []
    if (!search || (!read && view.id !== 'files.count')) return []
    if (view.id === 'files.search' && metadataOnly) return []
    return [view]
  })
  const readOnly =
    /(?:只读|仅供阅读|只看|(?:只|仅)(?:需|要)?预览|(?:不要|禁止|无需|不用|别|不允许|不得)(?:再|自动|进行|直接|实际|做任何)?(?:写|改|修改|编辑|保存|覆盖|创建|新建|追加|落盘|变更|更改)|\bread[ -]?only\b|\b(?:do not|don't|never) (?:edit|write|modify|save|create)\b)/iu.test(
      query,
    )
  if (writable && search && read && !metadataOnly && !readOnly) views.push(write.view)
  return views
}
export function fileArguments(id: string, args: Record<string, unknown>, rootId: string) {
  if (!definitions.find((d) => d.view.id === id)?.validate(args)) return null
  const { relativePath, after, keyword, extension, mode } = args as Record<string, string>
  const path = args.path === '.' ? '' : (args.path as string | undefined)
  if ([relativePath, path, after].some((p) => p && !safePath(p))) return null
  if (keyword !== undefined && (!keyword.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(keyword))) return null
  if (id === 'files.list' && path && after && !after.startsWith(path + '/')) return null
  if (id === 'files.read') return { toolId: 'files.read', params: { rootId, relativePath } }
  const filter: FileFilter = {
    extension: extension?.replace(/^\./, '').toLowerCase() ?? '',
    keyword: keyword ?? '',
    mode: 'count',
  }
  if (id === 'files.list') {
    filter.mode = 'list'
    filter.path = path ?? ''
    if (after) filter.after = after
  } else if (id === 'files.stat') {
    filter.mode = 'stat'
    filter.path = relativePath!
  } else if (id === 'files.search') filter.mode = mode === 'name' ? 'name' : 'any'
  return { toolId: 'files.search', params: { rootId, filter } }
}

export const digestText = (text: string) => createHash('sha256').update(text).digest('hex')
export function writeArguments(args: Record<string, unknown>) {
  if (!write.validate(args)) return null
  const { relativePath, content, mode } = args as {
    relativePath: string
    content: string
    mode: FileWritePreview['mode']
  }
  if (
    !safePath(relativePath) ||
    relativePath.split('/').some((p) => p.trim() !== p) ||
    !content.isWellFormed() ||
    Buffer.byteLength(content) > 65536 ||
    /[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/u.test(content)
  )
    return null
  return { relativePath, content, mode }
}
export const writeHandler = {
  validate(value: unknown) {
    if (!value || typeof value !== 'object') return false
    const params = value as Record<string, unknown>
    return (
      typeof params.relativePath === 'string' &&
      safePath(params.relativePath) &&
      typeof params.digest === 'string' &&
      /^[a-f0-9]{64}$/.test(params.digest) &&
      (params.mode === 'create'
        ? params.expected === null
        : (params.mode === 'replace' || params.mode === 'append') &&
          typeof params.expected === 'string' &&
          /^[a-f0-9]{64}$/.test(params.expected))
    )
  },
  output(value: unknown) {
    const data = value as Record<string, unknown> | undefined
    return (
      typeof data?.digest === 'string' &&
      /^[a-f0-9]{64}$/.test(data.digest) &&
      typeof data.bytes === 'number' &&
      Number.isSafeInteger(data.bytes) &&
      data.bytes > 0 &&
      data.bytes <= 65536
    )
  },
}
