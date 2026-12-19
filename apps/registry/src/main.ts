import { resolve } from 'node:path'
import { createRegistry } from './service.js'

const { app, publicKey } = await createRegistry(
  resolve(process.env.ARIA_REGISTRY_DATA_DIR ?? '../../.aria-registry'),
  process.env.ARIA_REGISTRY_WRITE_TOKEN,
)
const url = await app.listen({ host: '127.0.0.1', port: Number(process.env.ARIA_REGISTRY_PORT ?? 3211) })
console.log('ARIA_REGISTRY_READY ' + url + '\nEd25519 ' + publicKey)
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close())
