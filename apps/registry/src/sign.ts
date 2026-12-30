import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { stableStringify } from '@aria/assistant-core/platform/hash'
import { validateArtifact, type DesktopBundle } from '@aria/assistant-core/distribution/format'
import { readPackage } from '@aria/assistant-core/distribution/sdk'
export async function keygen(path: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  await writeFile(path, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 })
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
}
export async function signPackage(
  file: string,
  output: string,
  keyPath: string,
  name: string,
  category: string,
  ...tags: string[]
) {
  const privateKey = createPrivateKey(await readFile(keyPath))
  if (privateKey.asymmetricKeyType !== 'ed25519') throw Error('需要 Ed25519 作者密钥')
  const key = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64')
  const body = {
    format: 'aria-desktop-v1' as const,
    publisher: { name, key, category, tags },
    package: await readPackage(file),
  }
  const bundle: DesktopBundle = {
    ...body,
    signature: sign(null, Buffer.from(stableStringify(body)), privateKey).toString('base64'),
  }
  const { meta } = await validateArtifact('desktop', bundle)
  await writeFile(output, stableStringify(bundle), { flag: 'wx', mode: 0o600 })
  return meta
}
