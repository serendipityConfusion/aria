import { api, localCore } from './api'
import type { ModelDraft, ReasoningSettings } from '@aria/contracts'

// IndexedDB 以来源隔离。当前工作区为单用户，两位助手共用本机模型配置。
export type LocalDraft = {
  localId: string
  version: string
  binding?: string
  // Extra models belong to the encrypted local record, never to the publishable profile.
  models?: (ReasoningSettings & { model: string; binding: string })[]
  source?: { origin: string; id: string; version: string }
  published?: boolean
  serverRevision: number
  profile: ModelDraft
}
type Stored = { localId: string; version: string; iv: Uint8Array<ArrayBuffer>; encrypted: ArrayBuffer }
const storageError = '本机加密存储不可用，请检查站点存储权限。配置不会上传。'
const stale = '本机配置已在其他窗口更改，请重新打开模型设置。'
const encoder = new TextEncoder()
const aad = (id: string, version: string) => encoder.encode(JSON.stringify([location.origin, 'owner', id, version]))

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(Error(storageError))
  })
}
function committed(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(Error(storageError))
  })
}
async function open() {
  const request = indexedDB.open('aria-model-drafts', 1)
  request.onupgradeneeded = () => {
    request.result.createObjectStore('keys')
    request.result.createObjectStore('drafts', { keyPath: 'localId' })
  }
  const db = await result(request)
  db.onversionchange = () => db.close()
  return db
}

function readKey(db: IDBDatabase) {
  return result<CryptoKey | undefined>(db.transaction('keys').objectStore('keys').get('owner'))
}

// 多窗口首次写入时仅创建一个密钥。回读成功后才使用它，以免写入无法恢复的密文。
async function initializeKey(db: IDBDatabase) {
  const candidate = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const tx = db.transaction(['keys', 'drafts'], 'readwrite')
  const store = tx.objectStore('keys')
  if (!(await result(store.get('owner')))) {
    if (await result(tx.objectStore('drafts').count())) throw Error(storageError)
    store.add(candidate, 'owner')
  }
  await committed(tx)
  const saved = await readKey(db)
  if (!saved) throw Error(storageError)
  return saved
}
async function keyForSave(db: IDBDatabase) {
  const read = await readKey(db)
  if (read) return read
  try {
    return await initializeKey(db)
  } catch {
    // WKWebView 首次写入系统密钥偶尔会失败。仅在本机重试一次。
    return initializeKey(db)
  }
}
async function storage<T>(work: (db: IDBDatabase) => Promise<T>) {
  let db: IDBDatabase | undefined
  try {
    db = await open()
    return await work(db)
  } catch (e) {
    if (e instanceof Error && e.message === stale) throw e
    throw Error(storageError)
  } finally {
    db?.close()
  }
}

export function listDrafts(): Promise<LocalDraft[]> {
  if (localCore) return api<LocalDraft[]>('drafts')
  return storage(async (db) => {
    const records = await result<Stored[]>(db.transaction('drafts').objectStore('drafts').getAll())
    if (!records.length) return []
    const key = await readKey(db)
    if (!key) throw Error(storageError)
    return Promise.all(
      records.map(async ({ localId, version, iv, encrypted }) => {
        const data = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: aad(localId, version) },
          key,
          encrypted,
        )
        const { serverRevision, profile, binding, published, models, source } = JSON.parse(
          new TextDecoder().decode(data),
        )
        return { localId, version, serverRevision, profile, binding, published, models, source }
      }),
    )
  })
}

async function change(db: IDBDatabase, localId: string, expected: string | undefined, next?: Stored) {
  const tx = db.transaction('drafts', 'readwrite')
  const store = tx.objectStore('drafts')
  const current = await result<Stored | undefined>(store.get(localId))
  if (current?.version !== expected) throw Error(stale)
  if (next) store.put(next)
  else store.delete(localId)
  await committed(tx)
}

// Never spread a whole profile into the per-model settings or its siblings.
export function reasoningSettings({ reasoning, reasoningEffort }: ReasoningSettings): ReasoningSettings {
  return { ...(reasoning && { reasoning }), ...(reasoningEffort && { reasoningEffort }) }
}

export function modelBindings(item: LocalDraft) {
  return [
    { model: item.profile.model, binding: item.binding ?? item.version, ...reasoningSettings(item.profile) },
    ...(item.models ?? []),
  ]
}

// A catalog edit must never reassign an existing conversation to another destination.
function sameConnection(a: ModelDraft, b: ModelDraft) {
  return (
    a.format === b.format &&
    a.baseUrl === b.baseUrl &&
    a.apiKey === b.apiKey &&
    a.proxy === b.proxy &&
    (a.proxyAuth ?? '') === (b.proxyAuth ?? '') &&
    a.anthropicVersion === b.anthropicVersion &&
    a.contextWindow === b.contextWindow &&
    a.maxOutputTokens === b.maxOutputTokens
  )
}

export function saveDraft(
  profile: ModelDraft,
  serverRevision: number,
  previous?: LocalDraft,
  options: {
    efforts?: ReadonlyMap<string, ReasoningSettings>
    published?: boolean
    models?: string[]
    source?: LocalDraft['source']
  } = {},
): Promise<LocalDraft> {
  return (async () => {
    if (profile.format === 'codex') throw Error('旧版 Codex App Server 已停用，请另建直连。')
    const localId = previous?.localId ?? crypto.randomUUID()
    const version = crypto.randomUUID()
    const unchanged = previous && sameConnection(previous.profile, profile)
    const existing = new Map(unchanged ? modelBindings(previous).map(({ model, binding }) => [model, binding]) : [])
    const binding = existing.get(profile.model) ?? version
    const names = new Set(options.models ?? previous?.models?.map((m) => m.model))
    names.delete(profile.model)
    const efforts =
      options.efforts ?? new Map(unchanged ? modelBindings(previous).map((m) => [m.model, reasoningSettings(m)]) : [])
    const models = Array.from(names, (model) => {
      return {
        model,
        binding: existing.get(model) ?? crypto.randomUUID(),
        ...efforts.get(model),
      }
    })
    const published =
      options.published ??
      !!(
        unchanged &&
        previous.published &&
        previous.profile.id === profile.id &&
        previous.profile.model === profile.model &&
        previous.profile.temperature === profile.temperature &&
        previous.profile.timeoutSeconds === profile.timeoutSeconds &&
        previous.profile.reasoningEffort === profile.reasoningEffort &&
        JSON.stringify(previous.profile.reasoning) === JSON.stringify(profile.reasoning) &&
        previous.profile.name === profile.name
      )
    const source = options.source ?? previous?.source
    const data = { serverRevision, profile, binding, published, models, ...(source ? { source } : {}) }
    if (localCore) {
      const next = { localId, version, ...data }
      await api('drafts', { localId, expected: previous?.version, next })
      return next
    }
    return storage(async (db) => {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const key = await keyForSave(db)
      const encrypted = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad(localId, version) },
        key,
        encoder.encode(JSON.stringify(data)),
      )
      await change(db, localId, previous?.version, { localId, version, iv, encrypted })
      return { localId, version, ...data }
    })
  })()
}

export function removeDraft({ localId, version }: LocalDraft) {
  if (localCore) return api<void>('drafts', { localId, expected: version })
  return storage((db) => change(db, localId, version))
}

export function checkDraft({ localId, version }: LocalDraft) {
  if (localCore)
    return listDrafts().then((items) => {
      if (!items.some((d) => d.localId === localId && d.version === version)) throw Error(stale)
    })
  return storage(async (db) => {
    const current = await result<Stored | undefined>(db.transaction('drafts').objectStore('drafts').get(localId))
    if (current?.version !== version) throw Error(stale)
  })
}
