import { Ajv } from 'ajv'
import { runScript } from '../platform/script.js'
import { starter, type Starter } from './sdk.js'
import { validateArtifact, type PluginPackage, permissions } from './format.js'

export async function studio(input: unknown) {
  const body = input as {
    kind: string
    id: string
    template: Starter
    pkg: PluginPackage
    tool: string
    params: unknown
    confirm: boolean
  }
  if (body?.kind === 'create') return starter(body.id, body.template)
  if (body?.kind !== 'check' && body?.kind !== 'run') throw Error('INVALID_MESSAGE')
  const { plugin, meta } = await validateArtifact('plugin', body.pkg, true)
  if (!plugin) throw Error('INVALID_PACKAGE')
  if (body.kind === 'check')
    return {
      ...meta,
      permissions: permissions(plugin),
      scripts: plugin.tools.filter((t) => t.implementation?.kind === 'script').map((t) => t.id),
    }
  const tool = plugin.tools.find((t) => t.id === body.tool)
  if (body.confirm !== true || !tool || tool.implementation?.kind !== 'script') throw Error('FORBIDDEN')
  const ajv = new Ajv({ strict: false, ownProperties: true })
  if (!ajv.validate(tool.inputSchema, body.params)) throw Error('STUDIO_INPUT')
  const output = await runScript(
    tool.implementation.source,
    body.params as Record<string, unknown>,
    new AbortController().signal,
  ).catch(() => {
    throw Error('STUDIO_FAILED')
  })
  if (!ajv.validate(tool.outputSchema, output)) throw Error('STUDIO_OUTPUT')
  return output
}
