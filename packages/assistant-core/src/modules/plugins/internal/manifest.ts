import { lstat, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { parseDocument } from 'yaml'
import { implementation, localSchema, reusable } from './local-tools.js'
import { fingerprint } from '../../../platform/hash.js'
import type { Egress, SkillFact, ToolDecl } from '../contract/index.js'

// 插件安装校验，规则见插件规范 §1.4。任何一项不通过都整体拒绝，返回出错的文件与字段。

const require = createRequire(import.meta.url)
type AjvLike = {
  compile(
    schema: object,
  ): ((data: unknown) => boolean) & { errors?: { instancePath: string; message?: string }[] | null }
}
const Ajv2020 = require('ajv/dist/2020.js') as new (opts: Record<string, unknown>) => AjvLike
const manifestSchema = require('./manifest.schema.json') as {
  properties: { skills: { items: { properties: object } } }
}
// Reuse all v1 field constraints. Only the offline package reader opts into v2.
const skillSchema = manifestSchema.properties.skills.items
const localV2 = {
  ...manifestSchema,
  required: ['schemaVersion', 'id', 'version'],
  properties: {
    ...manifestSchema.properties,
    schemaVersion: { const: 2 },
    exports: { type: 'array', uniqueItems: true, maxItems: 16, items: { $ref: '#/$defs/qualifiedId' } },
    skills: {
      ...manifestSchema.properties.skills,
      minItems: 0,
      maxItems: 64,
      items: {
        ...skillSchema,
        properties: {
          ...skillSchema.properties,
          dependencies: {
            type: 'array',
            maxItems: 32,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['tool', 'range'],
              properties: {
                tool: { $ref: '#/$defs/qualifiedId' },
                range: {
                  type: 'string',
                  pattern: '^[~^]?(0|[1-9][0-9]{0,8})[.](0|[1-9][0-9]{0,8})[.](0|[1-9][0-9]{0,8})$',
                },
                cliRange: {
                  type: 'string',
                  pattern: '^[~^]?(0|[1-9][0-9]{0,8})[.](0|[1-9][0-9]{0,8})[.](0|[1-9][0-9]{0,8})$',
                },
                optional: { type: 'boolean' },
              },
            },
          },
        },
      },
    },
  },
}

export const MAX_MANIFEST_BYTES = 256 * 1024
export const MAX_SKILL_BYTES = 128 * 1024
export const MAX_TOOL_BYTES = 128 * 1024
/** 宿主字段：身份、凭据和调用标识只能由宿主填写，不能出现在工具参数里。 */
export const RESERVED_PARAMS = [
  'userId',
  'assistantId',
  'deviceId',
  'callId',
  'taskId',
  'apiKey',
  'token',
  'password',
  'secret',
  'grantId',
]

export type ManifestError = Readonly<{ file: string; field?: string; message: string }>

export type InstalledSkill = Readonly<{
  codex?: import('@aria/contracts').CodexInfo
  references?: Readonly<Record<string, string>>
  id: string
  name: string
  description: string
  instructions: string
  examples: readonly string[]
  keywords: readonly string[]
  facts?: readonly SkillFact[]
  dependencies?: readonly import('@aria/contracts').ToolDependency[]
  toolIds: readonly string[]
}>

export type InstalledPlugin = Readonly<{
  /** Host-only activation identity, not a manifest field. */
  activation?: string
  cliVersions?: Readonly<Record<string, string>>
  cliPicker?: string
  exports?: readonly string[]
  id: string
  version: string
  /** 清单、正文和工具契约的整体摘要。同 ID 同版本内容不同时拒绝安装。 */
  digest: string
  skills: readonly InstalledSkill[]
  tools: readonly ToolDecl[]
}>

export type ReadResult = { ok: true; plugin: InstalledPlugin } | { ok: false; errors: ManifestError[] }

class Fault extends Error {
  readonly file: string
  constructor(file: string, message: string) {
    super(message)
    this.file = file
  }
}

/** 只读取插件目录内的普通文件。逐级拒绝符号链接，不能只比较字符串前缀。 */
async function safeRead(root: string, rel: string, maxBytes: number): Promise<string> {
  const full = path.resolve(root, rel)
  const relative = path.relative(root, full)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new Fault(rel, 'path escapes plugin root')
  let current = root
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part)
    const st = await lstat(current).catch(() => null)
    if (!st) throw new Fault(rel, 'file not found')
    if (st.isSymbolicLink()) throw new Fault(rel, 'symbolic links are not allowed')
  }
  const st = await lstat(full)
  if (!st.isFile()) throw new Fault(rel, 'not a regular file')
  if (st.size > maxBytes) throw new Fault(rel, `larger than ${maxBytes} bytes`)
  return readFile(full, 'utf8')
}

function ajvErrors(
  file: string,
  errors: { instancePath: string; message?: string }[] | null | undefined,
): ManifestError[] {
  return (errors ?? []).map((e) => ({ file, field: e.instancePath || '/', message: e.message ?? 'invalid' }))
}

/** 输入输出必须是封闭对象：每个 object 节点都要 additionalProperties: false，引用只能指向文件内。 */
function checkContractSchema(node: unknown, at: string, problems: string[]): void {
  if (Array.isArray(node)) {
    node.forEach((item, i) => checkContractSchema(item, `${at}/${i}`, problems))
    return
  }
  if (!node || typeof node !== 'object') return
  const n = node as Record<string, unknown>
  if (typeof n.$ref === 'string' && !n.$ref.startsWith('#')) problems.push(`${at}: only local $ref is allowed`)
  if ((n.type === 'object' || n.properties !== undefined) && n.additionalProperties !== false) {
    problems.push(`${at}: objects must set additionalProperties: false`)
  }
  for (const [key, value] of Object.entries(n)) {
    if (key !== 'enum' && key !== 'const' && key !== 'examples' && key !== 'default')
      checkContractSchema(value, `${at}/${key}`, problems)
  }
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export async function readPlugin(dir: string): Promise<ReadResult> {
  let root: string
  try {
    root = await realpath(dir)
    if (!(await lstat(root)).isDirectory()) return { ok: false, errors: [{ file: '.', message: 'not a directory' }] }
  } catch {
    return { ok: false, errors: [{ file: '.', message: 'plugin directory not found' }] }
  }
  return parsePlugin((file, max) => safeRead(root, file, max))
}

// The signed package reader shares exactly the same schema and file limits.
// A package never gets to resolve a path on the host filesystem.
export async function parsePlugin(
  source: (file: string, max: number) => Promise<string>,
  local = false,
): Promise<ReadResult> {
  const errors: ManifestError[] = []
  const sources: Record<string, string> = {}
  const read = async (rel: string, max: number): Promise<string | null> => {
    try {
      const content = await source(rel, max)
      sources[rel] = content
      return content
    } catch (error) {
      if (error instanceof Fault) errors.push({ file: error.file, message: error.message })
      else errors.push({ file: rel, message: 'unreadable' })
      return null
    }
  }

  const raw = await read('manifest.yaml', MAX_MANIFEST_BYTES)
  if (raw === null) return { ok: false, errors }
  const doc = parseDocument(raw, { version: '1.2', uniqueKeys: true, prettyErrors: false })
  const yamlProblems = [...doc.errors, ...doc.warnings]
  if (yamlProblems.length > 0) {
    return {
      ok: false,
      errors: yamlProblems.map((p) => ({ file: 'manifest.yaml', message: p.message.split('\n')[0]! })),
    }
  }
  const manifest = doc.toJS() as unknown
  const ajv = new Ajv2020({ allErrors: true, strict: false })
  const v2 = local && (manifest as { schemaVersion?: unknown } | null)?.schemaVersion === 2
  const validate = ajv.compile(v2 ? localV2 : manifestSchema)
  if (!validate(manifest)) return { ok: false, errors: ajvErrors('manifest.yaml', validate.errors) }

  type RawTool = {
    id: string
    target: 'server' | 'device'
    effect: 'read' | 'write'
    permission: string
    egress?: Egress
    longRunning?: boolean
  }
  type RawSkill = {
    id: string
    name: string
    description: string
    instructions: string
    examples?: string[]
    keywords?: string[]
    facts?: SkillFact[]
    dependencies?: import('@aria/contracts').ToolDependency[]
    tools?: string[]
  }
  const m = manifest as { id: string; version: string; skills?: RawSkill[]; exports?: string[]; tools?: RawTool[] }
  if (local && (m.tools?.length ?? 0) > 16) throw Error('INVALID_LOCAL_PLUGIN')
  const prefix = `${m.id}.`
  const toolIds = new Set<string>()
  for (const [i, t] of (m.tools ?? []).entries()) {
    const field = `/tools/${i}/id`
    if (!t.id.startsWith(prefix))
      errors.push({ file: 'manifest.yaml', field, message: `tool id must start with ${prefix}` })
    if (toolIds.has(t.id)) errors.push({ file: 'manifest.yaml', field, message: `duplicate tool ${t.id}` })
    toolIds.add(t.id)
  }

  if (v2 && ((!m.skills?.length && !toolIds.size) || m.exports?.some((id) => !toolIds.has(id))))
    throw Error('INVALID_LOCAL_PLUGIN')
  const skillIds = new Set<string>()
  const skills: InstalledSkill[] = []
  for (const [i, s] of (m.skills ?? []).entries()) {
    const at = `/skills/${i}`
    if (!s.id.startsWith(prefix))
      errors.push({ file: 'manifest.yaml', field: `${at}/id`, message: `skill id must start with ${prefix}` })
    if (skillIds.has(s.id))
      errors.push({ file: 'manifest.yaml', field: `${at}/id`, message: `duplicate skill ${s.id}` })
    skillIds.add(s.id)
    const factIds = new Set<string>()
    for (const [j, f] of (s.facts ?? []).entries()) {
      if (factIds.has(f.id))
        errors.push({ file: 'manifest.yaml', field: `${at}/facts/${j}/id`, message: `duplicate fact ${f.id}` })
      factIds.add(f.id)
      if (f.minimum !== undefined && f.maximum !== undefined && f.minimum > f.maximum) {
        errors.push({ file: 'manifest.yaml', field: `${at}/facts/${j}`, message: 'minimum greater than maximum' })
      }
    }
    for (const [j, ref] of (s.tools ?? []).entries()) {
      if (!toolIds.has(ref) && !(local && !v2 && reusable.has(ref)))
        errors.push({ file: 'manifest.yaml', field: `${at}/tools/${j}`, message: `unknown tool ${ref}` })
    }
    if (local && s.tools?.some((id) => id.startsWith('calendar.')) && s.tools.some((id) => !id.startsWith('calendar.')))
      throw Error('INVALID_LOCAL_PLUGIN')
    if (local && s.tools?.includes('files.search') && s.tools.includes('reports.search'))
      throw Error('INVALID_LOCAL_PLUGIN')
    if (local && s.tools?.includes('reports.search') && !s.tools.includes('reports.read'))
      throw Error('INVALID_LOCAL_PLUGIN')
    const refs = new Set<string>()
    for (const dep of s.dependencies ?? []) {
      if (dep.cliRange && !dep.tool.startsWith('trustedcli.')) throw Error('INVALID_LOCAL_PLUGIN')
      if (dep.tool.startsWith(prefix) || refs.has(dep.tool)) throw Error('INVALID_LOCAL_PLUGIN')
      refs.add(dep.tool)
    }
    const instructions = await read(s.instructions, MAX_SKILL_BYTES)
    if (instructions !== null && !text(instructions))
      errors.push({ file: s.instructions, message: 'skill instructions are empty' })
    skills.push({
      id: s.id,
      name: s.name,
      description: s.description,
      instructions: instructions?.trim() ?? '',
      examples: s.examples ?? [],
      keywords: s.keywords ?? [],
      toolIds: s.tools ?? [],
      ...(s.dependencies ? { dependencies: s.dependencies } : {}),
      ...(s.facts ? { facts: s.facts } : {}),
    })
  }

  const tools: ToolDecl[] = []
  const contractAjv = new Ajv2020({ strict: true, allErrors: true })
  for (const t of m.tools ?? []) {
    const file = `tools/${t.id}.json`
    const body = await read(file, MAX_TOOL_BYTES)
    if (body === null) continue
    let contract: Record<string, unknown>
    try {
      contract = JSON.parse(body) as Record<string, unknown>
    } catch {
      errors.push({ file, message: 'not valid JSON' })
      continue
    }
    if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
      errors.push({ file, message: 'expected a tool contract object' })
      continue
    }
    const known = ['description', 'permissionReason', 'inputSchema', 'outputSchema']
    if (local) {
      if (
        (!v2 && !skills.some((s) => s.toolIds.includes(t.id))) ||
        !localSchema(contract.inputSchema) ||
        !localSchema(contract.outputSchema) ||
        String(contract.description).length > 512 ||
        String(contract.permissionReason).length > 512
      )
        throw Error('INVALID_LOCAL_PLUGIN')
      known.push('implementation')
    }
    const extra = Object.keys(contract).find((k) => !known.includes(k))
    if (extra) errors.push({ file, field: extra, message: 'unknown field' })
    for (const key of ['description', 'permissionReason']) {
      if (!text(contract[key])) errors.push({ file, field: key, message: 'must be a non-empty string' })
    }
    for (const key of ['inputSchema', 'outputSchema']) {
      const schema = contract[key]
      if (
        !schema ||
        typeof schema !== 'object' ||
        Array.isArray(schema) ||
        (schema as Record<string, unknown>).type !== 'object'
      ) {
        errors.push({ file, field: key, message: 'must be an object schema' })
        continue
      }
      const problems: string[] = []
      checkContractSchema(schema, key, problems)
      for (const p of problems) errors.push({ file, field: key, message: p })
      try {
        contractAjv.compile(schema)
      } catch (error) {
        errors.push({ file, field: key, message: `cannot compile: ${(error as Error).message.split('\n')[0]}` })
      }
    }
    const params = Object.keys(((contract.inputSchema ?? {}) as { properties?: object }).properties ?? {})
    for (const p of params.filter((p) => RESERVED_PARAMS.includes(p))) {
      errors.push({ file, field: `inputSchema/properties/${p}`, message: 'host-reserved parameter' })
    }
    const impl = local ? await implementation(contract.implementation, t, read) : undefined
    if (impl?.kind === 'cli') {
      const fields = (schema: unknown, names: string[]) => {
        const { properties, required } = schema as { properties: Record<string, { type: string }>; required: string[] }
        return (
          Object.keys(properties).length === names.length &&
          names.every((n) => properties[n]?.type === 'string' && required.includes(n))
        )
      }
      if (
        !v2 ||
        !fields(contract.inputSchema, impl.program === 'git' ? ['before', 'after'] : ['json']) ||
        !fields(contract.outputSchema, ['stdout'])
      )
        throw Error('INVALID_LOCAL_PLUGIN')
    }
    tools.push({
      ...(impl ? { implementation: impl } : {}),
      id: t.id,
      target: t.target,
      effect: t.effect,
      permission: t.permission,
      egress: t.egress ?? { kind: 'none' },
      longRunning: t.longRunning ?? false,
      description: String(contract.description ?? ''),
      permissionReason: String(contract.permissionReason ?? ''),
      inputSchema: contract.inputSchema as Record<string, unknown>,
      outputSchema: contract.outputSchema as Record<string, unknown>,
    })
  }

  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    plugin: {
      id: m.id,
      version: m.version,
      digest: fingerprint(sources),
      skills,
      tools,
      ...(v2 ? { exports: m.exports ?? [] } : {}),
    },
  }
}
