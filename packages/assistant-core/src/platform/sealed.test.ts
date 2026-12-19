import { mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, expect } from 'vitest'
import { loadReceiptKey, protect, unprotect } from './sealed.js'
test('设备回执密钥仅所有者可读，密文跨重启恢复且不能移用到另一调用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aria-key-'))
  try {
    const key = await loadReceiptKey(dir)
    const saved = protect(key, 'one', '项目进展')
    expect(JSON.stringify(saved)).not.toContain('项目进展')
    expect((await stat(join(dir, 'device-receipt.key'))).mode & 0o077).toBe(0)
    expect(unprotect(await loadReceiptKey(dir), 'one', saved)).toBe('项目进展')
    expect(() => unprotect(key, 'two', saved)).toThrow('RECEIPT_UNAVAILABLE')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
