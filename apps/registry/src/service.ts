import fastify from 'fastify'
import { appendFile, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { fingerprint, stableStringify } from '@aria/assistant-core/platform/hash'
import {
  verifyCatalog,
  validateArtifact,
  maxBytes,
  type SignedCatalog,
  type Catalog,
  type Artifact,
} from '@aria/assistant-core/distribution/format'
import type { RegistryRelease } from '@aria/contracts'

async function atomic(file: string, value: unknown) {
  const tmp = file + '.' + randomUUID()
  try {
    await writeFile(tmp, stableStringify(value), { mode: 0o600, flag: 'wx', flush: true })
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true })
  }
}
async function loadKey(dir: string) {
  const file = join(dir, 'registry.pem')
  try {
    return createPrivateKey(await readFile(file))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    const { privateKey } = generateKeyPairSync('ed25519')
    await writeFile(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' })
    return privateKey
  }
}
function authorized(authorization: string | undefined, token: string | undefined) {
  if (!token || !authorization) return false
  const expected = Buffer.from('Bearer ' + token),
    given = Buffer.from(authorization)
  return expected.length === given.length && timingSafeEqual(expected, given)
}

export async function createRegistry(directory: string, writeToken?: string) {
  await mkdir(directory, { mode: 0o700, recursive: true })
  const privateKey = await loadKey(directory)
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64')
  const signCatalog = (catalog: Catalog): SignedCatalog => ({
    catalog,
    signature: sign(null, Buffer.from(stableStringify(catalog)), privateKey).toString('base64'),
  })
  const index = join(directory, 'catalog.json')
  let snapshot: SignedCatalog
  try {
    snapshot = JSON.parse(await readFile(index, 'utf8'))
    verifyCatalog(snapshot, publicKey)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    snapshot = signCatalog({ schemaVersion: 1, registry: fingerprint(publicKey), revision: 0, releases: [] })
  }
  const app = fastify({ bodyLimit: maxBytes, logger: false })
  app.setErrorHandler((_err, _req, reply) => reply.code(400).send({ code: 'INVALID_PACKAGE' }))
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-cache').header('X-Content-Type-Options', 'nosniff')
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      (req.headers.cookie || req.headers.origin || !authorized(req.headers.authorization, writeToken))
    )
      return reply.code(403).send({ code: 'FORBIDDEN' })
  })
  app.get('/v1/catalog', async (req, reply) => {
    const tag = '"' + fingerprint(snapshot) + '"'
    reply.header('ETag', tag)
    return req.headers['if-none-match'] === tag ? reply.code(304).send() : snapshot
  })
  let pending = false
  // Log only identifiers of validated releases. An unwritable audit log blocks publication.
  const publish = async (releases: RegistryRelease[], entry: RegistryRelease, action: 'publish' | 'withdraw') => {
    const event = {
      action,
      actor: 'publisher',
      ...(entry.publisher && { authorKey: entry.publisher.key }),
      kind: entry.kind,
      id: entry.id,
      version: entry.version,
      digest: entry.digest,
      revision: snapshot.catalog.revision + 1,
    }
    const audit = async (status: string) =>
      appendFile(
        join(directory, 'audit.jsonl'),
        JSON.stringify({ ...event, status, time: new Date().toISOString() }) + '\n',
        { mode: 0o600, flush: true },
      )
    const next = signCatalog({ ...snapshot.catalog, revision: snapshot.catalog.revision + 1, releases })
    if (Buffer.byteLength(stableStringify(next)) > maxBytes) throw Error('CATALOG_FULL')
    await audit('started')
    try {
      await atomic(index, next)
    } catch (e) {
      await audit('failed')
      throw e
    }
    snapshot = next
    await audit('committed')
  }
  type Resource = { Params: { kind: RegistryRelease['kind']; id: string; version: string } }
  const lookup = (p: Resource['Params']) =>
    snapshot.catalog.releases.find((r) => r.kind === p.kind && r.id === p.id && r.version === p.version)
  const path = '/v1/packages/:kind/:id/:version'
  app.get<Resource>(path, async (req, reply) => {
    const release = lookup(req.params)
    if (!release || release.withdrawn) return reply.code(404).send({ code: 'NOT_FOUND' })
    const data = await readFile(join(directory, release.digest + '.json'), 'utf8')
    if (fingerprint(JSON.parse(data)) !== release.digest) return reply.code(500).send({ code: 'DAMAGED_PACKAGE' })
    return reply.type('application/json').send(data)
  })
  app.put<Resource & { Body: Artifact }>(path, async (req, reply) => {
    if (pending) return reply.code(409).send({ code: 'BUSY' })
    pending = true
    try {
      const { kind, id, version } = req.params
      const { meta } = await validateArtifact(kind, req.body)
      if (meta.id !== id || meta.version !== version) throw Error('INVALID_PACKAGE')
      // Keep an identifier bound to one distribution channel and author across versions.
      if (
        kind !== 'model-template' &&
        snapshot.catalog.releases.some(
          (r) =>
            r.kind !== 'model-template' &&
            r.id === id &&
            (r.kind !== kind || r.publisher?.key !== ('publisher' in meta ? meta.publisher?.key : undefined)),
        )
      )
        return reply.code(409).send({ code: 'IMMUTABLE_VERSION' })
      const old = lookup(req.params)
      if (old)
        return old.digest === meta.digest && !old.withdrawn ? old : reply.code(409).send({ code: 'IMMUTABLE_VERSION' })
      const release = { kind, ...meta, publishedAt: new Date().toISOString() }
      await atomic(join(directory, meta.digest + '.json'), req.body)
      await publish([...snapshot.catalog.releases, release], release, 'publish')
      return reply.code(201).send(release)
    } finally {
      pending = false
    }
  })
  app.post<Resource & { Body: { revision: number; reason: string } }>(path + '/withdraw', async (req, reply) => {
    if (pending) return reply.code(409).send({ code: 'BUSY' })
    const entry = lookup(req.params)
    if (!entry || entry.withdrawn) return reply.code(404).send({ code: 'NOT_FOUND' })
    if (req.body?.revision !== snapshot.catalog.revision) return reply.code(412).send({ code: 'STALE_REVISION' })
    const reason = req.body.reason
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 240) throw Error('INVALID_PACKAGE')
    pending = true
    try {
      await publish(
        snapshot.catalog.releases.map((r) => (r === entry ? { ...r, withdrawn: reason } : r)),
        entry,
        'withdraw',
      )
      return { revision: snapshot.catalog.revision }
    } finally {
      pending = false
    }
  })
  return { app, publicKey }
}
