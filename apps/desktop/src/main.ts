import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { DeviceWire } from '@aria/assistant-core/contracts/devices'
import { openHost } from './host.js'

function write(frame: object) {
  process.stdout.write(JSON.stringify(frame) + '\n')
}
class LocalWire extends EventEmitter implements DeviceWire {
  readyState = 1
  private paused = false
  private queue: Buffer[] = []
  constructor(readonly generation: number) {
    super()
  }
  send(data: string) {
    if (this.readyState === 1) write({ type: 'device', generation: this.generation, data })
  }
  ping() {
    this.emit('pong')
  }
  pause() {
    this.paused = true
  }
  resume() {
    this.paused = false
    while (this.queue.length && !this.paused && this.readyState === 1) this.emit('message', this.queue.shift(), false)
  }
  receive(data: string) {
    if (this.readyState !== 1) return
    if (this.queue.length >= 128 || Buffer.byteLength(data) > 410000) return this.close()
    this.queue.push(Buffer.from(data))
    if (!this.paused) this.resume()
  }
  terminate() {
    this.close()
  }
  close() {
    if (this.readyState !== 1) return
    this.readyState = 3
    this.queue = []
    this.emit('close')
    write({ type: 'device.close', generation: this.generation })
  }
}

async function main() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]()
  const start = JSON.parse((await lines.next()).value!)
  if (start.type !== 'start') throw Error('INVALID_HOST')
  let serial = 0
  const progress = new Map<number, (value: import('@aria/assistant-core/platform/project').ShellOutput) => void>()
  const pending = new Map<number, (result?: string) => void>()
  const host = await openHost(
    process.argv[2]!,
    fileURLToPath(new URL('../plugins', import.meta.url)),
    start.publicKey,
    Buffer.from(start.key, 'hex'),
    start.codex,
    (request, signal, onProgress) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(Error('CANCELLED'))
        const id = ++serial
        const abort = () => {
          write({ type: 'project.cancel', id })
          pending.get(id)?.()
        }
        const timeout = setTimeout(
          abort,
          Math.max(
            180000,
            (request.kind === 'localShell'
              ? request.timeoutMs
              : request.kind === 'shell' && request.settings
                ? request.settings.timeout * 1000
                : 0) + 60000,
          ),
        )
        signal?.addEventListener('abort', abort, { once: true })
        if (onProgress) progress.set(id, onProgress)
        pending.set(id, (result) => {
          clearTimeout(timeout)
          signal?.removeEventListener('abort', abort)
          progress.delete(id)
          pending.delete(id)
          if (typeof result === 'string') resolve(result)
          else reject(Error('FILE_CHANGED'))
        })
        write({ type: 'project', id, request })
      }),
  )
  let device: LocalWire | undefined
  write({ type: 'ready' })
  for await (const line of lines) {
    const frame = JSON.parse(line)
    if (frame.type === 'stop') break
    if (frame.type === 'project.progress') {
      progress.get(frame.id)?.(frame.progress)
      continue
    }
    if (frame.type === 'project.result') {
      pending.get(frame.id)?.(frame.result)
      continue
    }
    if (frame.type === 'device.open') {
      device?.close()
      device = new LocalWire(frame.generation)
      host.runtime.acceptDevice(device)
    } else if (frame.type === 'device' && frame.generation === device?.generation) {
      device?.receive(frame.data)
    } else if (frame.type === 'request') {
      const { id } = frame
      void host.request(frame.payload, frame.project).then(
        (data) => write({ type: 'response', id, data: data ?? null }),
        (e) => write({ type: 'response', id, error: /^[A-Z_]{2,64}$/.test(e?.message) ? e.message : 'REQUEST_ERROR' }),
      )
    }
  }
  device?.close()
  await host.close()
}
main().then(
  () => process.exit(0),
  () => process.exit(1),
)
