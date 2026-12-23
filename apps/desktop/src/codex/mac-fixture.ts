import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'

export const root = { id: 'a'.repeat(32), alias: '周报' }
export const identity = 'd'.repeat(64)
export class Mac extends EventEmitter {
  keys = generateKeyPairSync('ed25519')
  publicKey = this.keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex')
  requests: any[] = []
  readyState = 1
  terminate() {
    this.readyState = 3
    this.emit('close')
  }
  close() {
    this.terminate()
  }
  ping() {
    this.emit('pong')
  }
  pause() {}
  resume() {}
  send(data: string) {
    const m = JSON.parse(data)
    const reply = (obj: object) => queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify(obj)), false))
    const ref = {
      callId: m.callId,
      attempt: m.attempt,
      requestId: m.requestId,
      revision: m.revision,
      deviceId: m.deviceId,
    }
    const v = '1.0.0'
    if (m.type === 'challenge')
      reply({
        type: 'hello',
        name: '模拟 Mac',
        tool: 'reports.read',
        version: v,
        root,
        additional: [],
        directoryVersion: v,
        conversationDirectoryVersion: v,
        multipleDirectoryVersion: v,
        fileWriteVersion: v,
        filesVersion: v,
        fileMetadataVersion: v,
        calendarVersion: v,
        systemCalendar: true,
        publicKey: this.publicKey,
        signature: sign(null, Buffer.from('aria-v1|' + m.nonce), this.keys.privateKey).toString('hex'),
      })
    if (m.type === 'policy') reply({ type: 'synced', syncId: m.syncId, revision: m.revision })
    if (m.type === 'directories')
      reply({ ...ref, type: 'directories', code: 'OK', page: { names: [], identity, more: false } })
    if (['read', 'write', 'calendar'].includes(m.type)) this.requests.push(m)
    if (m.type === 'read') reply({ ...ref, type: 'result', code: 'OK', text: '私有正文-2739' })
    if (m.type === 'write')
      reply({
        ...ref,
        type: 'result',
        code: 'OK',
        bytes: Buffer.byteLength(m.write.text),
        digest: createHash('sha256').update(m.write.text).digest('hex'),
      })
    if (m.type === 'calendar')
      reply({
        ...ref,
        type: 'calendarResult',
        ...(m.mode === 'probe' ? { code: 'FREE', start: m.params.start } : { code: 'OK', receiptId: 'aria-check-791' }),
      })
  }
}
