// Inspect an existing bundle. No signing, submission or ticket changes.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { signingIdentity, developerIdentity, verifyIdentity } from './signing.mjs'
import { helperPath, digest } from './keychain-helper.mjs'

const [mode, path, ...extra] = process.argv.slice(2)
if (!['--local', '--distribution'].includes(mode) || !path || extra.length)
  throw Error('请指定 --local 或 --distribution 和待检查的 Aria.app 路径')
const app = resolve(path)
const config = JSON.parse(readFileSync(join(import.meta.dirname, 'src-tauri/tauri.conf.json'), 'utf8'))
const info = JSON.parse(
  execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', join(app, 'Contents/Info.plist')]),
)
if (
  info.CFBundleIdentifier !== config.identifier ||
  info.CFBundleExecutable !== 'aria-desktop' ||
  info.CFBundleShortVersionString !== config.version ||
  info.LSMinimumSystemVersion !== config.bundle.macOS.minimumSystemVersion
)
  throw Error('包标识、主程序、版本或最低系统版本与项目配置不符')
const identity = signingIdentity(process.env)
if (!identity) throw Error('未固定签名身份，无法核对升级签名')
verifyIdentity(app, identity)
execFileSync(process.execPath, [join(import.meta.dirname, 'verify-calendar-bundle.mjs'), app], { stdio: 'inherit' })
const helper = join(app, 'Contents', helperPath)
const executable = join(app, 'Contents/MacOS/aria-desktop')
const node = join(app, 'Contents/Resources/runtime/node')
execFileSync('/usr/bin/codesign', [
  '--verify',
  '--strict',
  '-R=identifier "local.aria.desktop.keychain" and certificate leaf = H"' + identity + '"',
  helper,
])
const arch = (file) => execFileSync('/usr/bin/lipo', ['-archs', file], { encoding: 'utf8' }).trim().split(/\s+/)
const architectures = arch(executable)
for (const file of [helper, node]) {
  const supported = arch(file)
  if (architectures.some((a) => !supported.includes(a))) throw Error('组件架构未覆盖主程序 ' + file)
}
console.log(
  '最低 macOS',
  info.LSMinimumSystemVersion,
  '· 架构',
  architectures.join(', '),
  '· 钥匙串组件 SHA-256',
  digest(helper),
)
if (mode === '--distribution') {
  if (!developerIdentity(identity)) throw Error('当前固定身份不是 Developer ID Application，不能正式分发')
  for (const file of [app, helper, node]) {
    execFileSync('/usr/bin/codesign', [
      '--verify',
      '--strict',
      '-R=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
      file,
    ])
    const result = spawnSync('/usr/bin/codesign', ['-dvvv', file], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    })
    if (
      result.status !== 0 ||
      !/^Timestamp=.+/m.test(result.stderr) ||
      !/^CodeDirectory .*flags=.*\bruntime\b/m.test(result.stderr)
    )
      throw Error('缺少可信时间戳或强化运行时 ' + file)
  }
  execFileSync('/usr/bin/xcrun', ['stapler', 'validate', app], { stdio: 'inherit' })
  execFileSync('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=2', app], { stdio: 'inherit' })
  console.log('发布签名、装订票据与 Gatekeeper 验证通过')
} else console.log('本机包检查通过。未验证公证与 Gatekeeper。')
