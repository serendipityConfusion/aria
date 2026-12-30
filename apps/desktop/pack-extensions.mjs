// Validate and combine local extension manifests without connecting to any target.
import { readFile } from 'node:fs/promises'
import { inputSchema, parseConfig } from './dist/extension-transport.js'

const files = process.argv.slice(2)
if (!files.length) throw Error('Expected one or more Aria JSON manifests')
const items = []
const names = new Set()
for (const file of files) {
  const data = JSON.parse(await readFile(file, 'utf8'))
  if (data.format !== 'aria.extensions.v1' || !Array.isArray(data.items) || !data.items.length)
    throw Error('Invalid manifest: ' + file)
  for (const entry of data.items) {
    const c = parseConfig({
      target: '',
      args: [],
      instructions: '',
      keywords: [],
      schema: { type: 'object', properties: {} },
      ...entry,
    })
    if (names.has(c.name)) throw Error('Duplicate extension: ' + c.name)
    if (['cli', 'get', 'post', 'script'].includes(c.kind)) inputSchema(c.schema)
    names.add(c.name)
    items.push(c)
  }
}
const result = JSON.stringify({ format: 'aria.extensions.v1', items }, null, 2) + '\n'
if (items.length > 32 || Buffer.byteLength(result) > 250000) throw Error('Split into smaller bundles')
process.stdout.write(result)
