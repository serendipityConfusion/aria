import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readPlugin, type ReadResult } from './manifest.js'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function plugin(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'aria-plugin-'))
  dirs.push(root)
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await writeFile(path.join(root, rel), content)
  }
  return root
}

const writing = {
  'manifest.yaml': [
    'schemaVersion: 1', 'id: writing', 'version: "1.0.0"', 'skills:',
    '  - id: writing.polish', '    name: 邮件润色', '    description: 保留事实和原意，调整邮件语气',
    '    instructions: skills/polish.md', '    examples: ["帮我把这封邮件改得委婉一些"]', '    keywords: [邮件, 润色, 委婉]',
  ].join('\n'),
  'skills/polish.md': '仅用于改写已有邮件。缺少原文时先询问。',
}
const readContract = {
  description: '读取一个已选目录下的 UTF-8 Markdown 文件',
  permissionReason: '读取你指定的周报文件，用于生成摘要',
  inputSchema: {
    type: 'object', required: ['rootId', 'relativePath'], additionalProperties: false,
    properties: { rootId: { type: 'string', maxLength: 64 }, relativePath: { type: 'string', pattern: '^.+\\.md$' } },
  },
  outputSchema: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string' } } },
}
const reports = (contract: object = readContract, extra = '') => ({
  'manifest.yaml': [
    'schemaVersion: 1', 'id: reports', 'version: "1.0.0"', 'skills:',
    '  - id: reports.weekly', '    name: 周报摘要', '    description: 读取用户选定的一份周报',
    '    instructions: skills/weekly.md', '    tools: [reports.read]', 'tools:',
    '  - id: reports.read', '    target: device', '    effect: read', '    permission: file.read', extra,
  ].join('\n'),
  'skills/weekly.md': '用户要求总结已有周报时使用。',
  'tools/reports.read.json': JSON.stringify(contract),
})
const errorsOf = (r: ReadResult) => (r.ok ? [] : r.errors.map(e => [e.file, e.field, e.message].filter(Boolean).join(' ')))

describe('readPlugin', () => {
  it('读取纯文本插件和带工具的插件', async () => {
    const a = await readPlugin(await plugin(writing))
    expect(a).toMatchObject({ ok: true, plugin: { id: 'writing', version: '1.0.0', tools: [], skills: [{ id: 'writing.polish', keywords: ['邮件', '润色', '委婉'] }] } })
    const b = await readPlugin(await plugin(reports()))
    expect(b).toMatchObject({
      ok: true, plugin: {
        skills: [{ toolIds: ['reports.read'] }],
        tools: [{ id: 'reports.read', target: 'device', effect: 'read', egress: { kind: 'none' }, longRunning: false }],
      },
    })
  })

  it('内容相同时摘要稳定，正文改动后摘要变化', async () => {
    const one = await readPlugin(await plugin(writing))
    const two = await readPlugin(await plugin(writing))
    const changed = await readPlugin(await plugin({ ...writing, 'skills/polish.md': '另一份正文' }))
    if (!one.ok || !two.ok || !changed.ok) throw new Error('expected ok')
    expect(two.plugin.digest).toBe(one.plugin.digest)
    expect(changed.plugin.digest).not.toBe(one.plugin.digest)
  })

  it('拒绝重复键、自定义标签和不符合 Schema 的清单', async () => {
    expect(errorsOf(await readPlugin(await plugin({ ...writing, 'manifest.yaml': `${writing['manifest.yaml']}\nid: again` }))).join()).toMatch(/manifest.yaml/)
    expect(errorsOf(await readPlugin(await plugin({ ...writing, 'manifest.yaml': writing['manifest.yaml'].replace('name: 邮件润色', 'name: !shell 邮件润色') })))).not.toEqual([])
    expect(errorsOf(await readPlugin(await plugin({ ...writing, 'manifest.yaml': writing['manifest.yaml'].replace('schemaVersion: 1', 'schemaVersion: 2') })))).not.toEqual([])
    expect(errorsOf(await readPlugin(await plugin({ ...writing, 'manifest.yaml': `${writing['manifest.yaml']}\nscript: run.sh` })))).not.toEqual([])
  })

  it('拒绝前缀不符、正文缺失或为空', async () => {
    expect(errorsOf(await readPlugin(await plugin({ ...writing, 'manifest.yaml': writing['manifest.yaml'].replace('writing.polish', 'other.polish') }))))
      .toContain('manifest.yaml /skills/0/id skill id must start with writing.')
    expect(errorsOf(await readPlugin(await plugin({ 'manifest.yaml': writing['manifest.yaml'] })))).toContain('skills/polish.md file not found')
    expect(errorsOf(await readPlugin(await plugin({ ...writing, 'skills/polish.md': '   \n' })))).toContain('skills/polish.md skill instructions are empty')
  })

  it('拒绝通过符号链接读取插件目录外的文件', async () => {
    const outside = await plugin({ 'secret.md': '包外的私密内容' })
    const root = await plugin({ 'manifest.yaml': writing['manifest.yaml'] })
    await mkdir(path.join(root, 'skills'))
    await symlink(path.join(outside, 'secret.md'), path.join(root, 'skills/polish.md'))
    const r = await readPlugin(root)
    expect(errorsOf(r)).toContain('skills/polish.md symbolic links are not allowed')
    const linkedDir = await plugin({ 'manifest.yaml': writing['manifest.yaml'] })
    await symlink(path.join(outside), path.join(linkedDir, 'skills'))
    expect(errorsOf(await readPlugin(linkedDir))).toContain('skills/polish.md symbolic links are not allowed')
  })

  it('工具引用和工具契约必须完整且封闭', async () => {
    const missing = reports()
    delete (missing as Record<string, string>)['tools/reports.read.json']
    expect(errorsOf(await readPlugin(await plugin(missing)))).toContain('tools/reports.read.json file not found')
    const unknownRef = reports()
    unknownRef['manifest.yaml'] = unknownRef['manifest.yaml'].replace('tools: [reports.read]', 'tools: [reports.write]')
    expect(errorsOf(await readPlugin(await plugin(unknownRef)))).toContain('manifest.yaml /skills/0/tools/0 unknown tool reports.write')
    const open = { ...readContract, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }
    expect(errorsOf(await readPlugin(await plugin(reports(open)))).join()).toMatch(/additionalProperties: false/)
    const remote = { ...readContract, inputSchema: { ...readContract.inputSchema, properties: { rootId: { $ref: 'https://example.com/x.json' }, relativePath: { type: 'string' } } } }
    expect(errorsOf(await readPlugin(await plugin(reports(remote)))).join()).toMatch(/only local \$ref/)
    const reserved = { ...readContract, inputSchema: { ...readContract.inputSchema, properties: { ...readContract.inputSchema.properties, apiKey: { type: 'string' } } } }
    expect(errorsOf(await readPlugin(await plugin(reports(reserved))))).toContain('tools/reports.read.json inputSchema/properties/apiKey host-reserved parameter')
    expect(errorsOf(await readPlugin(await plugin(reports({ ...readContract, permissionReason: '' })))))
      .toContain('tools/reports.read.json permissionReason must be a non-empty string')
  })

  it('服务端工具必须声明数据外发', async () => {
    const server = reports(readContract)
    server['manifest.yaml'] = server['manifest.yaml'].replace('target: device', 'target: server')
    expect(errorsOf(await readPlugin(await plugin(server)))).not.toEqual([])
    const declared = reports(readContract, '    egress: { kind: third_party, hosts: [api.weather.example.com] }')
    declared['manifest.yaml'] = declared['manifest.yaml'].replace('target: device', 'target: server')
    expect(await readPlugin(await plugin(declared))).toMatchObject({ ok: true, plugin: { tools: [{ egress: { kind: 'third_party', hosts: ['api.weather.example.com'] } }] } })
  })

  it('模块内的清单 Schema 与设计文档一致', async () => {
    const here = await readFile(new URL('./manifest.schema.json', import.meta.url), 'utf8')
    const docs = await readFile(new URL('../../../../../../docs/superpowers/specs/aria-plugin.schema.json', import.meta.url), 'utf8')
    expect(JSON.parse(here)).toEqual(JSON.parse(docs))
  })
})

it('错误的工具契约类型必须返回文件错误，不中断整个校验流程',async()=>{
  const files=reports()
  files['tools/reports.read.json']='null'
  expect(await readPlugin(await plugin(files))).toMatchObject({ok:false,errors:[{file:'tools/reports.read.json'}]})
})
