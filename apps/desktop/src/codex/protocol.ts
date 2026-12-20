import { execFile } from 'node:child_process'
import { dirname } from 'node:path'
import type { Frame, NativeCodex } from './rpc.js'

// Only versions exercised against the full desktop agent protocol belong here.
// The version in clientInfo identifies Aria, never the installed CLI.
export const verified = ['0.179.0'] as const
export const codexPath = [
  dirname(process.execPath),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
].join(':')

export function compatibility(output: string) {
  const version = /^codex(?:-cli)?\s+(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/i.exec(output.trim())?.[1]
  const target = verified[verified.length - 1]!
  if (version && verified.some((v) => v === version)) return { version, status: 'verified', warning: '' } as const
  const parts = version?.split(/[.+-]/).slice(0, 3).map(Number)
  const floor = verified[0].split('.').map(Number)
  const difference = parts?.map((n, i) => n - floor[i]!).find((n) => n !== 0)
  const old = difference !== undefined && difference < 0
  const detail = !version
    ? '无法识别本机 Codex CLI 版本'
    : old
      ? 'Codex CLI ' + version + ' 版本过低，已暂停新回合'
      : 'Codex CLI ' + version + ' 尚未验证，部分功能可能不可用'
  return {
    version,
    status: old ? 'old' : 'unknown',
    warning: detail + '。请安装已验证的 ' + target + '，用 codex --version 检查后重启 Aria。',
  } as const
}

export function probeCodex(native: NativeCodex): Promise<ReturnType<typeof compatibility>> {
  return new Promise((resolve) => {
    execFile(
      native.binary,
      ['--version'],
      {
        timeout: 2500,
        maxBuffer: 4096,
        killSignal: 'SIGKILL',
        env: { PATH: codexPath, HOME: native.home, CODEX_HOME: native.codexHome, LANG: 'en_US.UTF-8' },
      },
      (error, stdout) => resolve(compatibility(error ? '' : stdout)),
    )
  })
}

export function decodeFrame(line: string): Frame | { id: number; result?: unknown; error?: unknown } {
  const msg = JSON.parse(line)
  if (msg && typeof msg.method === 'string') {
    const params = msg.params ?? {}
    if (
      typeof params !== 'object' ||
      Array.isArray(params) ||
      (msg.id !== undefined && typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id))
    )
      throw Error('CODEX_RPC_FAILED')
    return { method: msg.method, params, ...(msg.id !== undefined && { id: msg.id }) }
  }
  if (!Number.isSafeInteger(msg?.id) || !('result' in msg || 'error' in msg)) throw Error('CODEX_RPC_FAILED')
  return msg
}
