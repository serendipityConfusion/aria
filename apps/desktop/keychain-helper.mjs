import { developerIdentity } from './signing.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const helperPath = 'Helpers/Aria Keychain'
export const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

export function compileKeychainHelper(desktop, output, fingerprint) {
  if (!/^[A-F0-9]{40}$/.test(fingerprint)) throw Error('无效的签名证书指纹')
  execFileSync('/usr/bin/clang', [
    '-arch',
    'arm64',
    '-arch',
    'x86_64',
    '-mmacosx-version-min=13.5',
    '-Os',
    '-fobjc-arc',
    '-framework',
    'Foundation',
    '-framework',
    'Security',
    '-lbsm',
    `-DARIA_SIGNER="${fingerprint}"`,
    join(desktop, 'src-tauri/native/macos/AriaKeychain.m'),
    '-o',
    output,
  ])
}

export function signKeychainHelper(desktop, stage, fingerprint) {
  const path = join(stage, 'Aria Keychain')
  compileKeychainHelper(desktop, path, fingerprint)
  execFileSync('/usr/bin/codesign', [
    '--sign',
    fingerprint,
    '--force',
    developerIdentity(fingerprint) ? '--timestamp' : '--timestamp=none',
    '--options',
    'runtime',
    '--identifier',
    'local.aria.desktop.keychain',
    path,
  ])
  return { path, hash: digest(path) }
}
