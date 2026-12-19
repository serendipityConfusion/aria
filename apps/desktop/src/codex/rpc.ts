import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { dirname } from 'node:path'
import type { CodexMode } from '@aria/contracts'
import type { GatewayRelay } from './gateway.js'

export type NativeCodex = { binary: string; home: string; codexHome: string; version?: string }
export type RpcId = string | number
export function isolatedFeatures(mode: CodexMode) {
  return [
    'apps',
    'plugins',
    'hooks',
    'multi_agent',
    'multi_agent_v2',
    'code_mode_host',
    'skill_mcp_dependency_install',
    ...(mode === 'chat' ? ['shell_tool', 'unified_exec'] : []),
  ]
}
// Only the desktop host consumes these frames. Never forward arbitrary RPC to/from a window.
export type Frame = { method: string; params: Record<string, any>; id?: RpcId }
type Pending = { resolve: (value: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
export class CodexRpc {
  private child: ChildProcessWithoutNullStreams
  private seq = 0
  private pending = new Map<number, Pending>()
  private closed = false
  private exit: Promise<void>
  constructor(
    private native: NativeCodex,
    cwd: string,
    private receive: (frame: Frame) => void,
    private offline: () => void,
    mode: CodexMode = 'execute',
    readonly relay?: GatewayRelay,
  ) {
    const args = ['app-server', '--listen', 'stdio://']
    if (relay)
      args.push(
        '-c',
        relay.config,
        '-c',
        'model_provider="' + relay.provider + '"',
        '-c',
        'model_context_window=' + relay.context,
      )
    // Normal conversations inherit the active CLI profile, including its feature
    // choices and managed restrictions. Read-only sessions and legacy turns stay isolated.
    if (mode === 'chat' || mode === 'plan') {
      for (const feature of isolatedFeatures(mode)) args.push('--disable', feature)
    }
    const child = (this.child = spawn(native.binary, args, {
      cwd,
      env: {
        HOME: native.home,
        CODEX_HOME: native.codexHome,
        ...(relay && { ARIA_GATEWAY_KEY: relay.token, NO_PROXY: '127.0.0.1' }),
        PATH: [
          dirname(process.execPath),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
          '/bin',
          '/usr/sbin',
          '/sbin',
        ].join(':'),
        LANG: 'en_US.UTF-8',
      },
      stdio: 'pipe',
    }))
    this.exit = new Promise((resolve) => child.once('close', () => resolve()))
    const fail = () => {
      if (!this.closed) {
        void this.close()
        this.offline()
      }
    }
    child.on('error', fail)
    child.once('exit', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('close', fail)
    lines.on('line', (line) => {
      if (this.closed) return
      try {
        const msg = JSON.parse(line)
        if (typeof msg.method === 'string') {
          this.receive({ ...msg, params: msg.params ?? {} })
          return
        }
        const slot = this.pending.get(msg.id)
        if (!slot) return
        clearTimeout(slot.timer)
        this.pending.delete(msg.id)
        if (msg.error) slot.reject(Error('CODEX_RPC_FAILED'))
        else slot.resolve(msg.result)
      } catch {
        fail()
      }
    })
  }
  private send(value: object) {
    if (this.closed || !this.child.stdin.writable) throw Error('CODEX_OFFLINE')
    this.child.stdin.write(JSON.stringify(value) + '\n')
  }
  respond(id: RpcId, result: object) {
    this.send({ id, result })
  }
  unsupported(id: RpcId) {
    this.send({ id, error: { code: -32601, message: 'Unsupported client request' } })
  }
  call(method: string, params: object | undefined, timeout = 30000): Promise<any> {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.send({ id, method, params })
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Error('CODEX_TIMEOUT'))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
    })
  }
  async initialize() {
    await this.call('initialize', {
      clientInfo: { name: 'aria', title: 'Aria', version: this.native.version ?? '0.0.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    this.send({ method: 'initialized' })
  }
  async close() {
    if (!this.closed) {
      this.closed = true
      this.relay?.close()
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(Error('CODEX_OFFLINE'))
      }
      this.pending.clear()
      this.child.stdin.end()
      const kill = setTimeout(() => this.child.kill('SIGKILL'), 2000)
      this.exit.then(() => clearTimeout(kill))
    }
    await this.exit
  }
}
