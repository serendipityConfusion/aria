import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// 密钥与任务表分开保存。丢失或权限异常时不回退到明文。
export const loadReceiptKey = (directory: string) => loadKey(directory, 'device-receipt.key', 'INVALID_RECEIPT_KEY')
export const loadModelKey = (directory: string) => loadKey(directory, 'model-profiles.key', 'INVALID_MODEL_KEY')
async function loadKey(directory: string, file: string, code: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, file)
  try {
    await writeFile(path, randomBytes(32), { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = await handle.stat()
    if (!s.isFile() || s.size !== 32 || s.nlink !== 1 || (s.mode & 0o077) !== 0 || s.uid !== process.getuid?.())
      throw Error(code)
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}
export function protect(key: Buffer, id: string, text: string) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(id))
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return { bytes: data.length, sealed: Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64') }
}
export function unprotect(key: Buffer, id: string, record: Record<string, unknown>) {
  try {
    if (typeof record.sealed !== 'string') throw Error()
    const data = Buffer.from(record.sealed, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
    decipher.setAAD(Buffer.from(id))
    decipher.setAuthTag(data.subarray(12, 28))
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
  } catch {
    throw Error('RECEIPT_UNAVAILABLE')
  }
}
