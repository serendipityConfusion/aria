import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import type { NativeCodex } from './rpc.js'

// This text is for the user's shell. Never run it from Aria and never include
// a prompt, a command from the renderer, or a trailing newline.
export function forkCommand(native: NativeCodex, path: string, threadId: string) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(threadId)) throw Error('CODEX_PROTOCOL')
  const quote = (s: string) => {
    if (!isAbsolute(s) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)) throw Error('CODEX_PROJECT')
    return "'" + s.replaceAll("'", "'\\''") + "'"
  }
  return (
    'CODEX_HOME=' +
    quote(native.codexHome) +
    ' ' +
    quote(native.binary) +
    ' fork --no-daemon --cd ' +
    quote(path) +
    ' ' +
    threadId
  )
}

export function copyCommand(text: string) {
  return new Promise<void>((resolve, reject) => {
    const fail = () => reject(Error('CODEX_CLIPBOARD'))
    const copy = execFile('/usr/bin/pbcopy', [], { timeout: 3000, env: { LANG: 'en_US.UTF-8' } }, (err) =>
      err ? fail() : resolve(),
    )
    if (!copy.stdin) return fail()
    copy.stdin.on('error', fail)
    copy.stdin.end(text)
  })
}
