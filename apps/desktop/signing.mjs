import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID, X509Certificate } from 'node:crypto'

// Keep this user preference outside the checkout, the packaged runtime and cargo clean.
const pinPath = (home) => join(home, 'Library/Application Support/Aria Build/signing-identity')
const available = () =>
  execFileSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })

export function developerIdentity(fingerprint, list = available) {
  return [...list().matchAll(/^\s*\d+\) ([\da-f]{40}) "Developer ID Application: /gim)].some(
    ([, id]) => id.toUpperCase() === fingerprint,
  )
}

function resolveIdentity(value, list) {
  const fingerprint = value.trim().toUpperCase()
  // macOS codesign accepts a 40-digit certificate identifier. Names can be ambiguous.
  if (!/^[0-9A-F]{40}$/.test(fingerprint)) throw Error('请提供 40 位代码签名证书指纹')
  const matches = list().matchAll(/^\s*\d+\) ([\da-f]{40}) "/gim)
  if (!Array.from(matches).some((m) => m[1].toUpperCase() === fingerprint))
    throw Error('固定签名证书不可用，请检查钥匙串、证书有效期和信任设置。已停止打包。')
  return fingerprint
}

export function signingIdentity(env, list = available) {
  if (!env.HOME) return
  let value
  try {
    value = readFileSync(pinPath(env.HOME), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  return resolveIdentity(value, list)
}

export function pinIdentity(value, env, list = available) {
  const fingerprint = resolveIdentity(value, list)
  const path = pinPath(env.HOME)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, fingerprint + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export function verifyIdentity(app, identity) {
  const requirement = `identifier "local.aria.desktop" and certificate leaf = H"${identity}"`
  const result = spawnSync('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, app])
  if (result.status !== 0) throw Error('应用签名与固定证书不符，已取消替换。')
}

const security = '/usr/bin/security'
const name = 'Aria Local Code Signing'

export function importLocalIdentity(keychain, cert) {
  const found = spawnSync(security, ['find-certificate', '-c', name, '-p', keychain])
  if (found.status === 0) throw Error('登录钥匙串已有同名证书，请核对其代码签名信任设置并按指纹选择。')
  if (found.status !== 44) throw Error('无法检查登录钥匙串，已停止创建证书。')

  // Pipe the private key directly into the login keychain. Only the public certificate touches disk.
  const key = spawnSync(
    '/usr/bin/openssl',
    [
      'req',
      '-config',
      '/dev/stdin',
      '-x509',
      '-newkey',
      'rsa:3072',
      '-sha256',
      '-nodes',
      '-keyout',
      '/dev/stdout',
      '-out',
      cert,
      '-days',
      '3650',
      '-subj',
      '/CN=' + name,
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      'keyUsage=critical,digitalSignature',
      '-addext',
      'extendedKeyUsage=critical,codeSigning',
    ],
    { input: '[req]\ndistinguished_name=dn\n[dn]\n' },
  )
  if (key.status !== 0) throw Error('无法生成本机代码签名证书')
  const pem = readFileSync(cert)
  const fingerprint = new X509Certificate(pem).fingerprint.replaceAll(':', '')
  const input = Buffer.concat([key.stdout, pem])
  key.stdout.fill(0)
  try {
    execFileSync(security, ['import', '/dev/stdin', '-k', keychain, '-f', 'pemseq', '-x', '-T', '/usr/bin/codesign'], {
      input,
    })
  } finally {
    input.fill(0)
  }
  return fingerprint
}

// Only the explicit --create-local command may create an identity. Never trust an existing certificate by name.
function installLocalIdentity() {
  const keychain = JSON.parse(execFileSync(security, ['login-keychain'], { encoding: 'utf8' }))
  const dir = mkdtempSync(join(tmpdir(), 'aria-codesign-'))
  try {
    const cert = join(dir, 'signing.pem')
    const fingerprint = importLocalIdentity(keychain, cert)
    console.log(`已将 ${name} 导入登录钥匙串，指纹 ${fingerprint}。请在 macOS 确认当前用户的代码签名信任。`)
    execFileSync(security, ['add-trusted-cert', '-p', 'codeSign', '-k', keychain, cert], { stdio: 'inherit' })
    return fingerprint
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function createLocalIdentity(env, list = available, install = installLocalIdentity) {
  const current = signingIdentity(env, list)
  if (current) return current
  const fingerprint = install()
  pinIdentity(fingerprint, env, list)
  return fingerprint
}

if (import.meta.main) {
  if (!process.argv[2] || process.argv.length !== 3)
    throw Error('请运行 pnpm desktop:signing <证书指纹> 或 pnpm desktop:signing --create-local')
  if (process.argv[2] === '--create-local') createLocalIdentity(process.env)
  else pinIdentity(process.argv[2], process.env)
  console.log('已固定 Aria 的本机代码签名证书，后续 pnpm desktop:build 会复用它。')
}
