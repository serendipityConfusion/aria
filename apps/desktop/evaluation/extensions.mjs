// Run explicitly against trusted, locally installed MCP servers. No downloads or account credentials.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
const { Extensions } = await import(
  process.argv.includes('--runtime') ? '../src-tauri/runtime/dist/extensions.js' : '../dist/extensions.js'
)
const bin = process.argv[2]
if (!bin || bin.startsWith('-')) throw Error('Expected a directory containing the three MCP executables')
const root = await mkdtemp(join(tmpdir(), 'aria-extension-'))
try {
  const path = join(root, 'example.txt')
  await writeFile(path, 'hello Aria')
  for (const [name, args, tool, params, expected] of [
    ['mcp-server-everything', [], 'echo', { message: 'hello Aria' }, 'hello Aria'],
    ['mcp-server-filesystem', [root], 'read_text_file', { path }, 'hello Aria'],
    ['playwright-mcp', ['--isolated', '--headless'], 'browser_tabs', { action: 'list' }, 'about:blank'],
  ]) {
    const ext = new Extensions(async () => {})
    const config = { kind: 'stdio', name, target: resolve(bin, name), args, keywords: [], instructions: '', schema: {} }
    const panel = await ext.request('main', { action: 'save', revision: 0, confirm: true, config })
    const item = panel.items[0]
    await ext.request('main', { action: 'toggle', key: item.key, enabled: true, revision: 1 })
    const impl = ext.plugins('main')[0].tools.find((t) => t.implementation.tool === tool)?.implementation
    assert.ok(impl, name + ' missing ' + tool)
    const output = await ext.run(impl, params, AbortSignal.timeout(25000))
    assert.ok(JSON.stringify(output).includes(expected), name + ' unexpected output')
    console.log(name, item.tools.length, tool, 'OK')
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
