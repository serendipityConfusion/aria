import { bundledPlugins } from '@aria/contracts/system-plugins'
// Prepare a relocatable, offline runtime. Don't copy workspace links, data, .env or dev dependencies.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
process.chdir(fileURLToPath(new URL('.', import.meta.url)))
const hashes = {
  arm64: '55a772a600b7bdafb4b35945b3935090e27aff9934b4c11b281220fcd99139d7',
  x64: '59fbad953a0705e78d220079fb6d10d341d0a61afd3aeb4db2a87207fddd8944',
}
const version = 'v24.4.1',
  arch = process.arch
if (process.platform !== 'darwin' || !Object.hasOwn(hashes, arch)) throw Error('macOS arm64 or x64 required')
const node = 'node-' + version + '-darwin-' + arch
const archive = '.runtime-cache/' + node + '.tar.gz'
mkdirSync('.runtime-cache', { recursive: true })
if (!existsSync(archive))
  execFileSync(
    'curl',
    [
      '-fSL',
      '--retry',
      '3',
      '--remove-on-error',
      '-o',
      archive,
      'https://nodejs.org/dist/' + version + '/' + basename(archive),
    ],
    { stdio: 'inherit' },
  )
if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== hashes[arch])
  throw Error('Node archive checksum mismatch')
const out = resolve('src-tauri/runtime')
rmSync(out, { recursive: true, force: true })
mkdirSync(out)
execFileSync('tar', ['-xzf', archive, '-C', out, '--strip-components', '2', node + '/bin/node'])
execFileSync('tar', ['-xzf', archive, '-C', out, '--strip-components', '1', node + '/LICENSE'])
const runtimeFile = (src) =>
  !src.endsWith('.map') &&
  !src.endsWith('.ts') &&
  !['node_modules', '.bin', '.env', '.git', 'test', 'tests', '__tests__'].includes(basename(src))
const copied = new Map()
function dependencies(dir, parent = out, inherited = new Map()) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json')))
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    let base = dir
    while (!existsSync(join(base, 'node_modules', name, 'package.json'))) {
      if (base === dirname(base)) throw Error('Missing dependency ' + name)
      base = dirname(base)
    }
    const source = realpathSync(join(base, 'node_modules', name))
    // Preserve Node's nearest-version resolution for conflicting transitive dependencies.
    const resolved = inherited.get(name) ?? copied.get(name)
    if (resolved === source) continue
    const nested = resolved !== undefined
    if (!nested) copied.set(name, source)
    const target = join(nested ? parent : out, 'node_modules', name)
    const visible = nested ? new Map(inherited).set(name, source) : new Map()
    if (name === '@aria/assistant-core') {
      cpSync(join(source, 'dist'), join(target, 'dist'), { recursive: true, filter: runtimeFile })
      cpSync(join(source, 'package.json'), join(target, 'package.json'))
    } else cpSync(source, target, { recursive: true, filter: runtimeFile, dereference: true })
    dependencies(source, target, visible)
  }
}
dependencies(process.cwd())
writeFileSync(join(out, 'package.json'), '{"type":"module","private":true}')
// Incremental tsc builds leave JavaScript behind when its source is deleted.
cpSync('dist', join(out, 'dist'), {
  recursive: true,
  filter: (src) =>
    runtimeFile(src) &&
    (!src.endsWith('.js') || existsSync(join('src', relative('dist', src).replace(/\.js$/, '.ts')))),
})
for (const plugin of bundledPlugins)
  cpSync('../../plugins/' + plugin, join(out, 'plugins', plugin), { recursive: true })
// Only stage the desktop entry. Browser builds have their own HTTP transport.
rmSync('ui/assistant', { recursive: true, force: true })
cpSync('frontend/dist', 'ui/assistant', { recursive: true })
console.log('Aria desktop ready · ' + node + ' · ' + copied.size + ' packages')
