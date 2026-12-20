import { execFileSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('./src-tauri/', import.meta.url))
const target = resolve(root, process.env.CARGO_TARGET_DIR || 'target', process.env.CARGO_BUILD_TARGET || '')
const app = process.argv[2] || resolve(target, 'release/bundle/macos/Aria.app')
const plist = (file, input) =>
  JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', file], { input, encoding: 'utf8' }))

// macOS checks the signed executable, even if the bundle already has usage descriptions.
execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
const info = plist(resolve(app, 'Contents/Info.plist'))
const runtime = resolve(app, 'Contents/Resources/runtime')
accessSync(resolve(runtime, 'node'), constants.X_OK)
accessSync(resolve(runtime, 'dist/main.js'), constants.R_OK)
// A LAN IP can work without this key even when HTTP to a DNS name fails with -1022.
const ats = info.NSAppTransportSecurity
if (ats?.NSAllowsArbitraryLoadsInWebContent !== true || ats.NSAllowsArbitraryLoads === true) {
  throw Error('请仅为 WebKit 启用 HTTP 模型域名访问，保留原生请求的 ATS 保护')
}
for (const key of ['NSCalendarsFullAccessUsageDescription', 'NSCalendarsUsageDescription']) {
  if (typeof info[key] !== 'string' || !info[key].trim()) throw Error(`Aria.app 缺少日历用途说明 ${key}`)
}
const executable = resolve(app, 'Contents/MacOS', info.CFBundleExecutable)
const libraries = execFileSync('xcrun', ['otool', '-L', executable], { encoding: 'utf8' })
if (!libraries.includes('/NaturalLanguage.framework/')) throw Error('Aria.app 未链接本机记忆检索模块')
if (!libraries.includes('/EventKit.framework/') || !libraries.includes('/libswiftCore.dylib')) {
  throw Error('Aria.app 未链接 Swift 日历模块')
}
for (const line of libraries.split('\n').slice(1)) {
  if (line.includes('/libswift') && !/^\s*(\/usr\/lib\/swift\/|@rpath\/)libswift/.test(line)) {
    throw Error('Aria.app 依赖开发机上的 Swift 运行库')
  }
}
const signed = execFileSync('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', app], { encoding: 'utf8' })
const key = 'com.apple.security.personal-information.calendars'
if (!signed.trim() || plist('-', signed)[key] !== true) throw Error(`Aria.app 签名缺少日历权限 ${key}`)
console.log(`已验证 Aria ${info.CFBundleShortVersionString} 的 WebKit 网络策略、Swift 链接、签名和日历权限。`)
